/**
 * The egress contract of `aispendbook local sync`: only counts and timings leave the machine.
 * A request whose prompt and response carry distinctive text goes through the real proxy, into the
 * local store, and out as the exact sync payloads; the text must appear nowhere in them, and every
 * payload must have exactly the published fields.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { MinuteRecorder } from "../src/local/busy.js";
import { LOCAL } from "../src/config.js";
import { CAPACITY_BODY_FIELDS, CAPACITY_SAMPLE_FIELDS, HEARTBEAT_FIELDS, OTHER_TENANT, TENANT_SHARE_FIELDS } from "../src/local/contract.js";
import { MemoryLocalStore } from "../src/local/store.js";
import { runLocalSync } from "../src/local/sync.js";
import { makeDeps, RecordingPoster } from "./helpers.js";
import { readBody, send, startProxy, startServer } from "./local-helpers.js";
import { fakeLocal } from "./local-fakes.js";

const PROMPT_SECRET = "PROMPT-zebra-7731-confidential-merger-plan";
const RESPONSE_SECRET = "RESPONSE-heron-5519-board-minutes";
const TENANT = "acme-corp";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function proxiedStore(): Promise<{ store: MemoryLocalStore; nowMs: number }> {
  let sawPrompt = false;
  const up = await startServer(async (req, res) => {
    sawPrompt = (await readBody(req)).toString().includes(PROMPT_SECRET);
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    res.write(`${JSON.stringify({ model: "gemma3:4b", message: { role: "assistant", content: RESPONSE_SECRET }, done: false })}\n`);
    res.end(`${JSON.stringify({ model: "gemma3:4b", message: { role: "assistant", content: "" }, done: true, done_reason: "stop", total_duration: 9e8, load_duration: 1e8, prompt_eval_count: 31, prompt_eval_duration: 2e8, eval_count: 12, eval_duration: 6e8 })}\n`);
  });
  cleanups.push(() => up.close());
  const rec = new MinuteRecorder({ target: up.url, deployment: "dep_mac_mini", source: "ollama_proxy" });
  const p = await startProxy(up.url, rec);
  cleanups.push(() => p.proxy.close());
  const r = await send(p.url, {
    path: "/api/chat",
    headers: { "content-type": "application/json", "x-spendbook-class": "subscriber", "x-spendbook-tenant": TENANT, "x-spendbook-priority": "2" },
    body: JSON.stringify({ model: "gemma3:4b", messages: [{ role: "user", content: PROMPT_SECRET }], stream: true }),
  });
  expect(sawPrompt).toBe(true); // the prompt really went through
  expect(r.body.toString()).toContain(RESPONSE_SECRET); // and so did the response
  const store = new MemoryLocalStore();
  const end = Date.now() + 120_000;
  await store.appendRows(rec.drain(end, true));
  await store.appendHeartbeat({ at: new Date(Date.now()).toISOString(), target: up.url, deployment: "dep_mac_mini", upstream_up: true, runtime: "ollama", models_loaded: ["gemma3:4b"], agent_version: "9.9.9", source: "ollama_proxy" });
  return { store, nowMs: end };
}

describe("capacity sync payload contract", () => {
  it("carries no prompt or response text and exactly the published fields", async () => {
    const { store, nowMs } = await proxiedStore();
    const o = await runLocalSync({
      deployment: "dep_mac_mini", dryRun: true, apiBase: "https://api.example.test", token: null, version: "9.9.9", nowMs,
      store, poster: new RecordingPoster(), sleep: async () => undefined,
    });
    expect(o.requests.length).toBe(2);
    const payload = JSON.stringify(o.requests);
    for (const secret of [PROMPT_SECRET, RESPONSE_SECRET, "zebra", "heron", "merger", "board minutes", "assistant", "messages"]) {
      expect(payload).not.toContain(secret);
    }
    const [capacity, heartbeat] = o.requests;
    expect(capacity!.url).toBe("https://api.example.test/api/v1/ingest/capacity");
    expect(Object.keys(capacity!.body as object)).toEqual([...CAPACITY_BODY_FIELDS]);
    const samples = (capacity!.body as { samples: Record<string, unknown>[] }).samples;
    expect(samples.length).toBeGreaterThan(0);
    for (const s of samples) expect(Object.keys(s)).toEqual([...CAPACITY_SAMPLE_FIELDS]);
    const busy = samples.find((s) => s.requests === 1)!;
    expect(busy).toMatchObject({
      deployment_id: "dep_mac_mini", source: "ollama_proxy", state: "up", requests: 1, input_tokens: 31, output_tokens: 12,
      model_load_seconds: 0.1, model: "gemma3:4b", service_class: "subscriber", tenant: TENANT, priority: 2, queue_depth_max: null, kv_cache_usage_max: null,
      tenants: [{ tenant: TENANT, service_class: "subscriber", requests: 1, input_tokens: 31, output_tokens: 12, busy_seconds: expect.any(Number) }],
    });
    for (const t of busy.tenants as Record<string, unknown>[]) expect(Object.keys(t)).toEqual([...TENANT_SHARE_FIELDS]);
    expect(busy.minute).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00Z$/);
    expect(heartbeat!.url).toBe("https://api.example.test/api/v1/ingest/capacity/heartbeat");
    expect(Object.keys(heartbeat!.body as object)).toEqual([...HEARTBEAT_FIELDS]);
    expect(heartbeat!.body).toMatchObject({ deployment_id: "dep_mac_mini", runtime: "ollama", models_loaded: ["gemma3:4b"], agent_version: "9.9.9" });
  });

  it("the payload actually posted is the dry-run payload", async () => {
    const { store, nowMs } = await proxiedStore();
    const dry = await runLocalSync({ deployment: "dep_mac_mini", dryRun: true, apiBase: "https://api.example.test", token: null, version: "1", nowMs, store, poster: new RecordingPoster(), sleep: async () => undefined });
    const poster = new RecordingPoster({ status: 200, error: null, body: { written: 1 } });
    await runLocalSync({ deployment: "dep_mac_mini", dryRun: false, apiBase: "https://api.example.test", token: "afk_test", version: "1", nowMs, store, poster, sleep: async () => undefined });
    expect(poster.calls.map((c) => c.body)).toEqual(dry.requests.map((r) => r.body));
    expect(JSON.stringify(poster.calls)).not.toContain(PROMPT_SECRET);
  });

  it("`local fields` prints exactly the allowed fields", async () => {
    const { deps, out } = makeDeps({ local: fakeLocal() });
    expect(await runCli(["local", "fields", "--json"], deps)).toBe(0);
    const f = JSON.parse(out.join("\n"));
    expect(f.capacity_sample_fields).toEqual([...CAPACITY_SAMPLE_FIELDS]);
    expect(f.heartbeat_fields).toEqual([...HEARTBEAT_FIELDS]);
    const { deps: d2, out: o2 } = makeDeps({ local: fakeLocal() });
    await runCli(["local", "fields"], d2);
    for (const k of [...CAPACITY_SAMPLE_FIELDS, ...HEARTBEAT_FIELDS]) expect(o2.join("\n")).toContain(`  ${k} `);
  });

  // In this monorepo the server's model is next door; the public CLI repo has no services/ and skips this.
  const py = fileURLToPath(new URL("../../../services/api/app/finance/capacity_samples.py", import.meta.url));
  it.skipIf(!existsSync(py))("matches the server's CapacitySampleInput and HeartbeatInput field names", () => {
    const src = readFileSync(py, "utf8");
    const fieldsOf = (cls: string) => {
      const block = src.split(`class ${cls}(`)[1]!.split(/\nclass |\ndef /)[0]!;
      return [...block.matchAll(/^ {4}([a-z_][a-z0-9_]*): /gm)].map((m) => m[1]);
    };
    // Fields the server added for engine metrics, each with a default the proxy's measurements match:
    // busy_basis "measured", preemptions unknown, host_machine none (the proxy is the host). The proxy leaves them out.
    const serverDefaults = ["busy_basis", "preemptions", "host_machine"];
    for (const f of serverDefaults) expect(src).toMatch(new RegExp(`^ {4}${f}: [^\n]*= `, "m"));
    expect(fieldsOf("CapacitySampleInput").filter((f) => !serverDefaults.includes(f!))).toEqual([...CAPACITY_SAMPLE_FIELDS]);
    expect(fieldsOf("HeartbeatInput")).toEqual([...HEARTBEAT_FIELDS]);
    expect(fieldsOf("TenantShare")).toEqual([...TENANT_SHARE_FIELDS]);
    expect(src).toMatch(new RegExp(`^OTHER_TENANT = "${OTHER_TENANT}"`, "m"));
  });

  const settings = fileURLToPath(new URL("../../../services/api/app/core/config.py", import.meta.url));
  it.skipIf(!existsSync(settings))("uses the server's default backdating window and tenant limit", () => {
    const src = readFileSync(settings, "utf8");
    expect(src).toMatch(new RegExp(`capacity_backdate_days: int = Field\\(${LOCAL.defaultBackdateDays},`));
    expect(src).toMatch(new RegExp(`capacity_max_tenants_per_sample: int = Field\\(${LOCAL.maxTenantsPerSample},`));
  });
});
