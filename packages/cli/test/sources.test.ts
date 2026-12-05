import { describe, expect, it } from "vitest";

import { sourcePaths } from "../src/config.js";
import { NodeFileSystem } from "../src/node-impl.js";
import { ClaudeCodeSource } from "../src/sources/claude-code.js";
import { CodexSource, parseRollout } from "../src/sources/codex.js";
import { GeminiSource } from "../src/sources/gemini.js";
import { emptyStats, projectFromCwd } from "../src/sources/util.js";
import type { FileSystem } from "../src/types.js";
import { fixtureEnv } from "./helpers.js";

const fs = new NodeFileSystem();
const paths = sourcePaths(fixtureEnv("/x"), "/nonexistent-home");

describe("Claude Code", () => {
  it("dedupes repeated lines and copies in other files, keeps the final output count", async () => {
    const r = await new ClaudeCodeSource(fs, paths.claudeDirs).read({});
    const ids = r.events.map((e) => e.dedupeKey).sort();
    expect(ids).toEqual(["msg_1:req_1", "msg_2:req_2", "msg_3:req_3", "msg_4:req_4", "msg_old:req_old"]);
    const m1 = r.events.find((e) => e.dedupeKey === "msg_1:req_1")!;
    expect(m1).toMatchObject({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000, cacheWriteTokens: 0, project: "alpha", sessionId: "sess-1" });
    expect(r.stats.duplicates).toBe(2); // second content block + subagent copy
    expect(r.stats.filesRead).toBe(2);
    // malformed text, a JSON array, an assistant line without usage
    expect(r.stats.linesSkipped).toBe(3);
  });

  it("reads 5-minute and 1-hour cache writes and maps a worktree to its project", async () => {
    const r = await new ClaudeCodeSource(fs, paths.claudeDirs).read({});
    const m2 = r.events.find((e) => e.dedupeKey === "msg_2:req_2")!;
    expect(m2).toMatchObject({ cacheWriteTokens: 3000, cacheWrite1hTokens: 2000, project: "alpha" });
  });

  it("skips synthetic messages and never keeps content", async () => {
    const r = await new ClaudeCodeSource(fs, paths.claudeDirs).read({});
    expect(r.events.some((e) => e.model.startsWith("<"))).toBe(false);
    expect(JSON.stringify(r.events)).not.toMatch(/SECRET/);
  });

  it("does not open files last modified before --since", async () => {
    const r = await new ClaudeCodeSource(fs, paths.claudeDirs).read({ since: new Date(Date.now() + 86_400_000) });
    expect(r.stats.filesRead).toBe(0);
  });

  it("missing directories give no events and no error", async () => {
    const r = await new ClaudeCodeSource(fs, ["/definitely/not/here"]).read({});
    expect(r.events).toEqual([]);
  });
});

describe("Codex", () => {
  it("reads token_count events, skipping a repeated cumulative total and rate-limit-only updates", async () => {
    const r = await new CodexSource(fs, paths.codexHome).read({});
    const a = r.events.filter((e) => e.sessionId === "codex-sess-a");
    expect(a).toHaveLength(2);
    expect(a[0]).toMatchObject({ model: "gpt-5.3-codex", inputTokens: 600, cacheReadTokens: 400, outputTokens: 100, project: "beta", provider: "openai" });
    expect(a[1]).toMatchObject({ inputTokens: 500, cacheReadTokens: 1500, outputTokens: 300 });
  });

  it("prefers token_usage_record lines and takes the model of each turn", async () => {
    const r = await new CodexSource(fs, paths.codexHome).read({});
    const b = r.events.filter((e) => e.sessionId === "codex-sess-b");
    expect(b.map((e) => [e.dedupeKey, e.model])).toEqual([["resp:resp_1", "gpt-6.2-sol"], ["resp:resp_2", "gpt-reserve"]]);
    expect(b[0]).toMatchObject({ inputTokens: 1000, cacheReadTokens: 4000, outputTokens: 500 });
    expect(JSON.stringify(r.events)).not.toMatch(/SECRET/);
  });

  it("counts a truncated line as skipped", () => {
    const stats = emptyStats();
    parseRollout('{"type":"session_meta","payload":{"id":"s"}}\n{"type":"event_msg"', stats);
    expect(stats.linesSkipped).toBe(1);
  });

  it("skips compressed archives when Node.js has no zstd decoder, with a note", async () => {
    const fake: FileSystem = {
      listFiles: async (root) => (root.endsWith("archived_sessions") ? [{ path: `${root}/rollout-x.jsonl.zst`, mtimeMs: Date.now() }] : []),
      readText: async () => "",
      readZstdText: async () => null,
      isDirectory: async () => true,
      writeText: async () => undefined,
      removeDir: async () => undefined,
      removeFile: async () => undefined,
    };
    const r = await new CodexSource(fake, "/codex").read({});
    expect(r.stats.filesSkipped).toBe(1);
    expect(r.notes[0]).toMatch(/Node.js 22.15/);
  });
});

describe("Gemini CLI", () => {
  it("reads JSONL and legacy JSON chats; a message written again replaces the earlier copy", async () => {
    const r = await new GeminiSource(fs, paths.geminiTmpDirs).read({});
    const byId = Object.fromEntries(r.events.map((e) => [e.dedupeKey, e]));
    expect(Object.keys(byId).sort()).toEqual(["gem-legacy:lg1", "gem-sess-1:g1", "gem-sess-1:g2"]);
    // input 1000 incl. 600 cached, plus 10 tool-use prompt tokens; output 300 + 50 thinking
    expect(byId["gem-sess-1:g1"]).toMatchObject({ inputTokens: 410, cacheReadTokens: 600, outputTokens: 350, project: "myproj", provider: "google" });
    expect(byId["gem-legacy:lg1"]).toMatchObject({ model: "gemini-2.5-pro", project: "gemini-aaaaaaaa" });
    expect(r.stats.linesSkipped).toBe(1);
    expect(JSON.stringify(r.events)).not.toMatch(/SECRET/);
  });
});

describe("project names", () => {
  it("uses the last path segment, and the project of a tool worktree", () => {
    expect(projectFromCwd("/Users/me/code/alpha")).toBe("alpha");
    expect(projectFromCwd("/Users/me/code/alpha/.claude/worktrees/agent-1")).toBe("alpha");
    expect(projectFromCwd("C:\\code\\gamma")).toBe("gamma");
  });
});
