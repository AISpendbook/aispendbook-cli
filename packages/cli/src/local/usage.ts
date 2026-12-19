/**
 * Token counts and timings out of inference responses, as they stream through the proxy.
 *
 * Only numbers (and the model name the server reports) are taken from a response; text is never kept.
 * Each JSON object is parsed in memory, its counts read, and the object dropped. Shapes read:
 *
 * - Ollama native (`/api/generate`, `/api/chat`, `/api/embed`): newline-delimited JSON when streaming,
 *   the last object with `"done": true`; one object otherwise. prompt_eval_count, prompt_eval_cached_count,
 *   eval_count, and total_duration, load_duration, prompt_eval_duration, eval_duration in nanoseconds.
 *   https://github.com/ollama/ollama/blob/main/docs/api.md
 * - OpenAI-compatible (`/v1/chat/completions`, `/v1/completions`, `/v1/embeddings`): a `usage` object
 *   {prompt_tokens, completion_tokens, total_tokens, prompt_tokens_details.cached_tokens}. Streamed as
 *   server-sent events, `usage` is null on every chunk but the last, and only present when the client sets
 *   stream_options: {"include_usage": true}. Ollama supports that option on its OpenAI-compatible routes.
 *   https://developers.openai.com/api/reference/resources/chat/subresources/completions/streaming-events
 *   https://docs.ollama.com/api/openai-compatibility
 * - OpenAI Responses (`/v1/responses`): `usage` {input_tokens, output_tokens, input_tokens_details.cached_tokens},
 *   streamed inside the `response` of the final event.
 * - llama.cpp native `/completion`: tokens_evaluated, tokens_cached, and timings.predicted_n.
 *   https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md
 *
 * - Anthropic-style streams (`/v1/messages`): input on `message_start`'s message.usage, output on the
 *   final `message_delta`; the two are combined.
 *
 * A streamed OpenAI-compatible response without include_usage carries no counts: the request is still
 * counted, with "no token counts" in the local report. Only JSON, NDJSON and event-stream bodies are
 * read; compressed responses and other content types pass through unread. A model name is kept only if
 * it looks like one (contract.ts safeModelName), so response text cannot pass as a model name, and an
 * implausible count (above MAX_COUNT_PER_RESPONSE) is treated as unknown.
 * Nothing here ever throws into the proxy: errors end parsing for that response only.
 */

import { safeModelName } from "./contract.js";

export interface ResponseCounts {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  /** Ollama load_duration, in milliseconds. */
  loadMs: number | null;
  /** Ollama eval_duration / eval_count, in milliseconds per output token. */
  tpotMs: number | null;
  /** Ollama prompt_eval_duration (prompt processing, "prefill"), in milliseconds. */
  prefillMs?: number | null;
  model: string | null;
}

export interface MeterLimits {
  maxBodyBytes: number;
  tailBytes: number;
  maxLineBytes: number;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null);
/** A plausible count: a whole, non-negative number below MAX_COUNT_PER_RESPONSE; anything else is unknown. */
const count = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= MAX_COUNT_PER_RESPONSE ? Math.round(v) : null;
const NS_PER_MS = 1e6;
/** One response never carries more tokens, or nanoseconds, than this; a larger value is treated as unknown. */
export const MAX_COUNT_PER_RESPONSE = 1e15;
/** At most one day of model load per response. */
const MAX_LOAD_MS = 86_400_000;

/**
 * The counts one object carries, with null for what it does not say, or null when it carries none.
 * Anthropic-style streams split them: `message_start` has the input, `message_delta` the output.
 */
