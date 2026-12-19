/**
 * `aispendbook local forward`: reads an inference engine's Prometheus `/metrics` on this machine every
 * --every and posts the sample lines the server reads (./engine-metrics.ts: only the listed metric
 * families, label values that look like file paths cut to the file name, no comment lines) to the engine
 * metrics connection in the workspace:
 *
 *   POST {api}/api/v1/ingest/push/{connection_id}
 *   Authorization: Bearer <ingestion key or signed-in admin token>
 *   {"snapshots": [{"at": "<RFC 3339 time it was read>", "text": "<the /metrics text>"}, ...], "machine": "<id>"}
 *
 * "machine" is sent only with --deployment: this machine's id for that deployment (./machine.ts), the same id the
 * proxy on this machine sends, so the server pairs the two and counts their shared requests once.
 *
 * A read that failed (no answer, or an HTTP error) is sent as {"at": ..., "up": false}, which the server
 * counts as a down (or degraded) minute. This is the body services/api/app/integrations/engine_metrics.py
 * (PushBody, Snapshot) accepts for the vllm_metrics, sglang_metrics and llama_cpp_metrics connectors with
 * push delivery; the server turns two consecutive snapshots into a minute sample, so snapshots must be at
 * most capacity_engine_max_interval_seconds (150 s) apart. Snapshots are batched (at most 30 per post,
 * under the request size limit), kept in memory while the API cannot be reached, and retried with backoff
 * on network errors, timeouts, 429 and 5xx. The server skips a snapshot it already has, so a resend
 * never counts twice.
 *
 * Nothing but those lines and the times they were read is sent: counts, timings, and the labels of the
 * listed metrics (model name, engine index, finish reason, histogram bounds, parallel ranks). Never
 * prompt or response text, and no other metric family.
 *
 * Engines, metric prefixes, default ports and how to turn metrics on are in ./runtimes.ts, with each
 * project's documentation (vLLM https://docs.vllm.ai/en/latest/usage/metrics.html, SGLang
 * https://docs.sglang.io/references/production_metrics.html, llama.cpp
 * https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md). The Accept header asks for
 * the Prometheus text format, text/plain; version=0.0.4
 * (https://prometheus.io/docs/instrumenting/exposition_formats/, read 2026-12-18).
 */
import { LOCAL } from "../config.js";
import type { ComparisonPoster } from "../sync.js";
import type { LocalHttp } from "./detect.js";
import { filterMetrics } from "./engine-metrics.js";
import { runtimeInfo, type RuntimeId } from "./runtimes.js";
import { postWithRetry } from "./sync.js";

export type EngineId = "vllm" | "sglang" | "llama_cpp";

export interface EngineInfo {
  id: EngineId;
  runtime: RuntimeId;
  /** Every metric the engine exposes starts with this. */
  prefix: string;
}

export const ENGINES: Record<EngineId, EngineInfo> = {
  vllm: { id: "vllm", runtime: "vllm", prefix: "vllm:" },
  sglang: { id: "sglang", runtime: "sglang", prefix: "sglang:" },
  llama_cpp: { id: "llama_cpp", runtime: "llama.cpp", prefix: "llamacpp:" },
};

export function isEngine(v: string): v is EngineId {
  return Object.prototype.hasOwnProperty.call(ENGINES, v);
}

/** The engine's documented default port on loopback, path /metrics. */
export function defaultMetricsUrl(engine: EngineId): string {
  return `http://${LOCAL.probeHost}:${runtimeInfo(ENGINES[engine].runtime).ports[0]!.port}/metrics`;
}

/** One snapshot as posted: the text that was read, or up: false when it could not be read. */
export type Snapshot = { at: string; text: string } | { at: string; up: false };

export interface ReadResult {
  /** What to send; null when the read must not be sent (too large for the API). */
  snapshot: Snapshot | null;
  /** Why the read failed or was not sent; null when it was read. */
  problem: string | null;
  status: number | null;
}

