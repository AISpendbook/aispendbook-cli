/**
 * `aispendbook local sync`: sends what the proxy measured to a workspace deployment, as per-minute
 * capacity samples and a heartbeat, in the wire format of ./contract.ts. Uses the same credential as
 * `aispendbook sync`: the browser sign-in, or an ingestion key (--key or AISPENDBOOK_INGESTION_KEY).
 *
 * The server keeps one sample per deployment, minute and service class, and a resend replaces it, so a
 * sync can always be run again; each run resends LOCAL.syncOverlapMinutes before the last minute sent.
 * Minutes the proxy was running but nothing was requested are sent as idle samples (state from the
 * proxy's check of the server), so the server can tell an idle machine from a silent one.
 *
 * Every sample and heartbeat carries this machine's id (./machine.ts), so the machines of one deployment
 * add up on the server. A minute and class in which some requests came back without token counts (a
 * streamed OpenAI-compatible response without stream_options.include_usage) says how many with
 * requests_without_counts; its token counts are those of the other requests, so the server counts the rest of
 * the minute. Only when no request of it had counts does it also say not_reported: ["input_tokens",
 * "output_tokens"].
 *
 * --to-file writes the same samples, plus the heartbeats (the last one in each minute), to a file for a
 * site with no outbound connection, in the format below, for an admin to import in the workspace:
 *
 *   {"format": "aispendbook.capacity.v1", "created_at": "<ISO 8601 UTC>", "deployment_id": "<id>",
 *    "samples": [CapacitySample, ...], "heartbeats": [Heartbeat, ...], "sha256": "<hex>"}
 *
 * sha256 is the lowercase hex SHA-256 of the UTF-8 canonical JSON of the object without the sha256
 * field: keys sorted at every level, no spaces (separators "," and ":"), non-ASCII characters as they
 * are (Python: json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)).
 */
import { createHash } from "node:crypto";

import { DEFAULTS, LOCAL } from "../config.js";
import type { ComparisonPoster, PostResult } from "../sync.js";
import { classRows, heartbeatMinutes, mergeClassMinutes, type MergedClassMinute } from "./aggregate.js";
import { MINUTE_MS, type MinuteRow } from "./busy.js";
import { CAPACITY_SAMPLE_FIELDS, HEARTBEAT_FIELDS, OTHER_TENANT, safeModelName, SAMPLE_LIMITS as L, TENANT_SHARE_FIELDS, UNKNOWN_TOKENS, type CapacitySample, type Heartbeat, type SampleState, type TenantShare } from "./contract.js";
import { machineId } from "./machine.js";
import { retentionStart, type LocalHeartbeat, type LocalStore } from "./store.js";

const RANK: Record<SampleState, number> = { up: 0, degraded: 1, down: 2 };

/** "2026-12-18T14:05:00.000Z" -> "2026-12-18T14:05:00Z" */
const wireTime = (iso: string) => iso.replace(/\.\d{3}Z$/, "Z");

function only<T>(values: T[]): T | null {
  return values.length === 1 ? values[0]! : null;
}

function stateOf(c: MergedClassMinute | null, beat: { up: number; down: number } | undefined): SampleState {
  let s: SampleState = "up";
  if (c && c.requests > 0) {
    if (c.no_response === c.requests) s = "down";
    else if (c.failed_requests > 0) s = "degraded";
  }
  if (beat) {
    const b: SampleState = beat.down === 0 ? "up" : beat.up === 0 ? "down" : "degraded";
    if (RANK[b] > RANK[s]) s = b;
  }
  // The server answered requests in this minute, so it was not down for all of it.
  if (s === "down" && c && c.requests - c.failed_requests > 0) s = "degraded";
  return s;
}

/** Copies exactly the contract's fields, in the contract's order. */
function pick<T extends object>(v: T, fields: readonly string[]): T {
  const out: Record<string, unknown> = {};
  for (const f of fields) out[f] = (v as Record<string, unknown>)[f] ?? null;
  return out as T;
}

/** A whole number within the server's range. */
const cap = (v: number, max: number) => Math.min(max, Math.max(0, Math.round(v)));
const capOrNull = (v: number | null, max: number) => (v === null ? null : cap(v, max));

