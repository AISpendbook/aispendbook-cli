/**
 * Independent recount: test/recount.ts parses the same logs without the main readers' code, and the
 * totals must match exactly. With AISPENDBOOK_REAL_RECOUNT=1 it also runs, read-only, on this machine's
 * own Claude Code and Codex logs (default locations or CLAUDE_CONFIG_DIR / CODEX_HOME) and prints totals only.
 */
import { homedir } from "node:os";

import { describe, expect, it } from "vitest";

import { sourcePaths } from "../src/config.js";
import { NodeFileSystem } from "../src/node-impl.js";
import { ClaudeCodeSource } from "../src/sources/claude-code.js";
import { CodexSource } from "../src/sources/codex.js";
import type { LogSource } from "../src/types.js";
import { fixtureEnv } from "./helpers.js";
import { recountClaude, recountCodex, type Totals } from "./recount.js";

const fs = new NodeFileSystem();

async function mainTotals(src: LogSource, until = Infinity): Promise<Totals & { zstdSkipped: number }> {
  const r = await src.read({});
  const t = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, zstdSkipped: 0 };
  for (const e of r.events) {
    if (e.occurredAt.getTime() >= until) continue;
    t.requests++;
    t.input += e.inputTokens;
    t.output += e.outputTokens;
    t.cacheRead += e.cacheReadTokens;
    t.cacheWrite += e.cacheWriteTokens;
  }
  return t;
}

const strip = ({ zstdSkipped: _z, ...t }: Totals & { zstdSkipped: number }): Totals => t;

describe("independent recount of the fixtures", () => {
  const paths = sourcePaths(fixtureEnv("/x"), "/nonexistent-home");

  it("Claude Code totals match exactly", async () => {
    for (const dirs of [paths.claudeDirs, [new URL("./fixtures/cache/claude", import.meta.url).pathname], [new URL("./fixtures/compare/claude", import.meta.url).pathname]]) {
      expect(strip(await mainTotals(new ClaudeCodeSource(fs, dirs)))).toEqual(recountClaude(dirs));
    }
  });

  it("Codex totals match exactly", async () => {
    expect(strip(await mainTotals(new CodexSource(fs, paths.codexHome)))).toEqual(recountCodex(paths.codexHome));
  });
});

describe.runIf(process.env.AISPENDBOOK_REAL_RECOUNT === "1")("recount of this machine's logs (read-only, totals only)", () => {
  const paths = sourcePaths(process.env, homedir());
  // Tools may be writing while the two parsers run one after the other: both count up to the same
  // cutoff in the past, so a request logged between the two reads does not make them differ.
  const cutoff = Date.now() - 10 * 60_000;

  it("Claude Code", { timeout: 300_000 }, async () => {
    const main = strip(await mainTotals(new ClaudeCodeSource(fs, paths.claudeDirs), cutoff));
    const second = recountClaude(paths.claudeDirs, -Infinity, cutoff);
    console.log(`[recount] Claude Code main=${JSON.stringify(main)} independent=${JSON.stringify(second)}`);
    expect(main).toEqual(second);
  });

  it("Codex", { timeout: 300_000 }, async () => {
    const r = await new CodexSource(fs, paths.codexHome).read({});
    const main = strip(await mainTotals(new CodexSource(fs, paths.codexHome), cutoff));
    const second = recountCodex(paths.codexHome, -Infinity, cutoff);
    console.log(`[recount] Codex main=${JSON.stringify(main)} independent=${JSON.stringify(second)} compressedSkipped=${r.stats.filesSkipped}`);
    expect(main).toEqual(second);
  });
});
