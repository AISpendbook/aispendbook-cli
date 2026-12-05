/**
 * report --compare: usage before and after a split point (the savings skill install, a marker, or a
 * date), or in two date ranges, per session and per request.
 *
 * A session is one tool session id. It belongs to the period its first request falls in, and all of
 * its requests count there. Requests without a session id are counted in the totals but not in the
 * per-session figures. Costs are API-equivalent estimates at the dated list prices in prices.json.
 *
 * The result is an observed difference, never a saving: the work done in the two periods differs.
 * Below the minimum number of sessions on either side the verdict is "not_enough_data".
 */
import { formatUsd, type CostResult, type PriceBook, type PriceSource } from "./pricing.js";
import { localDay, type DateRange } from "./range.js";
import type { UsageEvent } from "./types.js";

export interface Spread {
  median: number;
  p25: number;
  p75: number;
}

export interface PeriodStats {
  label: "before" | "after";
  since: string; // ISO timestamp, inclusive
  until: string; // ISO timestamp, exclusive
  sessions: number;
  requests: number;
  requestsWithoutSession: number;
  inputTokens: number; // uncached
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costMicros: number; // priced requests only
  unpricedRequests: number;
  /** Sessions with an unpriced request are left out of the per-session cost figures. */
  sessionsWithUnpricedRequests: number;
  costPerSessionMicros: Spread | null;
  costPerRequestMicros: Spread | null;
  /** Aggregate: total cost / total requests. */
  meanCostPerRequestMicros: number | null;
  /** Aggregate: total cost per 1,000 output tokens. */
  costPer1kOutputMicros: number | null;
  /** Per session: session cost per 1,000 of its output tokens. */
  sessionCostPer1kOutputMicros: Spread | null;
  requestsPerSession: Spread | null;
  sessionMinutes: Spread | null;
  outputTokensPerSession: Spread | null;
  priceSources: PriceSource[];
}

export interface Difference {
  metric: string;
  before: number;
  after: number;
  change: number; // after - before
  changePct: number | null; // relative to before; null when before is 0
}

export interface Comparison {
  basis: string;
  splitAt: string | null;
  splitSource: string; // "skill install", "marker <name>", "date", "ranges"
  minSessions: number;
  verdict: "not_enough_data" | "observed_difference";
  verdictText: string;
  before: PeriodStats;
  after: PeriodStats;
  differences: Difference[]; // empty when not_enough_data
  caveats: string[];
}

export interface ComparePeriods {
  before: DateRange & { until: Date };
  after: DateRange & { until: Date };
  splitAt: Date | null;
  splitSource: string;
}

export interface CompareOptions {
  minSessions: number;
  workShift: number;
}

export const COMPARE_BASIS =
  "Observed difference between two periods of your own logs, not a measured saving: the work differs between " +
  "periods. Cost is an API-equivalent estimate at dated public list prices, not a bill.";

/** Linear interpolation between closest ranks (the common "type 7" percentile). */
export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

export function spread(values: number[]): Spread | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return { median: percentile(s, 0.5), p25: percentile(s, 0.25), p75: percentile(s, 0.75) };
}

interface Session {
  first: Date;
  last: Date;
  requests: number;
  outputTokens: number;
  costMicros: number;
  unpriced: boolean;
}

function periodOf(at: Date, p: ComparePeriods): "before" | "after" | null {
  if (at >= p.before.since && at < p.before.until) return "before";
  if (at >= p.after.since && at < p.after.until) return "after";
  return null;
}

function emptyPeriod(label: "before" | "after", r: DateRange & { until: Date }): PeriodStats {
  return {
    label, since: r.since.toISOString(), until: r.until.toISOString(), sessions: 0, requests: 0,
    requestsWithoutSession: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    costMicros: 0, unpricedRequests: 0, sessionsWithUnpricedRequests: 0, costPerSessionMicros: null,
    costPerRequestMicros: null, meanCostPerRequestMicros: null, costPer1kOutputMicros: null,
    sessionCostPer1kOutputMicros: null, requestsPerSession: null, sessionMinutes: null,
    outputTokensPerSession: null, priceSources: [],
  };
}

