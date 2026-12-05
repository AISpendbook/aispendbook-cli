/**
 * Prompt chains of Claude Code requests, for the cache audit.
 *
 * Every transcript line has a uuid and a parentUuid; following the parents from a request gives the
 * messages that were sent before it. Each line's content is hashed (SHA-256) together with its
 * parent's hash, so a request's prefix hash names everything sent before it, and two requests with the
 * same hash at some point sent the same messages up to there. Hashing happens in memory: no content is
 * kept, printed or uploaded, only the hashes, ids and token counts.
 *
 * For each request the nearest earlier request on its chain is its "previous" request: that request's
 * whole prompt (its messages) was sent again, verbatim, at the start of this one. The system prompt and
 * tool definitions are not in the transcript, so they are not part of the hash.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";

import type { FileSystem, ReadOptions, SourceStats } from "../types.js";
import { toEvent } from "./claude-code.js";
import { emptyStats, jsonLines, str } from "./util.js";

export interface PromptLink {
  key: string; // the request's dedupe key (message id : request id)
  model: string;
  at: Date;
  sessionId: string | null;
  inputTokens: number; // uncached
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheWrite1hTokens: number;
  /** Hash of every message before this request. */
  prefixHash: string;
  /** The nearest earlier request on the same chain, whose prompt this one repeats; null if none. */
  previous: string | null;
}

export interface PromptChainSource {
  read(options: ReadOptions): Promise<{ links: PromptLink[]; stats: SourceStats }>;
}

interface Node {
  parent: string | null;
  contentHash: string;
  requestKey: string | null; // set on assistant lines
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export class ClaudePromptChainSource implements PromptChainSource {
  constructor(private readonly fs: FileSystem, private readonly configDirs: string[]) {}

  async read(options: ReadOptions): Promise<{ links: PromptLink[]; stats: SourceStats }> {
    const stats = emptyStats();
    const links = new Map<string, PromptLink>();
    const sinceMs = options.since?.getTime() ?? -Infinity;
    for (const dir of this.configDirs) {
      const files = await this.fs.listFiles(join(dir, "projects"), (n) => n.endsWith(".jsonl"));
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
        for (const l of chainLinks(text, stats)) {
          if (links.has(l.key)) stats.duplicates++;
          else links.set(l.key, l);
        }
      }
    }
    return { links: [...links.values()].sort((a, b) => a.at.getTime() - b.at.getTime()), stats };
  }
}

/** Links of one transcript file. */
export function chainLinks(text: string, stats: SourceStats): PromptLink[] {
  const nodes = new Map<string, Node>();
  const firstLine = new Map<string, { parent: string | null; event: Exclude<ReturnType<typeof toEvent>, null | "skip"> }>();
  for (const line of jsonLines(text, stats)) {
    const uuid = str(line.uuid);
    if (!uuid) continue;
    const payload = line.message ?? line.attachment ?? line.content ?? null;
    const node: Node = { parent: str(line.parentUuid), contentHash: sha(`${String(line.type)}\u0000${JSON.stringify(payload)}`), requestKey: null };
    nodes.set(uuid, node);
    if (line.type !== "assistant") continue;
    const ev = toEvent(line, "");
    if (!ev || ev === "skip") continue;
    node.requestKey = ev.dedupeKey;
    if (!firstLine.has(ev.dedupeKey)) firstLine.set(ev.dedupeKey, { parent: node.parent, event: ev });
  }

  const memo = new Map<string, string>();
  const chainHash = (uuid: string | null): string => {
    const path: string[] = [];
    let cur = uuid;
    while (cur && !memo.has(cur) && nodes.has(cur) && path.length <= nodes.size) {
      path.push(cur);
      cur = nodes.get(cur)!.parent;
    }
    let h = cur && memo.has(cur) ? memo.get(cur)! : "";
    for (let i = path.length - 1; i >= 0; i--) {
      h = sha(`${h}\u0000${nodes.get(path[i]!)!.contentHash}`);
      memo.set(path[i]!, h);
    }
    return h;
  };

  const out: PromptLink[] = [];
  for (const [key, { parent, event: e }] of firstLine) {
    let previous: string | null = null;
    let cur = parent;
    for (let steps = 0; cur && steps <= nodes.size; steps++) {
      const n = nodes.get(cur);
      if (!n) break;
      if (n.requestKey && n.requestKey !== key) {
        previous = n.requestKey;
        break;
      }
      cur = n.parent;
    }
    out.push({
      key, model: e.model, at: e.occurredAt, sessionId: e.sessionId, inputTokens: e.inputTokens,
      cacheReadTokens: e.cacheReadTokens, cacheWriteTokens: e.cacheWriteTokens, cacheWrite1hTokens: e.cacheWrite1hTokens,
      prefixHash: chainHash(parent), previous,
    });
  }
  return out;
}
