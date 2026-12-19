/**
 * The operations behind the commands, the MCP server and the TUI: reading every source with its
 * coverage, the usage report, import of official exports, and sync to the signed-in workspace.
 */
import { isAbsolute, join } from "node:path";

import { AuthService, type AuthorizationServer, type BrowserOpener, type CallbackReceiver, FileAuthStore, SecretAuthStore } from "./auth.js";
import { DEFAULTS, ENV, loadConfig, type CliConfig, type Env } from "./config.js";
import { buildCoverage, PathNoTokenToolDetector, type Coverage } from "./coverage.js";
import { detectFormat, FileImportStore, ImportedSource, IMPORT_FORMATS, type ImportStore } from "./imports.js";
import { formatUsd, type PriceBook } from "./pricing.js";
import { parseRange, type DateRange } from "./range.js";
import { buildReport, collectUsage, filterTools, type CollectedUsage, type Grouping, type Report } from "./report.js";
import { ClaudeCodeSource } from "./sources/claude-code.js";
import { ClineSource } from "./sources/cline.js";
import { CodexSource } from "./sources/codex.js";
import { GeminiSource } from "./sources/gemini.js";
import { GooseSource } from "./sources/goose.js";
import { OpencodeSource } from "./sources/opencode.js";
import { SyncStateStore, toIngestEvent, type IngestEvent, type Uploader, type UploadResult } from "./sync.js";
import { IMPORT_TOOLS, type Clock, type CommandRunner, type FileSystem, type LogSource, type SqliteReader, type ToolId, type UsageEvent } from "./types.js";
import { SECRET_ACCOUNTS, secretStore, type KeychainOrFile } from "./secrets.js";
import { coverageBody, type Identity, type WorkspaceApi } from "./workspace.js";
import { cmd } from "./command.js";

export interface AppDeps {
  env: Env;
  home: string;
  fs: FileSystem;
  sqlite: SqliteReader;
  clock: Clock;
  uploader: Uploader;
  workspace: WorkspaceApi;
  authServer: AuthorizationServer;
  receiver: CallbackReceiver;
  opener: BrowserOpener;
  prices: PriceBook;
  version: string;
  /** Runs `security` (macOS) or `secret-tool` (Linux) for the OS keychain; without it secrets go to 0600 files. */
  runner?: CommandRunner;
  /** process.platform; "test" when absent. */
  platform?: string;
}

export class UsageError extends Error {}

/** Hosts an unencrypted http:// API address may name: this machine only, so a key never crosses a
 * network in clear text. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** Refuses an API address that would send a key or token unencrypted: https:// anywhere, http:// only to
 * this machine. */
export function checkApiBase(apiBase: string): void {
  let url: URL;
  try {
    url = new URL(apiBase);
  } catch {
    throw new UsageError(`--api ${apiBase} is not a URL.`);
  }
  if (url.protocol === "https:") return;
  if (url.protocol === "http:" && (LOOPBACK_HOSTS.has(url.hostname) || url.hostname.endsWith(".localhost"))) return;
  throw new UsageError(`--api ${apiBase} must use https:// (http:// is accepted only for this machine), so your key or sign-in is never sent unencrypted.`);
}

export interface ReportWithCoverage extends Report {
  coverage: Coverage;
}

export interface SyncOptions {
  since?: string;
  source: ToolId[] | null;
  plainProjectNames: boolean;
  dryRun: boolean;
  key?: string;
  api?: string;
  onProgress?: (p: SyncProgress) => void;
}

/** Where a sync is: reading the local logs, then sending batches. */
export type SyncProgress =
  | { stage: "reading" }
  | { stage: "sending"; batchesSent: number; batches: number; records: number };

export interface SentRow {
  day: string;
  tool: string;
  model: string;
  records: number;
  inputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  costMicros: number;
  unpriced: number;
}

export interface SyncOutcome {
  endpoint: string;
  credential: "oauth" | "ingestion_key" | "none";
  since: string;
  events: number;
  batches: number;
  rows: SentRow[]; // what is (or would be) sent, per day, tool and model
  dryRun: boolean;
  sample: IngestEvent[];
  result: UploadResult | null;
  coverageError: string | null;
  notes: string[];
  basis: string;
}

export const SYNC_BASIS =
  "Token counts from local logs (and imported exports), with an API-equivalent cost at public list prices: " +
  "estimates, not billed amounts. Records are sent one per request (or per export row) with stable ids, so " +
  "syncing again does not count anything twice.";

export class App {
  readonly config: CliConfig;
  readonly imports: ImportStore;
  readonly auth: AuthService;
  readonly authStore: SecretAuthStore;
  private secretsP: Promise<KeychainOrFile> | null = null;

