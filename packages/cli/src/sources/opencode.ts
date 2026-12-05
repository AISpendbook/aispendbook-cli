/**
 * opencode sessions: $XDG_DATA_HOME/opencode (default ~/.local/share/opencode, on every OS).
 *
 * Three layouts, all read (docs/tool-coverage.md):
 *   - SQLite v2 (current): opencode.db (or opencode-<channel>.db, or $OPENCODE_DB), table session_message.
 *     Each assistant row is one model step: data.model {id, providerID} and data.tokens {input, output,
 *     reasoning, cache {read, write}}. Compaction rows carry the usage of the compaction request.
 *   - SQLite v1: tables message and part. A v1 assistant message can span several steps and its own
 *     tokens are overwritten by each step, so the per-step counts are read from its step-finish parts.
 *   - JSON files (before SQLite): storage/message/<session>/<message>.json and storage/part/<message>/<part>.json,
 *     the same v1 shapes.
 * input is uncached input, output excludes reasoning (added here, billed as output). The v1 to v2
 * migration keeps message ids, so a v2 message whose id was already counted from v1 steps is a duplicate.
 * Only ids, model, provider, timestamps and token counts are read.
 */
import { dirname, join } from "node:path";

import type { FileSystem, LogSource, ReadOptions, SourceResult, SourceStats, SqliteReader, UsageEvent } from "../types.js";
import { checkRoot, count, emptyStats, obj, projectFromCwd, str, type Json } from "./util.js";

const DB_NAME = /^opencode(-[A-Za-z0-9._-]+)?\.db$/;

interface Step {
  key: string;
  messageId: string;
  sessionId: string | null;
  at: number; // ms
  model: string | null;
  provider: string | null;
  cwd: string | null;
  tokens: Json | null;
}

export class OpencodeSource implements LogSource {
  readonly id = "opencode" as const;

  constructor(
    private readonly fs: FileSystem,
    private readonly sqlite: SqliteReader,
    private readonly dataDirs: string[],
    private readonly extraDbs: string[] = [],
  ) {}

  async read(options: ReadOptions): Promise<SourceResult> {
    const stats = emptyStats();
    const notes: string[] = [];
    const sinceMs = options.since?.getTime() ?? -Infinity;
    const byKey = new Map<string, UsageEvent>();
    const counted = new Set<string>(); // message ids counted from v1 steps or v1 messages
    const add = (s: Step) => {
      if (s.at < sinceMs) return;
      const ev = toEvent(s, stats);
      if (!ev) return;
      if (byKey.has(ev.dedupeKey)) stats.duplicates++;
      else byKey.set(ev.dedupeKey, ev);
    };

    const dbs: string[] = [...this.extraDbs];
    for (const dir of this.dataDirs) {
      if (!(await checkRoot(this.fs, stats, dir))) continue;
      for (const f of await this.fs.listFiles(dir, (n) => DB_NAME.test(n))) {
        // No mtime filter: in WAL mode new rows can sit in the -wal file while the .db keeps an old mtime.
        if (dirname(f.path) === dir && !dbs.includes(f.path)) dbs.push(f.path);
      }
      // JSON storage (before SQLite)
      const msgRoot = join(dir, "storage", "message");
      if (await this.fs.isDirectory(msgRoot)) {
        for (const s of await this.readJsonStorage(dir, stats, sinceMs)) {
          counted.add(s.messageId);
          add(s);
        }
      }
    }

    if (dbs.length && !(await this.sqlite.available())) {
      stats.filesSkipped += dbs.length;
      notes.push(`${dbs.length} opencode database(s) skipped: reading SQLite needs Node.js 22.13 or later.`);
      return { events: [...byKey.values()], stats, notes };
    }
    for (const db of dbs) {
      let steps: Step[];
      try {
        steps = await this.readDb(db, stats, counted);
      } catch {
        stats.filesSkipped++;
        continue;
      }
      stats.filesRead++;
      for (const s of steps) add(s);
    }
    return { events: [...byKey.values()], stats, notes };
  }

