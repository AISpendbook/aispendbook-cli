/**
 * Cache audit over Claude Code prompt chains (sources/claude-prefix.ts).
 *
 * For a request whose previous request on the chain is known, that previous request's whole prompt
 * (uncached input + cache read + cache write tokens) was sent again verbatim: the repeated prefix.
 * Of those repeated tokens, the log shows how many were read from the cache; the rest were either
 * billed at the full input price or written to the cache again. Measured, per request:
 *   read       = min(cache read, repeated)
 *   full price = min(repeated - read, uncached input)
 *   rewritten  = min(repeated - read - full price, cache write)
 * Requests where the model changed (caches are per model) or the repeated prefix is shorter than the
 * model's minimum cacheable length are not counted as cacheable.
 *
 * The estimated saving (labelled as an estimate) prices those tokens at the request's dated list
 * prices: a full-price token repeated within 5 minutes could have been a cache read after a 5-minute
 * write, and one within an hour after a 1-hour write; a token re-written after a 5-minute cache
 * expired, but within an hour, could have been a read after a 1-hour write. The extra cost of the
 * write is subtracted once per token, which is conservative when a prefix is read many times. Gaps
 * over an hour are past any cache lifetime and saved nothing, and so is a re-write within the hour
 * when the earlier request already wrote a 1-hour cache (the cause was not the lifetime).
 */
import { CACHE_FACTS } from "./config.js";
import { divRoundHalfEven, formatUsd, MICROS_PER_MTOK, type PriceBook, type PriceRow, type PriceSource } from "./pricing.js";
import type { PromptLink } from "./sources/claude-prefix.js";

export type GapBucket = "within5m" | "within1h" | "over1h";

export interface AuditRow {
  key: string; // model, or "total"
  requests: number;
  withPrevious: number;
  repeatedTokens: number;
  readTokens: number;
  fullPriceTokens: Record<GapBucket, number>;
  rewrittenTokens: Record<GapBucket, number>;
  notCacheable: number; // requests with a model change or a prefix under the minimum
  estimatedSavingMicros: number;
  unpricedRequests: number;
}

export interface CacheAudit {
  basis: string;
  since: string;
  until: string | null;
  rows: AuditRow[];
  totals: AuditRow;
  /** Distinct prefixes that more than one request started from (retries, forks, subagents). */
  sharedPrefixes: number;
  priceSources: PriceSource[];
  cacheFacts: { url: string; observedAt: string };
  notes: string[];
}

export const AUDIT_BASIS =
  "Token counts are measured from your local Claude Code logs. The saving is an estimate at dated public " +
  "list prices: it assumes the system prompt and tools were unchanged between the two requests (the log " +
  "does not record them) and charges the cache write premium once per token.";

const buckets = (): Record<GapBucket, number> => ({ within5m: 0, within1h: 0, over1h: 0 });

function emptyRow(key: string): AuditRow {
  return {
    key, requests: 0, withPrevious: 0, repeatedTokens: 0, readTokens: 0, fullPriceTokens: buckets(),
    rewrittenTokens: buckets(), notCacheable: 0, estimatedSavingMicros: 0, unpricedRequests: 0,
  };
}

export function minCacheableTokens(modelId: string): number {
  let best = "";
  for (const k of Object.keys(CACHE_FACTS.minTokens)) if (modelId.startsWith(k) && k.length > best.length) best = k;
  return best ? CACHE_FACTS.minTokens[best]! : CACHE_FACTS.defaultMinTokens;
}

const prompt = (l: PromptLink) => l.inputTokens + l.cacheReadTokens + l.cacheWriteTokens;

function bucketOf(gapMs: number): GapBucket {
  if (gapMs <= CACHE_FACTS.ttl5mMs) return "within5m";
  return gapMs <= CACHE_FACTS.ttl1hMs ? "within1h" : "over1h";
}

/** Saving in micros (x 1M) for tokens at per-MTok rates; never below zero. */
function savingUnits(tokens: number, perTokenGain: number): bigint {
  return perTokenGain > 0 && tokens > 0 ? BigInt(tokens) * BigInt(perTokenGain) : 0n;
}

/** Per-MTok gain of caching a repeated token. `oneHourUsed`: the earlier request already wrote a
 * 1-hour cache, so a longer lifetime would not have changed anything within the hour. */
function gains(sheet: PriceRow, bucket: GapBucket, oneHourUsed: boolean): { fullPrice: number; rewrite: number } {
  const read = sheet.cache_read_per_mtok;
  const w5 = sheet.cache_write_5m_per_mtok;
  const w1 = sheet.cache_write_1h_per_mtok;
  const inp = sheet.input_per_mtok;
  if (read === null) return { fullPrice: 0, rewrite: 0 };
  if (bucket === "within5m") return { fullPrice: w5 === null ? 0 : inp - read - (w5 - inp), rewrite: 0 };
  if (bucket === "within1h" && !oneHourUsed) {
    return {
      fullPrice: w1 === null ? 0 : inp - read - (w1 - inp),
      rewrite: w1 === null || w5 === null ? 0 : w5 - read - (w1 - w5),
    };
  }
  return { fullPrice: 0, rewrite: 0 };
}

