import { describe, expect, it } from "vitest";

import { safeModelName } from "../src/local/contract.js";
import { countsFromObject, ResponseMeter } from "../src/local/usage.js";

const LIMITS = { maxBodyBytes: 1024 * 1024, tailBytes: 4096, maxLineBytes: 64 * 1024 };

function meter(contentType: string, chunks: (string | Buffer)[], limits = LIMITS, encoding?: string) {
  const m = new ResponseMeter(contentType, encoding, limits);
  for (const c of chunks) m.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return m.finish();
}

/** Splits a string into chunks of n bytes, cutting through lines and multibyte characters. */
function bytes(s: string, n: number): Buffer[] {
  const b = Buffer.from(s);
  const out: Buffer[] = [];
  for (let i = 0; i < b.length; i += n) out.push(b.subarray(i, i + n));
  return out;
}

describe("Ollama native responses", () => {
  const final = {
    model: "gemma3:4b", created_at: "2026-12-18T10:00:00Z", response: "", done: true, done_reason: "stop",
    total_duration: 5_043_500_667, load_duration: 2_000_000_000, prompt_eval_count: 26, prompt_eval_cached_count: 10,
    prompt_eval_duration: 325_953_000, eval_count: 290, eval_duration: 4_709_213_000,
  };

  it("reads the final object of a streamed /api/generate, split across chunks and through a multibyte character", () => {
    const stream = [
      JSON.stringify({ model: "gemma3:4b", response: "Bonjour, ça va? ", done: false }),
      JSON.stringify({ model: "gemma3:4b", response: "très bien", done: false }),
      JSON.stringify(final),
    ].join("\n") + "\n";
    const c = meter("application/x-ndjson", bytes(stream, 7));
    expect(c).toEqual({ inputTokens: 26, outputTokens: 290, cachedInputTokens: 10, loadMs: 2000, tpotMs: 4_709_213_000 / 290 / 1e6, model: "gemma3:4b", prefillMs: 325.953 }); // prompt_eval_duration, recorded
  });

  it("reads a non-streamed /api/chat object", () => {
    const c = meter("application/json; charset=utf-8", [JSON.stringify({ ...final, message: { role: "assistant", content: "hi" } })]);
    expect(c?.inputTokens).toBe(26);
    expect(c?.outputTokens).toBe(290);
    expect(c?.loadMs).toBe(2000);
  });

  it("reads /api/embed (prompt tokens only, no output)", () => {
    const c = countsFromObject({ model: "all-minilm", embeddings: [[0.1, 0.2]], total_duration: 14143917, load_duration: 1019500, prompt_eval_count: 8 });
    expect(c).toMatchObject({ inputTokens: 8, outputTokens: 0, loadMs: 1.0195 });
  });

  it("ignores streamed chunks before the last one", () => {
    expect(countsFromObject({ model: "m", response: "x", done: false, eval_count: 3 })).toBeNull();
  });

  it("a stream without a final newline still counts", () => {
    expect(meter("application/x-ndjson", [JSON.stringify(final)])?.outputTokens).toBe(290);
  });
});