  constructor(readonly deps: AppDeps, flags: { api?: string; key?: string } = {}) {
    this.config = loadConfig(deps.env, deps.home, flags);
    checkApiBase(this.config.apiBase);
    this.imports = new FileImportStore(deps.fs, join(this.config.stateDir, DEFAULTS.importsDirName));
    this.authStore = new SecretAuthStore(() => this.secrets(), new FileAuthStore(deps.fs, this.config.stateDir));
    this.auth = new AuthService({
      server: deps.authServer, receiver: deps.receiver, opener: deps.opener,
      store: this.authStore, clock: deps.clock, say: () => undefined,
    });
  }

  /** The OS keychain, else 0600 files in the state directory (./secrets.ts). */
  secrets(): Promise<KeychainOrFile> {
    this.secretsP ??= secretStore(this.deps.platform ?? "test", this.deps.runner, this.deps.fs, this.config.stateDir);
    return this.secretsP;
  }

  sources(filter: ToolId[] | null = null): LogSource[] {
    const p = this.config.sources;
    const fs = this.deps.fs;
    const db = p.opencodeDb ? [isAbsolute(p.opencodeDb) ? p.opencodeDb : join(p.opencodeDirs[0]!, p.opencodeDb)] : [];
    const all: LogSource[] = [
      new ClaudeCodeSource(fs, p.claudeDirs), new CodexSource(fs, p.codexHome), new GeminiSource(fs, p.geminiTmpDirs),
      new OpencodeSource(fs, this.deps.sqlite, p.opencodeDirs, db), new GooseSource(fs, this.deps.sqlite, p.gooseDataDirs),
      new ClineSource(fs, p.clineSessionDirs),
      ...IMPORT_TOOLS.map((t) => new ImportedSource(t, this.imports)),
    ];
    return filterTools(all, filter);
  }

  async collect(range: DateRange, filter: ToolId[] | null): Promise<{ usage: CollectedUsage; coverage: Coverage }> {
    const usage = await collectUsage(this.sources(filter), range);
    const installed = await new PathNoTokenToolDetector(this.deps.fs, this.config.sources.noTokenTools).detect();
    return { usage, coverage: buildCoverage(usage, this.deps.prices, installed) };
  }

  async report(q: { since: string; until?: string; by: Grouping; source: ToolId[] | null }): Promise<ReportWithCoverage> {
    const range = parseRange(q.since, q.until, this.deps.clock.now());
    const { usage, coverage } = await this.collect(range, q.source);
    return { ...buildReport(usage, this.deps.prices, q.by, range), coverage };
  }

  async coverage(since: string = DEFAULTS.doctorSince): Promise<Coverage> {
    return (await this.collect(parseRange(since, undefined, this.deps.clock.now()), null)).coverage;
  }

  /** Detects the export's format from its content and stores its records. */
  async importFile(path: string): Promise<{ format: string; label: string; tool: ToolId; parsed: number; added: number; duplicates: number; rowsSkipped: number; notes: string[] }> {
    let text: string;
    try {
      text = await this.deps.fs.readText(path);
    } catch {
      throw new UsageError(`Cannot read ${path}.`);
    }
    const format = detectFormat(text);
    if (!format) {
      throw new UsageError(`Not a known usage export. Supported: ${IMPORT_FORMATS.map((f) => f.label).join("; ")}. See docs/tool-coverage.md.`);
    }
    const p = format.parse(text);
    const r = await this.imports.add(format.tool, p.events);
    return { format: format.id, label: format.label, tool: format.tool, parsed: p.events.length, ...r, rowsSkipped: p.rowsSkipped, notes: p.notes };
  }

  /** The credential sync uses: --key or the ingestion key variable, else a key saved with `aispendbook key save`
   * (OS keychain), else the signed-in token. */
  async credential(): Promise<{ kind: "oauth" | "ingestion_key"; token: string } | null> {
    if (this.config.ingestionKey) return { kind: "ingestion_key", token: this.config.ingestionKey };
    const saved = await (await this.secrets()).get(SECRET_ACCOUNTS.ingestionKey);
    if (saved) return { kind: "ingestion_key", token: saved };
    const token = await this.auth.accessToken(this.config.apiBase);
    return token ? { kind: "oauth", token } : null;
  }

  async whoami(): Promise<Identity | null> {
    const c = await this.credential();
    return c ? this.deps.workspace.whoami(this.config.apiBase, c.token) : null;
  }

