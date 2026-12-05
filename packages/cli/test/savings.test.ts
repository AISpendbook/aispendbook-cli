import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { percentile, spread, type Comparison } from "../src/compare.js";
import { NodeFileSystem } from "../src/node-impl.js";
import { FIXTURES, makeDeps, RecordingPoster, SKILL_DIR } from "./helpers.js";

const SPLIT = "2026-11-01T00:00:00Z";

function compareEnv(stateDir = "/nonexistent-state-dir") {
  return {
    CLAUDE_CONFIG_DIR: `${FIXTURES}compare/claude`,
    CODEX_HOME: "/nonexistent-codex",
    GEMINI_CLI_HOME: "/nonexistent-gemini",
    AISPENDBOOK_HOME: stateDir,
  };
}

async function compare(...args: string[]): Promise<{ code: number; c: Comparison; err: string[] }> {
  const { deps, out, err } = makeDeps({ env: compareEnv() });
  const code = await runCli(["report", "--compare", "--json", ...args], deps);
  return { code, c: code === 0 ? (JSON.parse(out.join("\n")) as Comparison) : (null as unknown as Comparison), err };
}

describe("percentiles", () => {
  it("interpolate between ranks", () => {
    expect(percentile([1, 2, 3, 4], 0.5)).toBe(2.5);
    expect(spread([4, 1, 3, 2])).toEqual({ median: 2.5, p25: 1.75, p75: 3.25 });
    expect(spread([])).toBeNull();
  });
});