/**
 * What each tenant tag used in the class-minute, largest output first; untagged requests are not a tenant. Beyond
 * LOCAL.maxTenantsPerSample the rest are added into one entry named "other" (the server folds the same way).
 */
export function tenantShares(c: MergedClassMinute): TenantShare[] {
  const share = (tenant: string, t: { requests: number; input_tokens: number; output_tokens: number; busy_ms: number }): TenantShare => pick<TenantShare>({
    tenant: tenant.slice(0, L.labelChars), service_class: c.service_class, requests: cap(t.requests, L.count), input_tokens: cap(t.input_tokens, L.tokens),
    output_tokens: cap(t.output_tokens, L.tokens), busy_seconds: Math.round(t.busy_ms) / 1000,
  }, TENANT_SHARE_FIELDS);
  const all = Object.entries(c.tenants).filter(([k]) => k !== "").map(([k, t]) => share(k, t))
    .sort((a, z) => z.output_tokens - a.output_tokens || z.requests - a.requests || a.tenant.localeCompare(z.tenant));
  if (all.length <= LOCAL.maxTenantsPerSample) return all;
  const keep = all.filter((t) => t.tenant !== OTHER_TENANT).slice(0, LOCAL.maxTenantsPerSample - 1);
  const rest = all.filter((t) => !keep.includes(t));
  const other = share(OTHER_TENANT, {
    requests: rest.reduce((n, t) => n + t.requests, 0), input_tokens: rest.reduce((n, t) => n + t.input_tokens, 0),
    output_tokens: rest.reduce((n, t) => n + t.output_tokens, 0), busy_ms: rest.reduce((n, t) => n + t.busy_seconds * 1000, 0),
  });
  return [...keep, other];
}

export function toSample(deployment: string, c: MergedClassMinute, beat: { up: number; down: number } | undefined, machine: string | null = null): CapacitySample {
  const tenantKeys = Object.keys(c.tenants);
  return pick<CapacitySample>({
    deployment_id: deployment,
    minute: wireTime(c.minute),
    source: c.source,
    state: stateOf(c, beat),
    busy_seconds: Math.min(60, Math.round(c.busy_ms) / 1000),
    requests: cap(c.requests, L.count),
    failed_requests: cap(c.failed_requests, L.count),
    input_tokens: cap(c.input_tokens, L.tokens),
    output_tokens: cap(c.output_tokens, L.tokens),
    cached_input_tokens: cap(c.cached_input_tokens, L.tokens),
    max_concurrency: cap(c.max_concurrency, L.maxConcurrency),
    queue_depth_max: null,
    kv_cache_usage_max: null,
    ttft_p50_ms: capOrNull(c.ttft_p50_ms, L.latencyMs),
    ttft_p90_ms: capOrNull(c.ttft_p90_ms, L.latencyMs),
    tpot_p90_ms: capOrNull(c.tpot_p90_ms, L.latencyMs),
    model_load_seconds: Math.min(L.modelLoadSeconds, Math.round(c.model_load_ms) / 1000),
    model: only(c.models)?.slice(0, L.labelChars) ?? null,
    service_class: c.service_class,
    tenant: tenantKeys.length === 1 && tenantKeys[0] !== "" ? tenantKeys[0]!.slice(0, L.labelChars) : null,
    priority: only(c.priorities),
    not_reported: c.requests > 0 && c.without_counts >= c.requests ? [...UNKNOWN_TOKENS] : [],
    machine,
    tenants: tenantShares(c),
    requests_without_counts: Math.min(cap(c.without_counts, L.count), cap(c.requests, L.count)),
  }, CAPACITY_SAMPLE_FIELDS);
}

function idleSample(deployment: string, minute: string, source: CapacitySample["source"], beat: { up: number; down: number }, machine: string | null): CapacitySample {
  return pick<CapacitySample>({
    deployment_id: deployment, minute: wireTime(minute), source, state: stateOf(null, beat), busy_seconds: 0, requests: 0,
    failed_requests: 0, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, max_concurrency: 0, queue_depth_max: null,
    kv_cache_usage_max: null, ttft_p50_ms: null, ttft_p90_ms: null, tpot_p90_ms: null, model_load_seconds: 0, model: null,
    service_class: null, tenant: null, priority: null, not_reported: [], machine, tenants: [], requests_without_counts: 0,
  }, CAPACITY_SAMPLE_FIELDS);
}