export function auditCaching(links: PromptLink[], prices: PriceBook, range: { since: string; until: string | null }): CacheAudit {
  const byKey = new Map(links.map((l) => [l.key, l]));
  const rows = new Map<string, AuditRow>();
  const totals = emptyRow("total");
  const sources = new Map<string, PriceSource>();
  const units = new Map<AuditRow, bigint>();
  const prefixUse = new Map<string, number>();
  for (const l of links) {
    if (l.prefixHash) prefixUse.set(l.prefixHash, (prefixUse.get(l.prefixHash) ?? 0) + 1);
    const row = rows.get(l.model) ?? emptyRow(l.model);
    rows.set(l.model, row);
    const both = [row, totals];
    for (const r of both) r.requests++;
    const prev = l.previous ? byKey.get(l.previous) : undefined;
    if (!prev) continue;
    for (const r of both) r.withPrevious++;
    const sheet = prices.sheet("anthropic", l.model, l.at.toISOString().slice(0, 10));
    const repeated = prompt(prev);
    const modelId = sheet?.model_id ?? l.model;
    if (prev.model !== l.model || repeated < minCacheableTokens(modelId)) {
      for (const r of both) r.notCacheable++;
      continue;
    }
    const read = Math.min(l.cacheReadTokens, repeated);
    const full = Math.min(repeated - read, l.inputTokens);
    const rewritten = Math.min(repeated - read - full, l.cacheWriteTokens);
    const bucket = bucketOf(l.at.getTime() - prev.at.getTime());
    let u = 0n;
    if (sheet) {
      const g = gains(sheet, bucket, prev.cacheWrite1hTokens > 0);
      u = savingUnits(full, g.fullPrice) + savingUnits(rewritten, g.rewrite);
      if (full || rewritten) sources.set(`${sheet.source_url}\u0000${sheet.observed_at}`, { url: sheet.source_url, observedAt: sheet.observed_at });
    }
    for (const r of both) {
      r.repeatedTokens += repeated;
      r.readTokens += read;
      r.fullPriceTokens[bucket] += full;
      r.rewrittenTokens[bucket] += rewritten;
      if (!sheet && (full || rewritten)) r.unpricedRequests++;
      units.set(r, (units.get(r) ?? 0n) + u);
    }
  }
  for (const [r, u] of units) r.estimatedSavingMicros = Number(divRoundHalfEven(u, MICROS_PER_MTOK));
  return {
    basis: AUDIT_BASIS, since: range.since, until: range.until,
    rows: [...rows.values()].sort((a, b) => b.estimatedSavingMicros - a.estimatedSavingMicros || b.requests - a.requests),
    totals, sharedPrefixes: [...prefixUse.values()].filter((v) => v > 1).length,
    priceSources: [...sources.values()],
    cacheFacts: { url: CACHE_FACTS.sourceUrl, observedAt: CACHE_FACTS.observedAt },
    notes: [],
  };
}

const n = (v: number) => v.toLocaleString("en-US");
const sum = (b: Record<GapBucket, number>) => b.within5m + b.within1h + b.over1h;

export function formatAudit(a: CacheAudit): string {
  const t = a.totals;
  const head = ["model", "requests", "repeated tokens", "read from cache", "full price", "re-written", "est. saving"];
  const line = (r: AuditRow) => [
    r.key, n(r.requests), n(r.repeatedTokens), n(r.readTokens), n(sum(r.fullPriceTokens)), n(sum(r.rewrittenTokens)),
    formatUsd(r.estimatedSavingMicros) + (r.unpricedRequests ? " *" : ""),
  ];
  const body = [head, ...a.rows.map(line), line(t)];
  const widths = head.map((_, i) => Math.max(...body.map((c) => c[i]!.length)));
  const fmt = (c: string[]) => c.map((x, i) => (i === 0 ? x.padEnd(widths[i]!) : x.padStart(widths[i]!))).join("  ");
  const rule = widths.map((w) => "-".repeat(w)).join("  ");
  const share = t.repeatedTokens ? ((t.readTokens / t.repeatedTokens) * 100).toFixed(1) : "0.0";
  const out = [
    `Claude Code prompt cache audit, ${a.since} to ${a.until ?? "now"}`,
    "",
    fmt(head), rule, ...a.rows.map((r) => fmt(line(r))), rule, fmt(line(t)),
    "",
    `Measured: ${n(t.withPrevious)} of ${n(t.requests)} requests repeated an earlier request's prompt; ${n(t.repeatedTokens)} repeated tokens, ${share}% read from the cache.`,
    `Billed at full input price: ${n(t.fullPriceTokens.within5m)} within 5 minutes of the earlier request, ${n(t.fullPriceTokens.within1h)} within an hour, ${n(t.fullPriceTokens.over1h)} after more than an hour.`,
    `Written to the cache again: ${n(t.rewrittenTokens.within5m)} within 5 minutes, ${n(t.rewrittenTokens.within1h)} within an hour, ${n(t.rewrittenTokens.over1h)} after more than an hour.`,
    `${n(t.notCacheable)} request(s) not counted: the model changed or the repeated prompt was under the model's minimum cacheable length. ${n(a.sharedPrefixes)} prefix(es) were the start of more than one request.`,
    `Estimated saving (estimate, not measured): ${formatUsd(t.estimatedSavingMicros)} at list prices.`,
    "Prices: " + (a.priceSources.map((s) => `${s.url} (read ${s.observedAt})`).join("; ") || "none needed"),
    `Cache rules: ${a.cacheFacts.url} (read ${a.cacheFacts.observedAt}).`,
    a.basis,
  ];
  if (t.unpricedRequests) out.push(`* ${n(t.unpricedRequests)} request(s) with a model that has no list price have no saving estimate.`);
  out.push(...a.notes);
  return out.join("\n");
}
