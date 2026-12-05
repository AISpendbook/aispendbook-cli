/** Reading every selected source for a date range, and the totals tables of `report` and the MCP tool. */
import { formatUsd, type PriceBook } from "./pricing.js";
import { inRange, localDay, type DateRange } from "./range.js";
import type { LogSource, SourceStats, ToolId, UsageEvent } from "./types.js";

export const GROUPINGS = ["day", "project", "model", "tool"] as const;
export type Grouping = (typeof GROUPINGS)[number];

export const PRICE_BASIS =
  "API-equivalent cost: an estimate at public list prices per token, not a bill. Plans with a flat fee " +
  "(such as Claude Pro or Max, or ChatGPT plans that include Codex) are not billed per token.";

export interface CollectedUsage {
  events: UsageEvent[];
  sources: Record<string, SourceStats>;
  notes: string[];
}

export async function collectUsage(sources: LogSource[], range: DateRange): Promise<CollectedUsage> {
  const events: UsageEvent[] = [];
  const stats: Record<string, SourceStats> = {};
  const notes: string[] = [];
  for (const s of sources) {
    const r = await s.read({ since: range.since });
    stats[s.id] = r.stats;
    notes.push(...r.notes);
    for (const e of r.events) if (inRange(e.occurredAt, range)) events.push(e);
  }
  events.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
  return { events, sources: stats, notes };
}

export interface ReportRow {
  key: string;
  requests: number;
  inputTokens: number; // uncached
  cacheWriteTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  costMicros: number; // priced requests only
  unpricedRequests: number;
  partialRequests: number;
}

export interface Report {
  by: Grouping;
  since: string;
  until: string | null;
  basis: string;
  rows: ReportRow[];
  totals: ReportRow;
  unpricedModels: string[];
  sources: Record<string, SourceStats>;
  notes: string[];
}

function emptyRow(key: string): ReportRow {
  return {
    key, requests: 0, inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0,
    totalTokens: 0, costMicros: 0, unpricedRequests: 0, partialRequests: 0,
  };
}

function keyOf(e: UsageEvent, by: Grouping): string {
  switch (by) {
    case "day":
      return localDay(e.occurredAt);
    case "project":
      return e.project;
    case "model":
      return e.model;
    case "tool":
      return e.tool;
  }
}

export function buildReport(usage: CollectedUsage, prices: PriceBook, by: Grouping, range: DateRange): Report {
  const rows = new Map<string, ReportRow>();
  const totals = emptyRow("total");
  const unpriced = new Set<string>();
  for (const e of usage.events) {
    const key = keyOf(e, by);
    const row = rows.get(key) ?? emptyRow(key);
    rows.set(key, row);
    const cost = prices.cost(e);
    if (cost.costMicros === null) unpriced.add(`${e.provider}/${e.model}`);
    for (const r of [row, totals]) {
      r.requests++;
      r.inputTokens += e.inputTokens;
      r.cacheWriteTokens += e.cacheWriteTokens;
      r.cacheReadTokens += e.cacheReadTokens;
      r.outputTokens += e.outputTokens;
      r.totalTokens += e.inputTokens + e.cacheWriteTokens + e.cacheReadTokens + e.outputTokens;
      if (cost.costMicros === null) r.unpricedRequests++;
      else r.costMicros += cost.costMicros;
      if (cost.partial) r.partialRequests++;
    }
  }
  const sorted = [...rows.values()].sort((a, b) =>
    by === "day" ? a.key.localeCompare(b.key) : b.costMicros - a.costMicros || b.totalTokens - a.totalTokens,
  );
  const lastDay = range.until ? new Date(range.until.getTime() - 1) : null;
  return {
    by, since: localDay(range.since), until: lastDay ? localDay(lastDay) : null, basis: PRICE_BASIS,
    rows: sorted, totals, unpricedModels: [...unpriced].sort(), sources: usage.sources, notes: usage.notes,
  };
}

const n = (v: number) => v.toLocaleString("en-US");

export function formatTable(report: Report): string {
  const head = [report.by, "requests", "input", "cache write", "cache read", "output", "total tokens", "cost (list)"];
  const line = (r: ReportRow) => [
    r.key, n(r.requests), n(r.inputTokens), n(r.cacheWriteTokens), n(r.cacheReadTokens), n(r.outputTokens),
    n(r.totalTokens),
    r.unpricedRequests === r.requests ? "unpriced *" : formatUsd(r.costMicros) + (r.unpricedRequests ? " *" : ""),
  ];
  const body = [head, ...report.rows.map(line), line(report.totals)];
  const widths = head.map((_, i) => Math.max(...body.map((cells) => (cells[i] as string).length)));
  const fmt = (cells: string[]) => cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join("  ");
  const rule = widths.map((w) => "-".repeat(w)).join("  ");
  const out = [
    `AI coding tool usage, ${report.since} to ${report.until ?? "now"}, by ${report.by}`,
    "",
    fmt(head),
    rule,
    ...report.rows.map((r) => fmt(line(r))),
    rule,
    fmt(line(report.totals)),
    "",
    totalsLine(report),
    `Input is uncached input. ${report.basis}`,
  ];
  if (report.totals.unpricedRequests) {
    out.push(`* ${n(report.totals.unpricedRequests)} request(s) have no list price and are not in the cost: ${report.unpricedModels.join(", ")}`);
  }
  if (report.totals.partialRequests) {
    out.push(`${n(report.totals.partialRequests)} request(s) used a mode or token type without its own list price; the standard rate was used or those tokens were left out.`);
  }
  return out.join("\n"); // report.notes are printed with the coverage
}

export function totalsLine(report: Report): string {
  const t = report.totals;
  return `Total: ${n(t.requests)} requests, ${n(t.totalTokens)} tokens, ${formatUsd(t.costMicros)} API-equivalent cost at list prices (estimate).`;
}

export function filterTools(sources: LogSource[], tools: ToolId[] | null): LogSource[] {
  return tools ? sources.filter((s) => tools.includes(s.id)) : sources;
}