function rawCounts(value: unknown): ResponseCounts | null {
  const o = obj(value);
  if (!o) return null;
  const model = safeModelName(o.model) ?? safeModelName(obj(o.response)?.model) ?? safeModelName(obj(o.message)?.model);

  // Ollama native: counts sit on the object itself; streamed chunks before the last have done: false.
  if (o.done !== false && (count(o.eval_count) !== null || count(o.prompt_eval_count) !== null)) {
    const evalCount = count(o.eval_count);
    const evalNs = count(o.eval_duration);
    const loadNs = count(o.load_duration);
    const loadMs = loadNs === null ? null : loadNs / NS_PER_MS;
    const prefillNs = count(o.prompt_eval_duration);
    return {
      inputTokens: count(o.prompt_eval_count) ?? 0,
      outputTokens: evalCount ?? 0,
      cachedInputTokens: count(o.prompt_eval_cached_count),
      loadMs: loadMs !== null && loadMs <= MAX_LOAD_MS ? loadMs : null,
      tpotMs: evalCount && evalNs !== null ? evalNs / evalCount / NS_PER_MS : null,
      prefillMs: prefillNs === null ? null : prefillNs / NS_PER_MS,
      model,
    };
  }

  // OpenAI-compatible usage, on the object, on the Responses API stream event's `response`, or on an
  // Anthropic-style `message`.
  const usage = obj(o.usage) ?? obj(obj(o.response)?.usage) ?? obj(obj(o.message)?.usage);
  if (usage) {
    const input = count(usage.prompt_tokens) ?? count(usage.input_tokens);
    const output = count(usage.completion_tokens) ?? count(usage.output_tokens);
    if (input !== null || output !== null) {
      const cached = count(obj(usage.prompt_tokens_details)?.cached_tokens) ?? count(obj(usage.input_tokens_details)?.cached_tokens)
        ?? count(usage.cache_read_input_tokens);
      return { inputTokens: input, outputTokens: output, cachedInputTokens: cached, loadMs: null, tpotMs: null, model };
    }
  }

  // llama.cpp native /completion.
  if (count(o.tokens_evaluated) !== null && o.stop !== false) {
    const timings = obj(o.timings);
    return {
      inputTokens: count(o.tokens_evaluated), outputTokens: count(o.tokens_predicted) ?? count(timings?.predicted_n) ?? 0,
      cachedInputTokens: count(o.tokens_cached), loadMs: null, tpotMs: null, model,
    };
  }
  return null;
}

/** Later counts win field by field; what a later object does not say is kept from earlier ones. */
function merge(a: ResponseCounts | null, b: ResponseCounts): ResponseCounts {
  if (!a) return b;
  return {
    inputTokens: b.inputTokens ?? a.inputTokens, outputTokens: b.outputTokens ?? a.outputTokens,
    cachedInputTokens: b.cachedInputTokens ?? a.cachedInputTokens, loadMs: b.loadMs ?? a.loadMs, tpotMs: b.tpotMs ?? a.tpotMs,
    model: b.model ?? a.model,
    ...((b.prefillMs ?? a.prefillMs) !== undefined ? { prefillMs: b.prefillMs ?? a.prefillMs } : {}),
  };
}

function complete(c: ResponseCounts | null): ResponseCounts | null {
  return c ? { ...c, inputTokens: c.inputTokens ?? 0, outputTokens: c.outputTokens ?? 0 } : null;
}

/** The counts one response object carries, or null when it carries none (a content chunk). */
export function countsFromObject(value: unknown): ResponseCounts | null {
  return complete(rawCounts(value));
}

/** Fields whose presence makes a line worth parsing; content chunks without them are skipped unparsed. */
const COUNT_KEYS = ['"usage"', '"eval_count"', '"prompt_eval_count"', '"tokens_evaluated"'];
/** Content types read; anything else (text/plain, HTML, binary) passes through unread. */
const READABLE = ["json", "event-stream"];
const TAIL_PATTERNS: [keyof ResponseCounts, RegExp][] = [
  ["inputTokens", /"(?:prompt_tokens|input_tokens|prompt_eval_count|tokens_evaluated)"\s*:\s*(\d+)/g],
  ["outputTokens", /"(?:completion_tokens|output_tokens|eval_count|tokens_predicted)"\s*:\s*(\d+)/g],
  ["cachedInputTokens", /"(?:cached_tokens|prompt_eval_cached_count|tokens_cached)"\s*:\s*(\d+)/g],
];

type Mode = "json" | "lines" | "off";

/**
 * Fed each response chunk as it is forwarded, then asked for the counts at the end. Streams (SSE and
 * newline-delimited JSON) are read line by line, keeping only the unfinished last line; a plain JSON
 * body is kept whole up to maxBodyBytes, after which only its last tailBytes are kept and the counts are
 * read from them by name.
 */
