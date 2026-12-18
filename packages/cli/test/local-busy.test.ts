import { describe, expect, it } from "vitest";

import { MinuteRecorder, percentile, type ClassMinute, type MachineMinute, type RequestResult, type RequestTags } from "../src/local/busy.js";

const T0 = Date.parse("2026-12-18T10:00:00Z");
const s = (sec: number) => T0 + sec * 1000;
const NONE: RequestTags = { serviceClass: null, tenant: null, priority: null };
const ok = (input = 0, output = 0, extra: Partial<RequestResult> = {}): RequestResult => ({
  outcome: "ok", status: 200, ttftMs: null,
  counts: { inputTokens: input, outputTokens: output, cachedInputTokens: null, loadMs: null, tpotMs: null, model: "m" }, ...extra,
});

function rec() {
  return new MinuteRecorder({ target: "http://127.0.0.1:11434", deployment: null, source: "ollama_proxy" });
}
const machine = (rows: ReturnType<MinuteRecorder["drain"]>) => rows.filter((r): r is MachineMinute => r.kind === "machine");
const classes = (rows: ReturnType<MinuteRecorder["drain"]>) => rows.filter((r): r is ClassMinute => r.kind === "class");

describe("busy time is the union of request intervals", () => {
  it("two overlapping requests: 0-30 s and 10-40 s make 40 busy seconds, max concurrency 2", () => {
    const r = rec();
    r.start(1, NONE, s(0));
    r.start(2, NONE, s(10));
    r.end(1, ok(10, 20), s(30));
    r.end(2, ok(5, 5), s(40));
    const rows = r.drain(s(120));
    expect(machine(rows)).toEqual([expect.objectContaining({ minute: "2026-12-18T10:00:00.000Z", busy_ms: 40_000, max_concurrency: 2 })]);
    const c = classes(rows)[0]!;
    expect(c).toMatchObject({ requests: 2, input_tokens: 15, output_tokens: 25, busy_ms: 40_000, max_concurrency: 2 });
  });

  it("identical parallel requests are not double-counted", () => {
    const r = rec();
    for (const id of [1, 2, 3]) r.start(id, NONE, s(5));
    for (const id of [1, 2, 3]) r.end(id, ok(), s(15));
    expect(machine(r.drain(s(60)))[0]!.busy_ms).toBe(10_000);
  });

  it("gaps between requests are idle", () => {
    const r = rec();
    r.start(1, NONE, s(0));
    r.end(1, ok(), s(5));
    r.start(2, NONE, s(20));
    r.end(2, ok(), s(25));
    expect(machine(r.drain(s(60)))[0]!.busy_ms).toBe(10_000);
  });

  it("class busy shares add up to the machine's busy time", () => {
    const r = rec();
    r.start(1, { serviceClass: "free", tenant: "a", priority: 1 }, s(0));
    r.start(2, { serviceClass: "paid", tenant: "b", priority: 5 }, s(10));
    r.end(1, ok(), s(30));
    r.end(2, ok(), s(40));
    const rows = r.drain(s(60));
    const free = classes(rows).find((c) => c.service_class === "free")!;
    const paid = classes(rows).find((c) => c.service_class === "paid")!;
    expect(free.busy_ms).toBe(20_000); // 10 alone + 20 shared / 2
    expect(paid.busy_ms).toBe(20_000);
    expect(free.busy_ms + paid.busy_ms).toBe(machine(rows)[0]!.busy_ms);
    expect(free.max_concurrency).toBe(1);
    expect(free.tenants).toEqual({ a: { requests: 1, failed_requests: 0, input_tokens: 0, output_tokens: 0, busy_ms: 20_000 } });
    expect(paid.priorities).toEqual([5]);
  });
});

describe("minute bucketing", () => {
  it("a request across a minute boundary adds busy time to both minutes and its counts to the minute it ended", () => {
    const r = rec();
    r.start(1, NONE, s(50));
    r.end(1, ok(100, 200), s(70));
    const rows = r.drain(s(180));
    expect(machine(rows).map((m) => [m.minute.slice(11, 16), m.busy_ms, m.max_concurrency])).toEqual([["10:00", 10_000, 1], ["10:01", 10_000, 1]]);
    const c = classes(rows);
    expect(c.map((x) => [x.minute.slice(11, 16), x.requests, x.output_tokens])).toEqual([["10:00", 0, 0], ["10:01", 1, 200]]);
  });

  it("a long request fills every minute in between", () => {
    const r = rec();
    r.start(1, NONE, s(30));
    r.end(1, ok(), s(30 + 180));
    expect(machine(r.drain(s(400))).map((m) => m.busy_ms)).toEqual([30_000, 60_000, 60_000, 30_000]);
  });

  it("drain keeps the current minute until it has ended", () => {
    const r = rec();
    r.start(1, NONE, s(10));
    r.end(1, ok(), s(20));
    r.start(2, NONE, s(65));
    expect(machine(r.drain(s(70))).map((m) => m.minute.slice(11, 16))).toEqual(["10:00"]);
    r.end(2, ok(), s(75));
    expect(machine(r.drain(s(130))).map((m) => [m.minute.slice(11, 16), m.busy_ms])).toEqual([["10:01", 10_000]]);
    expect(r.drain(s(200))).toEqual([]);
  });

  it("drain(all) flushes the minute in progress", () => {
    const r = rec();
    r.start(1, NONE, s(1));
    r.end(1, ok(), s(2));
    expect(r.drain(s(3), true)).toHaveLength(2);
  });

  it("time running backwards is clamped", () => {
    const r = rec();
    r.start(1, NONE, s(10));
    r.end(1, ok(), s(5));
    expect(machine(r.drain(s(60)))[0]!.busy_ms).toBe(0);
  });
});

describe("outcomes", () => {
  it("counts failures, client errors, requests without counts, load time and percentiles", () => {
    const r = rec();
    const at = [0, 1, 2, 3, 4, 5];
    at.forEach((t, i) => r.start(i, NONE, s(t)));
    r.end(0, { outcome: "no_response", status: null, counts: null, ttftMs: null }, s(6));
    r.end(1, { outcome: "server_error", status: 500, counts: null, ttftMs: null }, s(6));
    r.end(2, { outcome: "ok", status: 404, counts: null, ttftMs: null }, s(6));
    r.end(3, { outcome: "ok", status: 200, counts: null, ttftMs: 120 }, s(6));
    r.end(4, ok(1, 2, { ttftMs: 300, counts: { inputTokens: 1, outputTokens: 2, cachedInputTokens: 1, loadMs: 1500, tpotMs: 20, model: "gemma" } }), s(7));
    r.end(5, { outcome: "client_closed", status: 200, counts: null, ttftMs: null }, s(8));
    const c = classes(r.drain(s(60)))[0]!;
    expect(c).toMatchObject({
      requests: 6, failed_requests: 2, no_response: 1, client_errors: 1, without_counts: 1, cached_input_tokens: 1, model_load_ms: 1500,
      ttft_p50_ms: 120, ttft_p90_ms: 300, tpot_p90_ms: 20, models: ["gemma"],
    });
  });

  it("percentile is nearest-rank", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([5, 1, 3], 50)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
  });
});