const pct = (before: number, after: number) => (before === 0 ? null : (after - before) / before);

export function compareUsage(events: UsageEvent[], prices: PriceBook, periods: ComparePeriods, o: CompareOptions): Comparison {
  const sessions = new Map<string, Session>();
  const costs = new Map<UsageEvent, CostResult>();
  for (const e of events) {
    const c = prices.cost(e);
    costs.set(e, c);
    if (!e.sessionId) continue;
    const key = `${e.tool}\u0000${e.sessionId}`;
    const s = sessions.get(key) ?? { first: e.occurredAt, last: e.occurredAt, requests: 0, outputTokens: 0, costMicros: 0, unpriced: false };
    sessions.set(key, s);
    if (e.occurredAt < s.first) s.first = e.occurredAt;
    if (e.occurredAt > s.last) s.last = e.occurredAt;
    s.requests++;
    s.outputTokens += e.outputTokens;
    if (c.costMicros === null) s.unpriced = true;
    else s.costMicros += c.costMicros;
  }
  const sessionPeriod = new Map<string, "before" | "after" | null>();
  for (const [k, s] of sessions) sessionPeriod.set(k, periodOf(s.first, periods));

  const stats = { before: emptyPeriod("before", periods.before), after: emptyPeriod("after", periods.after) };
  const perRequest = { before: [] as number[], after: [] as number[] };
  const sources = { before: new Map<string, PriceSource>(), after: new Map<string, PriceSource>() };
  for (const e of events) {
    const side = e.sessionId ? sessionPeriod.get(`${e.tool}\u0000${e.sessionId}`) ?? null : periodOf(e.occurredAt, periods);
    if (!side) continue;
    const p = stats[side];
    const priced = costs.get(e)!;
    const cost = priced.costMicros;
    p.requests++;
    if (!e.sessionId) p.requestsWithoutSession++;
    p.inputTokens += e.inputTokens;
    p.outputTokens += e.outputTokens;
    p.cacheReadTokens += e.cacheReadTokens;
    p.cacheWriteTokens += e.cacheWriteTokens;
    if (cost === null) p.unpricedRequests++;
    else {
      p.costMicros += cost;
      perRequest[side].push(cost);
      const src = priced.source;
      if (src) sources[side].set(`${src.url}\u0000${src.observedAt}`, src);
    }
  }

  for (const side of ["before", "after"] as const) {
    const list = [...sessions.entries()].filter(([k]) => sessionPeriod.get(k) === side).map(([, s]) => s);
    const priced = list.filter((s) => !s.unpriced);
    const p = stats[side];
    p.sessions = list.length;
    p.sessionsWithUnpricedRequests = list.length - priced.length;
    p.costPerSessionMicros = spread(priced.map((s) => s.costMicros));
    p.sessionCostPer1kOutputMicros = spread(priced.filter((s) => s.outputTokens > 0).map((s) => (s.costMicros * 1000) / s.outputTokens));
    p.requestsPerSession = spread(list.map((s) => s.requests));
    p.sessionMinutes = spread(list.map((s) => (s.last.getTime() - s.first.getTime()) / 60_000));
    p.outputTokensPerSession = spread(list.map((s) => s.outputTokens));
    p.costPerRequestMicros = spread(perRequest[side]);
    const pricedRequests = p.requests - p.unpricedRequests;
    p.meanCostPerRequestMicros = pricedRequests ? p.costMicros / pricedRequests : null;
    p.costPer1kOutputMicros = p.outputTokens ? (p.costMicros * 1000) / p.outputTokens : null;
    p.priceSources = [...sources[side].values()].sort((a, b) => a.url.localeCompare(b.url) || a.observedAt.localeCompare(b.observedAt));
  }

  const { before, after } = stats;
  const base = {
    basis: COMPARE_BASIS, splitAt: periods.splitAt?.toISOString() ?? null, splitSource: periods.splitSource,
    minSessions: o.minSessions, before, after,
  };
  if (before.sessions < o.minSessions || after.sessions < o.minSessions) {
    return {
      ...base, verdict: "not_enough_data", differences: [],
      verdictText: `Not enough data: ${before.sessions} session(s) before and ${after.sessions} after; at least ${o.minSessions} on each side are needed before any difference is shown.`,
      caveats: [],
    };
  }

  const differences: Difference[] = [];
  const add = (metric: string, b: number | null | undefined, a: number | null | undefined) => {
    if (b === null || b === undefined || a === null || a === undefined) return;
    differences.push({ metric, before: b, after: a, change: a - b, changePct: pct(b, a) });
  };
  add("median cost per session (micros)", before.costPerSessionMicros?.median, after.costPerSessionMicros?.median);
  add("median cost per request (micros)", before.costPerRequestMicros?.median, after.costPerRequestMicros?.median);
  add("cost per 1,000 output tokens (micros)", before.costPer1kOutputMicros, after.costPer1kOutputMicros);
  add("median requests per session", before.requestsPerSession?.median, after.requestsPerSession?.median);
  add("median session minutes", before.sessionMinutes?.median, after.sessionMinutes?.median);
  add("median output tokens per session", before.outputTokensPerSession?.median, after.outputTokensPerSession?.median);

  const caveats = ["Not a controlled experiment: the tasks, projects and models in the two periods differ, so a difference is not proof of a saving."];
  const len = pct(before.requestsPerSession!.median, after.requestsPerSession!.median);
  if (len !== null && Math.abs(len) > o.workShift) {
    caveats.push(`Sessions differ in length: median requests per session changed by ${Math.round(len * 100)}%. Per-session cost mostly follows session length; read the per-request figures.`);
  }
  const bs = before.costPerSessionMicros;
  const am = after.costPerSessionMicros?.median;
  if (bs && am !== undefined && am >= bs.p25 && am <= bs.p75) {
    caveats.push("The after median cost per session lies between the before period's 25th and 75th percentiles: within its usual spread.");
  }
  const srcKey = (p: PeriodStats) => p.priceSources.map((s) => `${s.url}@${s.observedAt}`).join(",");
  if (srcKey(before) !== srcKey(after)) caveats.push("The two periods were priced with different price sheets; list prices changed between them.");
  if (before.sessionsWithUnpricedRequests || after.sessionsWithUnpricedRequests) {
    caveats.push("Sessions with a model that has no list price are left out of the per-session cost figures.");
  }
  const c = differences[0]!;
  return {
    ...base, verdict: "observed_difference", differences, caveats,
    verdictText: `Observed difference in median cost per session: ${signedUsd(c.change)} (${signedPct(c.changePct)}), ${before.sessions} sessions before and ${after.sessions} after. An observation, not a measured saving.`,
  };
}

