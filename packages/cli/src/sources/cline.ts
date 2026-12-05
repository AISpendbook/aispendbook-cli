/**
 * Cline 4.x sessions: <sessions dir>/<sessionId>/<sessionId>.messages.json, where the sessions dir is
 * $CLINE_SESSION_DATA_DIR, else $CLINE_DATA_DIR/sessions, else $CLINE_DIR/data/sessions, else
 * ~/.cline/data/sessions (every OS; the VS Code extension, CLI and JetBrains plugin share it).
 *
 * The file is {version: 1, sessionId, messages: [...]}. Each assistant message written after a model
 * call carries modelInfo {id, provider} and metrics {inputTokens, outputTokens, cacheReadTokens,
 * cacheWriteTokens, cost}: the usage of that one call (the difference in the session's usage across
 * it). inputTokens is the provider's total input, cache included, so cache reads and writes are split
 * out here. Messages are deduplicated by session and message id. Only ids, model, timestamps and
 * token counts are read.
 *
 * Cline 3.x tasks (ui_messages.json in the editor's globalStorage) are not read: they record no model
 * per request, and whether their input count includes the cache depends on the provider.
 */
import type { FileSystem, LogSource, ReadOptions, SourceResult, UsageEvent } from "../types.js";
import { checkRoot, count, emptyStats, obj, str, uncached } from "./util.js";

export class ClineSource implements LogSource {
  readonly id = "cline" as const;

  constructor(private readonly fs: FileSystem, private readonly sessionDirs: string[]) {}

  async read(options: ReadOptions): Promise<SourceResult> {
    const stats = emptyStats();
    const sinceMs = options.since?.getTime() ?? -Infinity;
    const byKey = new Map<string, UsageEvent>();
    for (const root of this.sessionDirs) {
      if (!(await checkRoot(this.fs, stats, root))) continue;
      for (const f of await this.fs.listFiles(root, (n) => n.endsWith(".messages.json"))) {
        if (f.mtimeMs < sinceMs) continue;
        let doc: Record<string, unknown> | null;
        try {
          doc = obj(JSON.parse(await this.fs.readText(f.path)));
        } catch {
          stats.filesSkipped++;
          continue;
        }
        stats.filesRead++;
        if (!doc || !Array.isArray(doc.messages)) {
          stats.linesSkipped++;
          continue;
        }
        const fileSession = str(doc.sessionId);
        doc.messages.forEach((raw, i) => {
          const m = obj(raw);
          if (!m) {
            stats.linesSkipped++;
            return;
          }
          if (m.role !== "assistant") return;
          const metrics = obj(m.metrics);
          if (!metrics) return; // no model call behind this message
          const ts = count(m.ts);
          if (!ts) {
            stats.linesSkipped++;
            return;
          }
          const u = uncached(count(metrics.inputTokens), count(metrics.cacheReadTokens), count(metrics.cacheWriteTokens));
          const output = count(metrics.outputTokens);
          if (u.input + u.cacheRead + u.cacheWrite + output === 0) {
            stats.nonApiSkipped++;
            return;
          }
          const sessionId = str(m.sessionId) ?? fileSession;
          const key = `${sessionId ?? "nosession"}:${str(m.id) ?? `ts${ts}:${i}`}`;
          if (byKey.has(key)) {
            stats.duplicates++;
            return;
          }
          const model = obj(m.modelInfo);
          byKey.set(key, {
            tool: "cline", provider: (str(model?.provider) ?? "unknown").toLowerCase(), model: str(model?.id) ?? "unknown",
            occurredAt: new Date(ts), dedupeKey: key, sessionId, project: "unknown",
            inputTokens: u.input, outputTokens: output, cacheReadTokens: u.cacheRead, cacheWriteTokens: u.cacheWrite,
            cacheWrite1hTokens: 0,
          });
        });
      }
    }
    return { events: [...byKey.values()], stats, notes: [] };
  }
}
