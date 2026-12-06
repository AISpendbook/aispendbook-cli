/**
 * Upload of usage counts to POST {api}/api/v1/ingest/batch with an ingestion key.
 *
 * Each event carries only counts, the model, a timestamp and pseudonymous ids. The event id is a hash
 * of the tool and the request's own id, so syncing the same logs again is deduplicated by the server.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";

import { DEFAULTS } from "./config.js";
import type { Clock, FileSystem, HttpClient, Sleeper, ToolId, UsageEvent } from "./types.js";

/** The event shape of services/api/app/services/ingestion.py IngestEvent, as sent by this CLI. */
export interface IngestEvent {
  event_id: string;
  occurred_at: string;
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
  feature: string;
  project_id: string;
  session_id?: string;
  metadata: { source: string; basis: string; tool: string };
  sdk: { name: string; version: string };
}

export interface EventOptions {
  plainProjectNames: boolean;
  version: string;
}

const EVENT_PREFIX: Record<ToolId, string> = {
  "claude-code": "cc_", codex: "cx_", gemini: "gm_", opencode: "oc_", goose: "gs_", cline: "cl_",
  cursor: "cu_", "github-copilot": "gh_", "anthropic-api": "an_", "openai-api": "oa_",
};

/** How a synced record was measured, stored with it: token counts from a log or export, not a bill. */
export function basisOf(e: UsageEvent): string {
  return e.importedFrom ? `import:${e.importedFrom}${e.aggregated ? ":summed" : ""}` : "local-log";
}
const MAX_ID = 200; // IngestEvent string id limit

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export function projectId(project: string, plain: boolean): string {
  return plain ? project.slice(0, MAX_ID) : `p_${sha256(`project:${project}`).slice(0, 24)}`;
}

export function toIngestEvent(e: UsageEvent, o: EventOptions): IngestEvent {
  const ev: IngestEvent = {
    event_id: EVENT_PREFIX[e.tool] + sha256(`${e.tool}:${e.dedupeKey}`).slice(0, 40),
    occurred_at: e.occurredAt.toISOString(),
    provider: e.provider,
    model: e.model.slice(0, MAX_ID),
    input_tokens: e.inputTokens,
    output_tokens: e.outputTokens,
    cache_read_tokens: e.cacheReadTokens,
    cache_write_tokens: e.cacheWriteTokens,
    cache_write_1h_tokens: Math.min(e.cacheWrite1hTokens, e.cacheWriteTokens),
    feature: e.tool,
    project_id: projectId(e.project, o.plainProjectNames),
    metadata: { source: DEFAULTS.sdkName, basis: basisOf(e), tool: e.tool },
    sdk: { name: DEFAULTS.sdkName, version: o.version },
  };
  if (e.sessionId) ev.session_id = `s_${sha256(`${e.tool}:session:${e.sessionId}`).slice(0, 24)}`;
  return ev;
}

export interface UploadOptions {
  apiBase: string;
  ingestPath: string;
  key: string;
  batchSize: number;
  maxRetries: number;
  maxRetryWaitMs: number;
  /** Called after each batch is accepted, with batches sent and the total. */
  onBatch?: (sent: number, total: number) => void;
}

export interface UploadResult {
  batchesSent: number;
  accepted: number;
  duplicates: number;
  crossSourceDuplicates: number;
  rejected: number;
  rejectedReasons: string[]; // first few, for the user
  retries: number;
  error: string | null; // set when the upload stopped early
}

export interface Uploader {
  upload(events: IngestEvent[], options: UploadOptions): Promise<UploadResult>;
}

/** Seconds or an HTTP date, as Retry-After allows. */
export function retryAfterMs(header: string | null, now: Date): number | null {
  if (!header) return null;
  const s = Number(header.trim());
  if (Number.isFinite(s) && s >= 0) return s * 1000;
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, at - now.getTime());
}

function errorMessage(status: number, body: string): string {
  try {
    const msg = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message;
    if (typeof msg === "string") return `HTTP ${status}: ${msg}`;
  } catch {
    // not JSON
  }
  return `HTTP ${status}`;
}

