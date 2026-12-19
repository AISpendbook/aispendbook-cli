/**
 * `aispendbook local report`: what the proxy measured, read from this machine's local files only.
 * No account, no network.
 *
 * Busy share is busy time (wall time with at least one request in flight) divided by the time the proxy
 * was running: the minutes in which it wrote a heartbeat or a row. Time the proxy was not running is
 * unknown, not idle, so it is left out of the share and the report says how much was observed.
 *
 * With --slots N (the runtime's parallel slots: OLLAMA_NUM_PARALLEL, llama-server --parallel), each period, including
 * each busiest hour, says `slots` (N) and `minutes_at_slots`: its minutes in which the most requests in flight
 * through the proxy reached N. The capacity calculator reads them with the planner's rule (an hour is full only
 * when the slots were reached in a sustained share of its minutes, never one instant). Without --slots both are
 * null.
 */
import { LOCAL } from "../config.js";
import { classRows, heartbeatMinutes, machineRows, mergeClassMinutes, mergeMachineMinutes, addTenant } from "./aggregate.js";
import { MINUTE_MS, type MinuteRow, type TenantStats } from "./busy.js";
import type { LocalHeartbeat } from "./store.js";

const HOUR_MS = 60 * MINUTE_MS;

export interface PeriodRow {
  period: string; // ISO start of the minute or hour (UTC)
  minutes_observed: number;
  busy_seconds: number;
  /** busy_seconds over the observed minutes; null when none were observed. */
  busy_share: number | null;
  requests: number;
  failed_requests: number;
  input_tokens: number;
  output_tokens: number;
  max_concurrency: number;
  /** Minutes with the most requests in flight at `slots` or more; null without --slots. */
  minutes_at_slots: number | null;
  /** The parallel slots minutes_at_slots counts against (--slots); null when not given. */
  slots: number | null;
}

export interface ClassSummary {
  service_class: string | null;
  requests: number;
  failed_requests: number;
  input_tokens: number;
  output_tokens: number;
  busy_seconds: number;
  tenants: ({ tenant: string | null } & Omit<TenantStats, "busy_ms"> & { busy_seconds: number })[];
}

export interface ServerSummary {
  target: string;
  deployments: string[];
  runtime: string | null;
  minutes_in_window: number;
  minutes_observed: number;
  minutes_server_answering: number | null;
  minutes_server_not_answering: number;
  requests: number;
  failed_requests: number;
  client_errors: number;
  without_counts: number;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  busy_seconds: number;
  busy_share: number | null;
  max_concurrency: number;
  /** --slots, or null: what each period's minutes_at_slots counts against. */
  slots: number | null;
  model_load_seconds: number;
  /** Ollama prompt processing (prompt_eval_duration) and the prompt tokens it covered; 0 when not reported. */
  prefill_seconds: number;
  prefill_tokens: number;
  ttft_p90_ms_max: number | null;
  busiest_hours: PeriodRow[];
  periods: PeriodRow[];
  classes: ClassSummary[];
}

export interface LocalReport {
  since: string;
  until: string;
  by: "hour" | "minute";
  servers: ServerSummary[];
  basis: string;
}

export const LOCAL_BASIS =
  "Measured on this machine by the aispendbook proxy: busy time is wall time with at least one request in flight " +
  "(parallel requests are not double-counted), and token counts are what the server reported in its responses. " +
  "Busy share is of the minutes the proxy was running; minutes it was not running are unknown, not idle. " +
  "This is what was served, not what the machine can serve.";

function emptyPeriod(period: string, slots: number | null): PeriodRow {
  return { period, minutes_observed: 0, busy_seconds: 0, busy_share: null, requests: 0, failed_requests: 0, input_tokens: 0, output_tokens: 0, max_concurrency: 0, minutes_at_slots: slots === null ? null : 0, slots };
}

const share = (busyMs: number, minutes: number) => (minutes ? busyMs / (minutes * MINUTE_MS) : null);
const secs = (ms: number) => Math.round(ms) / 1000;

export interface LocalReportOptions {
  sinceMs: number;
  nowMs: number;
  by: "hour" | "minute";
  target?: string;
  /** The runtime's parallel slots (--slots): each period counts its minutes with requests in flight at them. */
  slots?: number | null;
}

