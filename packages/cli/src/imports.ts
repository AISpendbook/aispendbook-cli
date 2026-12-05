/**
 * `aispendbook import <file>`: official usage exports of tools that keep no token counts locally.
 *
 * Each format is detected from the file itself (CSV header or JSON shape), parsed into the same
 * UsageEvent shape as the local logs (counts only), labelled with the format, and kept in the state
 * directory (imports/<tool>.json) keyed by a stable record key, so importing the same or an overlapping
 * export again adds nothing twice. Formats and their sources are in docs/tool-coverage.md.
 *
 * Rows of a daily or hourly report sum many requests: they are marked aggregated, and priced without
 * long-context rates (the request sizes are not known).
 */
import { createHash } from "node:crypto";
import { join } from "node:path";

import { count, date, emptyStats, obj, str, type Json } from "./sources/util.js";
import type { FileSystem, ImportToolId, LogSource, ReadOptions, SourceResult, UsageEvent } from "./types.js";

export interface ParsedImport {
  events: UsageEvent[];
  rowsSkipped: number; // rows without a usable date, model or token counts
  notes: string[];
}

export interface ImportFormat {
  readonly id: string;
  readonly label: string;
  readonly tool: ImportToolId;
  /** True when `text` is this format. */
  detect(text: string): boolean;
  parse(text: string): ParsedImport;
}

// ---------------------------------------------------------------- CSV

/** RFC 4180 CSV: quoted fields, doubled quotes, CRLF or LF, a leading byte order mark. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((f) => f !== "")) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((f) => f !== "")) rows.push(row);
  return rows;
}

function header(text: string): string[] {
  const first = text.replace(/^﻿/, "").split(/\r?\n/, 1)[0] ?? "";
  return parseCsv(first)[0]?.map((h) => h.trim()) ?? [];
}

function table(text: string): { cols: Map<string, number>; rows: string[][] } {
  const [head = [], ...rows] = parseCsv(text);
  return { cols: new Map(head.map((h, i) => [h.trim(), i])), rows };
}

/** A whole, non-negative token count; "" is 0; anything else is null. Thousands separators allowed. */
function tokens(v: string | undefined): number | null {
  const t = (v ?? "").trim().replace(/,/g, "");
  if (t === "") return 0;
  return /^\d+$/.test(t) ? Number(t) : null;
}

function sha(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 32);
}

/** Keys for rows that can legitimately repeat: the nth identical row gets #n, so re-imports match. */
function keyer(prefix: string): (identity: string) => string {
  const seen = new Map<string, number>();
  return (identity) => {
    const n = (seen.get(identity) ?? 0) + 1;
    seen.set(identity, n);
    return `${prefix}:${sha(identity)}#${n}`;
  };
}

/** The provider whose list prices apply to a model name, from its family prefix. */
export function providerOf(model: string): string {
  const m = model.toLowerCase();
  if (m.startsWith("claude")) return "anthropic";
  if (/^(gpt|o\d|chatgpt|codex)/.test(m)) return "openai";
  if (m.startsWith("gemini")) return "google";
  if (m.startsWith("grok")) return "xai";
  return "unknown";
}

function event(tool: ImportToolId, format: string, at: Date, model: string, provider: string, key: string, t: {
  input: number; output: number; cacheRead: number; cacheWrite: number; cacheWrite1h?: number;
}, extra: Partial<UsageEvent> = {}): UsageEvent {
  return {
    tool, provider, model, occurredAt: at, dedupeKey: key, sessionId: null, project: "imported",
    inputTokens: t.input, outputTokens: t.output, cacheReadTokens: t.cacheRead, cacheWriteTokens: t.cacheWrite,
    cacheWrite1hTokens: Math.min(t.cacheWrite1h ?? 0, t.cacheWrite), importedFrom: format, ...extra,
  };
}

// ---------------------------------------------------------------- Cursor

const CURSOR_REQUIRED = ["Date", "Model", "Input (w/ Cache Write)", "Input (w/o Cache Write)", "Cache Read", "Output Tokens"];

