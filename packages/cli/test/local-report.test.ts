import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { MinuteRecorder, type RequestTags } from "../src/local/busy.js";
import { buildLocalReport } from "../src/local/report.js";
import { NodeLocalStore, type LocalHeartbeat } from "../src/local/store.js";
import { makeDeps } from "./helpers.js";
import { fakeLocal } from "./local-fakes.js";

const T = "http://127.0.0.1:11434";
const at = (hms: string) => Date.parse(`2026-12-18T${hms}Z`);
const NOW = at("12:00:00");
const tg = (serviceClass: string | null, tenant: string | null = null): RequestTags => ({ serviceClass, tenant, priority: null });
const ok = (i: number, o: number) => ({ outcome: "ok" as const, status: 200, ttftMs: 250, counts: { inputTokens: i, outputTokens: o, cachedInputTokens: 0, loadMs: 1500, tpotMs: null, model: "gemma3" } });
const beat = (hms: string, up = true): LocalHeartbeat => ({ at: new Date(at(hms)).toISOString(), target: T, deployment: null, upstream_up: up, runtime: "ollama", models_loaded: [], agent_version: "1", source: "ollama_proxy" });

function data() {
  const r = new MinuteRecorder({ target: T, deployment: null, source: "ollama_proxy" });
  // 10:00 hour: 30 busy seconds in one minute. 11:00 hour: two overlapping requests, 50 busy seconds.
  r.start(1, tg("free", "u1"), at("10:15:00"));
  r.end(1, ok(100, 10), at("10:15:30"));
  r.start(2, tg("paid", "acme"), at("11:20:00"));
  r.start(3, tg("free", "u2"), at("11:20:10"));
  r.end(2, ok(200, 20), at("11:20:40"));
  r.end(3, ok(50, 5), at("11:20:50"));
  const rows = r.drain(at("11:30:00"));
  const beats: LocalHeartbeat[] = [];
  for (let m = 0; m < 60; m++) beats.push(beat(`10:${String(m).padStart(2, "0")}:01`));
  for (let m = 0; m < 30; m++) beats.push(beat(`11:${String(m).padStart(2, "0")}:01`, m !== 5));
  return { rows, beats };
}

describe("local report", () => {
  it("busy share per hour over the minutes observed, busiest hour, uptime, classes and tenants", () => {
    const { rows, beats } = data();
    const r = buildLocalReport(rows, beats, { sinceMs: at("10:00:00"), nowMs: NOW, by: "hour" });
    const s = r.servers[0]!;
    expect(s).toMatchObject({
      target: T, runtime: "ollama", minutes_in_window: 120, minutes_observed: 90, minutes_server_answering: 89, minutes_server_not_answering: 1,
      requests: 3, input_tokens: 350, output_tokens: 35, busy_seconds: 80, max_concurrency: 2, model_load_seconds: 4.5, ttft_p90_ms_max: 250,
    });
    expect(s.busy_share).toBeCloseTo(80 / (90 * 60));
    expect(s.periods.map((p) => [p.period.slice(11, 16), p.minutes_observed, p.busy_seconds, p.requests])).toEqual([["10:00", 60, 30, 1], ["11:00", 30, 50, 2]]);
    expect(s.periods[1]!.busy_share).toBeCloseTo(50 / 1800);
    expect(s.busiest_hours[0]!.period).toBe("2026-12-18T11:00:00.000Z");
    const free = s.classes.find((c) => c.service_class === "free")!;
    const paid = s.classes.find((c) => c.service_class === "paid")!;
    expect(free.busy_seconds + paid.busy_seconds).toBeCloseTo(80);
    expect(free.tenants.map((t) => t.tenant).sort()).toEqual(["u1", "u2"]);
  });

  it("per minute", () => {
    const { rows, beats } = data();
    const s = buildLocalReport(rows, beats, { sinceMs: at("11:20:00"), nowMs: at("11:22:00"), by: "minute" }).servers[0]!;
    expect(s.periods.map((p) => [p.period.slice(11, 16), p.busy_share])).toEqual([["11:20", 50 / 60], ["11:21", 0]]);
  });

  it("prints a readable report", async () => {
    const { rows, beats } = data();
    const local = fakeLocal({ now: NOW });
    await local.memory.appendRows(rows);
    for (const b of beats) await local.memory.appendHeartbeat(b);
    const { deps, out } = makeDeps({ local });
    expect(await runCli(["local", "report", "--since", "2h"], deps)).toBe(0);
    const t = out.join("\n");
    expect(t).toMatch(/Server http:\/\/127\.0\.0\.1:11434 \(ollama\)/);
    expect(t).toMatch(/Proxy running +90 of 120 minutes \(75\.0%\)/);
    expect(t).toMatch(/Busiest hour +2026-12-18 11:00 UTC: busy 2\.8%, 2 requests, 250 in \/ 25 out, max concurrency 2/);
    expect(t).toMatch(/By class and tenant/);
    expect(t).toMatch(/Nothing here has left this machine/);
    const { deps: d2, out: o2 } = makeDeps({ local });
    expect(await runCli(["local", "report", "--since", "2h", "--by", "minute", "--json"], d2)).toBe(0);
    expect(JSON.parse(o2.join("\n")).servers[0].periods.length).toBe(90);
  });

  it("empty", async () => {
    const { deps, out } = makeDeps({ local: fakeLocal() });
    expect(await runCli(["local", "report"], deps)).toBe(0);
    expect(out.join("\n")).toMatch(/Nothing recorded/);
  });

  it("rejects a bad --since and --by", async () => {
    const { deps, err } = makeDeps({ local: fakeLocal() });
    expect(await runCli(["local", "report", "--since", "yesterday"], deps)).toBe(2);
    expect(await runCli(["local", "report", "--by", "day"], deps)).toBe(2);
    expect(err.join("\n")).toMatch(/--since must look like/);
  });
});