describe("report --compare", () => {
  it("splits sessions at a time and reports every figure per period", async () => {
    const { code, c } = await compare("--split", SPLIT);
    expect(code).toBe(0);
    expect(c.verdict).toBe("observed_difference");
    expect(c.splitAt).toBe("2026-11-01T00:00:00.000Z");
    // Before: 22 sessions of 2, 3 or 4 requests (8, 7, 7), each request 1,000 in and 1,000 out on
    // claude-sonnet-4-5 at $3 / $15 per MTok = 18,000 micros.
    expect(c.before).toMatchObject({
      sessions: 22, requests: 65, inputTokens: 65_000, outputTokens: 65_000, cacheReadTokens: 0, cacheWriteTokens: 0,
      costMicros: 1_170_000, unpricedRequests: 0, requestsWithoutSession: 0,
      costPerSessionMicros: { median: 54_000, p25: 36_000, p75: 72_000 },
      costPerRequestMicros: { median: 18_000, p25: 18_000, p75: 18_000 },
      meanCostPerRequestMicros: 18_000, costPer1kOutputMicros: 18_000,
      requestsPerSession: { median: 3, p25: 2, p75: 4 },
      sessionMinutes: { median: 2, p25: 1, p75: 3 },
    });
    // After: 22 sessions of 3 requests at 1,000 in and 500 out = 10,500 micros, plus one request
    // without a session id (in the totals only).
    expect(c.after).toMatchObject({
      sessions: 22, requests: 67, requestsWithoutSession: 1, outputTokens: 33_500, costMicros: 703_500,
      costPerSessionMicros: { median: 31_500, p25: 31_500, p75: 31_500 },
      costPerRequestMicros: { median: 10_500 }, meanCostPerRequestMicros: 10_500, costPer1kOutputMicros: 21_000,
      requestsPerSession: { median: 3, p25: 3, p75: 3 },
    });
    expect(c.before.priceSources).toEqual([{ url: "https://platform.claude.com/docs/en/about-claude/pricing", observedAt: "2026-11-28" }]);
    const d = Object.fromEntries(c.differences.map((x) => [x.metric, x]));
    expect(d["median cost per session (micros)"]).toMatchObject({ before: 54_000, after: 31_500, change: -22_500 });
    expect(d["median cost per session (micros)"]!.changePct).toBeCloseTo(-0.4167, 4);
    // Cost per output token went up: the comparison shows it rather than hiding it.
    expect(d["cost per 1,000 output tokens (micros)"]).toMatchObject({ change: 3_000 });
    expect(c.verdictText).toMatch(/^Observed difference/);
    expect(c.verdictText).toMatch(/not a measured saving/);
    expect(c.caveats[0]).toMatch(/Not a controlled experiment/);
    expect(JSON.stringify(c)).not.toMatch(/SECRET|sav(ed|ings) of/i);
  });

  it("says not enough data below the minimum sessions on either side, with no differences", async () => {
    const { c } = await compare("--split", SPLIT, "--min-sessions", "23");
    expect(c.verdict).toBe("not_enough_data");
    expect(c.differences).toEqual([]);
    expect(c.verdictText).toBe("Not enough data: 22 session(s) before and 22 after; at least 23 on each side are needed before any difference is shown.");
    const narrow = await compare("--split", SPLIT, "--window", "5");
    expect(narrow.c.verdict).toBe("not_enough_data");
    expect([narrow.c.before.sessions, narrow.c.after.sessions]).toEqual([5, 5]);
  });

  it("compares two date ranges and flags sessions of different length", async () => {
    const { c } = await compare("--before", "2026-10-10..2026-10-31", "--after", "2026-11-02..2026-11-24", "--min-sessions", "1");
    expect([c.splitSource, c.splitAt, c.before.sessions, c.after.sessions]).toEqual(["date ranges", null, 22, 22]);
    // Same median length (3 and 3): no length caveat.
    expect(c.caveats.some((x) => x.startsWith("Sessions differ in length"))).toBe(false);
    // One session of 2 requests before, one of 3 after: +50% length.
    const { c: one } = await compare("--before", "2026-10-10..2026-10-10", "--after", "2026-11-05..2026-11-05", "--min-sessions", "1");
    expect([one.before.sessions, one.after.sessions]).toEqual([1, 1]);
    expect(one.caveats).toContain("Sessions differ in length: median requests per session changed by 50%. Per-session cost mostly follows session length; read the per-request figures.");
  });

  it("prints a table with sources, spreads and the observed-difference wording", async () => {
    const { deps, out } = makeDeps({ env: compareEnv() });
    expect(await runCli(["report", "--compare", "--split", SPLIT], deps)).toBe(0);
    const text = out.join("\n");
    expect(text).toMatch(/cost per session, median \(p25 to p75\)\s+\$0\.05 \(\$0\.04 to \$0\.07\)\s+\$0\.03/);
    expect(text).toMatch(/Prices: https:\/\/platform\.claude\.com\/docs\/en\/about-claude\/pricing \(read 2026-11-28\)/);
    expect(text).toMatch(/1 request\(s\) had no session id/);
    expect(text).not.toMatch(/—|SECRET/);
  });

  it("needs a split point and rejects mixed flags", async () => {
    const r = await compare();
    expect(r.code).toBe(2);
    expect(r.err.join("")).toMatch(/Nothing to split on/);
    expect((await compare("--since", "7d")).code).toBe(2);
    expect((await compare("--before", "2026-10-01..2026-10-31")).code).toBe(2);
    const { deps } = makeDeps();
    expect(await runCli(["report", "--split", SPLIT], deps)).toBe(2);
  });

  it("--sync sends the numbers-only summary with the ingestion key", async () => {
    const poster = new RecordingPoster();
    const { deps, err } = makeDeps({ env: { ...compareEnv(), AISPENDBOOK_INGESTION_KEY: "afk_test" }, poster });
    expect(await runCli(["report", "--compare", "--split", SPLIT, "--sync", "--label", "skill trial"], deps)).toBe(0);
    const [call] = poster.calls;
    expect(call!.options).toEqual({ apiBase: "https://www.aispendbook.com", path: "/api/v1/savings-comparisons/ingest", key: "afk_test" });
    const body = call!.body as Record<string, unknown> & { periods: Record<string, unknown>[] };
    expect(body).toMatchObject({ label: "skill trial", verdict: "observed_difference", split_at: "2026-11-01T00:00:00.000Z", min_sessions: 20 });
    expect(body.periods[0]).toMatchObject({ label: "before", sessions: 22, requests: 65, cost_micros: 1_170_000, cost_per_session_micros: { median: 54_000, p25: 36_000, p75: 72_000 } });
    expect(JSON.stringify(body)).not.toMatch(/SECRET|gamma|Users/);
    expect(err.join("\n")).toMatch(/numbers only/);

    const failing = new RecordingPoster({ status: 401, error: "HTTP 401: Invalid ingestion key", body: null });
    const f = makeDeps({ env: { ...compareEnv(), AISPENDBOOK_INGESTION_KEY: "afk_bad" }, poster: failing });
    expect(await runCli(["report", "--compare", "--split", SPLIT, "--sync"], f.deps)).toBe(1);
    const nokey = makeDeps({ env: compareEnv() });
    expect(await runCli(["report", "--compare", "--split", SPLIT, "--sync"], nokey.deps)).toBe(2);
  });
});