/**
 * Cursor dashboard export (cursor.com/dashboard, Usage, Export CSV): one row per usage event.
 * Header (2026): Date, Cloud Agent ID, Automation ID, Kind, Model, Max Mode, Input (w/ Cache Write),
 * Input (w/o Cache Write), Cache Read, Output Tokens, Total Tokens, Cost. The four token columns are
 * disjoint (Total Tokens is their sum): "Input (w/ Cache Write)" is the input written to the cache,
 * "Input (w/o Cache Write)" the other uncached input. Columns are matched by name.
 */
export const cursorCsv: ImportFormat = {
  id: "cursor-usage-csv", label: "Cursor usage export (CSV)", tool: "cursor",
  detect: (text) => CURSOR_REQUIRED.every((h) => header(text).includes(h)),
  parse(text) {
    const { cols, rows } = table(text);
    const at = (r: string[], name: string) => r[cols.get(name) ?? -1];
    const key = keyer("cursor");
    const out: ParsedImport = { events: [], rowsSkipped: 0, notes: [] };
    let mismatched = 0;
    for (const r of rows) {
      const when = date(at(r, "Date")?.trim());
      const model = at(r, "Model")?.trim();
      const cw = tokens(at(r, "Input (w/ Cache Write)"));
      const inp = tokens(at(r, "Input (w/o Cache Write)"));
      const cr = tokens(at(r, "Cache Read"));
      const o = tokens(at(r, "Output Tokens"));
      if (!when || !model || cw === null || inp === null || cr === null || o === null) {
        out.rowsSkipped++;
        continue;
      }
      const total = cols.has("Total Tokens") ? tokens(at(r, "Total Tokens")) : null;
      if (total !== null && total !== 0 && total !== cw + inp + cr + o) {
        mismatched++;
        out.rowsSkipped++;
        continue;
      }
      if (cw + inp + cr + o === 0) {
        out.rowsSkipped++;
        continue;
      }
      out.events.push(event("cursor", this.id, when, model, providerOf(model), key(r.join("\u001f")), {
        input: inp, output: o, cacheRead: cr, cacheWrite: cw,
      }));
    }
    if (mismatched) out.notes.push(`${mismatched} Cursor row(s) skipped: Total Tokens did not equal the sum of the token columns.`);
    return out;
  },
};

// ---------------------------------------------------------------- GitHub

const GITHUB_REQUIRED = ["date", "model", "input", "output", "cache_read", "cache_write"];
const GITHUB_IDENTITY = ["date", "model", "username", "user_id", "organization", "cost_center_name", "app_client_id", "product", "sku"];

/**
 * GitHub billing "AI usage report" (CSV): rows summed per day (UTC), model and user, with token
 * columns input, output, cache_read and cache_write (docs.github.com/en/billing/reference/billing-reports).
 * GitHub does not say whether input includes cached tokens; it is used as given, as uncached input.
 */
export const githubAiUsageCsv: ImportFormat = {
  id: "github-ai-usage-csv", label: "GitHub AI usage report (CSV)", tool: "github-copilot",
  detect: (text) => GITHUB_REQUIRED.every((h) => header(text).includes(h)),
  parse(text) {
    const { cols, rows } = table(text);
    const at = (r: string[], name: string) => r[cols.get(name) ?? -1];
    const key = keyer("github");
    const out: ParsedImport = { events: [], rowsSkipped: 0, notes: [] };
    for (const r of rows) {
      const day = at(r, "date")?.trim() ?? "";
      const when = /^\d{4}-\d{2}-\d{2}/.test(day) ? date(`${day.slice(0, 10)}T00:00:00Z`) : null;
      const model = at(r, "model")?.trim();
      const t = ["input", "output", "cache_read", "cache_write"].map((c) => tokens(at(r, c)));
      if (!when || !model || t.some((x) => x === null)) {
        out.rowsSkipped++;
        continue;
      }
      const [input, output, cacheRead, cacheWrite] = t as number[];
      if (input! + output! + cacheRead! + cacheWrite! === 0) {
        out.rowsSkipped++;
        continue;
      }
      const identity = GITHUB_IDENTITY.map((c) => at(r, c) ?? "").join("\u001f");
      out.events.push(event("github-copilot", this.id, when, model, providerOf(model), key(identity), {
        input: input!, output: output!, cacheRead: cacheRead!, cacheWrite: cacheWrite!,
      }, { aggregated: true }));
    }
    out.notes.push("GitHub's AI usage report does not say whether input includes cached tokens; input is counted as given.");
    return out;
  },
};

