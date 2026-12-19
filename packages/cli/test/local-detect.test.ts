import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { discover, probeServer } from "../src/local/detect.js";
import { parsePrometheus, sumMetric } from "../src/local/prometheus.js";
import { makeDeps } from "./helpers.js";
import { FakeHttp, FakeSystem, fakeLocal, realNet } from "./local-fakes.js";
import { startServer } from "./local-helpers.js";

const OLLAMA = "http://127.0.0.1:11434";
const ollamaRoutes = {
  [`${OLLAMA}/api/version`]: { body: '{"version":"0.13.0"}' },
  [`${OLLAMA}/api/ps`]: { body: JSON.stringify({ models: [{ name: "gemma3:12b", model: "gemma3:12b", size: 9_000_000_000, size_vram: 9_000_000_000, details: { parameter_size: "12.2B", quantization_level: "Q4_K_M" }, expires_at: "2026-12-18T12:05:00Z" }] }) },
  [`${OLLAMA}/api/tags`]: { body: JSON.stringify({ models: [
    { name: "gemma3:12b", size: 8_100_000_000, details: { parameter_size: "12.2B", quantization_level: "Q4_K_M" } },
    { name: "qwen3:8b", size: 5_200_000_000, details: { parameter_size: "8.2B", quantization_level: "Q4_K_M" } },
  ] }) },
};

const LLAMA_METRICS = `# HELP llamacpp:prompt_tokens_total Number of prompt tokens processed.
# TYPE llamacpp:prompt_tokens_total counter
llamacpp:prompt_tokens_total 1200
llamacpp:prompt_seconds_total 3.5
llamacpp:tokens_predicted_total 800
llamacpp:tokens_predicted_seconds_total 20.25
llamacpp:requests_processing 1
llamacpp:requests_deferred 2
`;

const VLLM_METRICS = `vllm:num_requests_running{model_name="qwen"} 3
vllm:num_requests_running{model_name="llama"} 1
vllm:num_requests_waiting{model_name="qwen"} 4
vllm:kv_cache_usage_perc{model_name="qwen"} 0.42
vllm:prompt_tokens_total{model_name="qwen"} 1e6
vllm:generation_tokens_total{model_name="qwen"} 250000
vllm:time_to_first_token_seconds_bucket{le="+Inf",model_name="qwen"} 10
`;

describe("prometheus", () => {
  it("parses labels, exponents and +Inf, and sums across label sets", () => {
    const s = parsePrometheus(VLLM_METRICS);
    expect(sumMetric(s, "vllm:num_requests_running")).toBe(4);
    expect(sumMetric(s, "vllm:prompt_tokens_total")).toBe(1_000_000);
    expect(s.find((x) => x.name.endsWith("_bucket"))!.labels).toEqual({ le: "+Inf", model_name: "qwen" });
    expect(sumMetric(s, "missing")).toBeNull();
  });
});

