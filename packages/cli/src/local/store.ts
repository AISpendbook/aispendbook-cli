/**
 * Where the proxy keeps what it measured, on this machine only: per-minute rows and heartbeats, one
 * JSON object per line, under <state dir>/local/ (default ~/.aispendbook/local). The directory is
 * created readable by the user only (0700) and every file is written 0600. Rows and heartbeats older
 * than LOCAL.retentionDays are removed. Nothing in these files is prompt or response text: see
 * ClassMinute and MachineMinute in ./busy.ts for every field.
 */
import { promises as fsp } from "node:fs";
import { join } from "node:path";

import { LOCAL } from "../config.js";
import type { MinuteRow } from "./busy.js";
import { newInstallId } from "./machine.js";

/** The proxy's sign of life, written every LOCAL.heartbeatIntervalMs while it runs. */
export interface LocalHeartbeat {
  at: string; // ISO
  target: string;
  deployment: string | null;
  /** Whether the server behind the proxy answered its check at this time. */
  upstream_up: boolean;
  runtime: string | null;
  models_loaded: string[];
  agent_version: string;
  source: "local_agent" | "ollama_proxy";
}

/** Last minute sent per API and deployment. */
export interface LocalSyncState {
  lastMinute: Record<string, string>;
}

export interface LocalStore {
  readonly dir: string;
  appendRows(rows: MinuteRow[]): Promise<void>;
  appendHeartbeat(h: LocalHeartbeat): Promise<void>;
  /** Rows whose minute is at or after `sinceMs`. Unreadable lines are skipped. */
  readRows(sinceMs: number): Promise<MinuteRow[]>;
  readHeartbeats(sinceMs: number): Promise<LocalHeartbeat[]>;
  /** Removes rows and heartbeats older than the retention period. */
  prune(nowMs: number): Promise<void>;
  loadSyncState(): Promise<LocalSyncState>;
  saveSyncState(s: LocalSyncState): Promise<void>;
  /** A random id for this install, created on first use and kept (./machine.ts hashes it per deployment). */
  installId(): Promise<string>;
}

export function retentionStart(nowMs: number): number {
  return nowMs - LOCAL.retentionDays * 86_400_000;
}

function parseLines<T>(text: string, keep: (v: T) => boolean): T[] {
  const out: T[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line) as T;
      if (v && typeof v === "object" && keep(v)) out.push(v);
    } catch {
      // a torn or foreign line: skipped
    }
  }
  return out;
}

const rowAfter = (since: number) => (r: MinuteRow) => typeof r.minute === "string" && Date.parse(r.minute) >= since;
const beatAfter = (since: number) => (h: LocalHeartbeat) => typeof h.at === "string" && Date.parse(h.at) >= since;

export class NodeLocalStore implements LocalStore {
  readonly dir: string;
  private readonly rowsPath: string;
  private readonly beatsPath: string;
  private readonly statePath: string;
  private readonly installPath: string;

  constructor(stateDir: string) {
    this.dir = join(stateDir, LOCAL.dirName);
    this.rowsPath = join(this.dir, LOCAL.minutesFileName);
    this.beatsPath = join(this.dir, LOCAL.heartbeatsFileName);
    this.statePath = join(this.dir, LOCAL.syncStateFileName);
    this.installPath = join(this.dir, LOCAL.installIdFileName);
  }

  async installId(): Promise<string> {
    const existing = (await this.read(this.installPath)).trim();
    if (/^[0-9a-f]{32}$/.test(existing)) return existing;
    await this.ensureDir();
    const id = newInstallId();
    try {
      await fsp.writeFile(this.installPath, `${id}\n`, { mode: 0o600, flag: "wx" });
      return id;
    } catch {
      // Another process wrote it first: use theirs.
      const again = (await this.read(this.installPath)).trim();
      return /^[0-9a-f]{32}$/.test(again) ? again : id;
    }
  }