export class ResponseMeter {
  private mode: Mode;
  private readonly sse: boolean;
  private readonly decoder = new TextDecoder("utf-8");
  private pending = "";
  private skippingLine = false;
  private body: Buffer[] = [];
  private bodyBytes = 0;
  private truncated = false;
  private last: ResponseCounts | null = null;
  private failed = false;

  constructor(contentType: string | undefined, contentEncoding: string | undefined, private readonly limits: MeterLimits) {
    const ct = (contentType ?? "").toLowerCase();
    const enc = (contentEncoding ?? "").toLowerCase().trim();
    this.sse = ct.includes("event-stream");
    if ((enc && enc !== "identity") || !READABLE.some((r) => ct.includes(r))) this.mode = "off";
    else if (this.sse || ct.includes("ndjson") || ct.includes("jsonl")) this.mode = "lines";
    else this.mode = "json";
  }

  /** True when the response is a stream of events or lines (used for time to first token). */
  get streaming(): boolean {
    return this.mode === "lines";
  }

  push(chunk: Buffer): void {
    if (this.failed || this.mode === "off") return;
    try {
      if (this.mode === "json") this.pushJson(chunk);
      else this.pushText(this.decoder.decode(chunk, { stream: true }));
    } catch {
      this.failed = true;
    }
  }

  finish(): ResponseCounts | null {
    if (this.failed || this.mode === "off") return complete(this.last);
    try {
      if (this.mode === "lines") {
        this.pushText(this.decoder.decode());
        if (!this.skippingLine) this.line(this.pending);
        this.pending = "";
        return complete(this.last);
      }
      const buf = Buffer.concat(this.body);
      this.body = [];
      const text = buf.toString("utf8");
      if (!this.truncated) {
        try {
          return countsFromObject(JSON.parse(text)) ?? this.linesOf(text);
        } catch {
          return this.linesOf(text);
        }
      }
      return fromTail(text);
    } catch {
      return complete(this.last);
    }
  }

  private linesOf(text: string): ResponseCounts | null {
    for (const l of text.split("\n")) this.line(l);
    return complete(this.last);
  }

  private pushJson(chunk: Buffer): void {
    this.body.push(chunk);
    this.bodyBytes += chunk.length;
    if (this.bodyBytes <= this.limits.maxBodyBytes) return;
    // Too big to parse whole: keep only the tail, where the counts are.
    this.truncated = true;
    const all = Buffer.concat(this.body);
    this.body = [all.subarray(Math.max(0, all.length - this.limits.tailBytes))];
    this.bodyBytes = this.body[0]!.length;
  }

  private pushText(text: string): void {
    let start = 0;
    for (;;) {
      const nl = text.indexOf("\n", start);
      if (nl < 0) break;
      const piece = text.slice(start, nl);
      if (this.skippingLine) this.skippingLine = false;
      else this.line(this.pending + piece);
      this.pending = "";
      start = nl + 1;
    }
    if (this.skippingLine) return;
    this.pending += text.slice(start);
    if (this.pending.length > this.limits.maxLineBytes) {
      this.pending = "";
      this.skippingLine = true;
    }
  }

  private line(raw: string): void {
    let l = raw.trim();
    if (!l) return;
    if (this.sse || l.startsWith("data:")) {
      if (!l.startsWith("data:")) return; // event:, id:, retry:, comments
      l = l.slice(5).trim();
      if (l === "[DONE]") return;
    }
    if (!COUNT_KEYS.some((k) => l.includes(k))) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(l);
    } catch {
      return;
    }
    const c = rawCounts(parsed);
    if (c) this.last = merge(this.last, c);
  }
}

/** Counts read by field name from the end of a body too large to parse whole (the last match wins). */
function fromTail(text: string): ResponseCounts | null {
  const c: ResponseCounts = { inputTokens: null, outputTokens: null, cachedInputTokens: null, loadMs: null, tpotMs: null, model: null };
  let any = false;
  for (const [key, re] of TAIL_PATTERNS) {
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(text))) {
      const v = count(Number(m[1]));
      if (v === null) continue;
      (c[key] as number | null) = v;
      any = true;
    }
  }
  if (!any) return null;
  c.inputTokens ??= 0;
  c.outputTokens ??= 0;
  return c;
}