describe("detection", () => {
  it("Ollama: version, loaded models with sizes, and local models", async () => {
    const r = await probeServer(new FakeHttp(ollamaRoutes), OLLAMA);
    expect(r).toMatchObject({ runtime: "ollama", version: "0.13.0", identifiedBy: "GET /api/version", metricsAvailable: false });
    expect(r.models).toEqual([
      { name: "gemma3:12b", loaded: true, sizeBytes: 9_000_000_000, vramBytes: 9_000_000_000, parameterSize: "12.2B", quantization: "Q4_K_M", expiresAt: "2026-12-18T12:05:00Z" },
      { name: "qwen3:8b", loaded: false, sizeBytes: 5_200_000_000, vramBytes: null, parameterSize: "8.2B", quantization: "Q4_K_M", expiresAt: null },
    ]);
    expect(r.notes.join(" ")).toMatch(/no metrics endpoint.*local proxy/);
  });

  it("llama-server with --metrics: engine metrics, model size and slots", async () => {
    const b = "http://127.0.0.1:9931";
    const r = await probeServer(new FakeHttp({
      [`${b}/metrics`]: { body: LLAMA_METRICS, contentType: "text/plain" },
      [`${b}/v1/models`]: { body: JSON.stringify({ object: "list", data: [{ id: "Llama-3.1-8B-Q4_K_M.gguf", owned_by: "llamacpp", meta: { size: 4_912_898_304 } }] }) },
      [`${b}/props`]: { body: '{"total_slots": 4}' },
    }), b);
    expect(r).toMatchObject({ runtime: "llama.cpp", identifiedBy: "GET /metrics", slots: 4, metricsAvailable: true });
    expect(r.models[0]).toMatchObject({ name: "Llama-3.1-8B-Q4_K_M.gguf", sizeBytes: 4_912_898_304 });
    expect(r.metrics.find((m) => m.metric === "llamacpp:requests_deferred")?.value).toBe(2);
  });

  it("llama-server without --metrics is identified by its model list and told how to turn metrics on", async () => {
    const b = "http://127.0.0.1:8080";
    const r = await probeServer(new FakeHttp({
      [`${b}/metrics`]: { body: "not found", status: 501 },
      [`${b}/v1/models`]: { body: JSON.stringify({ data: [{ id: "m.gguf", owned_by: "llamacpp" }] }) },
    }), b);
    expect(r.runtime).toBe("llama.cpp");
    expect(r.notes.join(" ")).toMatch(/--metrics/);
  });

  it("vLLM by its metric names, with gauges summed across models", async () => {
    const b = "http://127.0.0.1:8000";
    const r = await probeServer(new FakeHttp({ [`${b}/metrics`]: { body: VLLM_METRICS }, [`${b}/v1/models`]: { body: '{"data":[{"id":"qwen","owned_by":"vllm"}]}' } }), b);
    expect(r.runtime).toBe("vllm");
    expect(Object.fromEntries(r.metrics.map((m) => [m.metric, m.value]))).toMatchObject({ "vllm:num_requests_running": 4, "vllm:num_requests_waiting": 4, "vllm:kv_cache_usage_perc": 0.42 });
  });

  it("SGLang without --enable-metrics is named by its default port and says so", async () => {
    const b = "http://127.0.0.1:30000";
    const r = await probeServer(new FakeHttp({ [`${b}/v1/models`]: { body: '{"data":[{"id":"qwen"}]}' } }), b);
    expect(r.runtime).toBe("sglang");
    expect(r.identifiedBy).toMatch(/default port 30000 \(not confirmed/);
    expect(r.notes.join(" ")).toMatch(/--enable-metrics/);
  });

  it("LM Studio by its REST model list, best effort", async () => {
    const b = "http://127.0.0.1:1234";
    const r = await probeServer(new FakeHttp({
      [`${b}/v1/models`]: { body: '{"data":[{"id":"qwen3-8b"}]}' },
      [`${b}/api/v0/models`]: { body: '{"data":[{"id":"qwen3-8b","state":"loaded","quantization":"Q4_K_M"},{"id":"gemma","state":"not-loaded"}]}' },
    }), b);
    expect(r.runtime).toBe("lmstudio");
    expect(r.models.map((m) => [m.name, m.loaded])).toEqual([["qwen3-8b", true], ["gemma", false]]);
  });

  it("an unknown server on an undocumented port is not named", async () => {
    const b = "http://127.0.0.1:5555";
    const r = await probeServer(new FakeHttp({ [`${b}/v1/models`]: { body: '{"data":[{"id":"x"}]}' } }), b);
    expect(r.runtime).toBeNull();
    expect(r.notes.join(" ")).toMatch(/not identified/);
  });

  it("discover probes only documented default ports on 127.0.0.1", async () => {
    const http = new FakeHttp(ollamaRoutes);
    const found = await discover(http, []);
    expect(found.map((r) => r.url)).toEqual([OLLAMA]);
    const ports = [...new Set(http.calls.map((u) => new URL(u).port))].sort();
    expect(ports).toEqual(["11434", "1234", "30000", "8000", "8080", "9931"]);
    expect(http.calls.every((u) => u.startsWith("http://127.0.0.1:"))).toBe(true);
  });
});

describe("local status command", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it("prints runtime, models, sizes and RAM, and only reads the GPU limit", async () => {
    const { deps, out } = makeDeps({ local: fakeLocal({ http: new FakeHttp(ollamaRoutes) }) });
    expect(await runCli(["local"], deps)).toBe(0);
    const t = out.join("\n");
    expect(t).toMatch(/32\.0 GB RAM/);
    expect(t).toMatch(/Ollama at http:\/\/127\.0\.0\.1:11434, version 0\.13\.0/);
    expect(t).toMatch(/gemma3:12b {2}12\.2B, Q4_K_M, 8\.4 GB/);
    expect(t).toMatch(/iogpu\.wired_limit_mb could not be read/);
    expect(t).toMatch(/never changes the GPU limit/);
    expect(t).toMatch(/Parallel slots: not reported by Ollama's API.*OLLAMA_NUM_PARALLEL/);
    expect(t).toMatch(/Nothing was sent anywhere/);
  });

  it("--interval shows the per-second change of engine counters", async () => {
    const b = "http://127.0.0.1:9931";
    let reads = 0;
    const http = new FakeHttp({ [`${b}/v1/models`]: { body: '{"data":[{"id":"m","owned_by":"llamacpp"}]}' } });
    const get = http.get.bind(http);
    http.get = async (url: string) => {
      if (url === `${b}/metrics`) {
        reads++;
        return { status: 200, contentType: "text/plain", body: `llamacpp:prompt_tokens_total ${reads === 1 ? 100 : 300}\nllamacpp:tokens_predicted_total ${reads === 1 ? 10 : 50}\n` };
      }
      return get(url);
    };
    const { deps, out } = makeDeps({ local: fakeLocal({ http }) });
    expect(await runCli(["local", "status", "--url", b, "--interval", "10", "--json"], deps)).toBe(0);
    const j = JSON.parse(out.join("\n"));
    expect(j.servers[0].rates).toEqual({ seconds: 10, values: [{ metric: "llamacpp:prompt_tokens_total", label: "prompt tokens", perSecond: 20 }, { metric: "llamacpp:tokens_predicted_total", label: "generated tokens", perSecond: 4 }] });
  });

  it("against a real HTTP server (Ollama shape)", async () => {
    const up = await startServer((req, res) => {
      const body = req.url === "/api/version" ? '{"version":"0.13.0"}' : req.url === "/api/ps" ? '{"models":[]}' : req.url === "/api/tags" ? '{"models":[]}' : null;
      res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
      res.end(body ?? "");
    });
    cleanups.push(() => up.close());
    const { deps, out } = makeDeps({ local: fakeLocal({ http: realNet.http, system: new FakeSystem([], "linux") }) });
    expect(await runCli(["local", "--url", up.url], deps)).toBe(0);
    expect(out.join("\n")).toMatch(/Ollama at http:\/\/127\.0\.0\.1:\d+, version 0\.13\.0/);
    expect(out.join("\n")).not.toMatch(/GPU memory limit/);
  });

  it("nothing found", async () => {
    const { deps, out } = makeDeps({ local: fakeLocal() });
    expect(await runCli(["local", "status"], deps)).toBe(0);
    expect(out.join("\n")).toMatch(/No local model server answered/);
  });

  it("--help prints the local help", async () => {
    const { deps, out } = makeDeps({ local: fakeLocal() });
    expect(await runCli(["local", "--help"], deps)).toBe(0);
    expect(out.join("\n")).toMatch(/^aispendbook local: local and self-hosted model servers/);
    const { deps: d2, err } = makeDeps({ local: fakeLocal() });
    expect(await runCli(["local", "nope"], d2)).toBe(2);
    expect(err.join("\n")).toMatch(/Unknown local command/);
  });
});

describe("MLX, loaded models, parallel slots and the GPU wired limit", () => {
  it("mlx_lm.server on 8080 is named MLX, not llama-server, and its model list is not called loaded", async () => {
    const b = "http://127.0.0.1:8080";
    const r = await probeServer(new FakeHttp({
      [`${b}/v1/models`]: { body: '{"object":"list","data":[{"id":"mlx-community/Qwen3-8B-4bit","object":"model","created":1766000000},{"id":"mlx-community/gemma-3-4b","object":"model","created":1766000000}]}' },
      [`${b}/health`]: { body: '{"status":"ok"}' },
    }), b);
    expect(r.runtime).toBe("mlx");
    expect(r.identifiedBy).toMatch(/not confirmed/);
    expect(r.models.map((m) => m.loaded)).toEqual([null, null]);
    expect(r.slotsNote).toMatch(/not reported by mlx_lm\.server/);
  });

  it("an unidentified server on 8080 names both runtimes that use the port", async () => {
    const b = "http://127.0.0.1:8080";
    const r = await probeServer(new FakeHttp({ [`${b}/v1/models`]: { body: "{\"data\":[]}" } }), b);
    expect(r.runtime).toBeNull();
    expect(r.notes.join(" ")).toMatch(/llama\.cpp llama-server and MLX mlx_lm\.server/);
  });

  it("llama-server reports its slots and its one loaded model", async () => {
    const b = "http://127.0.0.1:9931";
    const r = await probeServer(new FakeHttp({
      [`${b}/v1/models`]: { body: '{"data":[{"id":"qwen3-8b.gguf","owned_by":"llamacpp"}]}' },
      [`${b}/props`]: { body: '{"total_slots":4}' },
    }), b);
    expect([r.runtime, r.slots]).toEqual(["llama.cpp", 4]);
    expect(r.models[0]!.loaded).toBe(true);
  });

  it("prints the macOS wired GPU limit read with sysctl", async () => {
    class Mac extends FakeSystem {
      async gpuWiredLimitMb() {
        return 49_152;
      }
    }
    const { deps, out } = makeDeps({ local: fakeLocal({ http: new FakeHttp(ollamaRoutes), system: new Mac() }) });
    expect(await runCli(["local"], deps)).toBe(0);
    expect(out.join("\n")).toMatch(/iogpu\.wired_limit_mb is 49,152 MB/);
    const { deps: d2, out: o2 } = makeDeps({ local: fakeLocal({ http: new FakeHttp(ollamaRoutes), system: new Mac() }) });
    expect(await runCli(["local", "--json"], d2)).toBe(0);
    expect(JSON.parse(o2.join("\n")).system.gpu_wired_limit_mb).toBe(49_152);
  });
});
