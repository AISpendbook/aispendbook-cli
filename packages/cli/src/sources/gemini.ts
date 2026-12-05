/**
 * Gemini CLI chat recordings: ~/.gemini/tmp/<project id>/chats/ (subagent sessions in a subfolder).
 *
 * Current versions append JSON Lines (session-*.jsonl): a metadata line {sessionId, projectHash,
 * directories, ...}, one line per message, and update lines {"$set"}, {"$patch"} or {"$rewindTo"}.
 * Older versions wrote one JSON object {sessionId, projectHash, messages: [...]} (session-*.json).
 * A message of type "gemini" carries model and tokens {input, output, cached, thoughts, tool, total},
 * copied from the API usage metadata: input = promptTokenCount (which includes the cached tokens),
 * output = candidatesTokenCount, thoughts = thoughtsTokenCount (billed as output),
 * tool = toolUsePromptTokenCount (billed as input). A message written again under the same id
 * replaces the earlier copy. Only ids, model, timestamps and token counts are read.
 */
import { relative, sep } from "node:path";

import type { FileSystem, LogSource, ReadOptions, SourceResult, SourceStats, UsageEvent } from "../types.js";
import { baseName, checkRoot, count, date, emptyStats, jsonLines, obj, str, type Json } from "./util.js";

const LEGACY_HASH = /^[0-9a-f]{64}$/;

export class GeminiSource implements LogSource {
  readonly id = "gemini" as const;

  constructor(private readonly fs: FileSystem, private readonly tmpDirs: string[]) {}

  async read(options: ReadOptions): Promise<SourceResult> {
    const stats = emptyStats();
    const byKey = new Map<string, UsageEvent>();
    const sinceMs = options.since?.getTime() ?? -Infinity;
    for (const tmp of this.tmpDirs) {
      if (!(await checkRoot(this.fs, stats, tmp))) continue;
      const files = await this.fs.listFiles(tmp, (n) => /\.jsonl?$/.test(n));
      for (const f of files) {
        const parts = relative(tmp, f.path).split(sep);
        if (parts.length < 3 || parts[1] !== "chats" || f.mtimeMs < sinceMs) continue;
        let text: string;
        try {
          text = await this.fs.readText(f.path);
        } catch {
          stats.filesSkipped++;
          continue;
        }
        stats.filesRead++;
        for (const ev of parseChat(text, f.path.endsWith(".jsonl"), parts[0] ?? "unknown", stats)) {
          if (byKey.has(ev.dedupeKey)) stats.duplicates++;
          byKey.set(ev.dedupeKey, ev);
        }
      }
    }
    return { events: [...byKey.values()], stats, notes: [] };
  }
}

/** Usage events of one chat file (JSON Lines, or the legacy single JSON object). */
export function parseChat(text: string, isJsonl: boolean, projectId: string, stats: SourceStats): UsageEvent[] {
  let meta: Json = {};
  const messages = new Map<string, Json>();
  const put = (m: Json) => {
    const id = str(m.id);
    if (!id) return;
    if (messages.has(id)) stats.duplicates++;
    messages.set(id, { ...(messages.get(id) ?? {}), ...m });
  };

  if (isJsonl) {
    for (const line of jsonLines(text, stats)) {
      if ("$set" in line || "$rewindTo" in line) continue; // metadata edits; rewound turns were still billed
      if ("$patch" in line) {
        const updates = obj(line.$patch)?.updates;
        const list = Array.isArray(updates) ? updates : Object.entries(obj(updates) ?? {}).map(([id, v]) => ({ ...obj(v), id }));
        for (const u of list) {
          const m = obj(u);
          if (m && str(m.id) && messages.has(String(m.id))) put(m);
        }
        continue;
      }
      if (str(line.type) && str(line.id)) put(line);
      else if (str(line.sessionId)) meta = line;
      else stats.linesSkipped++;
    }
  } else {
    let doc: Json | null = null;
    try {
      doc = obj(JSON.parse(text));
    } catch {
      doc = null;
    }
    if (!doc || !Array.isArray(doc.messages)) {
      stats.linesSkipped++;
      return [];
    }
    meta = doc;
    for (const m of doc.messages) {
      const o = obj(m);
      if (o) put(o);
      else stats.linesSkipped++;
    }
  }

  const sessionId = str(meta.sessionId);
  const dirs = Array.isArray(meta.directories) ? meta.directories.filter((d): d is string => typeof d === "string") : [];
  const project = !LEGACY_HASH.test(projectId) ? projectId : dirs[0] ? baseName(dirs[0]) : `gemini-${projectId.slice(0, 8)}`;
  const events: UsageEvent[] = [];
  for (const [id, m] of messages) {
    if (m.type !== "gemini") continue;
    const tokens = obj(m.tokens);
    const at = date(m.timestamp);
    if (!tokens || !at) {
      if (!tokens) continue; // a message with no usage (e.g. cancelled before a response)
      stats.linesSkipped++;
      continue;
    }
    const input = count(tokens.input);
    const cached = Math.min(count(tokens.cached), input);
    events.push({
      tool: "gemini",
      provider: "google",
      model: str(m.model) ?? "unknown",
      occurredAt: at,
      dedupeKey: `${sessionId ?? "nosession"}:${id}`,
      sessionId,
      project,
      inputTokens: input - cached + count(tokens.tool),
      outputTokens: count(tokens.output) + count(tokens.thoughts),
      cacheReadTokens: cached,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: 0,
    });
  }
  return events;
}
