import { describe, expect, it } from "vitest";

import { auditCaching, minCacheableTokens, type CacheAudit } from "../src/cache-audit.js";
import { runCli } from "../src/cli.js";
import { chainLinks } from "../src/sources/claude-prefix.js";
import { emptyStats } from "../src/sources/util.js";
import { FIXTURES, makeDeps, prices } from "./helpers.js";
import { readFileSync } from "node:fs";

const env = {
  CLAUDE_CONFIG_DIR: `${FIXTURES}cache/claude`,
  CODEX_HOME: "/nonexistent-codex",
  GEMINI_CLI_HOME: "/nonexistent-gemini",
  AISPENDBOOK_HOME: "/nonexistent-state",
};
const FILE = `${FIXTURES}cache/claude/projects/-Users-me-code-delta/s-cache.jsonl`;

async function audit(...args: string[]): Promise<CacheAudit> {
  const { deps, out } = makeDeps({ env });
  expect(await runCli(["cache-audit", "--since", "2026-11-01", "--json", ...args], deps)).toBe(0);
  return JSON.parse(out.join("\n")) as CacheAudit;
}

describe("prompt chains", () => {
  it("link each request to the nearest earlier request on its chain, by hashed content", () => {
    const stats = emptyStats();
    const links = new Map(chainLinks(readFileSync(FILE, "utf8"), stats).map((l) => [l.key, l]));
    expect(stats.linesSkipped).toBe(1);
    const prev = (id: string) => links.get(`${id}:req-${id}`)!.previous;
    expect(prev("msg_a")).toBeNull();
    expect(prev("msg_b")).toBe("msg_a:req-msg_a"); // walks past the second content block of msg_a
    expect(prev("msg_b2")).toBe("msg_a:req-msg_a");
    expect(prev("msg_c")).toBe("msg_b:req-msg_b");
    expect(prev("msg_f")).toBe("msg_a:req-msg_a");
    expect(prev("msg_g")).toBeNull();
    // A retry from the same messages has the same prefix hash; another branch does not.
    expect(links.get("msg_b:req-msg_b")!.prefixHash).toBe(links.get("msg_b2:req-msg_b2")!.prefixHash);
    expect(links.get("msg_b:req-msg_b")!.prefixHash).not.toBe(links.get("msg_f:req-msg_f")!.prefixHash);
    expect(links.get("msg_a:req-msg_a")!.prefixHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("minimum cacheable length follows the longest model prefix", () => {
    expect(minCacheableTokens("claude-sonnet-4-5")).toBe(1024);
    expect(minCacheableTokens("claude-opus-4-5")).toBe(4096);
    expect(minCacheableTokens("claude-opus-5-5")).toBe(512);
    expect(minCacheableTokens("some-other-model")).toBe(1024);
  });
});

describe("cache-audit", () => {
  it("counts repeated tokens read, billed at full price and re-written, by gap", async () => {
    const a = await audit();
    expect(a.totals).toMatchObject({
      requests: 9, withPrevious: 7, notCacheable: 2,
      repeatedTokens: 16_450, readTokens: 6_500,
      fullPriceTokens: { within5m: 3_000, within1h: 100, over1h: 10 },
      rewrittenTokens: { within5m: 0, within1h: 3_100, over1h: 3_740 },
      unpricedRequests: 0,
    });
    // claude-sonnet-4-5 at $3 input, $0.30 cache read, $3.75 5-minute write, $6 1-hour write per MTok:
    // 3,000 full-price tokens within 5 minutes gain 3 - 0.3 - 0.75 = $1.95/MTok -> 5,850 micros;
    // 100 full-price tokens within an hour gain 3 - 0.3 - 3 < 0 -> 0;
    // 3,100 re-written within an hour gain 3.75 - 0.3 - 2.25 = $1.20/MTok -> 3,720 micros.
    expect(a.totals.estimatedSavingMicros).toBe(9_570);
    expect(a.sharedPrefixes).toBe(1);
    expect(a.priceSources).toEqual([{ url: "https://platform.claude.com/docs/en/about-claude/pricing", observedAt: "2026-11-28" }]);
    expect(a.cacheFacts.url).toBe("https://platform.claude.com/docs/en/build-with-claude/prompt-caching");
    expect(a.rows.map((r) => r.key)).toEqual(["claude-sonnet-4-5", "claude-opus-4-5"]);
    expect(JSON.stringify(a)).not.toMatch(/SECRET/);
  });

  it("prints totals with the estimate labelled and its basis", async () => {
    const { deps, out } = makeDeps({ env });
    expect(await runCli(["cache-audit", "--since", "2026-11-01"], deps)).toBe(0);
    const text = out.join("\n");
    expect(text).toMatch(/Measured: 7 of 9 requests repeated an earlier request's prompt; 16,450 repeated tokens, 39\.5% read from the cache\./);
    expect(text).toMatch(/Estimated saving \(estimate, not measured\): <\$0\.01 at list prices\./);
    expect(text).toMatch(/Only Claude Code is audited/);
    expect(text).toMatch(/Coverage:\n  Claude Code: found .*9 record\(s\) counted, 1 duplicate\(s\) removed/);
    expect(text).not.toMatch(/SECRET|—/);
  });

  it("credits no 1-hour saving when the earlier request already wrote a 1-hour cache", () => {
    const base = { model: "claude-sonnet-4-5", sessionId: "s", inputTokens: 0, cacheReadTokens: 0, cacheWrite1hTokens: 0, prefixHash: "h" };
    const t0 = new Date("2026-11-20T10:00:00Z");
    const first = { ...base, key: "a", at: t0, inputTokens: 0, cacheWriteTokens: 3000, previous: null };
    const later = { ...base, key: "b", at: new Date(t0.getTime() + 30 * 60_000), cacheWriteTokens: 3100, previous: "a" };
    const fiveMin = auditCaching([first, later], prices, { since: "x", until: null });
    expect(fiveMin.totals.rewrittenTokens.within1h).toBe(3000);
    expect(fiveMin.totals.estimatedSavingMicros).toBe(3600); // 3,000 x $1.20/MTok
    const oneHour = auditCaching([{ ...first, cacheWrite1hTokens: 3000 }, later], prices, { since: "x", until: null });
    expect(oneHour.totals.rewrittenTokens.within1h).toBe(3000);
    expect(oneHour.totals.estimatedSavingMicros).toBe(0);
  });

  it("is empty outside the range", async () => {
    const a = await audit("--until", "2026-11-02");
    expect(a.totals.requests).toBe(0);
  });
});