export function buildLocalReport(allRows: MinuteRow[], allBeats: LocalHeartbeat[], o: LocalReportOptions): LocalReport {
  const inWindow = (iso: string) => {
    const t = Date.parse(iso);
    return t >= Math.floor(o.sinceMs / MINUTE_MS) * MINUTE_MS && t < o.nowMs;
  };
  const rows = allRows.filter((r) => inWindow(r.minute));
  const beats = allBeats.filter((b) => inWindow(b.at));
  const targets = [...new Set([...rows.map((r) => r.target), ...beats.map((b) => b.target)])].filter((t) => !o.target || t === o.target).sort();
  const servers = targets.map((target) => summarize(target, rows.filter((r) => r.target === target), beats.filter((b) => b.target === target), o));
  return { since: new Date(o.sinceMs).toISOString(), until: new Date(o.nowMs).toISOString(), by: o.by, servers, basis: LOCAL_BASIS };
}

function summarize(target: string, rows: MinuteRow[], beats: LocalHeartbeat[], o: LocalReportOptions): ServerSummary {
  const slots = o.slots ?? null;
  const machine = mergeMachineMinutes(machineRows(rows));
  const classes = mergeClassMinutes(classRows(rows));
  const hb = heartbeatMinutes(beats);
  const observed = new Set<string>([...hb.keys(), ...machine.keys(), ...classes.map((c) => c.minute)]);
  const notAnswering = [...hb.values()].filter((e) => e.down > 0 && e.up === 0).length;
  const lastBeat = [...beats].sort((a, z) => a.at.localeCompare(z.at)).at(-1);

  const step = o.by === "hour" ? HOUR_MS : MINUTE_MS;
  const periods = new Map<string, PeriodRow>();
  const period = (minuteIso: string) => {
    const k = new Date(Math.floor(Date.parse(minuteIso) / step) * step).toISOString();
    let p = periods.get(k);
    if (!p) periods.set(k, (p = emptyPeriod(k, slots)));
    return p;
  };
  const hours = new Map<string, PeriodRow>();
  const hour = (minuteIso: string) => {
    const k = new Date(Math.floor(Date.parse(minuteIso) / HOUR_MS) * HOUR_MS).toISOString();
    let p = hours.get(k);
    if (!p) hours.set(k, (p = emptyPeriod(k, slots)));
    return p;
  };
  for (const m of observed) {
    period(m).minutes_observed++;
    hour(m).minutes_observed++;
  }
  let busyMs = 0;
  let maxConc = 0;
  for (const [m, v] of machine) {
    busyMs += v.busy_ms;
    maxConc = Math.max(maxConc, v.max_concurrency);
    for (const p of [period(m), hour(m)]) {
      p.busy_seconds += v.busy_ms / 1000;
      p.max_concurrency = Math.max(p.max_concurrency, v.max_concurrency);
      if (slots !== null && v.max_concurrency >= slots) p.minutes_at_slots = (p.minutes_at_slots ?? 0) + 1;
    }
  }
  const s: ServerSummary = {
    target, deployments: [...new Set(rows.map((r) => r.deployment).filter((d): d is string => !!d))].sort(),
    runtime: lastBeat?.runtime ?? null,
    minutes_in_window: Math.ceil((o.nowMs - o.sinceMs) / MINUTE_MS), minutes_observed: observed.size,
    minutes_server_answering: hb.size ? [...hb.values()].filter((e) => e.up > 0).length : null, minutes_server_not_answering: notAnswering,
    requests: 0, failed_requests: 0, client_errors: 0, without_counts: 0, input_tokens: 0, output_tokens: 0, cached_input_tokens: 0,
    busy_seconds: secs(busyMs), busy_share: share(busyMs, observed.size), max_concurrency: maxConc, slots, model_load_seconds: 0, prefill_seconds: 0, prefill_tokens: 0, ttft_p90_ms_max: null,
    busiest_hours: [], periods: [], classes: [],
  };
  const byClass = new Map<string, ClassSummary & { tenantMap: Map<string, TenantStats> }>();
  for (const c of classes) {
    s.requests += c.requests;
    s.failed_requests += c.failed_requests;
    s.client_errors += c.client_errors;
    s.without_counts += c.without_counts;
    s.input_tokens += c.input_tokens;
    s.output_tokens += c.output_tokens;
    s.cached_input_tokens += c.cached_input_tokens;
    s.model_load_seconds += c.model_load_ms / 1000;
    s.prefill_seconds += (c.prefill_ms ?? 0) / 1000;
    s.prefill_tokens += c.prefill_tokens ?? 0;
    if (c.ttft_p90_ms !== null) s.ttft_p90_ms_max = Math.max(s.ttft_p90_ms_max ?? 0, c.ttft_p90_ms);
    for (const p of [period(c.minute), hour(c.minute)]) {
      p.requests += c.requests;
      p.failed_requests += c.failed_requests;
      p.input_tokens += c.input_tokens;
      p.output_tokens += c.output_tokens;
    }
    const key = c.service_class ?? "\u0000";
    let k = byClass.get(key);
    if (!k) byClass.set(key, (k = { service_class: c.service_class, requests: 0, failed_requests: 0, input_tokens: 0, output_tokens: 0, busy_seconds: 0, tenants: [], tenantMap: new Map() }));
    k.requests += c.requests;
    k.failed_requests += c.failed_requests;
    k.input_tokens += c.input_tokens;
    k.output_tokens += c.output_tokens;
    k.busy_seconds += c.busy_ms / 1000;
    for (const [t, v] of Object.entries(c.tenants)) k.tenantMap.set(t, addTenant(k.tenantMap.get(t), v));
  }
  s.model_load_seconds = Math.round(s.model_load_seconds * 1000) / 1000;
  s.prefill_seconds = Math.round(s.prefill_seconds * 1000) / 1000;
  const finish = (p: PeriodRow) => {
    p.busy_seconds = Math.round(p.busy_seconds * 1000) / 1000;
    p.busy_share = share(p.busy_seconds * 1000, p.minutes_observed);
    return p;
  };
  s.periods = [...periods.values()].map(finish).sort((a, z) => a.period.localeCompare(z.period));
  s.busiest_hours = [...hours.values()].map(finish).filter((h) => h.busy_seconds > 0)
    .sort((a, z) => z.busy_seconds - a.busy_seconds || a.period.localeCompare(z.period)).slice(0, LOCAL.reportTopHours);
  s.classes = [...byClass.values()].map(({ tenantMap, ...k }) => ({
    ...k, busy_seconds: Math.round(k.busy_seconds * 1000) / 1000,
    tenants: [...tenantMap.entries()].map(([t, v]) => ({
      tenant: t || null, requests: v.requests, failed_requests: v.failed_requests, input_tokens: v.input_tokens, output_tokens: v.output_tokens,
      busy_seconds: Math.round(v.busy_ms) / 1000,
    })).sort((a, z) => z.requests - a.requests),
  })).sort((a, z) => z.requests - a.requests);
  return s;
}

