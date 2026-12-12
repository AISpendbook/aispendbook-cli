/**
 * API-equivalent cost at list prices, offline. Prices come from prices.json, exported from the AI
 * Spendbook seed catalog (scripts/export_cli_prices.py). Money is integer USD micros throughout.
 *
 * A model with no list price is reported as unpriced, never guessed. Model names are matched the way
 * the AI Spendbook pricing engine matches them (services/api/app/intelligence/pricing.py): routing
 * prefixes and date or version suffixes are removed, and the longest catalog id that the name starts
 * with is used unless the rest of the name makes it a different model.
 */
import { readFileSync } from "node:fs";

import type { UsageEvent } from "./types.js";

export interface PriceRow {
  provider: string;
  model_id: string;
  aliases: string[];
  effective_from: string; // YYYY-MM-DD, inclusive
  effective_to: string | null; // exclusive
  currency: string;
  input_per_mtok: number;
  output_per_mtok: number;
  cache_read_per_mtok: number | null;
  cache_write_5m_per_mtok: number | null;
  cache_write_1h_per_mtok: number | null;
  long_context_threshold_tokens: number | null;
  long_context_input_per_mtok: number | null;
  long_context_output_per_mtok: number | null;
  long_context_cache_read_per_mtok: number | null;
  source_url: string;
  observed_at: string;
}

export interface PriceFile {
  schema_version: number;
  unit: string;
  prices: PriceRow[];
}

export interface CostResult {
  /** null when the model or day has no list price. */
  costMicros: number | null;
  modelId: string | null;
  /** True when some tokens had no price on the sheet, or a tier was priced at the standard rate. */
  partial: boolean;
  notes: string[];
  /** The price sheet's source page and the date it was read, when the request was priced. */
  source?: PriceSource;
}

export interface PriceSource {
  url: string;
  observedAt: string;
}

export interface PriceBook {
  resolveModel(provider: string, model: string): string | null;
  cost(event: UsageEvent): CostResult;
  /** The list price sheet of a model on a UTC day (YYYY-MM-DD), or null when it has none. */
  sheet(provider: string, model: string, day: string): PriceRow | null;
}

const PREFIXES = [
  "bedrock/", "vertex_ai/", "azure/", "gemini/", "publishers/anthropic/models/", "publishers/google/models/",
  "us.anthropic.", "eu.anthropic.", "apac.anthropic.", "jp.anthropic.", "au.anthropic.", "ca.anthropic.",
  "us-gov.anthropic.", "global.anthropic.", "anthropic.", "anthropic/", "openai/", "models/", "google/",
];
const DATE_SUFFIX = /(-\d{8}|-\d{4}-\d{2}-\d{2}|@\d{8}|-latest|-preview-\d{2}-\d{2})$/;
const VERSION_SUFFIX = /(-v\d+(:\d+)?|:\d+)$/;
// Any separator other than a letter or digit ends it: "claude-opus-5-5[1m]" is not a snapshot of "claude-opus-5".
const MINOR_VERSION = /^-\d{1,2}(?![a-z0-9])/;
// A context-window marker some tools append to the model id ("claude-opus-5-5[1m]"); never part of the model.
const CONTEXT_MARKER = /\[\d+[km]\]$/;
const DISTINCT_MODEL_WORDS = new Set([
  "realtime", "audio", "transcribe", "tts", "search", "diarize", "translate", "whisper", "speech", "live",
  "embedding", "embed", "image", "video", "research", "codex", "mini", "nano", "pro",
]);
export const MICROS_PER_MTOK = 1_000_000n;

export function canonModel(raw: string): string {
  let s = raw.trim().toLowerCase();
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of PREFIXES) {
      if (s.startsWith(p) && s.length > p.length) {
        s = s.slice(p.length);
        changed = true;
      }
    }
  }
  return s.replace(CONTEXT_MARKER, "").trim();
}

/** Divide by 10^6 with round-half-even, as the API's round_micros does. */
export function divRoundHalfEven(n: bigint, d: bigint): bigint {
  const q = n / d;
  const r = n % d;
  const twice = r * 2n;
  if (twice > d || (twice === d && q % 2n !== 0n)) return q + 1n;
  return q;
}

export class CatalogPriceBook implements PriceBook {
  private readonly alias = new Map<string, string>(); // "provider\u0000name" -> model_id
  private readonly sheets = new Map<string, PriceRow[]>(); // "provider\u0000model_id" -> rows

  constructor(file: PriceFile) {
    for (const row of file.prices) {
      const k = `${row.provider}\u0000${row.model_id}`;
      this.sheets.set(k, [...(this.sheets.get(k) ?? []), row]);
      this.alias.set(k, row.model_id);
      for (const a of row.aliases) this.alias.set(`${row.provider}\u0000${canonModel(a)}`, row.model_id);
    }
  }

