/**
 * The capacity sync wire format: what `aispendbook local sync` may send, and nothing else.
 *
 * Mirrors `CapacitySampleInput` and `HeartbeatInput` in services/api/app/finance/capacity_samples.py
 * (the server refuses unknown fields). A sample is one minute of one deployment, optionally for one
 * service class, and carries counts and timings only: there is no field for prompt or response text.
 * test/local-contract.test.ts pins these lists, checks them against the Python file when it is present,
 * and proves that text from a proxied prompt and response never reaches a payload.
 *
 *   POST {api}/api/v1/ingest/capacity            body {"samples": [CapacitySample, ...]}  -> {"written": n}
 *   POST {api}/api/v1/ingest/capacity/heartbeat  body Heartbeat                          -> {"ok": true}
 */

import { LOCAL } from "../config.js";

export const CAPACITY_SAMPLE_FIELDS = [
  "deployment_id", "minute", "source", "state", "busy_seconds", "requests", "failed_requests",
  "input_tokens", "output_tokens", "cached_input_tokens", "max_concurrency", "queue_depth_max",
  "kv_cache_usage_max", "ttft_p50_ms", "ttft_p90_ms", "tpot_p90_ms", "model_load_seconds", "model",
  "service_class", "tenant", "priority", "not_reported", "machine", "tenants", "requests_without_counts",
] as const;

/** One entry of a sample's `tenants`: what one tenant tag used in the minute and class (TenantShare on the server). */
export const TENANT_SHARE_FIELDS = ["tenant", "service_class", "requests", "input_tokens", "output_tokens", "busy_seconds"] as const;

/** The name tenants beyond LOCAL.maxTenantsPerSample are folded into (OTHER_TENANT on the server); refused as a tenant
 * tag so a real tenant never merges into it. */
export const OTHER_TENANT = "other";

export const HEARTBEAT_FIELDS = ["deployment_id", "at", "agent_version", "runtime", "models_loaded", "machine"] as const;

/** Counts a sample can say it does not know (then its 0 means unknown, never zero). */
export const UNKNOWN_TOKENS = ["input_tokens", "output_tokens"] as const;

export const CAPACITY_BODY_FIELDS = ["samples"] as const;

/** The server's own key for samples without a class (UNCLASSED); refused as a class tag so the two never collide. */
export const UNCLASSED = "unclassed";

/** Upper bounds of CapacitySampleInput; values are clamped to them so one bad reading cannot block a sync. */
export const SAMPLE_LIMITS = {
  count: 10 ** 9, // requests, failed_requests
  tokens: 10 ** 13,
  maxConcurrency: 10 ** 7,
  latencyMs: 10 ** 8, // ttft_p50_ms, ttft_p90_ms, tpot_p90_ms
  modelLoadSeconds: 10 ** 6,
  labelChars: 200,
} as const;

const MODEL_NAME = /^[\w.:/@+-]{1,200}$/;

/**
 * A model name as the server reported it, if it looks like one: letters, digits and . : / @ + - _ only,
 * so response text can never pass as a model name. A file path (llama-server and vLLM report the model
 * path when no alias is set) is cut to its file name, so no home directory or user name is kept.
 */
export function safeModelName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  let s = v.trim();
  if (s.startsWith("/") || s.startsWith("~") || s.startsWith(".") || /^[A-Za-z]:[\\/]/.test(s) || s.includes("\\")) {
    s = s.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
  }
  return MODEL_NAME.test(s) ? s : null;
}

export type SampleState = "up" | "degraded" | "down";
export type SampleSource = "local_agent" | "ollama_proxy";

export interface CapacitySample {
  deployment_id: string;
  minute: string;
  source: SampleSource;
  state: SampleState;
  busy_seconds: number;
  requests: number;
  failed_requests: number;
  input_tokens: number;
  output_tokens: number;
  cached_input_tokens: number;
  max_concurrency: number | null;
  queue_depth_max: number | null;
  kv_cache_usage_max: number | null;
  ttft_p50_ms: number | null;
  ttft_p90_ms: number | null;
  tpot_p90_ms: number | null;
  model_load_seconds: number;
  model: string | null;
  service_class: string | null;
  tenant: string | null;
  priority: number | null;
  /** Counts whose 0 means unknown: input and output tokens when no request of the minute and class carried usage. */
  not_reported: (typeof UNKNOWN_TOKENS)[number][];
  /** This machine: a hashed id, stable per install and deployment (./machine.ts). */
  machine: string | null;
  /** Per tenant tag seen in the minute and class (tagged requests only), largest first, folded beyond the limit. */
  tenants: TenantShare[];
  /** Of `requests`, those that came back without token counts; the token counts are those of the other requests. */
  requests_without_counts: number;
}