const n = (v: number) => v.toLocaleString("en-US");
const secsText = (v: number) => `${v < 100 ? v.toFixed(1) : n(Math.round(v))} s`;
const pct = (v: number | null) => (v === null ? "n/a" : `${(v * 100).toFixed(1)}%`);

function table(head: string[], rows: string[][], leftCols = 1): string {
  const all = [head, ...rows];
  const w = head.map((_, i) => Math.max(...all.map((r) => r[i]!.length)));
  const fmt = (r: string[]) => r.map((c, i) => (i < leftCols ? c.padEnd(w[i]!) : c.padStart(w[i]!))).join("  ");
  return [fmt(head), w.map((x) => "-".repeat(x)).join("  "), ...rows.map(fmt)].join("\n");
}

function when(iso: string, by: "hour" | "minute"): string {
  return by === "hour" ? `${iso.slice(0, 13).replace("T", " ")}:00` : iso.slice(0, 16).replace("T", " ");
}

export function formatLocalReport(r: LocalReport): string {
  const out: string[] = [`Local inference measured on this machine, ${when(r.since, "minute")} to ${when(r.until, "minute")} UTC. Nothing here has left this machine.`];
  if (!r.servers.length) {
    out.push("", "Nothing recorded in this window. Start the proxy (aispendbook local proxy) and send requests through it.");
    return out.join("\n");
  }
  for (const s of r.servers) {
    out.push("", `Server ${s.target}${s.runtime ? ` (${s.runtime})` : ""}${s.deployments.length ? `, deployment ${s.deployments.join(", ")}` : ""}`);
    const lines: [string, string][] = [
      ["Proxy running", `${n(s.minutes_observed)} of ${n(s.minutes_in_window)} minutes (${pct(s.minutes_in_window ? s.minutes_observed / s.minutes_in_window : null)})`],
      ["Server answering", s.minutes_server_answering === null ? "unknown (no heartbeats)" : `${n(s.minutes_server_answering)} minutes; not answering in ${n(s.minutes_server_not_answering)}`],
      ["Requests", `${n(s.requests)} (failed ${n(s.failed_requests)}; client errors ${n(s.client_errors)}; without token counts ${n(s.without_counts)})`],
      ["Tokens in / out", `${n(s.input_tokens)} / ${n(s.output_tokens)} (cached in ${n(s.cached_input_tokens)})`],
      ["Busy", `${secsText(s.busy_seconds)}, ${pct(s.busy_share)} of the minutes the proxy was running`],
      ["Max concurrency", n(s.max_concurrency)],
      ["Model load time", `${s.model_load_seconds.toFixed(1)} s (cold starts)`],
      ["Prompt processing", s.prefill_seconds ? `${s.prefill_seconds.toFixed(1)} s for ${n(s.prefill_tokens)} prompt tokens (${n(Math.round(s.prefill_tokens / s.prefill_seconds))} tokens/s while processing; Ollama prompt_eval_duration)` : "not reported (Ollama's native API reports it)"],
      ["Time to first byte p90", s.ttft_p90_ms_max === null ? "n/a (no streamed requests)" : `${n(s.ttft_p90_ms_max)} ms (largest minute)`],
    ];
    const w = Math.max(...lines.map((l) => l[0].length));
    out.push(...lines.map(([k, v]) => `  ${k.padEnd(w)}  ${v}`));
    if (s.busiest_hours.length) {
      const b = s.busiest_hours[0]!;
      out.push(`  ${"Busiest hour".padEnd(w)}  ${when(b.period, "hour")} UTC: busy ${pct(b.busy_share)}, ${n(b.requests)} requests, ${n(b.input_tokens)} in / ${n(b.output_tokens)} out, max concurrency ${n(b.max_concurrency)}`);
    }
    if (s.without_counts) {
      out.push("  Some responses carried no token counts: streamed OpenAI-compatible requests need stream_options: {\"include_usage\": true}.");
    }
    out.push("", table(
      [r.by === "hour" ? "hour (UTC)" : "minute (UTC)", "observed min", "busy", "requests", "failed", "tokens in", "tokens out", "max conc"],
      s.periods.map((p) => [when(p.period, r.by), n(p.minutes_observed), pct(p.busy_share), n(p.requests), n(p.failed_requests), n(p.input_tokens), n(p.output_tokens), n(p.max_concurrency)]),
    ).split("\n").map((l) => `  ${l}`).join("\n"));
    if (s.classes.length > 1 || s.classes.some((c) => c.service_class !== null || c.tenants.some((t) => t.tenant !== null))) {
      const rows: string[][] = [];
      for (const c of s.classes) {
        for (const t of c.tenants) {
          rows.push([c.service_class ?? "(none)", t.tenant ?? "(none)", n(t.requests), n(t.failed_requests), n(t.input_tokens), n(t.output_tokens), secsText(t.busy_seconds)]);
        }
      }
      out.push("", "  By class and tenant (busy seconds are each one's share of the machine's busy time):",
        table(["class", "tenant", "requests", "failed", "tokens in", "tokens out", "busy"], rows, 2).split("\n").map((l) => `  ${l}`).join("\n"));
    }
  }
  out.push("", r.basis);
  return out.join("\n");
}