  resolveModel(provider: string, model: string): string | null {
    const p = provider.toLowerCase();
    let s = canonModel(model);
    const hit = (name: string) => this.alias.get(`${p}\u0000${name}`);
    const exact = hit(s);
    if (exact) return exact;
    if (s.startsWith("claude-") && s.includes(".")) s = s.replaceAll(".", "-");
    const unversioned = s.replace(VERSION_SUFFIX, "");
    const stripped = unversioned.replace(DATE_SUFFIX, "");
    for (const c of [s, unversioned, stripped]) {
      const found = hit(c);
      if (found) return found;
    }
    let best: string | null = null;
    let bestKey = "";
    for (const [k, modelId] of this.alias) {
      const [prov, key] = k.split("\u0000") as [string, string];
      if (prov !== p || !stripped.startsWith(key)) continue;
      const rest = stripped.slice(key.length);
      if (rest.length > 0 && !"-@:_".includes(rest[0] as string)) continue;
      if (MINOR_VERSION.test(rest)) continue; // claude-sonnet-4-7 is not a snapshot of claude-sonnet-4
      if (rest.split(/[-@:_.]/).some((w) => DISTINCT_MODEL_WORDS.has(w))) continue;
      if (key.length > bestKey.length) {
        best = modelId;
        bestKey = key;
      }
    }
    return best;
  }

  sheetFor(provider: string, modelId: string, day: string): PriceRow | null {
    const rows = this.sheets.get(`${provider.toLowerCase()}\u0000${modelId}`) ?? [];
    return rows.find((r) => r.effective_from <= day && (r.effective_to === null || day < r.effective_to)) ?? null;
  }

  sheet(provider: string, model: string, day: string): PriceRow | null {
    const modelId = this.resolveModel(provider, model);
    return modelId ? this.sheetFor(provider, modelId, day) : null;
  }

  cost(e: UsageEvent): CostResult {
    const modelId = this.resolveModel(e.provider, e.model);
    if (!modelId) return { costMicros: null, modelId: null, partial: false, notes: [`${e.model} has no list price`] };
    const day = e.occurredAt.toISOString().slice(0, 10);
    const sheet = this.sheetFor(e.provider, modelId, day);
    if (!sheet) return { costMicros: null, modelId, partial: false, notes: [`no list price for ${modelId} on ${day}`] };

    const notes: string[] = [];
    let partial = false;
    let inp = sheet.input_per_mtok;
    let out = sheet.output_per_mtok;
    let cread = sheet.cache_read_per_mtok;
    const prompt = e.inputTokens + e.cacheReadTokens + e.cacheWriteTokens;
    if (e.aggregated && sheet.long_context_threshold_tokens) {
      // A summed export row: request sizes are unknown, so long-context rates cannot be applied.
      partial = true;
      notes.push("summed export row priced at the standard (not long-context) rate");
    } else if (sheet.long_context_threshold_tokens && prompt > sheet.long_context_threshold_tokens) {
      inp = sheet.long_context_input_per_mtok ?? inp;
      out = sheet.long_context_output_per_mtok ?? out;
      cread = sheet.long_context_cache_read_per_mtok ?? cread;
      notes.push("long-context rates");
    }
    let total = BigInt(e.inputTokens) * BigInt(inp) + BigInt(e.outputTokens) * BigInt(out);
    if (e.cacheReadTokens) {
      if (cread === null) {
        partial = true;
        notes.push("cache reads have no list price");
      } else total += BigInt(e.cacheReadTokens) * BigInt(cread);
    }
    const w1h = Math.min(e.cacheWrite1hTokens, e.cacheWriteTokens);
    const w5m = e.cacheWriteTokens - w1h;
    if (w5m) {
      if (sheet.cache_write_5m_per_mtok === null) {
        partial = true;
        notes.push("cache writes have no list price");
      } else total += BigInt(w5m) * BigInt(sheet.cache_write_5m_per_mtok);
    }
    if (w1h) {
      const rate = sheet.cache_write_1h_per_mtok ?? sheet.cache_write_5m_per_mtok;
      if (rate === null) {
        partial = true;
        notes.push("1-hour cache writes have no list price");
      } else total += BigInt(w1h) * BigInt(rate);
    }
    if (e.standardRateNote) {
      partial = true;
      notes.push(`${e.standardRateNote} priced at the standard rate`);
    }
    return {
      costMicros: Number(divRoundHalfEven(total, MICROS_PER_MTOK)), modelId, partial, notes,
      source: { url: sheet.source_url, observedAt: sheet.observed_at },
    };
  }
}

export function loadPriceFile(url: URL = new URL("./prices.json", import.meta.url)): PriceFile {
  return JSON.parse(readFileSync(url, "utf8")) as PriceFile;
}

export function formatUsd(micros: number): string {
  if (micros > 0 && micros < 10_000) return "<$0.01";
  const cents = Math.round(micros / 10_000);
  const dollars = Math.floor(cents / 100);
  return `$${dollars.toLocaleString("en-US")}.${String(cents % 100).padStart(2, "0")}`;
}