/** Does this text carry the engine's metrics (at least one sample line with its prefix)? */
export function hasEngineMetrics(text: string, engine: EngineId): boolean {
  const p = ENGINES[engine].prefix;
  return text.split("\n").some((l) => l.startsWith(p));
}

/** Reads /metrics once (GET only) and keeps only what is sent (./engine-metrics.ts filterMetrics). */
export async function readSnapshot(http: LocalHttp, url: string, nowMs: () => number, engine: EngineId): Promise<ReadResult> {
  const r = await http.get(url, { timeoutMs: LOCAL.forwardReadTimeoutMs, maxBytes: LOCAL.forwardMaxReadBytes, headers: { accept: LOCAL.metricsAccept } });
  const at = new Date(nowMs()).toISOString();
  if (!r) return { snapshot: { at, up: false }, problem: "no answer", status: null };
  if (r.status !== 200) return { snapshot: { at, up: false }, problem: `HTTP ${r.status}`, status: r.status };
  if (r.truncated) {
    return { snapshot: null, problem: `the metrics text is over ${LOCAL.forwardMaxReadBytes} bytes; not read`, status: r.status };
  }
  const kept = filterMetrics(r.body, engine).text;
  if (Buffer.byteLength(kept, "utf8") > LOCAL.forwardMaxSnapshotBytes) {
    return { snapshot: null, problem: `the engine metrics are over ${LOCAL.forwardMaxSnapshotBytes} bytes, the most the API accepts; not sent`, status: r.status };
  }
  return { snapshot: { at, text: kept }, problem: null, status: 200 };
}

const sizeOf = (s: Snapshot) => Buffer.byteLength(JSON.stringify(s), "utf8");

/** Snapshots waiting to be posted, oldest first, capped in bytes (the oldest are dropped past the cap). */
export class SnapshotQueue {
  private items: { s: Snapshot; bytes: number }[] = [];
  private total = 0;
  dropped = 0;

  constructor(private readonly maxBytes: number = LOCAL.forwardMaxQueueBytes) {}

  get length(): number {
    return this.items.length;
  }

  push(s: Snapshot): void {
    const bytes = sizeOf(s);
    this.items.push({ s, bytes });
    this.total += bytes;
    while (this.total > this.maxBytes && this.items.length > 1) {
      this.total -= this.items.shift()!.bytes;
      this.dropped++;
    }
  }

  /** The next batch to post (not removed until `remove`): at most maxCount, under maxBytes (at least one). */
  peek(maxCount: number = LOCAL.forwardMaxSnapshotsPerPost, maxBytes: number = LOCAL.forwardMaxPostBytes): Snapshot[] {
    const out: Snapshot[] = [];
    let bytes = 0;
    for (const it of this.items) {
      if (out.length >= maxCount || (out.length && bytes + it.bytes > maxBytes)) break;
      out.push(it.s);
      bytes += it.bytes;
    }
    return out;
  }

  remove(n: number): void {
    for (const it of this.items.splice(0, n)) this.total -= it.bytes;
  }
}

/** The push URL path for a connection. */
export const pushPath = (connectionId: string) => `${LOCAL.pushPathPrefix}${encodeURIComponent(connectionId)}`;

/** What the server answers that means the setup is wrong (key, connection, delivery, plan): stop. */
const FATAL = new Set([401, 402, 403, 404, 409]);

export interface ForwarderOptions {
  engine: EngineId;
  url: string;
  connectionId: string;
  /** This machine's id for the deployment (./machine.ts), the id the proxy here sends; sent as the push's `machine`. */
  machine?: string;
  apiBase: string;
  token: string;
  poster: ComparisonPoster;
  http: LocalHttp;
  nowMs(): number;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
  /** Called once when the server's answer stops the forwarder. */
  onFatal?(): void;
  queue?: SnapshotQueue;
}

export interface ForwarderStats {
  reads: number;
  failedReads: number;
  notSent: number;
  posts: number;
  snapshotsSent: number;
  samplesWritten: number;
  rejectedBatches: number;
}