  private async ensureDir(): Promise<void> {
    await fsp.mkdir(this.dir, { recursive: true, mode: 0o700 });
  }

  private async append(path: string, values: unknown[]): Promise<void> {
    if (!values.length) return;
    await this.ensureDir();
    await fsp.appendFile(path, values.map((v) => `${JSON.stringify(v)}\n`).join(""), { mode: 0o600 });
    await fsp.chmod(path, 0o600);
  }

  private async read(path: string): Promise<string> {
    try {
      return await fsp.readFile(path, "utf8");
    } catch {
      return "";
    }
  }

  private async rewrite(path: string, text: string): Promise<void> {
    await this.ensureDir();
    const tmp = `${path}.tmp-${process.pid}`;
    await fsp.writeFile(tmp, text, { mode: 0o600 });
    await fsp.rename(tmp, path);
  }

  appendRows(rows: MinuteRow[]): Promise<void> {
    return this.append(this.rowsPath, rows);
  }

  appendHeartbeat(h: LocalHeartbeat): Promise<void> {
    return this.append(this.beatsPath, [h]);
  }

  async readRows(sinceMs: number): Promise<MinuteRow[]> {
    return parseLines(await this.read(this.rowsPath), rowAfter(sinceMs));
  }

  async readHeartbeats(sinceMs: number): Promise<LocalHeartbeat[]> {
    return parseLines(await this.read(this.beatsPath), beatAfter(sinceMs));
  }

  async prune(nowMs: number): Promise<void> {
    const since = retentionStart(nowMs);
    for (const [path, keep] of [[this.rowsPath, rowAfter(since)], [this.beatsPath, beatAfter(since)]] as const) {
      const text = await this.read(path);
      if (!text) continue;
      const kept = parseLines(text, keep as (v: unknown) => boolean);
      // Rewrite only when something is removed, so a second proxy appending at the same time rarely races.
      if (kept.length === text.split("\n").filter((l) => l.trim()).length) continue;
      await this.rewrite(path, kept.map((v) => `${JSON.stringify(v)}\n`).join(""));
    }
  }

  async loadSyncState(): Promise<LocalSyncState> {
    try {
      const s = JSON.parse(await this.read(this.statePath)) as Partial<LocalSyncState>;
      return { lastMinute: s.lastMinute && typeof s.lastMinute === "object" ? s.lastMinute : {} };
    } catch {
      return { lastMinute: {} };
    }
  }

  async saveSyncState(s: LocalSyncState): Promise<void> {
    await this.rewrite(this.statePath, `${JSON.stringify(s, null, 2)}\n`);
  }
}

/** In memory, for tests. */
export class MemoryLocalStore implements LocalStore {
  readonly dir = "(memory)";
  rows: MinuteRow[] = [];
  beats: LocalHeartbeat[] = [];
  state: LocalSyncState = { lastMinute: {} };
  install = "0123456789abcdef0123456789abcdef";

  async installId(): Promise<string> {
    return this.install;
  }

  async appendRows(rows: MinuteRow[]): Promise<void> {
    this.rows.push(...structuredClone(rows));
  }

  async appendHeartbeat(h: LocalHeartbeat): Promise<void> {
    this.beats.push(structuredClone(h));
  }

  async readRows(sinceMs: number): Promise<MinuteRow[]> {
    return structuredClone(this.rows.filter(rowAfter(sinceMs)));
  }

  async readHeartbeats(sinceMs: number): Promise<LocalHeartbeat[]> {
    return structuredClone(this.beats.filter(beatAfter(sinceMs)));
  }

  async prune(nowMs: number): Promise<void> {
    const since = retentionStart(nowMs);
    this.rows = this.rows.filter(rowAfter(since));
    this.beats = this.beats.filter(beatAfter(since));
  }

  async loadSyncState(): Promise<LocalSyncState> {
    return structuredClone(this.state);
  }

  async saveSyncState(s: LocalSyncState): Promise<void> {
    this.state = structuredClone(s);
  }
}
