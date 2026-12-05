/**
 * Claude Code transcripts: <config dir>/projects/<encoded project dir>/**\/*.jsonl.
 *
 * Assistant lines carry message.id, message.model and message.usage. Claude Code writes one line per
 * content block of a response, each with the same message id and usage, and the same message can also
 * appear in more than one file (a resumed session, a subagent transcript), so records are deduped
 * globally by message id + requestId. Where the copies differ, the one with the most output tokens
 * (the final count of a streamed response) is kept. Only usage fields are read.
 */
import { join, relative, sep } from "node:path";

import type { FileSystem, LogSource, ReadOptions, SourceResult, UsageEvent } from "../types.js";
import { checkRoot, count, date, emptyStats, jsonLines, obj, projectFromCwd, str } from "./util.js";

const SYNTHETIC_MODEL = /^<.*>$/; // "<synthetic>": local messages that never reached a model
const STANDARD = new Set(["standard", "default"]);

export class ClaudeCodeSource implements LogSource {
  readonly id = "claude-code" as const;

  constructor(private readonly fs: FileSystem, private readonly configDirs: string[]) {}

  async read(options: ReadOptions): Promise<SourceResult> {
    const stats = emptyStats();
    const byKey = new Map<string, UsageEvent>();
    const sinceMs = options.since?.getTime() ?? -Infinity;
    const synthetic = new Set<string>();
    for (const dir of this.configDirs) {
      const root = join(dir, "projects");
      if (!(await checkRoot(this.fs, stats, root))) continue;
      const files = await this.fs.listFiles(root, (n) => n.endsWith(".jsonl"));
      for (const f of files) {
        if (f.mtimeMs < sinceMs) continue;
        let text: string;
        try {
          text = await this.fs.readText(f.path);
        } catch {
          stats.filesSkipped++;
          continue;
        }
        stats.filesRead++;
        const projectDir = relative(root, f.path).split(sep)[0] ?? "unknown";
        for (const line of jsonLines(text, stats)) {
          if (line.type !== "assistant") continue;
          const ev = toEvent(line, projectDir);
          if (!ev) {
            stats.linesSkipped++;
            continue;
          }
          if (ev === "skip") {
            synthetic.add(`${str(obj(line.message)?.id)}:${str(line.requestId) ?? ""}`);
            continue;
          }
          const prev = byKey.get(ev.dedupeKey);
          if (prev) {
            stats.duplicates++;
            if (ev.outputTokens > prev.outputTokens) byKey.set(ev.dedupeKey, ev);
          } else {
            byKey.set(ev.dedupeKey, ev);
          }
        }
      }
    }
    stats.nonApiSkipped = synthetic.size;
    return { events: [...byKey.values()], stats, notes: [] };
  }
}

/** An event, "skip" for a line that is valid but not billable, or null for an unknown shape. */
export function toEvent(line: Record<string, unknown>, projectDir: string): UsageEvent | "skip" | null {
  const message = obj(line.message);
  const usage = obj(message?.usage);
  const id = str(message?.id);
  const model = str(message?.model);
  const at = date(line.timestamp);
  if (!message || !usage || !id || !model || !at) return null;
  if (SYNTHETIC_MODEL.test(model)) return "skip";
  const creation = obj(usage.cache_creation);
  const w5 = count(creation?.ephemeral_5m_input_tokens);
  const w1h = count(creation?.ephemeral_1h_input_tokens);
  const writes = Math.max(count(usage.cache_creation_input_tokens), w5 + w1h);
  const requestId = str(line.requestId) ?? "";
  const notes: string[] = [];
  const speed = str(usage.speed);
  if (speed && !STANDARD.has(speed)) notes.push(`speed ${speed}`);
  const tier = str(usage.service_tier);
  if (tier && !STANDARD.has(tier)) notes.push(`service tier ${tier}`);
  const cwd = str(line.cwd);
  return {
    tool: "claude-code",
    provider: "anthropic",
    model,
    occurredAt: at,
    dedupeKey: `${id}:${requestId}`,
    sessionId: str(line.sessionId),
    project: cwd ? projectFromCwd(cwd) : projectDir,
    inputTokens: count(usage.input_tokens),
    outputTokens: count(usage.output_tokens),
    cacheReadTokens: count(usage.cache_read_input_tokens),
    cacheWriteTokens: writes,
    cacheWrite1hTokens: Math.min(w1h, writes),
    ...(notes.length ? { standardRateNote: notes.join(", ") } : {}),
  };
}