export interface TenantShare {
  tenant: string;
  service_class: string | null;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  busy_seconds: number;
}

export interface Heartbeat {
  deployment_id: string;
  at: string;
  agent_version: string | null;
  runtime: string | null;
  models_loaded: string[];
  machine: string | null;
}

/** What each sent field means, printed by `aispendbook local fields`. */
export const FIELD_NOTES: Record<(typeof CAPACITY_SAMPLE_FIELDS)[number] | (typeof HEARTBEAT_FIELDS)[number], string> = {
  deployment_id: "the deployment id you pass with --deployment (from the Infrastructure page)",
  minute: "start of the UTC minute, e.g. 2026-12-18T14:05:00Z",
  source: "ollama_proxy when the proxy sits in front of Ollama, else local_agent",
  state: "up, degraded (some requests failed or the server stopped answering part of the minute) or down",
  busy_seconds: "seconds of the minute with at least one request in flight; with several classes, each busy second is shared among the requests in flight, so the classes of a minute add up to the machine's busy time",
  requests: "inference requests that finished in the minute",
  failed_requests: "requests with no response, cut off mid-response, or answered with HTTP 5xx",
  input_tokens: "prompt tokens as the server reported them (Ollama prompt_eval_count, OpenAI usage prompt_tokens or input_tokens)",
  output_tokens: "generated tokens as reported (Ollama eval_count, OpenAI usage completion_tokens or output_tokens)",
  cached_input_tokens: "prompt tokens read from the cache, where reported (Ollama prompt_eval_cached_count, usage cached_tokens)",
  max_concurrency: "most requests of this class in flight at once during the minute",
  queue_depth_max: "always null from the proxy: it cannot see the server's queue",
  kv_cache_usage_max: "always null from the proxy: it cannot see the server's KV cache",
  ttft_p50_ms: "median time to the first response byte of streamed requests, measured at the proxy",
  ttft_p90_ms: "90th percentile of the same",
  tpot_p90_ms: "90th percentile of Ollama eval_duration / eval_count, in milliseconds per output token",
  model_load_seconds: "model load time in the minute (Ollama load_duration), the cost of cold starts",
  model: "the model name the server reported (a file path cut to its file name), when the minute served exactly one model",
  service_class: "the class tag (--class, or the X-Spendbook-Class header with --trust-tag-headers), or null",
  tenant: "the tenant tag (--tenant, or X-Spendbook-Tenant with --trust-tag-headers) when the minute and class had exactly one, else null",
  priority: "the priority tag (--priority, or X-Spendbook-Priority with --trust-tag-headers) when the minute and class had exactly one, else null",
  not_reported: "[\"input_tokens\", \"output_tokens\"] when no request of the minute and class came back with token counts (streamed OpenAI-compatible responses without stream_options.include_usage), so its token figures are unknown, not zero; else []",
  requests_without_counts: "how many of the minute and class's requests came back without token counts (a streamed OpenAI-compatible response without stream_options.include_usage); the token counts are those of the other requests, so one such request leaves the rest of the minute counted",
  tenants: `per tenant tag in the minute and class (the tag values only, never request content): tenant, service_class, requests, input_tokens, output_tokens and busy_seconds, largest first; beyond ${LOCAL.maxTenantsPerSample} tenants the rest are added into one entry named "${OTHER_TENANT}" (not allowed as a tag); untagged requests are not listed`,
  machine: "this machine: SHA-256 of a random id kept in the state directory and the deployment id, cut to 24 hex characters; it names no host, user or address and differs per deployment",
  at: "time of the proxy's last local heartbeat",
  agent_version: "this CLI's version",
  runtime: "ollama, llama.cpp, vllm, sglang or lmstudio when identified, else null",
  models_loaded: "model names the server reported as loaded at the last heartbeat (Ollama /api/ps, or /v1/models)",
};
