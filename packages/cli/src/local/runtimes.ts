/**
 * The local inference servers `aispendbook local` knows, where each listens by default, and what each
 * exposes. Every fact below comes from the project's own documentation, read on 2026-12-18:
 *
 * - Ollama: binds 127.0.0.1 port 11434 by default; `OLLAMA_HOST` changes it; no metrics endpoint is
 *   documented. `GET /api/version`, `GET /api/ps` (loaded models: name, size, size_vram, details,
 *   expires_at) and `GET /api/tags` (local models: name, size, details.parameter_size,
 *   details.quantization_level). Final responses carry prompt_eval_count, prompt_eval_cached_count,
 *   eval_count and total_duration, load_duration, prompt_eval_duration, eval_duration in nanoseconds.
 *   https://docs.ollama.com/faq
 *   https://github.com/ollama/ollama/blob/main/docs/api.md
 *   https://docs.ollama.com/api/openai-compatibility (stream_options.include_usage is supported)
 * - llama.cpp llama-server: `--host` default 127.0.0.1, `--port` default 9931 (the Docker examples set
 *   8080). `GET /metrics` only with `--metrics`: llamacpp:prompt_tokens_total, prompt_seconds_total,
 *   tokens_predicted_total, tokens_predicted_seconds_total, requests_processing, requests_deferred,
 *   n_busy_slots_per_decode. `GET /health`, `GET /props` (total_slots), `GET /v1/models` (one element,
 *   owned_by "llamacpp", meta.size in bytes). OpenAI-compatible responses carry `usage`; the native
 *   `/completion` carries tokens_evaluated and tokens_cached.
 *   https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md
 * - vLLM: `vllm serve --port` default 8000. `/metrics` on the OpenAI-compatible server:
 *   vllm:num_requests_running, num_requests_waiting, kv_cache_usage_perc, prompt_tokens_total,
 *   generation_tokens_total, request_success_total, all labelled model_name.
 *   https://docs.vllm.ai/en/latest/cli/serve.html
 *   https://docs.vllm.ai/en/latest/usage/metrics.html
 *   https://docs.vllm.ai/en/latest/design/metrics.html
 * - SGLang: `--host` default 127.0.0.1, `--port` default 30000, `/metrics` only with `--enable-metrics`:
 *   sglang:num_running_reqs, num_queue_reqs, token_usage, prompt_tokens_total, generation_tokens_total.
 *   https://docs.sglang.io/advanced_features/server_arguments.html
 *   https://docs.sglang.io/references/production_metrics.html
 * - LM Studio (best effort): the docs' examples assume port 1234 (the default port itself is not stated
 *   on the pages read); OpenAI-compatible `GET /v1/models`; REST `GET /api/v0/models` lists loaded and
 *   downloaded models with a `state` field. Only "not-loaded" is shown in the docs; "loaded" as the
 *   other value is NOT VERIFIED. No authentication by default.
 *   https://lmstudio.ai/docs/developer/openai-compat
 *   https://lmstudio.ai/docs/developer/rest/endpoints
 *   https://lmstudio.ai/docs/developer/core/authentication
 * - MLX (mlx_lm.server): starts "on port 8080 of the localhost"; `GET /v1/models` returns "a list of
 *   locally available models" (not only the loaded one), each with id and created (the source adds
 *   object "model" and no owned_by); `GET /health`. No parallel setting is documented; the source has
 *   --decode-concurrency (default 32) and --prompt-concurrency (default 8) for batchable requests, and the
 *   docs say requests run one at a time with --kv-bits. The parallel setting is not served over HTTP.
 *   https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/SERVER.md
 *   https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/server.py (read 2026-12-18)
 *
 * Parallel slots (how many requests the runtime serves at once) are read only where the runtime serves
 * them: llama-server's GET /props total_slots. Ollama sets them with OLLAMA_NUM_PARALLEL on the server
 * ("When unset or zero, MLX on Metal chooses a conservative default based on available memory", other
 * backends default to 1; https://docs.ollama.com/faq); vLLM with --max-num-seqs; SGLang with
 * --max-running-requests; none of them reports the value over HTTP, so `local status` says so.
 *
 * Ports that no project documents are never probed; pass --url for anything else.
 */

export type RuntimeId = "ollama" | "llama.cpp" | "vllm" | "sglang" | "lmstudio" | "mlx";

export interface RuntimePort {
  port: number;
  basis: string;
}

export interface RuntimeInfo {
  id: RuntimeId;
  name: string;
  ports: RuntimePort[];
  /** Where token counts and busy time come from for this runtime. */
  measurement: string;
  /** Shown when the runtime answers but serves no metrics. */
  metricsHint: string | null;
  /** Where its parallel slot count is set, when the runtime does not serve it over HTTP. */
  slotsNote: string | null;
  docs: string[];
}

