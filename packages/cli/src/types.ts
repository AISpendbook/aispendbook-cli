/** Shared types and the interfaces that every implementation in this package sits behind. */

export const TOOLS = ["claude-code", "codex", "gemini"] as const;
export type ToolId = (typeof TOOLS)[number];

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
}

export interface SourceStats {
  filesRead: number;
  filesSkipped: number; // unreadable, or compressed without a decoder
  linesSkipped: number; // malformed or of an unknown shape
  duplicates: number; // repeated records of a request already counted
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
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<HttpResponse>;

export interface Output {
  out(text: string): void;
  err(text: string): void;
}