  private async readDb(db: string, stats: SourceStats, counted: Set<string>): Promise<Step[]> {
    const tables = new Set((await this.sqlite.query(db, "SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => String(r.name)));
    const steps: Step[] = [];
    if (tables.has("message")) {
      const dirs = new Map<string, string>();
      if (tables.has("session")) {
        for (const r of await this.sqlite.query(db, "SELECT id, directory FROM session")) dirs.set(String(r.id), String(r.directory ?? ""));
      }
      const messages = new Map<string, Json>();
      for (const r of await this.sqlite.query(db, "SELECT id, session_id, time_created, data FROM message")) {
        const data = parse(r.data, stats);
        if (data?.role === "assistant") messages.set(String(r.id), { ...data, id: r.id, sessionID: r.session_id, _at: r.time_created });
      }
      const parts = tables.has("part")
        ? await this.sqlite.query(db, "SELECT id, message_id, session_id, time_created, data FROM part WHERE data LIKE '%step-finish%'")
        : [];
      const partList = parts.map((p) => ({ ...(parse(p.data, stats) ?? {}), id: p.id, messageID: p.message_id, sessionID: p.session_id, _at: p.time_created }));
      steps.push(...v1Steps(messages, partList, (sid) => dirs.get(sid) ?? null, counted));
    }
    if (tables.has("session_message")) {
      const dirs = new Map<string, string>();
      if (tables.has("session_v2")) {
        for (const r of await this.sqlite.query(db, "SELECT id, directory FROM session_v2")) dirs.set(String(r.id), String(r.directory ?? ""));
      }
      const rows = await this.sqlite.query(
        db, "SELECT id, session_id, type, time_created, data FROM session_message WHERE type IN ('assistant', 'compaction')",
      );
      for (const r of rows) {
        const id = String(r.id);
        const data = parse(r.data, stats);
        if (!data) continue;
        if (counted.has(id)) {
          stats.duplicates++; // migrated from v1, already counted
          continue;
        }
        const model = obj(data.model);
        const sid = str(r.session_id);
        steps.push({
          key: `msg:${id}`, messageId: id, sessionId: sid,
          at: count(obj(data.time)?.created) || count(r.time_created),
          model: str(model?.id), provider: str(model?.providerID),
          cwd: sid ? dirs.get(sid) ?? null : null, tokens: obj(data.tokens),
        });
      }
    }
    return steps;
  }

  private async readJsonStorage(dir: string, stats: SourceStats, sinceMs: number): Promise<Step[]> {
    const messages = new Map<string, Json>();
    for (const f of await this.fs.listFiles(join(dir, "storage", "message"), (n) => n.endsWith(".json"))) {
      if (f.mtimeMs < sinceMs) continue;
      const m = await this.readJson(f.path, stats);
      if (m?.role === "assistant" && str(m.id)) messages.set(String(m.id), { ...m, _at: obj(m.time)?.created });
    }
    const parts: Json[] = [];
    for (const f of await this.fs.listFiles(join(dir, "storage", "part"), (n) => n.endsWith(".json"))) {
      if (f.mtimeMs < sinceMs) continue;
      const p = await this.readJson(f.path, stats);
      if (p?.type === "step-finish") parts.push(p);
    }
    return v1Steps(messages, parts, () => null, new Set());
  }

  private async readJson(path: string, stats: SourceStats): Promise<Json | null> {
    try {
      const o = obj(JSON.parse(await this.fs.readText(path)));
      stats.filesRead++;
      if (!o) stats.linesSkipped++;
      return o;
    } catch {
      stats.filesSkipped++;
      return null;
    }
  }
}

function parse(v: unknown, stats: SourceStats): Json | null {
  if (typeof v !== "string") return null;
  try {
    const o = obj(JSON.parse(v));
    if (!o) stats.linesSkipped++;
    return o;
  } catch {
    stats.linesSkipped++;
    return null;
  }
}

/** One step per v1 step-finish part; a v1 message without step parts counts once with its own tokens. */
function v1Steps(messages: Map<string, Json>, parts: Json[], dirOf: (sessionId: string) => string | null, counted: Set<string>): Step[] {
  const steps: Step[] = [];
  const withParts = new Set<string>();
  for (const p of parts) {
    if (p.type !== "step-finish") continue;
    const mid = str(p.messageID);
    const m = mid ? messages.get(mid) : undefined;
    if (!mid || !m) continue;
    withParts.add(mid);
    const sid = str(p.sessionID) ?? str(m.sessionID);
    steps.push({
      key: `part:${String(p.id)}`, messageId: mid, sessionId: sid,
      at: count(p._at) || count(obj(p.time)?.end) || count(m._at),
      model: str(m.modelID), provider: str(m.providerID),
      cwd: str(obj(m.path)?.cwd) ?? (sid ? dirOf(sid) : null), tokens: obj(p.tokens),
    });
  }
  for (const [id, m] of messages) {
    counted.add(id);
    if (withParts.has(id)) continue;
    const sid = str(m.sessionID);
    steps.push({
      key: `msg:${id}`, messageId: id, sessionId: sid, at: count(m._at),
      model: str(m.modelID), provider: str(m.providerID),
      cwd: str(obj(m.path)?.cwd) ?? (sid ? dirOf(sid) : null), tokens: obj(m.tokens),
    });
  }
  return steps;
}

function toEvent(s: Step, stats: SourceStats): UsageEvent | null {
  if (!s.tokens || !s.at) {
    stats.linesSkipped++;
    return null;
  }
  const cache = obj(s.tokens.cache);
  const input = count(s.tokens.input);
  const output = count(s.tokens.output) + count(s.tokens.reasoning);
  const read = count(cache?.read);
  const write = count(cache?.write);
  if (input + output + read + write === 0) {
    stats.nonApiSkipped++; // aborted before any usage was reported
    return null;
  }
  return {
    tool: "opencode", provider: (s.provider ?? "unknown").toLowerCase(), model: s.model ?? "unknown",
    occurredAt: new Date(s.at), dedupeKey: s.key, sessionId: s.sessionId,
    project: s.cwd ? projectFromCwd(s.cwd) : "unknown",
    inputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: write, cacheWrite1hTokens: 0,
  };
}
