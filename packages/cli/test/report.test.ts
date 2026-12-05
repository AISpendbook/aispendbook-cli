import { describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { parseRange } from "../src/range.js";
import type { Report } from "../src/report.js";
import { makeDeps, NOW } from "./helpers.js";

async function reportJson(...args: string[]): Promise<Report> {
  const { deps, out } = makeDeps();
  expect(await runCli(["report", "--json", "--since", "30d", ...args], deps)).toBe(0);
  return JSON.parse(out.join("\n")) as Report;
}

describe("report", () => {
  it("totals every source over the range, leaving unpriced models out of the cost", async () => {
    const r = await reportJson("--by", "tool");
    // Claude 1600 + 25040 + 18000; Codex 2520 + 5338 + 7400; Gemini 3855 + 225
    expect(r.totals).toMatchObject({ requests: 11, costMicros: 63_978, unpricedRequests: 3 });
    expect(Object.fromEntries(r.rows.map((x) => [x.key, x.costMicros]))).toEqual({ "claude-code": 44_640, codex: 15_258, gemini: 4_080 });
    expect(r.unpricedModels).toEqual(["anthropic/claude-mystery-9", "google/gemini-unknown-x", "openai/gpt-reserve"]);
    expect(r.basis).toMatch(/not a bill/);
  });

  it("groups by day, project and model", async () => {
    const byDay = await reportJson("--by", "day");
    expect(byDay.rows.map((x) => x.key)).toEqual(["2026-11-20", "2026-11-21", "2026-11-22"]);
    const byProject = await reportJson("--by", "project");
    expect(byProject.rows.map((x) => x.key).sort()).toEqual(["alpha", "beta", "gemini-aaaaaaaa", "myproj"]);
    const byModel = await reportJson("--by", "model", "--source", "claude-code");
    expect(byModel.rows.map((x) => x.key)).toEqual(["claude-opus-5-5", "claude-sonnet-4-5-20250929", "claude-mystery-9"]);
  });

  it("filters by source and date, with --until inclusive", async () => {
    const r = await reportJson("--source", "codex,gemini", "--until", "2026-11-21");
    expect(r.totals.requests).toBe(4); // Codex only: Gemini is on 2026-11-22
    const old = await reportJson("--since", "2026-01-01", "--until", "2026-01-01", "--source", "claude-code");
    expect(old.totals.requests).toBe(1);
  });

  it("prints a table with a totals line and the price basis", async () => {
    const { deps, out } = makeDeps();
    expect(await runCli(["report", "--since", "30d"], deps)).toBe(0);
    const text = out.join("\n");
    expect(text).toMatch(/Total: 11 requests, [\d,]+ tokens, \$0\.06 API-equivalent cost at list prices \(estimate\)\./);
    expect(text).toMatch(/3 request\(s\) have no list price/);
    expect(text).not.toMatch(/SECRET/);
    expect(text).not.toMatch(/—/); // no em dashes
  });

  it("rejects bad flags with a plain message", async () => {
    const { deps, err } = makeDeps();
    expect(await runCli(["report", "--since", "last week"], deps)).toBe(2);
    expect(err.join("")).toMatch(/--since must look like 7d/);
    expect(await runCli(["report", "--by", "color"], deps)).toBe(2);
  });
});

describe("ranges", () => {
  it("7d means today and the six days before, in local time", () => {
    const r = parseRange("7d", undefined, NOW);
    const days = Math.round((NOW.getTime() - r.since.getTime()) / 86_400_000);
    expect(days).toBeGreaterThanOrEqual(6);
    expect(days).toBeLessThanOrEqual(7);
    expect(r.until).toBeNull();
  });
});

describe("help and version", () => {
  it("prints help and the version", async () => {
    const { deps, out } = makeDeps();
    expect(await runCli(["--help"], deps)).toBe(0);
    expect(out[0]).toMatch(/aispendbook report/);
    expect(out[0]).not.toMatch(/—/);
    expect(await runCli(["--version"], deps)).toBe(0);
    expect(out[1]).toBe("9.9.9");
  });
});
