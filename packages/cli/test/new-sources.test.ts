/**
 * Readers added in 0.2.0 (opencode, goose, Cline 4.x), built from the formats in docs/tool-coverage.md.
 * SQLite fixtures are created at test time from the tools' own CREATE TABLE statements.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { NodeFileSystem, NodeSqliteReader } from "../src/node-impl.js";
import { ClineSource } from "../src/sources/cline.js";
import { GooseSource } from "../src/sources/goose.js";
import { OpencodeSource } from "../src/sources/opencode.js";
import type { SqliteReader } from "../src/types.js";
import { FIXTURES } from "./helpers.js";

const fs = new NodeFileSystem();
const sqlite = new NodeSqliteReader();
let tmp = "";

interface Db {
  exec(sql: string): void;
  prepare(sql: string): { run(...a: unknown[]): unknown };
  close(): void;
}

async function openDb(path: string): Promise<Db> {
  const { DatabaseSync } = (await import("node:sqlite" as string)) as { DatabaseSync: new (p: string) => Db };
  return new DatabaseSync(path);
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "aispendbook-test-"));
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("Cline 4.x", () => {
  it("reads per-call metrics, splits cache out of input, dedupes copies by session and message id", async () => {
    const r = await new ClineSource(fs, [`${FIXTURES}cline/sessions`]).read({});
    const byKey = Object.fromEntries(r.events.map((e) => [e.dedupeKey, e]));
    expect(Object.keys(byKey).sort()).toEqual(["sess_a:m_a1", "sess_a:m_a2", "sess_b:m_b1"]);
    // inputTokens 5000 includes 3000 cache reads and 1000 cache writes
    expect(byKey["sess_a:m_a1"]).toMatchObject({ tool: "cline", provider: "anthropic", model: "claude-sonnet-4-5-20250929", inputTokens: 1000, cacheReadTokens: 3000, cacheWriteTokens: 1000, outputTokens: 400 });
    expect(byKey["sess_a:m_a2"]).toMatchObject({ provider: "openai", inputTokens: 500, cacheReadTokens: 1500, cacheWriteTokens: 0 });
    expect(byKey["sess_b:m_b1"]).toMatchObject({ model: "unknown", provider: "unknown", inputTokens: 700 });
    expect(r.stats).toMatchObject({ filesRead: 2, duplicates: 1, nonApiSkipped: 1, linesSkipped: 1 });
    expect(JSON.stringify(r.events)).not.toMatch(/SECRET/);
  });
});

describe("opencode", () => {
  it("JSON storage: one record per step-finish part, a message without steps once, reasoning billed as output", async () => {
    const none: SqliteReader = { available: async () => true, query: async () => [] };
    const r = await new OpencodeSource(fs, none, [`${FIXTURES}opencode`]).read({});
    const byKey = Object.fromEntries(r.events.map((e) => [e.dedupeKey, e]));
    expect(Object.keys(byKey).sort()).toEqual(["msg:msg_j2", "part:prt_1", "part:prt_2"]);
    expect(byKey["part:prt_1"]).toMatchObject({ model: "claude-sonnet-4-5-20250929", provider: "anthropic", inputTokens: 10, cacheReadTokens: 400, outputTokens: 20, project: "delta", sessionId: "ses_j" });
    expect(byKey["msg:msg_j2"]).toMatchObject({ model: "gpt-5.3-codex", outputTokens: 25 });
    expect(JSON.stringify(r.events)).not.toMatch(/SECRET/);
  });

  it("SQLite v1 steps and v2 messages, with migrated v2 copies counted once", async () => {
    const dir = join(tmp, "opencode");
    await fs.writeText(join(dir, "placeholder"), "");
    const db = await openDb(join(dir, "opencode.db"));
    db.exec(`CREATE TABLE session (id text PRIMARY KEY, directory text);
      CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
      CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);
      CREATE TABLE session_v2 (id text PRIMARY KEY, directory text NOT NULL);
      CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL);`);
    db.prepare("INSERT INTO session VALUES (?, ?)").run("ses_1", "/Users/me/code/epsilon");
    const v1 = { role: "assistant", modelID: "claude-opus-5-5", providerID: "anthropic", time: { created: 1795251000000 }, tokens: { input: 7, output: 8, reasoning: 0, cache: { read: 9, write: 0 } }, cost: 0.1 };
    db.prepare("INSERT INTO message VALUES (?, ?, ?, ?, ?)").run("msg_v1", "ses_1", 1795251000000, 1795251000000, JSON.stringify(v1));
    for (const [id, input] of [["prt_a", 100], ["prt_b", 200]] as const) {
      db.prepare("INSERT INTO part VALUES (?, ?, ?, ?, ?, ?)").run(id, "msg_v1", "ses_1", 1795251000000, 1795251000000,
        JSON.stringify({ type: "step-finish", tokens: { input, output: 10, reasoning: 2, cache: { read: 50, write: 5 } } }));
    }
    db.prepare("INSERT INTO session_v2 VALUES (?, ?)").run("ses_1", "/Users/me/code/epsilon");
    const v2 = (tokens: object) => JSON.stringify({ agent: "build", model: { id: "claude-opus-5-5", providerID: "anthropic" }, content: [], cost: 0.1, tokens, time: { created: 1795251100000 } });
    // msg_v1 migrated to v2 (already counted from its v1 steps), a new v2 step, and a compaction request
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run("msg_v1", "ses_1", "assistant", 1, 1795251000000, 1795251000000, v2({ input: 7, output: 8, reasoning: 0, cache: { read: 9, write: 0 } }));
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run("msg_v2", "ses_1", "assistant", 2, 1795251100000, 1795251100000, v2({ input: 300, output: 30, reasoning: 3, cache: { read: 3000, write: 0 } }));
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run("msg_c", "ses_1", "compaction", 3, 1795251200000, 1795251200000,
      JSON.stringify({ status: "completed", tokens: { input: 1000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: 1795251200000 } }));
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)").run("msg_user", "ses_1", "user", 4, 1795251300000, 1795251300000, JSON.stringify({ text: "SECRET" }));
    db.close();

    const r = await new OpencodeSource(fs, sqlite, [dir]).read({});
    const byKey = Object.fromEntries(r.events.map((e) => [e.dedupeKey, e]));
    expect(Object.keys(byKey).sort()).toEqual(["msg:msg_c", "msg:msg_v2", "part:prt_a", "part:prt_b"]);
    expect(byKey["part:prt_b"]).toMatchObject({ inputTokens: 200, outputTokens: 12, cacheReadTokens: 50, cacheWriteTokens: 5, project: "epsilon" });
    expect(byKey["msg:msg_v2"]).toMatchObject({ inputTokens: 300, outputTokens: 33, cacheReadTokens: 3000, project: "epsilon" });
    expect(byKey["msg:msg_c"]).toMatchObject({ model: "unknown", inputTokens: 1000 });
    expect(r.stats).toMatchObject({ filesRead: 1, duplicates: 1 });
  });

  it("says so when this Node.js cannot read SQLite", async () => {
    const dir = join(tmp, "opencode");
    const r = await new OpencodeSource(fs, { available: async () => false, query: async () => [] }, [dir]).read({});
    expect(r.notes[0]).toMatch(/Node.js 22.13/);
    expect(r.stats.filesSkipped).toBe(1);
  });
});

describe("goose", () => {
  it("reads usage_ledger rows, splits cache out of input, skips carried-forward totals", async () => {
    const data = join(tmp, "goose");
    await fs.writeText(join(data, "sessions", "placeholder"), "");
    const db = await openDb(join(data, "sessions", "sessions.db"));
    db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, working_dir TEXT NOT NULL, provider_name TEXT);
      CREATE TABLE usage_ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        created_timestamp INTEGER NOT NULL, model TEXT, input_tokens INTEGER, output_tokens INTEGER, total_tokens INTEGER,
        cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL, cost_source TEXT, is_compaction INTEGER DEFAULT 0);`);
    db.prepare("INSERT INTO sessions VALUES (?, ?, ?)").run("20261121_1", "/Users/me/code/zeta", "anthropic");
    const ins = db.prepare(`INSERT INTO usage_ledger (session_id, created_timestamp, model, input_tokens, output_tokens, total_tokens, cache_read_tokens, cache_write_tokens, cost, cost_source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    ins.run("20261121_1", 1795251000, null, 99999, 999, 0, 0, 0, null, "carried_forward");
    ins.run("20261121_1", 1795251060, "claude-sonnet-4-5", 10000, 500, 10500, 8000, 1500, 0.01, "provider_reported");
    ins.run("20261121_1", 1795251120, "claude-sonnet-4-5", 0, 0, 0, 0, 0, 0, "estimated");
    db.close();
    const r = await new GooseSource(fs, sqlite, [data]).read({});
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ tool: "goose", provider: "anthropic", model: "claude-sonnet-4-5", inputTokens: 500, cacheReadTokens: 8000, cacheWriteTokens: 1500, outputTokens: 500, project: "zeta" });
    expect(r.events[0]!.occurredAt.toISOString()).toBe("2026-11-21T08:51:00.000Z");
    expect(r.stats).toMatchObject({ filesRead: 1, nonApiSkipped: 2 });
  });

  it("missing folders give no events and list the paths checked", async () => {
    const r = await new GooseSource(fs, sqlite, ["/definitely/not/here"]).read({});
    expect(r.events).toEqual([]);
    expect(r.stats.pathsChecked).toEqual(["/definitely/not/here/sessions"]);
    expect(r.stats.pathsFound).toEqual([]);
  });
});