describe("OpenAI-compatible responses", () => {
  it("reads usage on a chat completion, with cached tokens", () => {
    const body = { id: "chatcmpl-1", object: "chat.completion", model: "qwen3", choices: [{ message: { role: "assistant", content: "The usage is fine" } }],
      usage: { prompt_tokens: 44, completion_tokens: 48, total_tokens: 92, prompt_tokens_details: { cached_tokens: 12 } } };
    expect(meter("application/json", [JSON.stringify(body)])).toEqual({ inputTokens: 44, outputTokens: 48, cachedInputTokens: 12, loadMs: null, tpotMs: null, model: "qwen3" });
  });

  it("reads the streamed final usage chunk (stream_options.include_usage), ignoring [DONE] and null usage", () => {
    const events = [
      { id: "c", object: "chat.completion.chunk", model: "qwen3", choices: [{ delta: { content: "\"usage\": not this" } }], usage: null },
      { id: "c", object: "chat.completion.chunk", model: "qwen3", choices: [{ delta: {}, finish_reason: "stop" }], usage: null },
      { id: "c", object: "chat.completion.chunk", model: "qwen3", choices: [], usage: { prompt_tokens: 17, completion_tokens: 5, total_tokens: 22 } },
    ];
    const sse = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
    expect(meter("text/event-stream", bytes(sse, 11))).toMatchObject({ inputTokens: 17, outputTokens: 5, model: "qwen3" });
  });

  it("a stream without include_usage has no counts", () => {
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}\n\ndata: [DONE]\n\n`;
    expect(meter("text/event-stream", [sse])).toBeNull();
  });

  it("reads Responses API usage from the response.completed event", () => {
    const ev = { type: "response.completed", response: { model: "gpt-oss-20b", usage: { input_tokens: 30, output_tokens: 9, input_tokens_details: { cached_tokens: 4 } } } };
    const sse = `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"x"}\n\nevent: response.completed\ndata: ${JSON.stringify(ev)}\n\n`;
    expect(meter("text/event-stream", [sse])).toMatchObject({ inputTokens: 30, outputTokens: 9, cachedInputTokens: 4, model: "gpt-oss-20b" });
  });

  it("reads embeddings usage (no completion tokens)", () => {
    expect(countsFromObject({ object: "list", data: [], model: "e", usage: { prompt_tokens: 8, total_tokens: 8 } })).toMatchObject({ inputTokens: 8, outputTokens: 0 });
  });

  it("reads llama-server's native /completion counts", () => {
    expect(countsFromObject({ content: "x", stop: true, tokens_evaluated: 12, tokens_cached: 3, timings: { predicted_n: 7 } })).toMatchObject({ inputTokens: 12, outputTokens: 7, cachedInputTokens: 3 });
  });
});

describe("limits and failure", () => {
  it("a body too large to parse whole is read from its tail", () => {
    const big = { data: [{ embedding: Array.from({ length: 5000 }, () => 0.123456) }], usage: { prompt_tokens: 512, total_tokens: 512 } };
    const c = meter("application/json", bytes(JSON.stringify(big), 1000), { maxBodyBytes: 10_000, tailBytes: 2048, maxLineBytes: 1024 });
    expect(c).toMatchObject({ inputTokens: 512, outputTokens: 0 });
  });

  it("an overlong line is skipped without losing the next one", () => {
    const sse = `data: ${JSON.stringify({ choices: [{ delta: { content: "x".repeat(5000) } }] })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 2, completion_tokens: 3 } })}\n\n`;
    expect(meter("text/event-stream", bytes(sse, 100), { ...LIMITS, maxLineBytes: 1000 })).toMatchObject({ inputTokens: 2, outputTokens: 3 });
  });

  it("compressed responses are not parsed", () => {
    expect(meter("application/json", [JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 1 } })], LIMITS, "gzip")).toBeNull();
  });

  it("garbage never throws", () => {
    const m = new ResponseMeter("application/json", undefined, LIMITS);
    m.push(Buffer.from([0xff, 0xfe, 0x00, 0x7b, 0x22]));
    expect(() => m.finish()).not.toThrow();
    expect(meter("text/event-stream", ['data: {"usage": {broken\n\n'])).toBeNull();
  });
});

describe("review fixes", () => {
  it("an implausible count is unknown, not summed", () => {
    expect(countsFromObject({ done: true, prompt_eval_count: 1e23, eval_count: 4, load_duration: 1e30 })).toMatchObject({ inputTokens: 0, outputTokens: 4, loadMs: null });
    expect(meter("application/json", [`{"x": 1, "usage": {"prompt_tokens": 99999999999999999999999, "completion_tokens": 2}}`.padEnd(3000)], { maxBodyBytes: 100, tailBytes: 4096, maxLineBytes: 100 }))
      .toMatchObject({ inputTokens: 0, outputTokens: 2 });
  });

  it("text that is not JSON, NDJSON or an event stream is not read", () => {
    expect(meter("text/plain", ['{"usage":{"prompt_tokens":1,"completion_tokens":1},"model":"my secret prompt words"}\n'])).toBeNull();
    expect(meter("", ['{"usage":{"prompt_tokens":1,"completion_tokens":1}}\n'])).toBeNull();
  });

  it("a model field that is not a model name is dropped", () => {
    expect(countsFromObject({ usage: { prompt_tokens: 1, completion_tokens: 1 }, model: "my secret prompt words" })?.model).toBeNull();
  });

  it("combines an Anthropic-style stream: input from message_start, output from message_delta", () => {
    const sse = [
      { type: "message_start", message: { model: "qwen3", usage: { input_tokens: 25, output_tokens: 1, cache_read_input_tokens: 5 } } },
      { type: "content_block_delta", delta: { text: "hello" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 15 } },
    ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    expect(meter("text/event-stream", [sse])).toMatchObject({ inputTokens: 25, outputTokens: 15, cachedInputTokens: 5, model: "qwen3" });
  });

  it("safeModelName keeps names and cuts file paths to the file name", () => {
    expect(safeModelName("gemma3:12b")).toBe("gemma3:12b");
    expect(safeModelName("meta-llama/Llama-3.1-8B-Instruct")).toBe("meta-llama/Llama-3.1-8B-Instruct");
    expect(safeModelName("/Users/someone/models/Llama-3.1-8B-Q4_K_M.gguf")).toBe("Llama-3.1-8B-Q4_K_M.gguf");
    expect(safeModelName("../models/x.gguf")).toBe("x.gguf");
    expect(safeModelName("C:\\Users\\someone\\m.gguf")).toBe("m.gguf");
    expect(safeModelName("two words")).toBeNull();
    expect(safeModelName("x".repeat(201))).toBeNull();
    expect(safeModelName(7)).toBeNull();
  });
});