export interface Selection {
  rows: MinuteRow[];
  beats: LocalHeartbeat[];
  targets: string[];
}

/**
 * Rows and heartbeats for one deployment: those the proxy tagged with it (--deployment), plus untagged
 * ones from the same server. "The same server" is --target when given, else the servers of the tagged
 * data, else the only server with untagged data. Untagged data from another server is never mixed in.
 */
export function selectForDeployment(rows: MinuteRow[], beats: LocalHeartbeat[], deployment: string, target?: string): Selection {
  const all = [...rows, ...beats];
  const tagged = new Set(all.filter((r) => r.deployment === deployment).map((r) => r.target));
  const untaggedTargets = [...new Set(all.filter((r) => !r.deployment).map((r) => r.target))].sort();
  let servers: Set<string>;
  if (target) servers = new Set([target]);
  else if (tagged.size) servers = tagged;
  else if (untaggedTargets.length <= 1) servers = new Set(untaggedTargets);
  else throw new Error(`Data from several servers has no deployment (${untaggedTargets.join(", ")}). Pass --target with the one that is ${deployment}.`);
  const keep = (r: { deployment: string | null; target: string }) => r.deployment === deployment || (!r.deployment && servers.has(r.target));
  const sr = rows.filter(keep);
  const sb = beats.filter(keep);
  return { rows: sr, beats: sb, targets: [...new Set([...sr, ...sb].map((r) => r.target))].sort() };
}

/**
 * Samples for every closed minute at or after `sinceMs`: one per minute and class with requests or busy
 * time, and one idle sample per other minute the proxy was running. Minutes not yet written to disk by
 * the proxy (the current one and LOCAL.flushIntervalMs after it) are left for the next sync.
 */
export function buildSamples(sel: Selection, deployment: string, sinceMs: number, nowMs: number, machine: string | null = null): CapacitySample[] {
  const cutoff = Math.floor((nowMs - 2 * LOCAL.flushIntervalMs) / MINUTE_MS) * MINUTE_MS;
  const inWindow = (iso: string) => {
    const t = Date.parse(iso);
    return t >= sinceMs && t < cutoff;
  };
  const merged = mergeClassMinutes(classRows(sel.rows)).filter((c) => inWindow(c.minute));
  const hb = heartbeatMinutes(sel.beats);
  const withRows = new Set(merged.map((c) => c.minute));
  const samples = merged.map((c) => toSample(deployment, c, hb.get(c.minute), machine));
  const sourceOf = (minute: string) => sel.beats.find((b) => b.at.startsWith(minute.slice(0, 16)))?.source ?? "local_agent";
  for (const [minute, beat] of hb) {
    if (withRows.has(minute) || !inWindow(minute)) continue;
    samples.push(idleSample(deployment, minute, sourceOf(minute), beat, machine));
  }
  return samples.sort((a, z) => a.minute.localeCompare(z.minute) || (a.service_class ?? "").localeCompare(z.service_class ?? ""));
}

function heartbeatOf(b: LocalHeartbeat, deployment: string, version: string, machine: string | null): Heartbeat {
  return pick<Heartbeat>({
    deployment_id: deployment, at: wireTime(new Date(b.at).toISOString()), agent_version: version.slice(0, 64),
    runtime: b.runtime?.slice(0, 64) ?? null,
    models_loaded: b.models_loaded.map(safeModelName).filter((m): m is string => m !== null).slice(0, 50),
    machine,
  }, HEARTBEAT_FIELDS);
}

/** The latest heartbeat of the selection, as sent. */
export function buildHeartbeat(sel: Selection, deployment: string, version: string, machine: string | null = null): Heartbeat | null {
  const last = [...sel.beats].sort((a, z) => a.at.localeCompare(z.at)).at(-1);
  return last ? heartbeatOf(last, deployment, version, machine) : null;
}

/** The last heartbeat of every minute at or after `sinceMs` (a file import rebuilds which minutes were alive). */
export function minuteHeartbeats(sel: Selection, deployment: string, version: string, machine: string | null, sinceMs: number): Heartbeat[] {
  const last = new Map<string, LocalHeartbeat>();
  for (const b of [...sel.beats].sort((a, z) => a.at.localeCompare(z.at))) {
    const t = Date.parse(b.at);
    if (Number.isNaN(t) || t < sinceMs) continue;
    last.set(new Date(Math.floor(t / MINUTE_MS) * MINUTE_MS).toISOString(), b);
  }
  return [...last.values()].map((b) => heartbeatOf(b, deployment, version, machine));
}

