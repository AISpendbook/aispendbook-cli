import { describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { HttpUploader, retryAfterMs, toIngestEvent, type IngestEvent, type UploadOptions } from "../src/sync.js";
import type { HttpClient, UsageEvent } from "../src/types.js";
import { fixedClock, fixtureEnv, makeDeps, NOW, RecordingUploader } from "./helpers.js";

const ALLOWED_KEYS = new Set([
  "event_id", "occurred_at", "provider", "model", "input_tokens", "output_tokens", "cache_read_tokens",
  "cache_write_tokens", "cache_write_1h_tokens", "feature", "project_id", "session_id", "metadata", "sdk",
]);

const usage: UsageEvent = {
  tool: "claude-code", provider: "anthropic", model: "claude-opus-5-5", occurredAt: new Date("2026-11-20T12:00:00Z"),
  dedupeKey: "msg_1:req_1", sessionId: "sess-1", project: "alpha", inputTokens: 10, outputTokens: 20,
  cacheReadTokens: 30, cacheWriteTokens: 40, cacheWrite1hTokens: 15,
};

describe("upload event shape", () => {
  it("has counts, model, time and pseudonymous ids only", () => {
    const e = toIngestEvent(usage, { plainProjectNames: false, version: "1.2.3" });
    expect(e).toEqual({
      event_id: expect.stringMatching(/^cc_[0-9a-f]{40}$/),
      occurred_at: "2026-11-20T12:00:00.000Z",
      provider: "anthropic",
      model: "claude-opus-5-5",
      input_tokens: 10,
      output_tokens: 20,
      cache_read_tokens: 30,
      cache_write_tokens: 40,
      cache_write_1h_tokens: 15,
      feature: "claude-code",
      project_id: expect.stringMatching(/^p_[0-9a-f]{24}$/),
      session_id: expect.stringMatching(/^s_[0-9a-f]{24}$/),
      metadata: { source: "aispendbook-cli", basis: "local-log", tool: "claude-code" },
      sdk: { name: "aispendbook-cli", version: "1.2.3" },
    });
    expect(JSON.stringify(e)).not.toMatch(/alpha|sess-1|msg_1/);
  });

  it("event ids are stable across runs, so re-syncs dedupe", () => {
    const a = toIngestEvent(usage, { plainProjectNames: false, version: "1" });
    const b = toIngestEvent({ ...usage }, { plainProjectNames: true, version: "2" });
    expect(a.event_id).toBe(b.event_id);
    expect(b.project_id).toBe("alpha");
  });
});

describe("sync command", () => {
  it("--dry-run sends nothing and needs no key", async () => {
    const { deps, out } = makeDeps();
    const uploader = deps.uploader as RecordingUploader;
    expect(await runCli(["sync", "--dry-run", "--since", "30d", "--json"], deps)).toBe(0);
    expect(uploader.calls).toHaveLength(0);
    const dry = JSON.parse(out.join("\n")) as { events: number; endpoint: string; sample: IngestEvent[] };
    expect(dry.events).toBe(11);
    expect(dry.endpoint).toBe("https://www.aispendbook.com/api/v1/ingest/batch");
  });

  it("refuses to upload without a sign-in or key: never anonymous", async () => {
    const { deps, err } = makeDeps();
    expect(await runCli(["sync"], deps)).toBe(2);
    expect(err.join("")).toMatch(/Not signed in\. Run: aispendbook login/);
    expect((deps.uploader as RecordingUploader).calls).toHaveLength(0);
  });

  it("uploads every request with no content fields and hashed project names, then saves state", async () => {
    const { deps, out, fs } = makeDeps({ env: { ...fixtureEnv("/state"), AISPENDBOOK_INGESTION_KEY: "afk_test_key" } });
    const uploader = deps.uploader as RecordingUploader;
    expect(await runCli(["sync", "--since", "30d", "--api", "https://example.test/"], deps)).toBe(0);
    const { events, options } = uploader.calls[0]!;
    expect(options).toMatchObject({ apiBase: "https://example.test", key: "afk_test_key", batchSize: 500 });
    expect(events).toHaveLength(11);
    for (const e of events) {
      for (const k of Object.keys(e)) expect(ALLOWED_KEYS.has(k)).toBe(true);
      expect(e.project_id).toMatch(/^p_/);
      expect(e.occurred_at).toMatch(/Z$/);
    }
    expect(new Set(events.map((e) => e.event_id)).size).toBe(11);
    expect(new Set(events.map((e) => e.event_id.slice(0, 3)))).toEqual(new Set(["cc_", "cx_", "gm_"]));
    const body = JSON.stringify(events);
    expect(body).not.toMatch(/SECRET|alpha|beta|myproj|\/Users\//);
    expect(out.join("")).toMatch(/Written: 11\./);
    const state = JSON.parse(fs.written.get("/state/sync-state.json")!);
    expect(state.lastSyncAt["https://example.test"]).toBe(NOW.toISOString());
  });

  it("--project-names plain sends readable names", async () => {
    const { deps } = makeDeps({ env: { ...fixtureEnv("/state"), AISPENDBOOK_INGESTION_KEY: "afk_k" } });
    await runCli(["sync", "--since", "30d", "--project-names", "plain"], deps);
    const names = new Set((deps.uploader as RecordingUploader).calls[0]!.events.map((e) => e.project_id));
    expect(names).toEqual(new Set(["alpha", "beta", "myproj", "gemini-aaaaaaaa"]));
  });

  it("starts a day before the last sync when no --since is given", async () => {
    const { deps, fs } = makeDeps({ env: { ...fixtureEnv("/state"), AISPENDBOOK_INGESTION_KEY: "afk_k" } });
    fs.written.set("/state/sync-state.json", JSON.stringify({ lastSyncAt: { "https://www.aispendbook.com": "2026-11-22T12:30:00Z" } }));
    await runCli(["sync"], deps);
    // From 2026-11-21T12:30Z: Claude msg_3, msg_4 and Gemini g1, g2, lg1
    expect((deps.uploader as RecordingUploader).calls[0]!.events).toHaveLength(5);
  });
});

function fakeHttp(responses: { status: number; body?: unknown; retryAfter?: string }[]) {
  const calls: { url: string; headers: Record<string, string>; body: { events: IngestEvent[] } }[] = [];
  const http: HttpClient = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body!) });
    const r = responses.shift() ?? { status: 200 };
    const n = calls[calls.length - 1]!.body.events.length;
    const body = r.body ?? { accepted: n, duplicates: 0, cross_source_duplicates: 0, rejected: [] };
    return {
      status: r.status,
      headers: { get: (h: string) => (h.toLowerCase() === "retry-after" ? r.retryAfter ?? null : null) },
      text: async () => JSON.stringify(body),
    };
  };
  return { http, calls };
}

