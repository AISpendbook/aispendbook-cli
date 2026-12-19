/**
 * Folding stored rows together. A minute can have several rows for the same class: the proxy was
 * restarted inside the minute, or two proxies sit in front of the same server. They are added up, with
 * busy time capped at the length of the minute (two proxies cannot see each other's overlap); the
 * largest concurrency and the largest percentiles are kept, since percentiles cannot be added.
 */
import { MINUTE_MS, type ClassMinute, type MachineMinute, type MinuteRow, type TenantStats } from "./busy.js";
import type { LocalHeartbeat } from "./store.js";

export type MergedClassMinute = Omit<ClassMinute, "kind" | "target" | "deployment">;

const maxOrNull = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.max(a, b));

export function classRows(rows: MinuteRow[]): ClassMinute[] {
  return rows.filter((r): r is ClassMinute => r.kind === "class");
}

export function machineRows(rows: MinuteRow[]): MachineMinute[] {
  return rows.filter((r): r is MachineMinute => r.kind === "machine");
}

/** One row per minute and service class. */
export function mergeClassMinutes(rows: ClassMinute[]): MergedClassMinute[] {
  const out = new Map<string, MergedClassMinute>();
  for (const r of rows) {
    const key = `${r.minute}\u0000${r.service_class ?? ""}\u0000${r.service_class === null ? "n" : "c"}`;
    const m = out.get(key);
    if (!m) {
      const { kind: _k, target: _t, deployment: _d, ...rest } = r;
      out.set(key, { ...rest, models: [...r.models], priorities: [...r.priorities], tenants: structuredClone(r.tenants) });
      continue;
    }
    m.source = m.source === "ollama_proxy" || r.source === "ollama_proxy" ? "ollama_proxy" : "local_agent";
    m.requests += r.requests;
    m.failed_requests += r.failed_requests;
    m.no_response += r.no_response;
    m.client_errors += r.client_errors;
    m.without_counts += r.without_counts;
    m.input_tokens += r.input_tokens;
    m.output_tokens += r.output_tokens;
    m.cached_input_tokens += r.cached_input_tokens;
    m.busy_ms = Math.min(MINUTE_MS, m.busy_ms + r.busy_ms);
    m.max_concurrency = Math.max(m.max_concurrency, r.max_concurrency);
    m.model_load_ms += r.model_load_ms;
    m.prefill_ms = (m.prefill_ms ?? 0) + (r.prefill_ms ?? 0);
    m.prefill_tokens = (m.prefill_tokens ?? 0) + (r.prefill_tokens ?? 0);
    m.ttft_p50_ms = maxOrNull(m.ttft_p50_ms, r.ttft_p50_ms);
    m.ttft_p90_ms = maxOrNull(m.ttft_p90_ms, r.ttft_p90_ms);
    m.tpot_p90_ms = maxOrNull(m.tpot_p90_ms, r.tpot_p90_ms);
    m.models = [...new Set([...m.models, ...r.models])].sort();
    m.priorities = [...new Set([...m.priorities, ...r.priorities])].sort((a, z) => a - z);
    for (const [k, t] of Object.entries(r.tenants)) m.tenants[k] = addTenant(m.tenants[k], t);
  }
  return [...out.values()].sort((a, z) => a.minute.localeCompare(z.minute) || (a.service_class ?? "").localeCompare(z.service_class ?? ""));
}

export function addTenant(a: TenantStats | undefined, b: TenantStats): TenantStats {
  if (!a) return { ...b };
  return {
    requests: a.requests + b.requests, failed_requests: a.failed_requests + b.failed_requests,
    input_tokens: a.input_tokens + b.input_tokens, output_tokens: a.output_tokens + b.output_tokens, busy_ms: a.busy_ms + b.busy_ms,
  };
}

/** Machine busy time and peak concurrency per minute. */
export function mergeMachineMinutes(rows: MachineMinute[]): Map<string, { busy_ms: number; max_concurrency: number }> {
  const out = new Map<string, { busy_ms: number; max_concurrency: number }>();
  for (const r of rows) {
    const m = out.get(r.minute);
    if (!m) out.set(r.minute, { busy_ms: Math.min(MINUTE_MS, r.busy_ms), max_concurrency: r.max_concurrency });
    else {
      m.busy_ms = Math.min(MINUTE_MS, m.busy_ms + r.busy_ms);
      m.max_concurrency = Math.max(m.max_concurrency, r.max_concurrency);
    }
  }
  return out;
}

/** Start of the UTC minute of an ISO time, as an ISO string. */
export function minuteKey(iso: string): string {
  return new Date(Math.floor(Date.parse(iso) / MINUTE_MS) * MINUTE_MS).toISOString();
}

/** Per minute: whether any heartbeat saw the server answer, and whether any saw it not answer. */
export function heartbeatMinutes(beats: LocalHeartbeat[]): Map<string, { up: number; down: number }> {
  const out = new Map<string, { up: number; down: number }>();
  for (const b of beats) {
    if (Number.isNaN(Date.parse(b.at))) continue;
    const k = minuteKey(b.at);
    const e = out.get(k) ?? { up: 0, down: 0 };
    if (b.upstream_up) e.up++;
    else e.down++;
    out.set(k, e);
  }
  return out;
}