  async sync(o: SyncOptions): Promise<SyncOutcome> {
    const cfg = this.config;
    if (!/^https?:\/\//.test(cfg.apiBase)) throw new UsageError("--api must start with https:// or http://");
    const cred = await this.credential();
    if (!o.dryRun && !cred) {
      throw new UsageError(`Not signed in. Run: ${cmd("login")} (or pass --key afk_... / set ${ENV.ingestionKey}). Nothing is synced anonymously.`);
    }
    const now = this.deps.clock.now();
    const state = new SyncStateStore(this.deps.fs, cfg.stateDir);
    const saved = await state.load();
    let range: DateRange;
    const last = saved.lastSyncAt[cfg.apiBase];
    if (o.since) range = parseRange(o.since, undefined, now);
    else if (last && !Number.isNaN(Date.parse(last))) range = { since: new Date(Date.parse(last) - DEFAULTS.syncOverlapDays * 86_400_000), until: null };
    else range = parseRange(DEFAULTS.firstSyncSince, undefined, now);
    const oldest = new Date(now.getTime() - DEFAULTS.maxEventAgeDays * 86_400_000);
    if (range.since < oldest) range = { ...range, since: oldest };

    o.onProgress?.({ stage: "reading" });
    const { usage, coverage } = await this.collect(range, o.source);
    const kept = usage.events.filter((e) => e.occurredAt <= now);
    const events = kept.map((e) => toIngestEvent(e, { plainProjectNames: o.plainProjectNames, version: this.deps.version }));
    const outcome: SyncOutcome = {
      endpoint: `${cfg.apiBase}${DEFAULTS.ingestPath}`, credential: cred?.kind ?? "none", since: range.since.toISOString(),
      events: events.length, batches: Math.ceil(events.length / DEFAULTS.batchSize), rows: sentRows(kept, this.deps.prices),
      dryRun: o.dryRun, sample: events.slice(0, 3), result: null, coverageError: null, notes: usage.notes, basis: SYNC_BASIS,
    };
    if (o.dryRun || !cred) return outcome;
    if (events.length) {
      o.onProgress?.({ stage: "sending", batchesSent: 0, batches: outcome.batches, records: events.length });
      outcome.result = await this.deps.uploader.upload(events, {
        apiBase: cfg.apiBase, ingestPath: DEFAULTS.ingestPath, key: cred.token, batchSize: DEFAULTS.batchSize,
        maxRetries: DEFAULTS.maxRetries, maxRetryWaitMs: DEFAULTS.maxRetryWaitMs,
        onBatch: (batchesSent, batches) => o.onProgress?.({ stage: "sending", batchesSent, batches, records: events.length }),
      });
      if (outcome.result.error) return outcome;
    }
    const lastAt: Record<string, string | null> = {};
    for (const e of kept) {
      const iso = e.occurredAt.toISOString();
      if (!lastAt[e.tool] || iso > lastAt[e.tool]!) lastAt[e.tool] = iso;
    }
    outcome.coverageError = await this.deps.workspace.postCoverage(cfg.apiBase, cred.token, coverageBody(coverage, lastAt, this.deps.version));
    saved.lastSyncAt[cfg.apiBase] = now.toISOString();
    await state.save(saved);
    return outcome;
  }

  async lastSync(): Promise<string | null> {
    return (await new SyncStateStore(this.deps.fs, this.config.stateDir).load()).lastSyncAt[this.config.apiBase] ?? null;
  }
}

export function sentRows(events: UsageEvent[], prices: PriceBook): SentRow[] {
  const rows = new Map<string, SentRow>();
  for (const e of events) {
    const day = e.occurredAt.toISOString().slice(0, 10);
    const k = `${day}\u0000${e.tool}\u0000${e.model}`;
    const r = rows.get(k) ?? { day, tool: e.tool, model: e.model, records: 0, inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, costMicros: 0, unpriced: 0 };
    rows.set(k, r);
    r.records++;
    r.inputTokens += e.inputTokens;
    r.cacheWriteTokens += e.cacheWriteTokens;
    r.cacheReadTokens += e.cacheReadTokens;
    r.outputTokens += e.outputTokens;
    const c = prices.cost(e).costMicros;
    if (c === null) r.unpriced++;
    else r.costMicros += c;
  }
  return [...rows.values()].sort((a, b) => a.day.localeCompare(b.day) || a.tool.localeCompare(b.tool) || a.model.localeCompare(b.model));
}

const n = (v: number) => v.toLocaleString("en-US");

export function formatSentRows(rows: SentRow[]): string {
  const head = ["day (UTC)", "tool", "model", "records", "input", "cache write", "cache read", "output", "est. cost (list)"];
  const body = rows.map((r) => [r.day, r.tool, r.model, n(r.records), n(r.inputTokens), n(r.cacheWriteTokens), n(r.cacheReadTokens), n(r.outputTokens),
    r.unpriced === r.records ? "unpriced" : formatUsd(r.costMicros) + (r.unpriced ? " *" : "")]);
  const all = [head, ...body];
  const w = head.map((_, i) => Math.max(...all.map((c) => c[i]!.length)));
  const fmt = (c: string[]) => c.map((x, i) => (i < 3 ? x.padEnd(w[i]!) : x.padStart(w[i]!))).join("  ");
  return [fmt(head), w.map((x) => "-".repeat(x)).join("  "), ...body.map(fmt)].join("\n");
}