// ---------------------------------------------------------------- Anthropic

function buckets(text: string): Json[] | null {
  try {
    const doc = obj(JSON.parse(text));
    return doc && Array.isArray(doc.data) ? doc.data.map(obj).filter((b): b is Json => b !== null) : null;
  } catch {
    return null;
  }
}

const NON_STANDARD = (v: unknown) => typeof v === "string" && v !== "standard" && v !== "default";

/**
 * Anthropic Admin API messages usage report (GET /v1/organizations/usage_report/messages) saved as
 * JSON: data[] buckets {starting_at, ending_at, results[]} with uncached_input_tokens,
 * cache_read_input_tokens, cache_creation {ephemeral_5m_input_tokens, ephemeral_1h_input_tokens},
 * output_tokens and, when grouped by model, model. Results without a model are skipped.
 */
export const anthropicUsageJson: ImportFormat = {
  id: "anthropic-usage-report-json", label: "Anthropic usage report (Admin API JSON)", tool: "anthropic-api",
  detect: (text) => buckets(text)?.some((b) => Array.isArray(b.results) && b.results.some((r) => obj(r) && "uncached_input_tokens" in (r as Json))) ?? false,
  parse(text) {
    const key = keyer("anthropic");
    const out: ParsedImport = { events: [], rowsSkipped: 0, notes: [] };
    let noModel = 0;
    for (const b of buckets(text) ?? []) {
      const when = date(b.starting_at);
      for (const raw of Array.isArray(b.results) ? b.results : []) {
        const r = obj(raw);
        const model = str(r?.model);
        if (!r || !when) {
          out.rowsSkipped++;
          continue;
        }
        if (!model) {
          noModel++;
          out.rowsSkipped++;
          continue;
        }
        const creation = obj(r.cache_creation);
        const w5 = count(creation?.ephemeral_5m_input_tokens);
        const w1h = count(creation?.ephemeral_1h_input_tokens);
        const t = { input: count(r.uncached_input_tokens), output: count(r.output_tokens), cacheRead: count(r.cache_read_input_tokens), cacheWrite: w5 + w1h, cacheWrite1h: w1h };
        if (t.input + t.output + t.cacheRead + t.cacheWrite === 0) {
          out.rowsSkipped++;
          continue;
        }
        const modes = [
          NON_STANDARD(r.service_tier) ? `service tier ${String(r.service_tier)}` : null,
          r.speed === "fast" ? "speed fast" : null,
        ].filter(Boolean);
        const identity = [b.starting_at, b.ending_at, model, r.workspace_id, r.api_key_id, r.account_id, r.service_account_id,
          r.service_tier, r.context_window, r.speed, r.inference_geo].map((v) => String(v ?? "")).join("\u001f");
        out.events.push(event("anthropic-api", this.id, when, model, "anthropic", key(identity), t, {
          aggregated: true, ...(modes.length ? { standardRateNote: modes.join(", ") } : {}),
        }));
      }
    }
    if (noModel) out.notes.push(`${noModel} result(s) without a model skipped: request the report with group_by[]=model.`);
    return out;
  },
};

// ---------------------------------------------------------------- OpenAI

/**
 * OpenAI completions usage (GET /v1/organization/usage/completions) saved as JSON: data[] buckets
 * {start_time, end_time (Unix seconds), results[]} of organization.usage.completions.result with
 * input_tokens (including cached and cache-write tokens), input_cached_tokens,
 * input_cache_write_tokens, output_tokens and, when grouped by model, model.
 */
