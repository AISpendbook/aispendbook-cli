/**
 * Local stdio MCP server: newline-delimited JSON-RPC 2.0 on stdin/stdout. Only protocol messages are
 * ever written to stdout. Two tools: my_local_ai_usage (read-only) reports usage from local logs with
 * the coverage list, and sync_local_ai_usage sends the counts to the workspace signed in with
 * `aispendbook login`. It runs on the user's computer: a remote connector (Claude.ai, ChatGPT) cannot
 * read local logs.
 */
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

import type { SyncOutcome } from "./app.js";
import { formatCoverage, type Coverage } from "./coverage.js";
import { formatUsd } from "./pricing.js";
import { GROUPINGS, PRICE_BASIS, totalsLine, type Grouping, type Report } from "./report.js";
import { TOOLS, type ToolId } from "./types.js";

export const PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_VERSIONS = [PROTOCOL_VERSION, "2025-06-18", "2025-03-26", "2024-11-05"];
export const TOOL_NAME = "my_local_ai_usage";
export const SYNC_TOOL_NAME = "sync_local_ai_usage";
const MAX_ROWS = 100;
const ARG_MAX_LEN = 16;

export interface UsageQuery {
  since: string;
  until?: string;
  by: Grouping;
  source: ToolId[] | null;
}

export interface SyncQuery {
  since?: string;
  source: ToolId[] | null;
  dryRun: boolean;
}

/** What the tools run: a report over the local logs, and a sync to the signed-in workspace. */
export interface UsageService {
  report(query: UsageQuery): Promise<Report & { coverage?: Coverage }>;
  sync(query: SyncQuery): Promise<{ text: string; outcome: SyncOutcome }>;
}

