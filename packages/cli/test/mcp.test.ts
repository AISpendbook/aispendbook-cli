import { PassThrough } from "node:stream";

import { describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { McpServer, PROTOCOL_VERSION, TOOL_NAME } from "../src/mcp.js";
import { makeDeps } from "./helpers.js";

type Reply = { jsonrpc: string; id: number | null; result?: any; error?: { code: number; message: string } };

/** Runs `aispendbook mcp` on in-memory stdio and returns every line it wrote. */
async function exchange(lines: string[]): Promise<string[]> {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const chunks: string[] = [];
  stdout.on("data", (c) => chunks.push(String(c)));
  const { deps, out, err } = makeDeps({ stdin, stdout });
  const done = runCli(["mcp"], deps);
  for (const l of lines) stdin.write(`${l}\n`);
  stdin.end();
  expect(await done).toBe(0);
  expect(out).toEqual([]); // nothing but protocol messages
  expect(err).toEqual([]);
  return chunks.join("").split("\n").filter(Boolean);
}

describe("mcp over stdio", () => {
  it("initializes, lists the tool and answers a call", async () => {
    const raw = await exchange([
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "t", version: "1" } } }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: TOOL_NAME, arguments: { since: "30d", by: "tool" } } }),
      JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" }),
    ]);
    const replies = raw.map((l) => JSON.parse(l) as Reply).sort((a, b) => (a.id ?? 0) - (b.id ?? 0));
    expect(replies.map((r) => r.id)).toEqual([1, 2, 3, 4]); // the notification got no reply
    expect(replies[0]!.result).toMatchObject({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "aispendbook", version: "9.9.9" } });
    const tool = replies[1]!.result.tools[0];
    expect(tool).toMatchObject({ name: TOOL_NAME, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } });
    const call = replies[2]!.result;
    expect(call.isError).toBe(false);
    expect(call.structuredContent.totals).toMatchObject({ requests: 11, costMicros: 63_978 });
    expect(call.content[0].text).toMatch(/Total: 11 requests/);
    expect(call.content[0].text).toMatch(/not a bill/);
    expect(replies[3]!.result).toEqual({});
  });

  it("answers malformed JSON with a parse error and keeps serving", async () => {
    const raw = await exchange(["{not json", JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" })]);
    const replies = raw.map((l) => JSON.parse(l) as Reply);
    expect(replies[0]!.error?.code).toBe(-32700);
    expect(replies[1]).toMatchObject({ id: 7, result: {} });
  });
});

describe("mcp handler", () => {
  const server = new McpServer(
    {
      report: async () => { throw new Error("--since must look like 7d or 2026-11-01, got \"x\""); },
      sync: async () => { throw new Error("Not signed in. Run: aispendbook login"); },
    },
    { name: "aispendbook", version: "1" },
    "7d",
  );

  it("returns argument problems as tool errors the model can correct", async () => {
    const r = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: TOOL_NAME, arguments: { by: "color" } } })) as Reply;
    expect(r.result).toMatchObject({ isError: true });
    const r2 = (await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: TOOL_NAME, arguments: { since: "x" } } })) as Reply;
    expect(r2.result.content[0].text).toMatch(/--since/);
  });

  it("rejects unknown tools and methods", async () => {
    expect(((await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nope" } })) as Reply).error?.code).toBe(-32602);
    expect(((await server.handle({ jsonrpc: "2.0", id: 2, method: "resources/list" })) as Reply).error?.code).toBe(-32601);
    expect(await server.handle({ jsonrpc: "2.0", method: "notifications/cancelled" })).toBeNull();
  });

  it("falls back to its own protocol version for an unknown one", async () => {
    const r = (await server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } })) as Reply;
    expect(r.result.protocolVersion).toBe(PROTOCOL_VERSION);
  });
});
