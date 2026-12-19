import { describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { runRateCard, type RateCard, type RateCardDeps } from "../src/ratecard.js";
import type { HttpClient } from "../src/types.js";
import { fixtureEnv, makeDeps } from "./helpers.js";

const CARD: RateCard = {
  id: "rc_1", version: 3, effective_date: "2026-11-01",
  rows: [
    { pool_id: "pool-a", service_class: "blended", kind: "blended", input_per_mtok_micros: 1_000_000, output_per_mtok_micros: 2_000_000 },
    { pool_id: "pool-a", service_class: "subscriber", kind: "class", input_per_mtok_micros: 3_000_000, output_per_mtok_micros: 6_000_000 },
  ],
};

interface Call { url: string; method: string; headers: Record<string, string>; body?: string }

function fakeHttp(routes: (c: Call) => { status: number; json: unknown }): { http: HttpClient; calls: Call[] } {
  const calls: Call[] = [];
  const http: HttpClient = async (url, init) => {
    const c = { url, ...init };
    calls.push(c);
    const r = routes(c);
    return { status: r.status, headers: { get: () => null }, text: async () => JSON.stringify(r.json) };
  };
  return { http, calls };
}

function io(http: HttpClient, kind: "oauth" | "ingestion_key" = "oauth"): RateCardDeps {
  return { http, credential: async () => ({ kind, token: "spa_token" }) };
}

const ENV = { ...fixtureEnv("/state"), AISPENDBOOK_LITELLM_KEY: "sk-master", AISPENDBOOK_LANGFUSE_PUBLIC_KEY: "pk", AISPENDBOOK_LANGFUSE_SECRET_KEY: "sk" };
const LITELLM = ["push", "--gateway", "litellm", "--url", "http://127.0.0.1:4000", "--rate-card", "rc_1", "--pool", "pool-a", "--model", "llama-own", "--model-id", "m-1", "--api", "http://127.0.0.1:8000"];

function litellmRoutes(card: RateCard = CARD) {
  return (c: Call) => {
    if (c.url.endsWith("/api/v1/cli/rate-cards/rc_1")) return { status: 200, json: card };
    if (c.url.endsWith("/model/info")) {
      return { status: 200, json: { data: [
        { model_name: "llama-own", litellm_params: { model: "hosted_vllm/llama" }, model_info: { id: "m-1" } },
        { model_name: "llama-own", litellm_params: { model: "bedrock/meta.llama3" }, model_info: { id: "m-bedrock" } },
      ] } };
    }
    if (c.method === "PATCH") return { status: 200, json: { ok: true } };
    return { status: 404, json: {} };
  };
}

describe("rate-card push", () => {
  it("is registered in the CLI and documented", async () => {
    const { deps, out } = makeDeps();
    expect(await runCli(["rate-card", "--help"], deps)).toBe(0);
    expect(out.join("\n")).toMatch(/--model-id is the deployment's model_info.id/);
    expect(out.join("\n")).toMatch(/Not yet run against a live LiteLLM proxy/);
  });

  it("LiteLLM: a dry run reads the proxy and writes nothing; a push changes only the deployment with that model id", async () => {
    const { http, calls } = fakeHttp(litellmRoutes());
    const { deps, out } = makeDeps({ env: ENV });
    expect(await runRateCard([...LITELLM, "--dry-run"], deps, io(http))).toBe(0);
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
    expect(out.join("\n")).toMatch(/planned: PATCH http:\/\/127.0.0.1:4000\/model\/m-1\/update/);
    expect(calls[0]!.headers.authorization).toBe("Bearer spa_token");

    expect(await runRateCard(LITELLM, deps, io(http))).toBe(0);
    const patches = calls.filter((c) => c.method === "PATCH");
    expect(patches.map((p) => p.url)).toEqual(["http://127.0.0.1:4000/model/m-1/update"]); // the Bedrock fallback is untouched
    expect(JSON.parse(patches[0]!.body!)).toEqual({ litellm_params: { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 } });
    expect(patches[0]!.headers.authorization).toBe("Bearer sk-master");
  });

  it("LiteLLM: needs a model id, and waits for the card's effective date", async () => {
    const { deps } = makeDeps({ env: ENV });
    const { http, calls } = fakeHttp(litellmRoutes({ ...CARD, effective_date: "2099-01-01" }));
    const noId = LITELLM.filter((a, i) => a !== "--model-id" && LITELLM[i - 1] !== "--model-id");
    await expect(runRateCard(noId, deps, io(http))).rejects.toThrow(/--model-id is required/);
    expect(await runRateCard(LITELLM, deps, io(http))).toBe(1);
    expect(calls.filter((c) => c.method === "PATCH")).toHaveLength(0);
  });

  it("refuses an ingestion key for reading the card and keeps gateway secrets out of flags", async () => {
    const { deps } = makeDeps({ env: ENV });
    const { http } = fakeHttp(litellmRoutes());
    await expect(runRateCard(LITELLM, deps, io(http, "ingestion_key"))).rejects.toThrow(/Sign in to read a rate card/);
    const { deps: noKey } = makeDeps({ env: fixtureEnv("/state") });
    await expect(runRateCard(LITELLM, noKey, io(http))).rejects.toThrow(/Set AISPENDBOOK_LITELLM_KEY/);
  });

  it("Langfuse: posts a same-date correction and leaves an identical definition alone", async () => {
    const stored: Record<string, unknown>[] = [{
      modelName: "llama-own", startDate: "2026-11-01T00:00:00.000Z",
      pricingTiers: [{ name: "Standard", isDefault: true, priority: 0, conditions: [], prices: { input: 9e-9, output: 9e-9 } }],
    }];
    const { http, calls } = fakeHttp((c) => {
      if (c.url.endsWith("/api/v1/cli/rate-cards/rc_1")) return { status: 200, json: CARD };
      if (c.url.includes("/api/public/models") && c.method === "GET") return { status: 200, json: { data: stored, meta: { totalPages: 1 } } };
      if (c.url.endsWith("/api/public/models") && c.method === "POST") {
        stored.push(JSON.parse(c.body!));
        return { status: 200, json: { id: "lf" } };
      }
      return { status: 404, json: {} };
    });
    const { deps, out } = makeDeps({ env: ENV });
    const args = ["push", "--gateway", "langfuse", "--url", "http://127.0.0.1:3000", "--rate-card", "rc_1", "--pool", "pool-a", "--model", "llama-own", "--api", "http://127.0.0.1:8000"];
    expect(await runRateCard(args, deps, io(http))).toBe(0);
    expect(out.join("\n")).toMatch(/sent: POST .*other prices/s);
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.headers.authorization).toBe(`Basic ${Buffer.from("pk:sk").toString("base64")}`);
    expect(JSON.parse(post.body!)).toMatchObject({ modelName: "llama-own", matchPattern: "(?i)^llama\\-own$", startDate: "2026-11-01T00:00:00Z", unit: "TOKENS" });
    out.length = 0;
    expect(await runRateCard(args, deps, io(http))).toBe(0);
    expect(out.join("\n")).toMatch(/^unchanged/m);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("warns when the gateway key would cross the network over plain http", async () => {
    const { http } = fakeHttp(litellmRoutes());
    const { deps, err } = makeDeps({ env: ENV });
    const lan = LITELLM.map((a) => (a === "http://127.0.0.1:4000" ? "http://10.0.0.5:4000" : a));
    expect(await runRateCard([...lan, "--dry-run"], deps, io(http))).toBe(0);
    expect(err.join("\n")).toMatch(/plain http/);
  });
});