function signedUsd(micros: number): string {
  return `${micros < 0 ? "-" : "+"}${formatUsd(Math.abs(Math.round(micros)))}`;
}

function signedPct(v: number | null): string {
  return v === null ? "n/a" : `${v < 0 ? "" : "+"}${(v * 100).toFixed(1)}%`;
}

const n = (v: number) => Math.round(v).toLocaleString("en-US");
const usd = (micros: number | null | undefined) => (micros === null || micros === undefined ? "n/a" : formatUsd(Math.round(micros)));
const usdFine = (micros: number | null | undefined) =>
  micros === null || micros === undefined ? "n/a" : `$${(micros / 1_000_000).toFixed(4)}`;

function spreadText(s: Spread | null, f: (v: number) => string): string {
  return s ? `${f(s.median)} (${f(s.p25)} to ${f(s.p75)})` : "n/a";
}

export function formatComparison(c: Comparison): string {
  const day = (iso: string) => localDay(new Date(iso));
  const rows: [string, (p: PeriodStats) => string][] = [
    ["period", (p) => `${day(p.since)} to ${day(new Date(new Date(p.until).getTime() - 1).toISOString())}`],
    ["sessions", (p) => n(p.sessions)],
    ["requests", (p) => n(p.requests)],
    ["input tokens (uncached)", (p) => n(p.inputTokens)],
    ["output tokens", (p) => n(p.outputTokens)],
    ["cache read tokens", (p) => n(p.cacheReadTokens)],
    ["cache write tokens", (p) => n(p.cacheWriteTokens)],
    ["cost (API-equivalent)", (p) => usd(p.costMicros)],
    ["cost per session, median (p25 to p75)", (p) => spreadText(p.costPerSessionMicros, (v) => usd(v))],
    ["cost per request, median (p25 to p75)", (p) => spreadText(p.costPerRequestMicros, (v) => usdFine(v))],
    ["cost per request, mean", (p) => usdFine(p.meanCostPerRequestMicros)],
    ["cost per 1,000 output tokens", (p) => usdFine(p.costPer1kOutputMicros)],
    ["requests per session, median (p25 to p75)", (p) => spreadText(p.requestsPerSession, n)],
    ["session minutes, median (p25 to p75)", (p) => spreadText(p.sessionMinutes, n)],
    ["output tokens per session, median", (p) => spreadText(p.outputTokensPerSession, n)],
  ];
  const w0 = Math.max(...rows.map(([k]) => k.length));
  const w1 = Math.max(6, ...rows.map(([, f]) => f(c.before).length));
  const lines = [
    `Before and after${c.splitAt ? ` ${c.splitSource} at ${c.splitAt}` : ` (${c.splitSource})`}`,
    "",
    `${"".padEnd(w0)}  ${"before".padEnd(w1)}  after`,
    ...rows.map(([k, f]) => `${k.padEnd(w0)}  ${f(c.before).padEnd(w1)}  ${f(c.after)}`),
    "",
    c.verdictText,
    ...c.caveats.map((x) => `- ${x}`),
  ];
  if (c.before.requestsWithoutSession || c.after.requestsWithoutSession) {
    lines.push(`- ${n(c.before.requestsWithoutSession + c.after.requestsWithoutSession)} request(s) had no session id: in the totals, not in per-session figures.`);
  }
  const srcs = new Map<string, PriceSource>();
  for (const s of [...c.before.priceSources, ...c.after.priceSources]) srcs.set(`${s.url}@${s.observedAt}`, s);
  lines.push("", "Prices: " + ([...srcs.values()].map((s) => `${s.url} (read ${s.observedAt})`).join("; ") || "none used"));
  lines.push(c.basis);
  return lines.join("\n");
}

