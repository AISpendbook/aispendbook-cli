/**
 * What `aispendbook local forward` sends of an engine's /metrics text: only the sample lines of the metric
 * families the server reads, with label values that look like file paths cut to the file name. Comment
 * lines (# HELP, # TYPE) and every other family (LoRA adapter info, process and Python runtime metrics,
 * cache configuration, anything an engine adds later) stay on the machine.
 *
 * ENGINE_METRIC_FAMILIES is the one list of what is sent. It must name exactly the metrics the server's
 * engine specs map (services/api/app/integrations/vllm_metrics.py, sglang_metrics.py and
 * llama_cpp_metrics.py); services/api/tests/test_engine_metrics.py checks this file against them. A
 * family is a counter or gauge name as exposed (counters with their _total suffix) or a histogram's base
 * name, whose _bucket, _sum and _count series are kept.
 *
 * Path-like label values: vLLM names a model after its --model argument when --served-model-name is not
 * set ("If not specified, the model name will be the same as the --model argument",
 * https://docs.vllm.ai/en/latest/cli/serve.html), which is often a local path with a user name in it. The
 * same rule as the proxy's sync (contract.ts safeModelName) cuts it to the file name; the server applies
 * it again on receipt.
 */
import type { EngineId } from "./forward.js";

export const ENGINE_METRIC_FAMILIES: Record<EngineId, readonly string[]> = {
  vllm: [
    "vllm:generation_tokens_total", "vllm:gpu_cache_usage_perc", "vllm:gpu_prefix_cache_hits_total",
    "vllm:inter_token_latency_seconds", "vllm:kv_cache_usage_perc", "vllm:num_preemptions_total",
    "vllm:num_requests_running", "vllm:num_requests_waiting", "vllm:prefix_cache_hits_total",
    "vllm:prompt_tokens_cached_total", "vllm:prompt_tokens_total", "vllm:request_success_total",
    "vllm:request_time_per_output_token_seconds", "vllm:time_per_output_token_seconds",
    "vllm:time_to_first_token_seconds",
  ],
  sglang: [
    "sglang:cached_tokens_total", "sglang:forward_execution_seconds_total", "sglang:generation_tokens_total",
    "sglang:inter_token_latency_seconds", "sglang:num_queue_reqs", "sglang:num_requests_total",
    "sglang:num_retracted_requests_total", "sglang:num_running_reqs", "sglang:prompt_tokens_total",
    "sglang:request_time_per_output_token_seconds", "sglang:scheduler_idle_seconds_total",
    "sglang:time_to_first_token_seconds", "sglang:token_usage",
  ],
  llama_cpp: [
    "llamacpp:kv_cache_usage_ratio", "llamacpp:n_busy_slots_per_decode", "llamacpp:n_decode_total",
    "llamacpp:prompt_seconds_total", "llamacpp:prompt_tokens_cached_total", "llamacpp:prompt_tokens_total",
    "llamacpp:requests_deferred", "llamacpp:requests_processing", "llamacpp:tokens_predicted_seconds_total",
    "llamacpp:tokens_predicted_total",
  ],
};

const HISTOGRAM_SUFFIXES = ["_bucket", "_sum", "_count"];

/** The metric name of a sample line: before "{" or a space, or the first quoted string inside "{...}". */
function sampleName(line: string): string | null {
  if (line.startsWith("{")) {
    const m = /^\{\s*"((?:[^"\\]|\\.)*)"/.exec(line);
    return m ? m[1]!.replace(/\\(.)/g, "$1") : null;
  }
  const m = /^([^\s{]+)/.exec(line);
  return m ? m[1]! : null;
}

function familyOf(name: string, families: ReadonlySet<string>): boolean {
  if (families.has(name)) return true;
  return HISTOGRAM_SUFFIXES.some((s) => name.endsWith(s) && families.has(name.slice(0, -s.length)));
}

/** A label value cut to its file name when it looks like a path (the rule of contract.ts safeModelName). */
export function safeLabelValue(v: string): string {
  const s = v.trim();
  if (s.startsWith("/") || s.startsWith("~") || s.startsWith(".") || /^[A-Za-z]:[\\/]/.test(s) || s.includes("\\")) {
    return s.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
  }
  return v;
}

const unescape = (v: string) => v.replace(/\\(.)/g, (_, c: string) => (c === "n" ? "\n" : c));
const escape = (v: string) => v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

/** Rewrites every label value in a sample line with safeLabelValue. */
function scrubLabels(line: string): string {
  return line.replace(/([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"/g, (_, k: string, v: string) => `${k}="${escape(safeLabelValue(unescape(v)))}"`);
}

export interface FilteredMetrics {
  text: string;
  kept: number;
  dropped: number;
}

/** The lines of `text` that are sent: samples of ENGINE_METRIC_FAMILIES[engine], label paths cut to file names. */
export function filterMetrics(text: string, engine: EngineId): FilteredMetrics {
  const families = new Set(ENGINE_METRIC_FAMILIES[engine]);
  const out: string[] = [];
  let dropped = 0;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "").trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      dropped++;
      continue;
    }
    const name = sampleName(line);
    if (name && familyOf(name, families)) out.push(scrubLabels(line));
    else dropped++;
  }
  return { text: out.length ? `${out.join("\n")}\n` : "", kept: out.length, dropped };
}