export const openaiUsageJson: ImportFormat = {
  id: "openai-usage-completions-json", label: "OpenAI completions usage (API JSON)", tool: "openai-api",
  detect: (text) => buckets(text)?.some((b) => Array.isArray(b.results) && b.results.some((r) => obj(r)?.object === "organization.usage.completions.result")) ?? false,
  parse(text) {
    const key = keyer("openai");
    const out: ParsedImport = { events: [], rowsSkipped: 0, notes: [] };
    let noModel = 0;
    for (const b of buckets(text) ?? []) {
      const secs = count(b.start_time);
      for (const raw of Array.isArray(b.results) ? b.results : []) {
        const r = obj(raw);
        if (!r || r.object !== "organization.usage.completions.result" || !secs) {
          out.rowsSkipped++;
          continue;
        }
        const model = str(r.model);
        if (!model) {
          noModel++;
          out.rowsSkipped++;
          continue;
        }
        const input = count(r.input_tokens);
        const cacheRead = Math.min(count(r.input_cached_tokens), input);
        const cacheWrite = Math.min(count(r.input_cache_write_tokens), input - cacheRead);
        const t = { input: input - cacheRead - cacheWrite, output: count(r.output_tokens), cacheRead, cacheWrite };
        if (t.input + t.output + t.cacheRead + t.cacheWrite === 0) {
          out.rowsSkipped++;
          continue;
        }
        const modes = [r.batch === true ? "batch" : null, NON_STANDARD(r.service_tier) ? `service tier ${String(r.service_tier)}` : null].filter(Boolean);
        const identity = [b.start_time, b.end_time, model, r.project_id, r.user_id, r.api_key_id, r.batch, r.service_tier, r.api_source]
          .map((v) => String(v ?? "")).join("\u001f");
        out.events.push(event("openai-api", this.id, new Date(secs * 1000), model, "openai", key(identity), t, {
          aggregated: true, ...(modes.length ? { standardRateNote: modes.join(", ") } : {}),
        }));
      }
    }
    if (noModel) out.notes.push(`${noModel} result(s) without a model skipped: request the usage with group_by=model.`);
    return out;
  },
};

export const IMPORT_FORMATS: ImportFormat[] = [cursorCsv, githubAiUsageCsv, anthropicUsageJson, openaiUsageJson];

export function detectFormat(text: string, formats: ImportFormat[] = IMPORT_FORMATS): ImportFormat | null {
  return formats.find((f) => f.detect(text)) ?? null;
}

// ---------------------------------------------------------------- store

interface StoredEvent extends Omit<UsageEvent, "occurredAt"> {
  occurredAt: string;
}

interface StoreFile {
  version: 1;
  events: Record<string, StoredEvent>;
}

/** Imported records, one file per tool in the state directory. */
export interface ImportStore {
  load(tool: ImportToolId): Promise<UsageEvent[] | null>;
  /** Adds events not already stored; returns how many were new. */
  add(tool: ImportToolId, events: UsageEvent[]): Promise<{ added: number; duplicates: number }>;
  path(tool: ImportToolId): string;
}

export class FileImportStore implements ImportStore {
  constructor(private readonly fs: FileSystem, private readonly dir: string) {}

  path(tool: ImportToolId): string {
    return join(this.dir, `${tool}.json`);
  }

  private async file(tool: ImportToolId): Promise<StoreFile | null> {
    try {
      const f = JSON.parse(await this.fs.readText(this.path(tool))) as StoreFile;
      return f && typeof f.events === "object" ? f : null;
    } catch {
      return null;
    }
  }

  async load(tool: ImportToolId): Promise<UsageEvent[] | null> {
    const f = await this.file(tool);
    if (!f) return null;
    return Object.values(f.events).map((e) => ({ ...e, occurredAt: new Date(e.occurredAt) }));
  }

  async add(tool: ImportToolId, events: UsageEvent[]): Promise<{ added: number; duplicates: number }> {
    const f = (await this.file(tool)) ?? { version: 1, events: {} };
    let added = 0;
    for (const e of events) {
      if (f.events[e.dedupeKey]) continue;
      f.events[e.dedupeKey] = { ...e, occurredAt: e.occurredAt.toISOString() };
      added++;
    }
    await this.fs.writeText(this.path(tool), `${JSON.stringify(f)}\n`);
    return { added, duplicates: events.length - added };
  }
}

/** Records imported for one tool, read like a local log. */
export class ImportedSource implements LogSource {
  constructor(readonly id: ImportToolId, private readonly store: ImportStore) {}

  async read(options: ReadOptions): Promise<SourceResult> {
    const stats = emptyStats();
    stats.pathsChecked.push(this.store.path(this.id));
    const events = await this.store.load(this.id);
    if (!events) return { events: [], stats, notes: [] };
    stats.pathsFound.push(this.store.path(this.id));
    stats.filesRead = 1;
    const since = options.since?.getTime() ?? -Infinity;
    return { events: events.filter((e) => e.occurredAt.getTime() >= since), stats, notes: [] };
  }
}