export const RUNTIMES: readonly RuntimeInfo[] = [
  {
    id: "ollama", name: "Ollama",
    ports: [{ port: 11434, basis: "Ollama's default (docs.ollama.com/faq)" }],
    measurement: "Ollama has no metrics endpoint. Token counts, timings and busy time come from: aispendbook local proxy",
    metricsHint: null,
    slotsNote: "Parallel slots: not reported by Ollama's API. They are OLLAMA_NUM_PARALLEL on the server (unset: MLX on Metal picks from memory, other backends use 1; docs.ollama.com/faq). Enter the value on the deployment.",
    docs: ["https://docs.ollama.com/faq", "https://github.com/ollama/ollama/blob/main/docs/api.md"],
  },
  {
    id: "llama.cpp", name: "llama.cpp llama-server",
    ports: [
      { port: 9931, basis: "llama-server's --port default (server README)" },
      { port: 8080, basis: "the port llama.cpp's Docker examples set" },
    ],
    measurement: "Prometheus /metrics (start llama-server with --metrics), or the proxy for per-request counts",
    metricsHint: "Metrics are off: start llama-server with --metrics (or LLAMA_ARG_ENDPOINT_METRICS=1).",
    slotsNote: "Parallel slots: GET /props did not answer with total_slots (set with --parallel).",
    docs: ["https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md"],
  },
  {
    id: "vllm", name: "vLLM",
    ports: [{ port: 8000, basis: "vllm serve --port default" }],
    measurement: "Prometheus /metrics (on by default), or the proxy for per-request counts and tags",
    metricsHint: "No /metrics answer from this server.",
    slotsNote: "Parallel slots: not reported over HTTP by vLLM. The limit is --max-num-seqs; enter it on the deployment.",
    docs: ["https://docs.vllm.ai/en/latest/usage/metrics.html", "https://docs.vllm.ai/en/latest/design/metrics.html"],
  },
  {
    id: "sglang", name: "SGLang",
    ports: [{ port: 30000, basis: "SGLang's --port default" }],
    measurement: "Prometheus /metrics (start with --enable-metrics), or the proxy for per-request counts",
    metricsHint: "Metrics are off: start SGLang with --enable-metrics.",
    slotsNote: "Parallel slots: not reported over HTTP here. The limit is --max-running-requests; enter it on the deployment.",
    docs: ["https://docs.sglang.io/references/production_metrics.html", "https://docs.sglang.io/advanced_features/server_arguments.html"],
  },
  {
    id: "lmstudio", name: "LM Studio",
    ports: [{ port: 1234, basis: "the port LM Studio's API examples use" }],
    measurement: "No metrics endpoint is documented. Token counts and busy time come from the proxy",
    metricsHint: null,
    slotsNote: "Parallel slots: not reported by LM Studio's API. Enter the value on the deployment.",
    docs: ["https://lmstudio.ai/docs/developer/openai-compat", "https://lmstudio.ai/docs/developer/rest/endpoints"],
  },
  {
    id: "mlx", name: "MLX mlx_lm.server",
    ports: [{ port: 8080, basis: "mlx_lm.server's default (SERVER.md)" }],
    measurement: "mlx_lm.server has no metrics endpoint. Token counts and busy time come from the proxy",
    metricsHint: null,
    slotsNote: "Parallel slots: not reported by mlx_lm.server. Its source sets --decode-concurrency (default 32) for batchable requests; with --kv-bits requests run one at a time. Enter the value on the deployment.",
    docs: ["https://github.com/ml-explore/mlx-lm/blob/main/mlx_lm/SERVER.md"],
  },
];

export function runtimeInfo(id: RuntimeId): RuntimeInfo {
  return RUNTIMES.find((r) => r.id === id)!;
}

/** The runtime whose documented default port this is, if exactly one claims it. */
export function runtimeByPort(port: number): RuntimeInfo | null {
  const hits = runtimesByPort(port);
  return hits.length === 1 ? hits[0]! : null;
}

/** Every runtime whose documented default port this is (8080: llama-server's Docker examples and mlx_lm.server). */
export function runtimesByPort(port: number): RuntimeInfo[] {
  return RUNTIMES.filter((r) => r.ports.some((p) => p.port === port));
}

/** Every documented default port, once. */
export function defaultPorts(): { port: number; runtime: RuntimeInfo; basis: string }[] {
  return RUNTIMES.flatMap((r) => r.ports.map((p) => ({ port: p.port, runtime: r, basis: p.basis })));
}