const roundSpread = (s: Spread | null, f: (v: number) => number = Math.round) =>
  s ? { median: f(s.median), p25: f(s.p25), p75: f(s.p75) } : null;
const oneDecimal = (v: number) => Math.round(v * 10) / 10;

/** The comparison as sent by `report --compare --sync`: counts, costs and dates only. */
export function toSavingsSummary(c: Comparison, label: string, sdk: { name: string; version: string }) {
  const period = (p: PeriodStats) => ({
    label: p.label, since: p.since, until: p.until, sessions: p.sessions, requests: p.requests,
    input_tokens: p.inputTokens, output_tokens: p.outputTokens, cache_read_tokens: p.cacheReadTokens,
    cache_write_tokens: p.cacheWriteTokens, cost_micros: p.costMicros, unpriced_requests: p.unpricedRequests,
    cost_per_session_micros: roundSpread(p.costPerSessionMicros),
    cost_per_request_micros: roundSpread(p.costPerRequestMicros),
    cost_per_1k_output_micros: p.costPer1kOutputMicros === null ? null : Math.round(p.costPer1kOutputMicros),
    requests_per_session: roundSpread(p.requestsPerSession, oneDecimal),
    session_minutes: roundSpread(p.sessionMinutes, oneDecimal),
  });
  const sources = new Map<string, PriceSource>();
  for (const s of [...c.before.priceSources, ...c.after.priceSources]) sources.set(`${s.url}@${s.observedAt}`, s);
  return {
    label, split_at: c.splitAt, split_source: c.splitSource, min_sessions: c.minSessions, verdict: c.verdict,
    verdict_text: c.verdictText, caveats: c.caveats, basis: c.basis, periods: [period(c.before), period(c.after)],
    price_sources: [...sources.values()].map((s) => ({ url: s.url, observed_at: s.observedAt })), sdk,
  };
}
