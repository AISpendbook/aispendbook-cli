import { describe, expect, it } from "vitest";

import { formatUsd } from "../src/pricing.js";
import type { UsageEvent } from "../src/types.js";
import { prices } from "./helpers.js";

function ev(over: Partial<UsageEvent>): UsageEvent {
  return {
    tool: "claude-code", provider: "anthropic", model: "claude-opus-5-5", occurredAt: new Date("2026-11-20T12:00:00Z"),
    dedupeKey: "k", sessionId: null, project: "p", inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
    cacheWriteTokens: 0, cacheWrite1hTokens: 0, ...over,
  };
}

describe("model matching", () => {
  it.each([
    ["anthropic", "claude-sonnet-4-5-20250929", "claude-sonnet-4-5"],
    ["anthropic", "claude-sonnet-4.5", "claude-sonnet-4-5"],
    ["anthropic", "us.anthropic.claude-opus-4-5-20251101-v1:0", "claude-opus-4-5"],
    ["anthropic", "claude-opus-4-0", "claude-opus-4"],
    ["anthropic", "claude-opus-5-5", "claude-opus-5-5"],
    ["anthropic", "claude-opus-5-5[1m]", "claude-opus-5-5"], // Claude Code's 1M-context marker
    ["anthropic", "claude-opus-5-5-20261101[1m]", "claude-opus-5-5"],
    ["openai", "gpt-5.3-codex", "gpt-5.3-codex"],
    ["google", "gemini-3.1-pro", "gemini-3.1-pro-preview"],
  ])("%s %s -> %s", (provider, raw, id) => {
    expect(prices.resolveModel(provider, raw)).toBe(id);
  });

  it.each([
    ["anthropic", "claude-mystery-9"],
    ["anthropic", "claude-sonnet-4-9"], // another minor version, not a snapshot of claude-sonnet-4
    ["anthropic", "claude-opus-5-9[1m]"], // unknown minor version: never falls back to claude-opus-5
    ["openai", "gpt-6.2-sol-mini"], // a different model, never the parent's price
    ["openai", "gpt-reserve"],
  ])("%s %s is unpriced", (provider, raw) => {
    expect(prices.resolveModel(provider, raw)).toBeNull();
    expect(prices.cost(ev({ provider, model: raw, inputTokens: 10 })).costMicros).toBeNull();
  });
});

describe("cost", () => {
  it("prices uncached input, output, cache reads and both cache write durations", () => {
    // 10*4 + 200*20 + 1000*5 (5m) + 2000*8 (1h), in micros per token
    const c = prices.cost(ev({ inputTokens: 10, outputTokens: 200, cacheWriteTokens: 3000, cacheWrite1hTokens: 2000 }));
    expect(c).toMatchObject({ costMicros: 25_040, modelId: "claude-opus-5-5", partial: false });
    expect(prices.cost(ev({ inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000 })).costMicros).toBe(1_600);
  });

  it("rounds half to even in micros", () => {
    // 500*1.75 + 1500*0.175 + 300*14 = 5337.5 -> 5338
    const c = prices.cost(ev({ provider: "openai", model: "gpt-5.3-codex", inputTokens: 500, cacheReadTokens: 1500, outputTokens: 300 }));
    expect(c.costMicros).toBe(5_338);
  });

  it("applies the long-context tier per request", () => {
    const small = prices.cost(ev({ model: "claude-haiku-5-5", inputTokens: 1_000_000 / 10 }));
    const big = prices.cost(ev({ model: "claude-haiku-5-5", inputTokens: 100_001 }));
    expect(small.costMicros).toBe(10_000); // 100k * $0.10/MTok
    expect(big.costMicros).toBe(50_000); // 100,001 * $0.50/MTok = 50,000.5, half to even
    expect(big.notes).toContain("long-context rates");
  });

  it("uses the price sheet in effect on the day", () => {
    const before = prices.cost(ev({ provider: "google", model: "gemini-2.5-pro", inputTokens: 100_000, occurredAt: new Date("2026-11-30T12:00:00Z") }));
    const after = prices.cost(ev({ provider: "google", model: "gemini-2.5-pro", inputTokens: 100_000, occurredAt: new Date("2026-12-01T12:00:00Z") }));
    expect([before.costMicros, after.costMicros]).toEqual([125_000, 75_000]);
  });

  it("flags tokens without a list price and modes priced at the standard rate", () => {
    const gem = prices.cost(ev({ provider: "google", model: "gemini-3.5-flash", cacheWriteTokens: 10 }));
    expect(gem.partial).toBe(true);
    const fast = prices.cost(ev({ inputTokens: 1, standardRateNote: "speed fast" }));
    expect(fast.partial).toBe(true);
  });

  it("formats micros as dollars", () => {
    expect(formatUsd(0)).toBe("$0.00");
    expect(formatUsd(5_000)).toBe("<$0.01");
    expect(formatUsd(1_234_567_890)).toBe("$1,234.57");
  });
});