/** Reads on a timer (tick), posts in batches (flush). Flush runs beside the reads, never in their way. */
export class Forwarder {
  readonly queue: SnapshotQueue;
  readonly stats: ForwarderStats = { reads: 0, failedReads: 0, notSent: 0, posts: 0, snapshotsSent: 0, samplesWritten: 0, rejectedBatches: 0 };
  /** Set when the server says the setup is wrong; the forwarder stops. */
  fatal: string | null = null;
  private flushing: Promise<void> | null = null;
  private lastProblem: string | null = null;
  private reportedDrops = 0;

  constructor(private readonly o: ForwarderOptions) {
    this.queue = o.queue ?? new SnapshotQueue();
  }

  /** Read /metrics once and queue the snapshot. */
  async read(): Promise<ReadResult> {
    const r = await readSnapshot(this.o.http, this.o.url, this.o.nowMs, this.o.engine);
    this.stats.reads++;
    if (r.problem) {
      if (r.snapshot) this.stats.failedReads++;
      else this.stats.notSent++;
      if (r.problem !== this.lastProblem) this.o.log(`aispendbook local forward: ${this.o.url}: ${r.problem}${r.snapshot ? " (sent as a failed read)" : ""}.`);
    } else if (this.lastProblem) {
      this.o.log(`aispendbook local forward: ${this.o.url} answers again.`);
    }
    this.lastProblem = r.problem;
    if (r.snapshot) this.queue.push(r.snapshot);
    if (this.queue.dropped > this.reportedDrops) {
      this.o.log(`aispendbook local forward: ${this.queue.dropped - this.reportedDrops} old snapshot(s) dropped while the API could not be reached.`);
      this.reportedDrops = this.queue.dropped;
    }
    return r;
  }

  /** Read, then start a flush unless one is running. */
  async tick(): Promise<void> {
    if (this.fatal) return;
    await this.read();
    void this.flush();
  }

  /** Post queued snapshots in batches until the queue is empty, the API cannot be reached, or a fatal answer. */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.drain().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async drain(): Promise<void> {
    const target = { poster: this.o.poster, apiBase: this.o.apiBase, token: this.o.token, sleep: this.o.sleep };
    while (this.queue.length && !this.fatal) {
      const batch = this.queue.peek();
      const res = await postWithRetry(target, pushPath(this.o.connectionId), { snapshots: batch, ...(this.o.machine ? { machine: this.o.machine } : {}) });
      this.stats.posts++;
      if (!res.error) {
        this.queue.remove(batch.length);
        this.stats.snapshotsSent += batch.length;
        const w = (res.body as { capacity_samples?: unknown } | null)?.capacity_samples;
        if (typeof w === "number") this.stats.samplesWritten += w;
        continue;
      }
      if (FATAL.has(res.status)) {
        this.fatal = res.error;
        this.o.onFatal?.();
        return;
      }
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        // The server refused this batch itself (422: a time outside the accepted range, or text it cannot
        // read). Sending it again would be refused again and hold up every later snapshot.
        this.queue.remove(batch.length);
        this.stats.rejectedBatches++;
        this.o.log(`aispendbook local forward: ${batch.length} snapshot(s) refused and dropped: ${res.error}`);
        continue;
      }
      this.o.log(`aispendbook local forward: could not post (${res.error}); ${this.queue.length} snapshot(s) kept, retrying after the next read.`);
      return;
    }
  }
}

export function formatStats(s: ForwarderStats, queued: number): string {
  return [
    `Read /metrics ${s.reads} time(s): ${s.reads - s.failedReads - s.notSent} read, ${s.failedReads} failed (sent as failed reads)${s.notSent ? `, ${s.notSent} too large and not sent` : ""}.`,
    `Posted ${s.snapshotsSent} snapshot(s) in ${s.posts} request(s); the server wrote ${s.samplesWritten} minute sample(s).${s.rejectedBatches ? ` ${s.rejectedBatches} batch(es) refused by the server.` : ""}`,
    queued ? `${queued} snapshot(s) were not sent.` : "",
  ].filter(Boolean).join("\n");
}
