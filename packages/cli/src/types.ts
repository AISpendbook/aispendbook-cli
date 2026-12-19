/** Shared types and the interfaces that every implementation in this package sits behind. */

/** Tools whose local logs hold real, provider-reported token counts per request (docs/tool-coverage.md). */
export const LOCAL_TOOLS = ["claude-code", "codex", "gemini", "opencode", "goose", "cline"] as const;
/** Tools and providers whose numbers come from an official usage export, added with `aispendbook import`. */
export const IMPORT_TOOLS = ["cursor", "github-copilot", "anthropic-api", "openai-api"] as const;
export const TOOLS = [...LOCAL_TOOLS, ...IMPORT_TOOLS] as const;
export type ToolId = (typeof TOOLS)[number];
export type LocalToolId = (typeof LOCAL_TOOLS)[number];
export type ImportToolId = (typeof IMPORT_TOOLS)[number];

/**
 * One model request read from a local log. Only counts and identifiers: no prompt, code or message
 * content is ever read into this shape.
 */
export interface UsageEvent {
  tool: ToolId;
  provider: string; // anthropic | openai | google (or the provider a tool reports)
  model: string; // as logged
  occurredAt: Date;
  /** Stable per-request key within a tool (message id, response id). Used for dedupe and the upload event id. */
  dedupeKey: string;
  sessionId: string | null;
  project: string; // readable project name; hashed before upload unless asked otherwise
  inputTokens: number; // UNCACHED input
  outputTokens: number; // includes reasoning / thinking tokens
  cacheReadTokens: number;
  cacheWriteTokens: number; // all cache writes (5-minute and 1-hour)
  cacheWrite1hTokens: number; // subset of cacheWriteTokens written with a 1-hour TTL
  /** Set when the log reports a tier or mode the price file has no separate price for. */
  standardRateNote?: string;
  /** Set on records added with `aispendbook import`: the export format they came from. */
  importedFrom?: string;
  /** True when the record sums many requests (a daily or hourly export row), not one request. */
  aggregated?: boolean;
}

export interface SourceStats {
  filesRead: number;
  filesSkipped: number; // unreadable, or compressed without a decoder
  linesSkipped: number; // malformed or of an unknown shape
  duplicates: number; // repeated records of a request already counted
  nonApiSkipped: number; // valid entries that are not billable model requests (synthetic, carried-forward totals, zero usage)
  pathsChecked: string[];
  pathsFound: string[];
}

export interface SourceResult {
  events: UsageEvent[];
  stats: SourceStats;
  notes: string[];
}

export interface ReadOptions {
  /** Files last modified before this cannot hold newer records and are not opened. */
  since?: Date;
}

/** One local AI coding tool whose logs can be read. */
export interface LogSource {
  readonly id: ToolId;
  read(options: ReadOptions): Promise<SourceResult>;
}

export interface FileInfo {
  path: string;
  mtimeMs: number;
}

/** File system access, so sources and the sync state can run against fixtures. */
export interface FileSystem {
  /** Files under `root` (recursively) whose name passes `accept`. Missing roots give an empty list. */
  listFiles(root: string, accept: (name: string) => boolean): Promise<FileInfo[]>;
  readText(path: string): Promise<string>;
  /** Decompressed text of a zstd file, or null when this Node.js has no zstd decoder. */
  readZstdText(path: string): Promise<string | null>;
  isDirectory(path: string): Promise<boolean>;
  writeText(path: string, text: string): Promise<void>;
  /** Delete a directory and everything in it. */
  removeDir(path: string): Promise<void>;
  /** Delete one file; a missing file is not an error. */
  removeFile(path: string): Promise<void>;
}

/** Read-only SQLite access. `null` when this Node.js has no SQLite module (before 22.13). */
export interface SqliteReader {
  available(): Promise<boolean>;
  /** Rows of a read-only query; throws when the file is not a readable database. */
  query(path: string, sql: string, params?: (string | number)[]): Promise<Record<string, unknown>[]>;
}

export interface Clock {
  now(): Date;
}

export interface Sleeper {
  sleep(ms: number): Promise<void>;
}

export interface HttpResponse {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/** The subset of fetch the uploader needs. */
export type HttpClient = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<HttpResponse>;

export interface Output {
  out(text: string): void;
  err(text: string): void;
  /** One status line rewritten in place (terminals only); "" clears it. Absent: no progress shown. */
  progress?(text: string): void;
}

/** Runs a program with arguments (never through a shell). null when it could not be started (not installed). */
export interface CommandRunner {
  run(cmd: string, args: string[], o?: { input?: string; timeoutMs?: number }): Promise<{ code: number; stdout: string; stderr: string } | null>;
}