type Id = string | number | null;
interface Rpc {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

const TOOL = {
  name: TOOL_NAME,
  title: "My local AI coding usage",
  description:
    "Token usage and API-equivalent cost of the AI coding tools on this computer (Claude Code, Codex, Gemini CLI, " +
    "opencode, goose, Cline, and imported Cursor, GitHub Copilot, Anthropic or OpenAI exports), read from their " +
    "local logs, with a coverage list of tools found and tools that keep no token counts. Cost is an estimate at " +
    "public list prices, not a bill: flat-fee plans such as Claude Max are not billed per token. Nothing is uploaded.",
  inputSchema: {
    type: "object",
    properties: {
      since: { type: "string", description: "Start: '7d' (today and the 6 days before) or 'YYYY-MM-DD'. Default 7d.", maxLength: ARG_MAX_LEN },
      until: { type: "string", description: "Last day included, 'YYYY-MM-DD' or 'Nd'. Default today.", maxLength: ARG_MAX_LEN },
      by: { type: "string", enum: [...GROUPINGS], description: "Group rows by day, project, model or tool. Default day." },
      source: { type: "string", enum: [...TOOLS], description: "Only this tool. Default all." },
    },
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      by: { type: "string" },
      since: { type: "string" },
      until: { type: ["string", "null"] },
      basis: { type: "string" },
      rows: { type: "array", items: { type: "object" } },
      totals: { type: "object" },
      unpricedModels: { type: "array", items: { type: "string" } },
    },
    required: ["by", "since", "basis", "rows", "totals"],
  },
  annotations: { title: "My local AI coding usage", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

const SYNC_TOOL = {
  name: SYNC_TOOL_NAME,
  title: "Sync local AI usage to AI Spendbook",
  description:
    "Send the token counts read from this computer's AI coding tool logs to the AI Spendbook workspace the user " +
    "signed in to with `aispendbook login` (counts, model, time and hashed project names only; no prompts or code). " +
    "Each request has a stable id, so running it again never counts twice. Values are estimates at list prices, " +
    "not billed amounts. Use dry_run to show what would be sent first.",
  inputSchema: {
    type: "object",
    properties: {
      since: { type: "string", description: "Start: 'Nd' or 'YYYY-MM-DD'. Default: one day before the last sync, or 30d.", maxLength: ARG_MAX_LEN },
      source: { type: "string", enum: [...TOOLS], description: "Only this tool. Default all." },
      dry_run: { type: "boolean", description: "Show what would be sent without sending. Default false." },
    },
    additionalProperties: false,
  },
  annotations: { title: "Sync local AI usage", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
};

class InvalidParams extends Error {}

function parseSyncArgs(raw: unknown): SyncQuery {
  const a = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  for (const k of Object.keys(a)) if (!["since", "source", "dry_run"].includes(k)) throw new InvalidParams(`unknown argument ${k}`);
  const since = a.since === undefined || a.since === "" ? undefined : a.since;
  if (since !== undefined && (typeof since !== "string" || since.length > ARG_MAX_LEN)) throw new InvalidParams("since must be a short string");
  const source = a.source === undefined || a.source === "" ? undefined : a.source;
  if (source !== undefined && !(TOOLS as readonly unknown[]).includes(source)) throw new InvalidParams(`source must be one of ${TOOLS.join(", ")}`);
  if (a.dry_run !== undefined && typeof a.dry_run !== "boolean") throw new InvalidParams("dry_run must be true or false");
  return { since: since as string | undefined, source: source ? [source as ToolId] : null, dryRun: a.dry_run === true };
}
function parseArgs(raw: unknown, defaultSince: string): UsageQuery {
  const a = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const s = (k: string): string | undefined => {
    const v = a[k];
    if (v === undefined || v === null || v === "") return undefined;
    if (typeof v !== "string" || v.length > ARG_MAX_LEN) throw new InvalidParams(`${k} must be a short string`);
    return v;
  };
  for (const k of Object.keys(a)) if (!["since", "until", "by", "source"].includes(k)) throw new InvalidParams(`unknown argument ${k}`);
  const by = s("by") ?? "day";
  if (!(GROUPINGS as readonly string[]).includes(by)) throw new InvalidParams(`by must be one of ${GROUPINGS.join(", ")}`);
  const source = s("source");
  if (source && !(TOOLS as readonly string[]).includes(source)) throw new InvalidParams(`source must be one of ${TOOLS.join(", ")}`);
  return { since: s("since") ?? defaultSince, until: s("until"), by: by as Grouping, source: source ? [source as ToolId] : null };
}

function summary(r: Report & { coverage?: Coverage }): string {
  const rows = r.rows.slice(0, MAX_ROWS).map((x) => `${x.key}: ${x.requests} requests, ${x.totalTokens.toLocaleString("en-US")} tokens, ${formatUsd(x.costMicros)}${x.unpricedRequests ? ` (${x.unpricedRequests} unpriced)` : ""}`);
  const more = r.rows.length > MAX_ROWS ? [`(${r.rows.length - MAX_ROWS} more rows in structuredContent)`] : [];
  const unpriced = r.unpricedModels.length ? [`Models without a list price: ${r.unpricedModels.join(", ")}.`] : [];
  const coverage = r.coverage ? [formatCoverage(r.coverage)] : [];
  return [`${r.since} to ${r.until ?? "now"}, by ${r.by}:`, ...rows, ...more, totalsLine(r), PRICE_BASIS, ...unpriced, ...coverage].join("\n");
}

export class McpServer {
  constructor(
    private readonly service: UsageService,
    private readonly info: { name: string; version: string },
    private readonly defaultSince: string,
  ) {}

  /** The reply to one message, or null for a notification (no id) or a response from the client. */
  async handle(msg: unknown): Promise<object | null> {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return this.error(null, -32600, "Invalid Request");
    const m = msg as Rpc;
    const hasId = "id" in m && (typeof m.id === "string" || typeof m.id === "number");
    if (typeof m.method !== "string") return hasId ? this.error(m.id as Id, -32600, "Invalid Request") : null;
    if (!hasId) return null; // notifications (initialized, cancelled, ...) get no reply
    const id = m.id as Id;
    const params = (m.params && typeof m.params === "object" ? m.params : {}) as Record<string, unknown>;
    switch (m.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOL_VERSION;
        return this.ok(id, {
          protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: this.info.name, title: "AI Spendbook local usage", version: this.info.version },
          instructions: "Use my_local_ai_usage to answer questions about the user's own AI coding tool usage and its API-equivalent cost; it reads local logs only. Use sync_local_ai_usage only when the user asks to send or log that usage to AI Spendbook.",
        });
      }
      case "ping":
        return this.ok(id, {});
      case "tools/list":
        return this.ok(id, { tools: [TOOL, SYNC_TOOL] });
      case "tools/call": {
        if (params.name === SYNC_TOOL_NAME) {
          try {
            const r = await this.service.sync(parseSyncArgs(params.arguments));
            const o = r.outcome;
            const failed = !!o.result?.error;
            return this.ok(id, {
              content: [{ type: "text", text: r.text }],
              structuredContent: { endpoint: o.endpoint, dryRun: o.dryRun, events: o.events, rows: o.rows.slice(0, MAX_ROWS), basis: o.basis,
                accepted: o.result?.accepted ?? 0, duplicates: (o.result?.duplicates ?? 0) + (o.result?.crossSourceDuplicates ?? 0), error: o.result?.error ?? null },
              isError: failed,
            });
          } catch (e) {
            return this.ok(id, { content: [{ type: "text", text: (e as Error).message }], isError: true });
          }
        }
        if (params.name !== TOOL_NAME) return this.error(id, -32602, `Unknown tool: ${String(params.name)}`);
        // Argument and date errors are tool results with isError, so the model can correct the call.
        try {
          const report = await this.service.report(parseArgs(params.arguments, this.defaultSince));
          const structured = { by: report.by, since: report.since, until: report.until, basis: report.basis,
            rows: report.rows.slice(0, MAX_ROWS), totals: report.totals, unpricedModels: report.unpricedModels };
          return this.ok(id, { content: [{ type: "text", text: summary(report) }], structuredContent: structured, isError: false });
        } catch (e) {
          return this.ok(id, { content: [{ type: "text", text: (e as Error).message }], isError: true });
        }
      }
      default:
        return this.error(id, -32601, `Method not found: ${m.method}`);
    }
  }

  private ok(id: Id, result: object): object {
    return { jsonrpc: "2.0", id, result };
  }

  private error(id: Id, code: number, message: string): object {
    return { jsonrpc: "2.0", id, error: { code, message } };
  }

  /** Serve until stdin closes. */
  async serve(input: Readable, output: Writable): Promise<void> {
    const rl = createInterface({ input, crlfDelay: Infinity });
    const pending: Promise<void>[] = [];
    for await (const line of rl) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        output.write(`${JSON.stringify(this.error(null, -32700, "Parse error"))}\n`);
        continue;
      }
      pending.push(
        this.handle(parsed).then((reply) => {
          if (reply) output.write(`${JSON.stringify(reply)}\n`);
        }),
      );
    }
    await Promise.all(pending);
  }
}