/** JSON with keys sorted at every level and no spaces: what the export digest is computed over. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

export const sha256Hex = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

export interface CapacityExport {
  format: typeof LOCAL.exportFormat;
  created_at: string;
  deployment_id: string;
  samples: CapacitySample[];
  heartbeats: Heartbeat[];
  sha256: string;
}

export function buildExport(deployment: string, samples: CapacitySample[], heartbeats: Heartbeat[], createdAtMs: number): CapacityExport {
  const body = { format: LOCAL.exportFormat, created_at: wireTime(new Date(createdAtMs).toISOString()), deployment_id: deployment, samples, heartbeats };
  return { ...body, sha256: sha256Hex(canonicalJson(body)) };
}

export interface PlannedRequest {
  method: "POST";
  url: string;
  body: unknown;
}

export interface LocalSyncOutcome {
  deployment: string;
  /** --to-file: the file written (nothing is sent). */
  toFile: string | null;
  /** Minutes older than the workspace accepts were left out (sync more often, or use --to-file). */
  olderLeftOut: boolean;
  /** The workspace's backdating window in days, when it named one (a refused batch says it). */
  acceptedDays: number | null;
  sha256: string | null;
  endpoint: string;
  heartbeatEndpoint: string;
  dryRun: boolean;
  targets: string[];
  samples: number;
  /** Samples actually posted (minutes older than the workspace accepts are left out); null when nothing was sent. */
  sent: number | null;
  firstMinute: string | null;
  lastMinute: string | null;
  requests: PlannedRequest[];
  written: number | null;
  heartbeat: Heartbeat | null;
  heartbeatSent: boolean;
  error: string | null;
}

export interface LocalSyncOptions {
  deployment: string;
  target?: string;
  sinceMs?: number;
  dryRun: boolean;
  apiBase: string;
  token: string | null;
  version: string;
  nowMs: number;
  store: LocalStore;
  poster: ComparisonPoster;
  sleep: (ms: number) => Promise<void>;
  /** --to-file: write the export here instead of sending (the writer creates it 0600 and refuses to overwrite). */
  toFile?: { path: string; write(path: string, text: string): Promise<void> };
  /** The workspace's backdating window in days, as whoami returns it (capacity_backdate_days); else the default. */
  acceptDays?: number | null;
}

/** How far back a sync sends: the workspace's window (whoami) less the clock margin, else the default window. */
export function syncMaxAgeMs(acceptDays: number | null | undefined): number {
  return acceptDays ? acceptDays * 86_400_000 - LOCAL.syncClockMarginMinutes * MINUTE_MS : LOCAL.syncMaxAgeMs;
}

const stateKey = (api: string, deployment: string) => `${api}|${deployment}`;

/** What a retried POST needs: the poster, where to send, the credential and how to wait. */
export type PostTarget = Pick<LocalSyncOptions, "poster" | "apiBase" | "token" | "sleep">;