const opts: UploadOptions = { apiBase: "https://api.test", ingestPath: "/api/v1/ingest/batch", key: "afk_secret", batchSize: 2, maxRetries: 3, maxRetryWaitMs: 60_000 };
const five = Array.from({ length: 5 }, (_, i) => toIngestEvent({ ...usage, dedupeKey: `m${i}` }, { plainProjectNames: false, version: "1" }));

describe("HttpUploader", () => {
  it("chunks into batches and sends the key as a bearer token", async () => {
    const { http, calls } = fakeHttp([]);
    const sleeps: number[] = [];
    const r = await new HttpUploader(http, { sleep: async (ms) => void sleeps.push(ms) }, fixedClock).upload(five, opts);
    expect(calls.map((c) => c.body.events.length)).toEqual([2, 2, 1]);
    expect(calls[0]!.url).toBe("https://api.test/api/v1/ingest/batch");
    expect(calls[0]!.headers.authorization).toBe("Bearer afk_secret");
    expect(r).toMatchObject({ accepted: 5, batchesSent: 3, error: null });
  });

  it("honours Retry-After on 429 and reports duplicates and rejections", async () => {
    const { http, calls } = fakeHttp([
      { status: 429, retryAfter: "3", body: { error: { code: "rate_limited", message: "slow down" } } },
      { status: 200, body: { accepted: 1, duplicates: 1, cross_source_duplicates: 0, rejected: [] } },
      { status: 200, body: { accepted: 0, duplicates: 0, cross_source_duplicates: 0, rejected: [{ index: 0, event_id: "x", reason: "too old" }, { index: 1, event_id: "y", reason: "bad" }] } },
      { status: 200, body: { accepted: 1, duplicates: 0, cross_source_duplicates: 0, rejected: [] } },
    ]);
    const sleeps: number[] = [];
    const r = await new HttpUploader(http, { sleep: async (ms) => void sleeps.push(ms) }, fixedClock).upload(five, opts);
    expect(sleeps).toEqual([3000]);
    expect(calls).toHaveLength(4);
    expect(r).toMatchObject({ accepted: 2, duplicates: 1, rejected: 2, retries: 1, error: null, rejectedReasons: ["too old", "bad"] });
  });

  it("stops on an auth error without retrying", async () => {
    const { http, calls } = fakeHttp([{ status: 401, body: { error: { message: "Invalid ingestion key" } } }]);
    const r = await new HttpUploader(http, { sleep: async () => undefined }, fixedClock).upload(five, opts);
    expect(calls).toHaveLength(1);
    expect(r.error).toBe("HTTP 401: Invalid ingestion key");
  });

  it("gives up after the retry limit on server errors", async () => {
    const { http, calls } = fakeHttp(Array.from({ length: 10 }, () => ({ status: 503 })));
    const r = await new HttpUploader(http, { sleep: async () => undefined }, fixedClock).upload(five, opts);
    expect(calls).toHaveLength(4);
    expect(r.error).toMatch(/HTTP 503/);
  });

  it("reads Retry-After as seconds or an HTTP date", () => {
    expect(retryAfterMs("2", NOW)).toBe(2000);
    expect(retryAfterMs(new Date(NOW.getTime() + 5000).toUTCString(), NOW)).toBe(5000);
    expect(retryAfterMs(null, NOW)).toBeNull();
  });
});

describe("sync progress", () => {
  it("reports each accepted batch with the total", async () => {
    const { http } = fakeHttp([]);
    const seen: [number, number][] = [];
    await new HttpUploader(http, { sleep: async () => {} }, fixedClock).upload(five, { ...opts, onBatch: (s, t) => void seen.push([s, t]) });
    expect(seen).toEqual([[1, 3], [2, 3], [3, 3]]);
  });

  it("formats the status line with a percent and a record estimate", async () => {
    const { formatProgress } = await import("../src/cli.js");
    expect(formatProgress({ stage: "reading" })).toBe("Reading local logs...");
    expect(formatProgress({ stage: "sending", batchesSent: 12, batches: 61, records: 30001 }))
      .toBe("Sending 12 of 61 batches (19%), about 5,902 of 30,001 records");
    expect(formatProgress({ stage: "sending", batchesSent: 61, batches: 61, records: 30001 }))
      .toBe("Sending 61 of 61 batches (100%), about 30,001 of 30,001 records");
  });
});
