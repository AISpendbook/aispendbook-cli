/**
 * OpenAI Codex CLI rollouts: $CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl, and archived ones in
 * $CODEX_HOME/archived_sessions (plain or zstd-compressed .jsonl.zst).
 *
 * Lines are {timestamp, type, payload}. session_meta gives the session id, cwd and model provider;
 * turn_context gives the model of each turn (turn_id). Usage comes from one of two record kinds:
 *   - token_usage_record (newer Codex): one per model response, with response_id, turn_id and usage.
 *   - event_msg / token_count (all versions): info.last_token_usage and the cumulative
 *     info.total_token_usage. The same count is often emitted twice; a repeat of the previous
 *     cumulative total is a duplicate.
 * A file with token_usage_record lines is read from those only, so a response is never counted twice.
 * OpenAI usage counts cached (and cache-write) tokens inside input_tokens; they are split out here.
 */
import { join } from "node:path";

import type { FileSystem, LogSource, ReadOptions, SourceResult, SourceStats, UsageEvent } from "../types.js";
import { checkRoot, count, date, emptyStats, jsonLines, obj, projectFromCwd, str, type Json } from "./util.js";

const ROLLOUT = /^rollout-.*\.jsonl(\.zst)?$/;

export class CodexSource implements LogSource {
  readonly id = "codex" as const;

  constructor(private readonly fs: FileSystem, private readonly codexHome: string) {}

  async read(options: ReadOptions): Promise<SourceResult> {
    const stats = emptyStats();
    const notes: string[] = [];
    const byKey = new Map<string, UsageEvent>();
    const sinceMs = options.since?.getTime() ?? -Infinity;
    let noDecoder = 0;
    for (const sub of ["sessions", "archived_sessions"]) {
      if (!(await checkRoot(this.fs, stats, join(this.codexHome, sub)))) continue;
      const files = await this.fs.listFiles(join(this.codexHome, sub), (n) => ROLLOUT.test(n));
      for (const f of files) {
        if (f.mtimeMs < sinceMs) continue;
        let text: string | null;
        try {
          text = f.path.endsWith(".zst") ? await this.fs.readZstdText(f.path) : await this.fs.readText(f.path);
        } catch {
          stats.filesSkipped++;
          continue;
        }
        if (text === null) {
          noDecoder++;
          stats.filesSkipped++;
          continue;
        }
        stats.filesRead++;
        for (const ev of parseRollout(text, stats)) {
          if (byKey.has(ev.dedupeKey)) stats.duplicates++;
          else byKey.set(ev.dedupeKey, ev);
        }
      }
    }
    if (noDecoder) {
      notes.push(`${noDecoder} compressed Codex session file(s) (.jsonl.zst) skipped: reading them needs Node.js 22.15 or later.`);
    }
    return { events: [...byKey.values()], stats, notes };
  }
}

interface Usage {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
}

function usageOf(v: unknown): Usage | null {
  const u = obj(v);
  if (!u) return null;
  return {
    input: count(u.input_tokens),
    cached: count(u.cached_input_tokens),
    cacheWrite: count(u.cache_write_input_tokens),
    output: count(u.output_tokens),
  };
}

function sameUsage(a: Json | null, b: Json | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Usage events of one rollout file. */
export function parseRollout(text: string, stats: SourceStats): UsageEvent[] {
  let sessionId: string | null = null;
  let cwd: string | null = null;
  let provider = "openai";
  let currentModel: string | null = null;
  const turnModel = new Map<string, string>();
  const records: { at: Date; responseId: string; turnId: string | null; usage: Usage }[] = [];
  const counts: { at: Date; key: string; usage: Usage; model: string | null }[] = [];
  let prevTotal: Json | null = null;

  for (const line of jsonLines(text, stats)) {
    const payload = obj(line.payload);
    const at = date(line.timestamp);
    switch (line.type) {
      case "session_meta":
        sessionId = str(payload?.id) ?? sessionId;
        cwd = str(payload?.cwd) ?? cwd;
        provider = str(payload?.model_provider)?.toLowerCase() ?? provider;
        break;
      case "turn_context": {
        const model = str(payload?.model);
        if (model) {
          currentModel = model;
          const turn = str(payload?.turn_id);
          if (turn) turnModel.set(turn, model);
        }
        cwd = cwd ?? str(payload?.cwd);
        break;
      }
      case "token_usage_record": {
        const responseId = str(payload?.response_id);
        const usage = usageOf(payload?.usage);
        if (!responseId || !usage || !at) {
          stats.linesSkipped++;
          break;
        }
        records.push({ at, responseId, turnId: str(payload?.turn_id), usage });
        // A record without a turn_context of its own is priced with the model in effect.
        if (payload?.turn_id && currentModel && !turnModel.has(String(payload.turn_id))) {
          turnModel.set(String(payload.turn_id), currentModel);
        }
        break;
      }
      case "event_msg": {
        if (payload?.type !== "token_count") break;
        const info = obj(payload.info);
        if (!info) break; // rate-limit only update, no usage
        const total = obj(info.total_token_usage);
        const last = usageOf(info.last_token_usage);
        if (!at || !last) {
          stats.linesSkipped++;
          break;
        }
        if (total && sameUsage(total, prevTotal)) {
          stats.duplicates++;
          break;
        }
        prevTotal = total;
        const key = `tc:${line.timestamp}:${JSON.stringify(info.last_token_usage)}:${JSON.stringify(total)}`;
        counts.push({ at, key, usage: last, model: currentModel });
        break;
      }
      default:
        break;
    }
  }

  const project = cwd ? projectFromCwd(cwd) : "unknown";
  const make = (at: Date, key: string, model: string | null, u: Usage): UsageEvent | null => {
    if (!model) {
      stats.linesSkipped++;
      return null;
    }
    const cacheRead = Math.min(u.cached, u.input);
    const cacheWrite = Math.min(u.cacheWrite, u.input - cacheRead);
    return {
      tool: "codex", provider, model, occurredAt: at, dedupeKey: key, sessionId, project,
      inputTokens: u.input - cacheRead - cacheWrite, outputTokens: u.output, cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite, cacheWrite1hTokens: 0,
    };
  };
  const events: (UsageEvent | null)[] = records.length
    ? records.map((r) => make(r.at, `resp:${r.responseId}`, (r.turnId && turnModel.get(r.turnId)) || currentModel, r.usage))
    : counts.map((c) => make(c.at, c.key, c.model, c.usage));
  return events.filter((e): e is UsageEvent => e !== null);
}
