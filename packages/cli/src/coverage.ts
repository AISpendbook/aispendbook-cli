/**
 * Coverage: which tools were found, what was read from each, and what could not be counted.
 * Printed under every report and cache audit, in their --json output, and alone by `aispendbook doctor`.
 */
import type { NoTokenTool } from "./config.js";
import type { PriceBook } from "./pricing.js";
import type { CollectedUsage } from "./report.js";
import { IMPORT_TOOLS, type FileSystem, type ToolId } from "./types.js";
import { cmd } from "./command.js";

export const TOOL_NAMES: Record<ToolId, string> = {
  "claude-code": "Claude Code",
  codex: "OpenAI Codex",
  gemini: "Gemini CLI",
  opencode: "opencode",
  goose: "goose",
  cline: "Cline",
  cursor: "Cursor (imported)",
  "github-copilot": "GitHub Copilot (imported)",
  "anthropic-api": "Anthropic API (imported)",
  "openai-api": "OpenAI API (imported)",
};

export interface ToolCoverage {
  tool: ToolId;
  name: string;
  kind: "local log" | "import";
  found: boolean;
  pathsChecked: string[];
  pathsFound: string[];
  filesRead: number;
  filesSkipped: number;
  records: number; // in the selected date range
  duplicatesRemoved: number;
  nonApiSkipped: number;
  malformedSkipped: number;
  unpricedRecords: number;
  unpricedModels: string[];
}

export interface InstalledWithoutTokens {
  tool: string;
  name: string;
  pathsFound: string[];
  reason: string;
  howTo: string;
}

export interface Coverage {
  tools: ToolCoverage[];
  installedWithoutTokens: InstalledWithoutTokens[];
  warnings: string[];
  /** Why files were skipped (for example a Node.js without zstd or SQLite support). */
  notes: string[];
}

/** Finds tools that store no usable token counts, by their folders. */
export interface NoTokenToolDetector {
  detect(): Promise<InstalledWithoutTokens[]>;
}

export class PathNoTokenToolDetector implements NoTokenToolDetector {
  constructor(private readonly fs: FileSystem, private readonly tools: NoTokenTool[]) {}

  async detect(): Promise<InstalledWithoutTokens[]> {
    const out: InstalledWithoutTokens[] = [];
    for (const t of this.tools) {
      const found: string[] = [];
      for (const p of t.paths) if (await this.fs.isDirectory(p)) found.push(p);
      if (found.length) out.push({ tool: t.tool, name: t.name, pathsFound: found, reason: t.reason, howTo: t.howTo });
    }
    return out;
  }
}

const OVERLAP: [ToolId, ToolId][] = [["anthropic-api", "claude-code"], ["openai-api", "codex"]];

export function buildCoverage(usage: CollectedUsage, prices: PriceBook, installed: InstalledWithoutTokens[]): Coverage {
  const tools: ToolCoverage[] = [];
  for (const [id, s] of Object.entries(usage.sources) as [ToolId, CollectedUsage["sources"][string]][]) {
    const events = usage.events.filter((e) => e.tool === id);
    const unpriced = new Set<string>();
    let unpricedRecords = 0;
    for (const e of events) {
      if (prices.cost(e).costMicros === null) {
        unpricedRecords++;
        unpriced.add(`${e.provider}/${e.model}`);
      }
    }
    tools.push({
      tool: id, name: TOOL_NAMES[id] ?? id, kind: (IMPORT_TOOLS as readonly string[]).includes(id) ? "import" : "local log",
      found: s.pathsFound.length > 0, pathsChecked: s.pathsChecked, pathsFound: s.pathsFound,
      filesRead: s.filesRead, filesSkipped: s.filesSkipped, records: events.length, duplicatesRemoved: s.duplicates,
      nonApiSkipped: s.nonApiSkipped, malformedSkipped: s.linesSkipped, unpricedRecords, unpricedModels: [...unpriced].sort(),
    });
  }
  const has = (t: ToolId) => tools.some((c) => c.tool === t && c.records > 0);
  const warnings = OVERLAP.filter(([imp, local]) => has(imp) && has(local)).map(([imp, local]) =>
    `${TOOL_NAMES[imp]} and ${TOOL_NAMES[local]} are both counted: ${TOOL_NAMES[local]} requests made with an API key of the same organization appear in both. Compare them with --source.`);
  // A tool whose official export was imported is counted; it is not listed as missing.
  return { tools, installedWithoutTokens: installed.filter((i) => !has(i.tool as ToolId)), warnings, notes: usage.notes };
}

const n = (v: number) => v.toLocaleString("en-US");

export function formatCoverage(c: Coverage): string {
  const out = ["Coverage:"];
  for (const t of c.tools) {
    if (!t.found) {
      if (t.kind === "local log") out.push(`  ${t.name}: not found (checked ${t.pathsChecked.join(", ") || "no path"})`);
      continue;
    }
    const parts = [
      `${n(t.filesRead)} file(s) read`, `${n(t.records)} record(s) counted`, `${n(t.duplicatesRemoved)} duplicate(s) removed`,
      `${n(t.nonApiSkipped)} non-API or synthetic entr${t.nonApiSkipped === 1 ? "y" : "ies"} skipped`,
    ];
    if (t.malformedSkipped) parts.push(`${n(t.malformedSkipped)} unreadable line(s) skipped`);
    if (t.filesSkipped) parts.push(`${n(t.filesSkipped)} file(s) not readable`);
    out.push(`  ${t.name}: found (${t.pathsFound.join(", ")}); ${parts.join(", ")}`);
    if (t.unpricedModels.length) out.push(`    ${n(t.unpricedRecords)} record(s) without a known list price: ${t.unpricedModels.join(", ")}`);
  }
  const imports = c.tools.filter((t) => t.kind === "import" && !t.found);
  if (imports.length === c.tools.filter((t) => t.kind === "import").length && imports.length) {
    out.push(`  Imports: none (add official usage exports with: ${cmd("import <file>")})`);
  }
  if (c.installedWithoutTokens.length) {
    out.push("Installed, but no token counts are stored locally:");
    for (const t of c.installedWithoutTokens) {
      out.push(`  ${t.name} (${t.pathsFound.join(", ")}): ${t.reason}.`);
      out.push(`    To count it: ${t.howTo}`);
    }
  }
  out.push(...c.notes.map((x) => `Note: ${x}`));
  out.push(...c.warnings.map((w) => `Warning: ${w}`));
  return out.join("\n");
}
