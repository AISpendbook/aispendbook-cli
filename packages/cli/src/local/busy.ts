/**
 * Busy time, concurrency and counts per UTC minute, from request start and end events.
 *
 * Busy time is wall time with at least one request in flight: the union of request intervals, so two
 * parallel requests over the same 10 seconds make 10 busy seconds, not 20. Each busy instant is shared
 * equally among the requests in flight at that instant and credited to each one's service class and
 * tenant, so the classes of a minute add up exactly to the machine's busy time.
 *
 * Counts (requests, tokens, failures, load time) go to the minute in which the request finished, since
 * that is when the server reports them. A request that spans minutes adds busy time to each of them.
 * Time never runs backwards: an earlier timestamp than the last one seen is treated as the last one.
 */
import type { ResponseCounts } from "./usage.js";

export const MINUTE_MS = 60_000;

export interface RequestTags {
  serviceClass: string | null;
  tenant: string | null;
  priority: number | null;
}

export type RequestOutcome =
  | "ok" // a response finished (any status below 500)
  | "server_error" // HTTP 5xx
  | "no_response" // the server could not be reached or closed before answering
  | "cut_off" // the response stopped part-way
  | "client_closed"; // the client went away first; not a failure of the server

export interface RequestResult {
  outcome: RequestOutcome;
  status: number | null;
  counts: ResponseCounts | null;
  /** Time to the first response byte of a streamed response, measured at the proxy. */
  ttftMs: number | null;
}

export interface TenantStats {
  requests: number;
  failed_requests: number;
  input_tokens: number;
  output_tokens: number;
  busy_ms: number;
}

/** One minute of one service class, as stored on this machine. */
export interface ClassMinute {
  kind: "class";
  minute: string; // ISO, start of the UTC minute
  target: string;
  deployment: string | null;
  source: "local_agent" | "ollama_proxy";
  service_class: string | null;
  requests: number;
  failed_requests: number;
  no_response: number;
  client_errors: number; // HTTP 4xx: counted as requests, not as failures
  without_counts: number; // successful requests whose response carried no token counts
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  busy_ms: number;
  max_concurrency: number;
  model_load_ms: number;
  /** Ollama prompt_eval_duration summed (prompt processing time), and the prompt tokens it covered. Absent in rows
   * written before it was recorded. */
  prefill_ms?: number;
  prefill_tokens?: number;
  ttft_p50_ms: number | null;
  ttft_p90_ms: number | null;
  tpot_p90_ms: number | null;
  models: string[];
  priorities: number[];
  tenants: Record<string, TenantStats>;
}

/** One minute of the whole server behind one proxy: busy union and most requests in flight. */
export interface MachineMinute {
  kind: "machine";
  minute: string;
  target: string;
  deployment: string | null;
  busy_ms: number;
  max_concurrency: number;
}

export type MinuteRow = ClassMinute | MachineMinute;

interface InFlight {
  classKey: string;
  tags: RequestTags;
}

interface ClassBucket {
  serviceClass: string | null;
  requests: number;
  failed: number;
  noResponse: number;
  clientErrors: number;
  withoutCounts: number;
  input: number;
  output: number;
  cached: number;
  busyMs: number;
  max: number;
  loadMs: number;
  prefillMs: number;
  prefillTokens: number;
  ttfts: number[];
  tpots: number[];
  models: Set<string>;
  priorities: Set<number>;
  tenants: Map<string, TenantStats>;
}

interface MinuteBucket {
  busyMs: number;
  max: number;
  classes: Map<string, ClassBucket>;
}

const NO_CLASS = "\u0000";
const NO_TENANT = "";

export function minuteOf(t: number): number {
  return Math.floor(t / MINUTE_MS) * MINUTE_MS;
}

/** Nearest-rank percentile; null for an empty list. */
export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]!;
}

/** What the proxy reports to: request starts, first bytes and ends. Implementations must not throw. */
export interface RequestObserver {
  start(id: number, tags: RequestTags, t: number): void;
  end(id: number, result: RequestResult, t: number): void;
}

export class MinuteRecorder implements RequestObserver {
  private readonly inflight = new Map<number, InFlight>();
  private readonly buckets = new Map<number, MinuteBucket>();
  private lastT: number | null = null;

  constructor(private readonly meta: { target: string; deployment: string | null; source: "local_agent" | "ollama_proxy" }) {}

  get inFlight(): number {
    return this.inflight.size;
  }

  start(id: number, tags: RequestTags, t: number): void {
    t = this.advance(t);
    const classKey = tags.serviceClass ?? NO_CLASS;
    this.inflight.set(id, { classKey, tags });
    const b = this.bucket(minuteOf(t));
    b.max = Math.max(b.max, this.inflight.size);
    const c = this.classBucket(b, classKey, tags.serviceClass);
    c.max = Math.max(c.max, this.countClass(classKey));
  }

  end(id: number, r: RequestResult, t: number): void {
    t = this.advance(t);
    const f = this.inflight.get(id);
    if (!f) return;
    this.inflight.delete(id);
    const c = this.classBucket(this.bucket(minuteOf(t)), f.classKey, f.tags.serviceClass);
    const failed = r.outcome === "server_error" || r.outcome === "no_response" || r.outcome === "cut_off";
    c.requests++;
    if (failed) c.failed++;
    if (r.outcome === "no_response") c.noResponse++;
    if (r.status !== null && r.status >= 400 && r.status < 500) c.clientErrors++;
    const k = r.counts;
    if (k && (k.inputTokens !== null || k.outputTokens !== null)) {
      c.input += k.inputTokens ?? 0;
      c.output += k.outputTokens ?? 0;
      c.cached += k.cachedInputTokens ?? 0;
      if (k.loadMs !== null) c.loadMs += k.loadMs;
      if (typeof k.prefillMs === "number") {
        c.prefillMs += k.prefillMs;
        c.prefillTokens += k.inputTokens ?? 0;
      }
      if (k.tpotMs !== null) c.tpots.push(k.tpotMs);
      if (k.model) c.models.add(k.model);
    } else if (r.outcome === "ok" && (r.status === null || r.status < 400)) {
      c.withoutCounts++;
    }
    if (r.ttftMs !== null) c.ttfts.push(r.ttftMs);
    if (f.tags.priority !== null) c.priorities.add(f.tags.priority);
    const ts = this.tenant(c, f.tags.tenant);
    ts.requests++;
    if (failed) ts.failed_requests++;
    ts.input_tokens += k?.inputTokens ?? 0;
    ts.output_tokens += k?.outputTokens ?? 0;
  }

