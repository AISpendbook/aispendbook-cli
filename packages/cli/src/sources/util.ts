/** Defensive helpers shared by the log parsers. */
import type { SourceStats } from "../types.js";

export type Json = Record<string, unknown>;

export function obj(v: unknown): Json | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
}

export function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** A non-negative integer token count, or 0. */
export function count(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

export function date(v: unknown): Date | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Parse JSON Lines; a line that is not a JSON object is counted as skipped. */
export function* jsonLines(text: string, stats: SourceStats): Generator<Json> {
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(t);
    } catch {
      stats.linesSkipped++;
      continue;
    }
    const o = obj(parsed);
    if (o) yield o;
    else stats.linesSkipped++;
  }
}

export function emptyStats(): SourceStats {
  return { filesRead: 0, filesSkipped: 0, linesSkipped: 0, duplicates: 0, nonApiSkipped: 0, pathsChecked: [], pathsFound: [] };
}

/** The last path segment of a POSIX or Windows path. */
export function baseName(p: string): string {
  const parts = p.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || p;
}

/**
 * A readable project name for a working directory. A git worktree that a tool keeps inside the
 * project (".../<project>/.claude/worktrees/<name>") belongs to that project.
 */
export function projectFromCwd(cwd: string): string {
  const m = cwd.match(/^(.*?)[\\/]\.(?:claude|codex|gemini)[\\/]worktrees[\\/]/);
  return baseName(m ? m[1] : cwd);
}

/** Record a root directory as checked, and as found when it exists. */
export async function checkRoot(fs: { isDirectory(p: string): Promise<boolean> }, stats: SourceStats, root: string): Promise<boolean> {
  if (!stats.pathsChecked.includes(root)) stats.pathsChecked.push(root);
  const found = await fs.isDirectory(root);
  if (found && !stats.pathsFound.includes(root)) stats.pathsFound.push(root);
  return found;
}

/** Uncached input when a tool's input count includes cache reads and writes. */
export function uncached(input: number, cacheRead: number, cacheWrite: number): { input: number; cacheRead: number; cacheWrite: number } {
  const read = Math.min(cacheRead, input);
  const write = Math.min(cacheWrite, input - read);
  return { input: input - read - write, cacheRead: read, cacheWrite: write };
}