export class HttpUploader implements Uploader {
  constructor(
    private readonly http: HttpClient,
    private readonly sleeper: Sleeper,
    private readonly clock: Clock,
  ) {}

  async upload(events: IngestEvent[], o: UploadOptions): Promise<UploadResult> {
    const result: UploadResult = {
      batchesSent: 0, accepted: 0, duplicates: 0, crossSourceDuplicates: 0, rejected: 0,
      rejectedReasons: [], retries: 0, error: null,
    };
    const url = `${o.apiBase}${o.ingestPath}`;
    for (let i = 0; i < events.length; i += o.batchSize) {
      const body = JSON.stringify({ events: events.slice(i, i + o.batchSize) });
      let attempt = 0;
      for (;;) {
        let status = 0;
        let text = "";
        let wait: number | null = null;
        try {
          const res = await this.http(url, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${o.key}` },
            body,
          });
          status = res.status;
          text = await res.text();
          if (status === 429) wait = retryAfterMs(res.headers.get("retry-after"), this.clock.now());
        } catch (err) {
          text = err instanceof Error ? err.message : String(err);
        }
        if (status >= 200 && status < 300) {
          let r: {
            accepted?: number; duplicates?: number; cross_source_duplicates?: number;
            rejected?: { reason?: string }[];
          };
          try {
            r = JSON.parse(text);
          } catch {
            result.error = `HTTP ${status}: the response was not JSON`;
            return result;
          }
          result.batchesSent++;
          o.onBatch?.(result.batchesSent, Math.ceil(events.length / o.batchSize));
          result.accepted += r.accepted ?? 0;
          result.duplicates += r.duplicates ?? 0;
          result.crossSourceDuplicates += r.cross_source_duplicates ?? 0;
          result.rejected += r.rejected?.length ?? 0;
          for (const rej of r.rejected ?? []) {
            if (result.rejectedReasons.length < 5 && rej.reason) result.rejectedReasons.push(rej.reason);
          }
          break;
        }
        const retryable = status === 0 || status === 429 || status >= 500;
        if (!retryable || attempt >= o.maxRetries) {
          result.error = status === 0 ? `Could not reach ${o.apiBase}: ${text}` : errorMessage(status, text);
          return result;
        }
        attempt++;
        result.retries++;
        await this.sleeper.sleep(Math.min(wait ?? 1000 * 2 ** attempt, o.maxRetryWaitMs));
      }
    }
    return result;
  }
}

/** The last successful sync per API base, so the next sync can start near it. Server dedupe keeps re-sends safe. */
export interface SyncState {
  lastSyncAt: Record<string, string>;
}

export class SyncStateStore {
  private readonly path: string;

  constructor(private readonly fs: FileSystem, stateDir: string) {
    this.path = join(stateDir, DEFAULTS.stateFileName);
  }

  async load(): Promise<SyncState> {
    try {
      const s = JSON.parse(await this.fs.readText(this.path)) as Partial<SyncState>;
      return { lastSyncAt: s.lastSyncAt && typeof s.lastSyncAt === "object" ? s.lastSyncAt : {} };
    } catch {
      return { lastSyncAt: {} };
    }
  }

  async save(state: SyncState): Promise<void> {
    await this.fs.writeText(this.path, `${JSON.stringify(state, null, 2)}\n`);
  }
}

export interface PostResult {
  status: number;
  error: string | null;
  body: unknown;
}

/** Sends the comparison summary (numbers only) to POST {api}/api/v1/savings-comparisons/ingest. */
export interface ComparisonPoster {
  post(body: unknown, o: { apiBase: string; path: string; key: string }): Promise<PostResult>;
}

export class HttpComparisonPoster implements ComparisonPoster {
  constructor(private readonly http: HttpClient) {}

  async post(body: unknown, o: { apiBase: string; path: string; key: string }): Promise<PostResult> {
    try {
      const res = await this.http(`${o.apiBase}${o.path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${o.key}` },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
      const ok = res.status >= 200 && res.status < 300;
      return { status: res.status, error: ok ? null : errorMessage(res.status, text), body: parsed };
    } catch (err) {
      return { status: 0, error: `Could not reach ${o.apiBase}: ${err instanceof Error ? err.message : String(err)}`, body: null };
    }
  }
}