describe("skill install and markers", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), "aispendbook-"));
    dirs.push(d);
    return d;
  };

  it("copies the skill, records the install time, keeps it on reinstall, and splits --compare on it", async () => {
    const home = tmp();
    const state = join(home, "state");
    const fs = new NodeFileSystem();
    let now = new Date("2026-11-01T00:00:00Z");
    const deps = () => makeDeps({ env: compareEnv(state), home, fs, clock: { now: () => new Date(now) } });
    const first = deps();
    expect(await runCli(["skill", "install"], first.deps)).toBe(0);
    const target = join(home, ".claude", "skills", "aispendbook-savings");
    expect(readFileSync(join(target, "SKILL.md"), "utf8")).toBe(readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8"));
    expect(existsSync(join(target, "reference.md"))).toBe(true);
    const saved = JSON.parse(readFileSync(join(state, "savings.json"), "utf8"));
    expect(saved.skill).toEqual({ installedAt: "2026-11-01T00:00:00.000Z", uninstalledAt: null, path: target });

    now = new Date("2026-11-25T12:00:00Z");
    const again = deps();
    expect(await runCli(["skill", "install"], again.deps)).toBe(0);
    expect(again.out[0]).toMatch(/Kept the first install time, 2026-11-01T00:00:00.000Z/);

    const cmp = deps();
    expect(await runCli(["report", "--compare", "--json"], cmp.deps)).toBe(0);
    const c = JSON.parse(cmp.out.join("\n")) as Comparison;
    expect([c.splitSource, c.splitAt, c.before.sessions, c.after.sessions]).toEqual(["skill install", "2026-11-01T00:00:00.000Z", 22, 22]);

    const st = deps();
    expect(await runCli(["skill", "status"], st.deps)).toBe(0);
    expect(st.out[0]).toMatch(/^Installed 2026-11-01T00:00:00.000Z/);
    const un = deps();
    expect(await runCli(["skill", "uninstall"], un.deps)).toBe(0);
    expect(existsSync(target)).toBe(false);
    expect(JSON.parse(readFileSync(join(state, "savings.json"), "utf8")).skill.uninstalledAt).toBe("2026-11-25T12:00:00.000Z");
  });

  it("never deletes a folder that is not the skill's own", async () => {
    const home = tmp();
    const state = join(home, "state");
    const fs = new NodeFileSystem();
    await fs.writeText(join(state, "savings.json"), JSON.stringify({ skill: { installedAt: "2026-11-01T00:00:00Z", uninstalledAt: null, path: home }, markers: {} }));
    const { deps } = makeDeps({ env: compareEnv(state), home, fs });
    expect(await runCli(["skill", "uninstall"], deps)).toBe(0);
    expect(existsSync(join(state, "savings.json"))).toBe(true);
  });

  it("markers name a split point", async () => {
    const home = tmp();
    const state = join(home, "state");
    const fs = new NodeFileSystem();
    const run = async (...args: string[]) => {
      const d = makeDeps({ env: compareEnv(state), home, fs });
      return { code: await runCli(args, d.deps), out: d.out, err: d.err };
    };
    expect((await run("marker", "add", "v2-prompts", "--at", SPLIT)).code).toBe(0);
    expect((await run("marker", "list")).out[0]).toBe("2026-11-01T00:00:00.000Z  v2-prompts");
    const r = await run("report", "--compare", "--marker", "v2-prompts", "--json");
    expect(JSON.parse(r.out.join("\n")).splitSource).toBe("marker v2-prompts");
    expect((await run("report", "--compare", "--marker", "nope")).code).toBe(2);
    expect((await run("marker", "add", "bad name")).code).toBe(2);
    expect((await run("marker", "remove", "v2-prompts")).out[0]).toBe("Removed marker v2-prompts.");
  });
});
