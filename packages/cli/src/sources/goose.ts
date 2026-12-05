/**
 * goose sessions database: <data dir>/sessions/sessions.db (SQLite), where the data dir is
 * ~/.local/share/goose (or $XDG_DATA_HOME/goose) on macOS and Linux, %APPDATA%\Block\goose\data on
 * Windows, and $GOOSE_PATH_ROOT/data when that is set.
 *
 * Table usage_ledger (goose 1.x, schema version 15 and later) holds one row per model request:
 * id, session_id, created_timestamp (Unix seconds), model, input_tokens, output_tokens,
 * cache_read_tokens, cache_write_tokens, cost_source. input_tokens includes the tokens read from or
 * written to the cache, so they are split out here. Rows with cost_source 'carried_forward' are a
 * session's totals from before the ledger existed (no model, stamped with the migration time): they
 * are not requests and are skipped. The provider comes from sessions.provider_name, the project from
 * sessions.working_dir. Only ids, model, timestamps and token counts are read.
 */
import { join } from "node:path";

import type { FileSystem, LogSource, ReadOptions, SourceResult, SqliteReader, UsageEvent } from "../types.js";
import { checkRoot, count, emptyStats, projectFromCwd, str, uncached } from "./util.js";

const LEDGER_SQL = `SELECT l.id, l.session_id, l.created_timestamp, l.model, l.input_tokens, l.output_tokens,
  l.cache_read_tokens, l.cache_write_tokens, l.cost_source, s.provider_name, s.working_dir
  FROM usage_ledger l LEFT JOIN sessions s ON s.id = l.session_id`;

export class GooseSource implements LogSource {
  readonly id = "goose" as const;

  constructor(private readonly fs: FileSystem, private readonly sqlite: SqliteReader, private readonly dataDirs: string[]) {}

  async read(options: ReadOptions): Promise<SourceResult> {
    const stats = emptyStats();
    const notes: string[] = [];
    const sinceMs = options.since?.getTime() ?? -Infinity;
    const byKey = new Map<string, UsageEvent>();
    const dbs: string[] = [];
    for (const dir of this.dataDirs) {
      const sessions = join(dir, "sessions");
      if (!(await checkRoot(this.fs, stats, sessions))) continue;
      const files = await this.fs.listFiles(sessions, (n) => n === "sessions.db");
      if (files.some((f) => f.path === join(sessions, "sessions.db"))) dbs.push(join(sessions, "sessions.db"));
    }
    if (dbs.length && !(await this.sqlite.available())) {
      stats.filesSkipped += dbs.length;
      notes.push(`${dbs.length} goose database(s) skipped: reading SQLite needs Node.js 22.13 or later.`);
      return { events: [], stats, notes };
    }
    for (const db of dbs) {
      let rows: Record<string, unknown>[];
      try {
        const tables = await this.sqlite.query(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'usage_ledger'");
        if (!tables.length) {
          stats.filesRead++;
          notes.push("A goose database without a usage ledger was found: goose before schema version 15 keeps session totals only, which are not read. Update goose to record per-request usage.");
          continue;
        }
        rows = await this.sqlite.query(db, LEDGER_SQL);
      } catch {
        stats.filesSkipped++;
        continue;
      }
      stats.filesRead++;
      for (const r of rows) {
        const model = str(r.model);
        if (r.cost_source === "carried_forward" || !model) {
          stats.nonApiSkipped++;
          continue;
        }
        const secs = count(r.created_timestamp);
        if (!secs) {
          stats.linesSkipped++;
          continue;
        }
        if (secs * 1000 < sinceMs) continue;
        const u = uncached(count(r.input_tokens), count(r.cache_read_tokens), count(r.cache_write_tokens));
        const output = count(r.output_tokens);
        if (u.input + u.cacheRead + u.cacheWrite + output === 0) {
          stats.nonApiSkipped++;
          continue;
        }
        const key = `${db}:${String(r.id)}`;
        if (byKey.has(key)) {
          stats.duplicates++;
          continue;
        }
        const cwd = str(r.working_dir);
        byKey.set(key, {
          tool: "goose", provider: (str(r.provider_name) ?? "unknown").toLowerCase(), model,
          occurredAt: new Date(secs * 1000), dedupeKey: `ledger:${String(r.session_id)}:${String(r.id)}`,
          sessionId: str(r.session_id), project: cwd ? projectFromCwd(cwd) : "unknown",
          inputTokens: u.input, outputTokens: output, cacheReadTokens: u.cacheRead, cacheWriteTokens: u.cacheWrite,
          cacheWrite1hTokens: 0,
        });
      }
    }
    return { events: [...byKey.values()], stats, notes };
  }
}