/** One POST, given up after LOCAL.syncPostTimeoutMs (counted as a network error, so it is retried). */
async function postOnce(o: PostTarget, path: string, body: unknown): Promise<PostResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<PostResult>((resolve) => {
    timer = setTimeout(() => resolve({ status: 0, error: `no answer from ${o.apiBase} within ${LOCAL.syncPostTimeoutMs / 1000} s`, body: null }), LOCAL.syncPostTimeoutMs);
  });
  try {
    return await Promise.race([o.poster.post(body, { apiBase: o.apiBase, path, key: o.token! }), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** POST with retries on network errors, timeouts, 429 and 5xx, as `aispendbook sync` does. */
export async function postWithRetry(o: PostTarget, path: string, body: unknown): Promise<{ error: string | null; body: unknown; status: number }> {
  for (let attempt = 0; ; attempt++) {
    const r = await postOnce(o, path, body);
    if (!r.error) return { error: null, body: r.body, status: r.status };
    const retryable = r.status === 0 || r.status === 429 || r.status >= 500;
    if (!retryable || attempt >= DEFAULTS.maxRetries) return { error: r.error, body: r.body, status: r.status };
    await o.sleep(Math.min(1000 * 2 ** (attempt + 1), DEFAULTS.maxRetryWaitMs));
  }
}

export async function runLocalSync(o: LocalSyncOptions): Promise<LocalSyncOutcome> {
  const state = await o.store.loadSyncState();
  const key = o.toFile ? `${LOCAL.exportStatePrefix}${o.deployment}` : stateKey(o.apiBase, o.deployment);
  const last = state.lastMinute[key];
  const floor = retentionStart(o.nowMs);
  const wanted = Math.max(floor, o.sinceMs ?? (last && !Number.isNaN(Date.parse(last)) ? Date.parse(last) - LOCAL.syncOverlapMinutes * MINUTE_MS : floor));
  // Sending: never older than the workspace accepts, or the whole request is refused and the sync is stuck.
  const acceptedFrom = o.toFile ? floor : Math.ceil((o.nowMs - syncMaxAgeMs(o.acceptDays)) / MINUTE_MS) * MINUTE_MS;
  const sinceMs = Math.max(wanted, acceptedFrom);
  const sel = selectForDeployment(await o.store.readRows(sinceMs), await o.store.readHeartbeats(sinceMs), o.deployment, o.target);
  const machine = machineId(await o.store.installId(), o.deployment);
  const samples = buildSamples(sel, o.deployment, sinceMs, o.nowMs, machine);
  const heartbeat = buildHeartbeat(sel, o.deployment, o.version, machine);
  const endpoint = `${o.apiBase}${LOCAL.capacityPath}`;
  const heartbeatEndpoint = `${o.apiBase}${LOCAL.heartbeatPath}`;
  const requests: PlannedRequest[] = [];
  for (let i = 0; i < samples.length; i += LOCAL.maxSamplesPerRequest) {
    requests.push({ method: "POST", url: endpoint, body: { samples: samples.slice(i, i + LOCAL.maxSamplesPerRequest) } });
  }
  if (heartbeat) requests.push({ method: "POST", url: heartbeatEndpoint, body: heartbeat });
  const outcome: LocalSyncOutcome = {
    deployment: o.deployment, toFile: null, olderLeftOut: false, acceptedDays: o.acceptDays ?? null, sha256: null, endpoint, heartbeatEndpoint, dryRun: o.dryRun, targets: sel.targets, samples: samples.length, sent: null,
    firstMinute: samples[0]?.minute ?? null, lastMinute: samples.at(-1)?.minute ?? null, requests, written: null, heartbeat,
    heartbeatSent: false, error: null,
  };
  if (!o.toFile && wanted < acceptedFrom) {
    const older = selectForDeployment(await o.store.readRows(wanted), await o.store.readHeartbeats(wanted), o.deployment, o.target);
    outcome.olderLeftOut = older.rows.some((r) => Date.parse(r.minute) < acceptedFrom) || older.beats.some((b) => Date.parse(b.at) < acceptedFrom);
  }
  if (o.toFile) {
    const exp = buildExport(o.deployment, samples, minuteHeartbeats(sel, o.deployment, o.version, machine, sinceMs), o.nowMs);
    outcome.toFile = o.toFile.path;
    outcome.sha256 = exp.sha256;
    outcome.requests = [];
    if (o.dryRun) return outcome;
    await o.toFile.write(o.toFile.path, `${JSON.stringify(exp)}\n`);
    if (outcome.lastMinute) {
      state.lastMinute[key] = outcome.lastMinute;
      await o.store.saveSyncState(state);
    }
    return outcome;
  }
  if (o.dryRun) return outcome;
  if (!o.token) throw new Error("no credential");
  let written = 0;
  outcome.sent = 0;
  for (const r of requests.filter((x) => x.url === endpoint)) {
    let posted = (r.body as { samples: CapacitySample[] }).samples.length;
    let res = await postWithRetry(o, LOCAL.capacityPath, r.body);
    const window = res.error && res.status === 422 ? acceptedWindow(res.body) : null;
    if (window) {
      // The workspace keeps a shorter window than this CLI's default (or this clock is behind): send only what it
      // accepts, from its oldest accepted minute plus a margin for the clock, and say what was left out.
      const from = window.oldestMs + LOCAL.syncClockMarginMinutes * MINUTE_MS;
      const all = (r.body as { samples: CapacitySample[] }).samples;
      const kept = all.filter((x) => Date.parse(x.minute) >= from);
      outcome.olderLeftOut = outcome.olderLeftOut || kept.length < all.length;
      outcome.acceptedDays = window.days;
      posted = kept.length;
      res = kept.length ? await postWithRetry(o, LOCAL.capacityPath, { samples: kept }) : { error: null, body: { written: 0 }, status: 200 };
    }
    if (res.error) {
      outcome.error = res.error;
      outcome.written = written;
      return outcome;
    }
    const w = (res.body as { written?: unknown } | null)?.written;
    written += typeof w === "number" ? w : 0;
    outcome.sent += posted;
  }
  outcome.written = written;
  if (heartbeat) {
    const res = await postWithRetry(o, LOCAL.heartbeatPath, heartbeat);
    if (res.error) {
      outcome.error = `heartbeat: ${res.error}`;
      return outcome;
    }
    outcome.heartbeatSent = true;
  }
  if (outcome.lastMinute) {
    state.lastMinute[key] = outcome.lastMinute;
    await o.store.saveSyncState(state);
  }
  return outcome;
}

/** The oldest minute and window a 422 "older than N days" answer names (details.oldest_accepted, max_age_days). */
export function acceptedWindow(body: unknown): { oldestMs: number; days: number | null } | null {
  const details = (body as { error?: { details?: { oldest_accepted?: unknown; max_age_days?: unknown } } } | null)?.error?.details;
  const oldest = typeof details?.oldest_accepted === "string" ? Date.parse(details.oldest_accepted) : Number.NaN;
  if (Number.isNaN(oldest)) return null;
  return { oldestMs: oldest, days: typeof details?.max_age_days === "number" ? details.max_age_days : null };
}

export function formatLocalSync(o: LocalSyncOutcome): string {
  const out: string[] = [];
  const range = o.firstMinute ? ` (minutes ${o.firstMinute} to ${o.lastMinute})` : "";
  if (o.toFile) {
    out.push(`${o.dryRun ? "Would write" : "Wrote"} ${o.samples} capacity sample(s) for deployment ${o.deployment}${range} to ${o.toFile}${o.dryRun ? "" : " (readable by you only)"}. Nothing was sent.`);
    out.push(`SHA-256 of the canonical content: ${o.sha256}. An admin imports the file in the workspace, which checks this digest.`);
    return out.join("\n");
  }
  if (o.dryRun) {
    out.push(`Would send ${o.samples} capacity sample(s) for deployment ${o.deployment}${range} in ${o.requests.filter((r) => r.url === o.endpoint).length} request(s)${o.heartbeat ? ", then a heartbeat" : ""}. Exact payloads:`);
    for (const r of o.requests) out.push("", `${r.method} ${r.url}`, JSON.stringify(r.body, null, 2));
    out.push("", "Nothing was sent (--dry-run).");
    return out.join("\n");
  }
  out.push(`Sent ${o.sent ?? 0} capacity sample(s) for deployment ${o.deployment}${range} to ${o.endpoint}${o.sent !== null && o.sent < o.samples ? ` (of ${o.samples} built)` : ""}.`);
  if (o.olderLeftOut) out.push(`Minutes older than the workspace accepts (${o.acceptedDays ?? LOCAL.defaultBackdateDays} days) were not sent: sync more often, or export them with --to-file for an admin import.`);
  if (o.written !== null) out.push(`Written: ${o.written}.`);
  if (o.heartbeat) out.push(o.heartbeatSent ? `Heartbeat sent (last seen ${o.heartbeat.at}${o.heartbeat.runtime ? `, ${o.heartbeat.runtime}` : ""}, ${o.heartbeat.models_loaded.length} model(s) loaded).` : "Heartbeat not sent.");
  else out.push("No heartbeat recorded yet: run the proxy (aispendbook local proxy) on this machine.");
  if (o.error) out.push(`Upload stopped: ${o.error}`);
  if (!o.samples && !o.error) out.push("No new minutes to send.");
  out.push("Only counts and timings are sent; the full field list: aispendbook local fields");
  return out.join("\n");
}