describe("local store on disk", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("writes 0600 files in a 0700 directory, skips torn lines, and prunes past retention", async () => {
    dir = mkdtempSync(join(tmpdir(), "asb-local-"));
    const store = new NodeLocalStore(dir);
    const { rows } = data();
    await store.appendRows(rows);
    await store.appendHeartbeat(beat("10:00:01"));
    const old = { ...beat("10:00:01"), at: "2026-10-01T00:00:00.000Z" };
    await store.appendHeartbeat(old);
    writeFileSync(join(store.dir, "heartbeats.jsonl"), '{"torn": \n', { flag: "a" });
    if (process.platform !== "win32") {
      expect(statSync(store.dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(store.dir, "minutes.jsonl")).mode & 0o777).toBe(0o600);
      expect(statSync(join(store.dir, "heartbeats.jsonl")).mode & 0o777).toBe(0o600);
    }
    expect((await store.readRows(0)).length).toBe(rows.length);
    expect((await store.readHeartbeats(0)).length).toBe(2);
    await store.prune(NOW);
    expect((await store.readHeartbeats(0)).map((h) => h.at)).toEqual([beat("10:00:01").at]);
    if (process.platform !== "win32") expect(statSync(join(store.dir, "heartbeats.jsonl")).mode & 0o777).toBe(0o600);
    await store.saveSyncState({ lastMinute: { a: "b" } });
    expect(await store.loadSyncState()).toEqual({ lastMinute: { a: "b" } });
  });
});

describe("prompt processing time", () => {
  it("adds Ollama prompt_eval_duration and the prompt tokens it covered", () => {
    const r = new MinuteRecorder({ target: T, deployment: null, source: "ollama_proxy" });
    r.start(1, tg(null), at("10:15:00"));
    r.end(1, { ...ok(400, 10), counts: { ...ok(400, 10).counts, prefillMs: 500 } }, at("10:15:02"));
    r.start(2, tg(null), at("10:16:00"));
    r.end(2, ok(100, 10), at("10:16:02")); // no prompt_eval_duration (another API): not counted
    const s = buildLocalReport(r.drain(NOW, true), [], { sinceMs: at("10:00:00"), nowMs: NOW, by: "hour" }).servers[0]!;
    expect([s.prefill_seconds, s.prefill_tokens]).toEqual([0.5, 400]);
  });
});