  /** Moves time forward to `t`, adding busy time to every minute passed. Returns the time used. */
  advance(t: number): number {
    if (this.lastT === null) {
      this.lastT = t;
      return t;
    }
    if (t <= this.lastT) return this.lastT;
    while (this.lastT < t) {
      const boundary = minuteOf(this.lastT) + MINUTE_MS;
      const segEnd = Math.min(t, boundary);
      const dur = segEnd - this.lastT;
      const n = this.inflight.size;
      if (n > 0) {
        const b = this.bucket(minuteOf(this.lastT));
        b.busyMs += dur;
        for (const f of this.inflight.values()) {
          const c = this.classBucket(b, f.classKey, f.tags.serviceClass);
          c.busyMs += dur / n;
          this.tenant(c, f.tags.tenant).busy_ms += dur / n;
        }
      }
      this.lastT = segEnd;
      if (segEnd === boundary && n > 0) {
        // Requests still running are in flight at the start of the next minute.
        const next = this.bucket(boundary);
        next.max = Math.max(next.max, n);
        const perClass = new Map<string, { n: number; cls: string | null }>();
        for (const f of this.inflight.values()) {
          const e = perClass.get(f.classKey) ?? { n: 0, cls: f.tags.serviceClass };
          e.n++;
          perClass.set(f.classKey, e);
        }
        for (const [key, e] of perClass) {
          const c = this.classBucket(next, key, e.cls);
          c.max = Math.max(c.max, e.n);
        }
      }
    }
    return t;
  }

  /** Rows for every minute that has ended by `now` (all minutes when `all`), removed from memory. */
  drain(now: number, all = false): MinuteRow[] {
    this.advance(now);
    const rows: MinuteRow[] = [];
    for (const [m, b] of [...this.buckets.entries()].sort((a, z) => a[0] - z[0])) {
      if (!all && m + MINUTE_MS > now) continue;
      this.buckets.delete(m);
      rows.push(...this.rowsOf(m, b));
    }
    return rows;
  }

  private rowsOf(m: number, b: MinuteBucket): MinuteRow[] {
    const minute = new Date(m).toISOString();
    const base = { minute, target: this.meta.target, deployment: this.meta.deployment };
    const rows: MinuteRow[] = [{ kind: "machine", ...base, busy_ms: round(b.busyMs), max_concurrency: b.max }];
    for (const c of b.classes.values()) {
      const tenants: Record<string, TenantStats> = {};
      for (const [k, v] of c.tenants) tenants[k] = { ...v, busy_ms: round(v.busy_ms) };
      rows.push({
        kind: "class", ...base, source: this.meta.source, service_class: c.serviceClass,
        requests: c.requests, failed_requests: c.failed, no_response: c.noResponse, client_errors: c.clientErrors,
        without_counts: c.withoutCounts, input_tokens: c.input, output_tokens: c.output, cached_input_tokens: c.cached,
        busy_ms: round(c.busyMs), max_concurrency: c.max, model_load_ms: round(c.loadMs),
        prefill_ms: round(c.prefillMs), prefill_tokens: c.prefillTokens,
        ttft_p50_ms: roundOrNull(percentile(c.ttfts, 50)), ttft_p90_ms: roundOrNull(percentile(c.ttfts, 90)),
        tpot_p90_ms: roundOrNull(percentile(c.tpots, 90)),
        models: [...c.models].sort(), priorities: [...c.priorities].sort((a, z) => a - z), tenants,
      });
    }
    return rows;
  }

  private countClass(key: string): number {
    let n = 0;
    for (const f of this.inflight.values()) if (f.classKey === key) n++;
    return n;
  }

  private bucket(m: number): MinuteBucket {
    let b = this.buckets.get(m);
    if (!b) this.buckets.set(m, (b = { busyMs: 0, max: 0, classes: new Map() }));
    return b;
  }

  private classBucket(b: MinuteBucket, key: string, serviceClass: string | null): ClassBucket {
    let c = b.classes.get(key);
    if (!c) {
      c = {
        serviceClass, requests: 0, failed: 0, noResponse: 0, clientErrors: 0, withoutCounts: 0, input: 0, output: 0, cached: 0,
        busyMs: 0, max: 0, loadMs: 0, prefillMs: 0, prefillTokens: 0, ttfts: [], tpots: [], models: new Set(), priorities: new Set(), tenants: new Map(),
      };
      b.classes.set(key, c);
    }
    return c;
  }

  private tenant(c: ClassBucket, tenant: string | null): TenantStats {
    const key = tenant ?? NO_TENANT;
    let s = c.tenants.get(key);
    if (!s) c.tenants.set(key, (s = { requests: 0, failed_requests: 0, input_tokens: 0, output_tokens: 0, busy_ms: 0 }));
    return s;
  }
}

function round(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function roundOrNull(v: number | null): number | null {
  return v === null ? null : Math.round(v);
}
