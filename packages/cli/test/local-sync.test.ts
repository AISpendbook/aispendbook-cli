import { describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { LOCAL } from "../src/config.js";
import { machineId } from "../src/local/machine.js";
import { MinuteRecorder, type RequestTags } from "../src/local/busy.js";
import { buildSamples, selectForDeployment, toSample } from "../src/local/sync.js";
import type { LocalHeartbeat } from "../src/local/store.js";
import type { PostResult } from "../src/sync.js";
import { makeDeps, RecordingPoster } from "./helpers.js";
import { fakeLocal } from "./local-fakes.js";

const NOW = Date.parse("2026-12-18T12:00:00Z");
const TARGET = "http://127.0.0.1:11434";
const at = (hhmmss: string) => Date.parse(`2026-12-18T${hhmmss}Z`);
const tags = (serviceClass: string | null = null, tenant: string | null = null): RequestTags => ({ serviceClass, tenant, priority: null });
const okCounts = (i: number, o: number) => ({ outcome: "ok" as const, status: 200, ttftMs: null, counts: { inputTokens: i, outputTokens: o, cachedInputTokens: null, loadMs: null, tpotMs: null, model: "gemma3" } });

function beat(time: string, up = true, deployment: string | null = "dep_1", target = TARGET): LocalHeartbeat {
  return { at: new Date(at(time)).toISOString(), target, deployment, upstream_up: up, runtime: "ollama", models_loaded: ["gemma3"], agent_version: "9.9.9", source: "ollama_proxy" };
}

/** Two requests in 11:00, one in 11:01 for class "batch", and heartbeats through 11:03 (server down at 11:03). */
async function seeded() {
  const local = fakeLocal({ now: NOW });
  const r = new MinuteRecorder({ target: TARGET, deployment: "dep_1", source: "ollama_proxy" });
  r.start(1, tags("chat", "acme"), at("11:00:05"));
  r.start(2, tags("chat", "acme"), at("11:00:10"));
  r.end(1, okCounts(10, 20), at("11:00:20"));
  r.end(2, okCounts(5, 5), at("11:00:30"));
  r.start(3, tags("batch"), at("11:01:00"));
  r.end(3, okCounts(100, 1), at("11:01:30"));
  await local.memory.appendRows(r.drain(at("11:05:00")));
  for (const t of ["11:00:01", "11:00:31", "11:01:01", "11:02:01", "11:02:31"]) await local.memory.appendHeartbeat(beat(t));
  await local.memory.appendHeartbeat(beat("11:03:01", false));
  return local;
}

describe("local sync --dry-run", () => {
  it("prints the exact payloads, sends nothing and needs no sign-in", async () => {
    const local = await seeded();
    const { deps, out } = makeDeps({ local });
    expect(await runCli(["local", "sync", "--deployment", "dep_1", "--dry-run"], deps)).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("POST https://www.aispendbook.com/api/v1/ingest/capacity\n{");
    expect(text).toContain("POST https://www.aispendbook.com/api/v1/ingest/capacity/heartbeat\n{");
    expect(text).toContain("Nothing was sent (--dry-run).");
    expect((deps.poster as RecordingPoster).calls).toHaveLength(0);
    const body = JSON.parse(text.split("ingest/capacity\n")[1]!.split("\n\nPOST")[0]!);
    expect(body.samples.map((s: { minute: string; service_class: string | null; state: string; requests: number }) => [s.minute, s.service_class, s.state, s.requests])).toEqual([
      ["2026-12-18T11:00:00Z", "chat", "up", 2],
      ["2026-12-18T11:01:00Z", "batch", "up", 1],
      ["2026-12-18T11:02:00Z", null, "up", 0],
      ["2026-12-18T11:03:00Z", null, "down", 0],
    ]);
    const chat = body.samples[0];
    expect(chat).toMatchObject({ busy_seconds: 25, max_concurrency: 2, input_tokens: 15, output_tokens: 25, tenant: "acme", model: "gemma3", source: "ollama_proxy" });
  });

  it("--json gives the planned requests", async () => {
    const { deps, out } = makeDeps({ local: await seeded() });
    expect(await runCli(["local", "sync", "--deployment", "dep_1", "--dry-run", "--json"], deps)).toBe(0);
    const o = JSON.parse(out.join("\n"));
    expect(o.samples).toBe(4);
    expect(o.requests).toHaveLength(2);
  });
});

describe("local sync", () => {
  it("refuses to send without a sign-in or key: never anonymous", async () => {
    const { deps, err } = makeDeps({ local: await seeded() });
    expect(await runCli(["local", "sync", "--deployment", "dep_1"], deps)).toBe(2);
    expect(err.join("\n")).toMatch(/Not signed in/);
  });

  it("needs --deployment", async () => {
    const { deps, err } = makeDeps({ local: await seeded() });
    expect(await runCli(["local", "sync", "--dry-run"], deps)).toBe(2);
    expect(err.join("\n")).toMatch(/--deployment is required/);
  });

  it("posts samples then the heartbeat with the ingestion key, and resends only the overlap next time", async () => {
    const local = await seeded();
    const poster = new RecordingPoster({ status: 200, error: null, body: { written: 4 } });
    const { deps, out } = makeDeps({ local, poster });
    expect(await runCli(["local", "sync", "--deployment", "dep_1", "--key", "afk_test", "--api", "https://api.example.test"], deps)).toBe(0);
    expect(poster.calls.map((c) => [c.options.path, c.options.key, c.options.apiBase])).toEqual([
      ["/api/v1/ingest/capacity", "afk_test", "https://api.example.test"],
      ["/api/v1/ingest/capacity/heartbeat", "afk_test", "https://api.example.test"],
    ]);
    expect(poster.calls[1]!.body).toEqual({ deployment_id: "dep_1", at: "2026-12-18T11:03:01Z", agent_version: "9.9.9", runtime: "ollama", models_loaded: ["gemma3"], machine: machineId(local.memory.install, "dep_1") });
    expect(out.join("\n")).toMatch(/Written: 4\./);
    expect(local.memory.state.lastMinute["https://api.example.test|dep_1"]).toBe("2026-12-18T11:03:00Z");

    poster.calls.length = 0;
    expect(await runCli(["local", "sync", "--deployment", "dep_1", "--key", "afk_test", "--api", "https://api.example.test"], deps)).toBe(0);
    // Ten minutes of overlap before 11:03 covers everything again: a resend replaces on the server.
    expect((poster.calls[0]!.body as { samples: unknown[] }).samples).toHaveLength(4);
  });

  it("uses the signed-in token when there is no key", async () => {
    const local = await seeded();
    const poster = new RecordingPoster({ status: 200, error: null, body: { written: 4 } });
    const { deps } = makeDeps({ local, poster });
    expect(await runCli(["login"], deps)).toBe(0);
    expect(await runCli(["local", "sync", "--deployment", "dep_1"], deps)).toBe(0);
    expect(poster.calls[0]!.options.key).toMatch(/^spa_access_/);
  });

  it("stops on an unknown deployment and says why", async () => {
    const poster = new RecordingPoster({ status: 404, error: "HTTP 404: Unknown deployment dep_1", body: null });
    const { deps, out } = makeDeps({ local: await seeded(), poster });
    expect(await runCli(["local", "sync", "--deployment", "dep_1", "--key", "afk_test"], deps)).toBe(1);
    expect(out.join("\n")).toMatch(/Upload stopped: HTTP 404: Unknown deployment dep_1/);
    expect(poster.calls).toHaveLength(1);
  });

  it("retries a 503", async () => {
    const results: PostResult[] = [{ status: 503, error: "HTTP 503", body: null }, { status: 200, error: null, body: { written: 4 } }, { status: 200, error: null, body: { ok: true } }];
    const calls: string[] = [];
    const poster = { post: async (_b: unknown, o: { path: string }) => (calls.push(o.path), results.shift()!) };
    const { deps } = makeDeps({ local: await seeded(), poster });
    expect(await runCli(["local", "sync", "--deployment", "dep_1", "--key", "afk_test"], deps)).toBe(0);
    expect(calls).toEqual(["/api/v1/ingest/capacity", "/api/v1/ingest/capacity", "/api/v1/ingest/capacity/heartbeat"]);
  });
});

describe("local sync and the workspace's backdating window", () => {
  it("leaves out minutes older than the workspace accepts when it says so, and sends the rest", async () => {
    const local = await seeded();
    // The workspace accepts only samples from 11:01 on (its window is shorter than this CLI's default).
    const refused: PostResult = { status: 422, error: "HTTP 422: older than 1 days", body: { error: { code: "validation_failed", message: "older", details: { oldest_accepted: "2026-12-18T10:51:00+00:00", max_age_days: 1 } } } };
    const results: PostResult[] = [refused, { status: 200, error: null, body: { written: 2 } }, { status: 200, error: null, body: { ok: true } }];
    const bodies: unknown[] = [];
    const poster = { post: async (b: unknown) => (bodies.push(b), results.shift()!) };
    const { deps, out } = makeDeps({ local, poster });
    expect(await runCli(["local", "sync", "--deployment", "dep_1", "--key", "afk_test"], deps)).toBe(0);
    const resent = (bodies[1] as { samples: { minute: string }[] }).samples.map((x) => x.minute);
    // oldest accepted plus the clock margin: 11:01 onwards.
    expect(resent).toEqual(["2026-12-18T11:01:00Z", "2026-12-18T11:02:00Z", "2026-12-18T11:03:00Z"]);
    expect(out.join("\n")).toContain("older than the workspace accepts (1 days)");
  });
});

describe("samples", () => {
  it("values are clamped to the server's ranges", () => {
    const s = toSample("d", {
      minute: "2026-12-18T11:00:00.000Z", source: "local_agent", service_class: null, requests: 2e9, failed_requests: 0, no_response: 0, client_errors: 0,
      without_counts: 0, input_tokens: 5e13, output_tokens: 1, cached_input_tokens: 0, busy_ms: 70_000, max_concurrency: 3e7, model_load_ms: 5e9,
      ttft_p50_ms: 2e8, ttft_p90_ms: null, tpot_p90_ms: 1.4, models: [], priorities: [], tenants: {},
    }, undefined);
    expect(s).toMatchObject({ requests: 1e9, input_tokens: 1e13, busy_seconds: 60, max_concurrency: 1e7, model_load_seconds: 1e6, ttft_p50_ms: 1e8, ttft_p90_ms: null, tpot_p90_ms: 1 });
  });

  it("splits into requests of at most 2000 samples", async () => {
    const local = fakeLocal({ now: NOW });
    const start = at("08:00:00");
    for (let i = 0; i < 2001; i++) await local.memory.appendHeartbeat({ ...beat("08:00:00"), at: new Date(start - i * 60_000).toISOString() });
    const { deps, out } = makeDeps({ local });
    await runCli(["local", "sync", "--deployment", "dep_1", "--dry-run", "--json"], deps);
    const o = JSON.parse(out.join("\n"));
    expect(o.requests.map((r: { url: string; body: { samples?: unknown[] } }) => r.body.samples?.length ?? "heartbeat")).toEqual([2000, 1, "heartbeat"]);
  });

  it("leaves the current minute for the next sync", () => {
    const beats = [beat("11:58:30"), beat("11:59:30")];
    const s = buildSamples({ rows: [], beats, targets: [TARGET] }, "dep_1", 0, at("11:59:59"));
    expect(s.map((x) => x.minute)).toEqual(["2026-12-18T11:58:00Z"]);
  });

  it("a minute where some heartbeats saw the server down is degraded", () => {
    const s = buildSamples({ rows: [], beats: [beat("11:00:01", true), beat("11:00:31", false)], targets: [TARGET] }, "dep_1", 0, NOW);
    expect(s[0]!.state).toBe("degraded");
  });

  it("a minute where every request got no response is down", async () => {
    const r = new MinuteRecorder({ target: TARGET, deployment: "dep_1", source: "local_agent" });
    r.start(1, tags(), at("11:00:01"));
    r.end(1, { outcome: "no_response", status: null, counts: null, ttftMs: null }, at("11:00:02"));
    const s = buildSamples({ rows: r.drain(at("11:02:00")), beats: [], targets: [TARGET] }, "dep_1", 0, NOW);
    expect(s[0]).toMatchObject({ state: "down", failed_requests: 1, source: "local_agent" });
  });

  it("several tenants in one class-minute send no single tenant, and every tenant in the tenants list", async () => {
    const r = new MinuteRecorder({ target: TARGET, deployment: "dep_1", source: "local_agent" });
    r.start(1, tags("api", "a"), at("11:00:01"));
    r.start(2, tags("api", "b"), at("11:00:01"));
    r.start(3, tags("api"), at("11:00:01"));
    r.end(1, okCounts(1, 3), at("11:00:02"));
    r.end(2, okCounts(1, 1), at("11:00:02"));
    r.end(3, okCounts(1, 9), at("11:00:02"));
    const s = buildSamples({ rows: r.drain(at("11:02:00")), beats: [], targets: [TARGET] }, "dep_1", 0, NOW);
    expect(s[0]).toMatchObject({ tenant: null, requests: 3, service_class: "api" });
    // Untagged requests are not a tenant; the tenants carry the tag values only, never request content.
    expect(s[0]!.tenants).toEqual([
      // One busy second shared by the three requests in flight.
      { tenant: "a", service_class: "api", requests: 1, input_tokens: 1, output_tokens: 3, busy_seconds: 0.333 },
      { tenant: "b", service_class: "api", requests: 1, input_tokens: 1, output_tokens: 1, busy_seconds: 0.333 },
    ]);
  });

  it("tenants beyond the limit are folded into one entry named other", () => {
    const tenants: Record<string, { requests: number; failed_requests: number; input_tokens: number; output_tokens: number; busy_ms: number }> = {};
    for (let i = 0; i < LOCAL.maxTenantsPerSample + 3; i++) tenants[`t${String(i).padStart(2, "0")}`] = { requests: 1, failed_requests: 0, input_tokens: 0, output_tokens: 100 - i, busy_ms: 1000 };
    const s = toSample("d", {
      minute: "2026-12-18T11:00:00.000Z", source: "local_agent", service_class: "paid", requests: 1, failed_requests: 0, no_response: 0, client_errors: 0,
      without_counts: 0, input_tokens: 0, output_tokens: 1, cached_input_tokens: 0, busy_ms: 1000, max_concurrency: 1, model_load_ms: 0,
      ttft_p50_ms: null, ttft_p90_ms: null, tpot_p90_ms: null, models: [], priorities: [], tenants,
    }, undefined);
    expect(s.tenants).toHaveLength(LOCAL.maxTenantsPerSample);
    const other = s.tenants.at(-1)!;
    expect(other).toMatchObject({ tenant: "other", service_class: "paid", requests: 4, busy_seconds: 4 });
    expect(s.tenants[0]!.tenant).toBe("t00");
  });

  it("untagged data from several servers needs --target", () => {
    const beats = [beat("11:00:01", true, null, "http://127.0.0.1:11434"), beat("11:00:01", true, null, "http://127.0.0.1:1234")];
    expect(() => selectForDeployment([], beats, "dep_1")).toThrow(/--target/);
    expect(selectForDeployment([], beats, "dep_1", "http://127.0.0.1:1234").beats).toHaveLength(1);
  });

  it("untagged data from another server never joins a tagged deployment", () => {
    const beats = [beat("11:00:01", true, "dep_1", "http://127.0.0.1:11434"), beat("11:00:01", true, null, "http://127.0.0.1:1234"), beat("11:01:01", true, null, "http://127.0.0.1:11434")];
    const sel = selectForDeployment([], beats, "dep_1");
    expect(sel.targets).toEqual(["http://127.0.0.1:11434"]);
    expect(sel.beats).toHaveLength(2);
  });
});
