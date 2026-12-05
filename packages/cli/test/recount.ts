/**
 * An independent, minimal recount of Claude Code and Codex logs, written separately from src/sources
 * (no shared code), to check the main readers' totals. It follows the formats in docs/tool-coverage.md
 * directly: plain fs, no helpers, totals only.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import * as zlib from "node:zlib";

const zstd = (zlib as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer }).zstdDecompressSync;

export interface Totals {
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

function files(root: string, test: (name: string) => boolean): string[] {
  let names: string[];
  try {
    names = readdirSync(root).sort();
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const n of names) {
    const p = join(root, n);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) out.push(...files(p, test));
    else if (test(n)) out.push(p);
  }
  return out;
}

function lines(path: string): unknown[] {
  const out: unknown[] = [];
  const text = path.endsWith(".zst") ? (zstd ? zstd(readFileSync(path)).toString("utf8") : "") : readFileSync(path, "utf8");
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l));
    } catch {
      // skip
    }
  }
  return out;
}

const num = (v: unknown) => (typeof v === "number" && v > 0 ? Math.floor(v) : 0);
const inRange = (ts: unknown, since: number, until: number) => {
  const t = typeof ts === "string" ? Date.parse(ts) : NaN;
  return !Number.isNaN(t) && t >= since && t < until;
};

/** Claude Code: assistant lines with usage, one per message id + request id (largest output kept). */
export function recountClaude(dirs: string[], since = -Infinity, until = Infinity): Totals {
  const best = new Map<string, { u: Record<string, unknown>; out: number }>();
  for (const d of dirs) {
    for (const f of files(join(d, "projects"), (n) => n.endsWith(".jsonl"))) {
      for (const raw of lines(f)) {
        const l = raw as { type?: string; requestId?: string; timestamp?: string; message?: { id?: string; model?: string; usage?: Record<string, unknown> } };
        if (l?.type !== "assistant" || !l.message?.id || !l.message.usage || !l.message.model || l.message.model.startsWith("<")) continue;
        if (!inRange(l.timestamp, since, until)) continue;
        const k = `${l.message.id}:${l.requestId ?? ""}`;
        const out = num(l.message.usage.output_tokens);
        const prev = best.get(k);
        if (!prev || out > prev.out) best.set(k, { u: l.message.usage, out });
      }
    }
  }
  const t: Totals = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const { u } of best.values()) {
    const cc = (u.cache_creation ?? {}) as Record<string, unknown>;
    t.requests++;
    t.input += num(u.input_tokens);
    t.output += num(u.output_tokens);
    t.cacheRead += num(u.cache_read_input_tokens);
    t.cacheWrite += Math.max(num(u.cache_creation_input_tokens), num(cc.ephemeral_5m_input_tokens) + num(cc.ephemeral_1h_input_tokens));
  }
  return t;
}

/**
 * Codex rollouts (.zst archives when this Node.js can decompress them): token_usage_record lines when a file has them, else token_count
 * events whose cumulative total changed. Cached and cache-write tokens are inside input_tokens.
 */
export function recountCodex(home: string, since = -Infinity, until = Infinity): Totals {
  const t: Totals = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const seen = new Set<string>();
  const add = (u: Record<string, unknown>) => {
    const input = num(u.input_tokens);
    const read = Math.min(num(u.cached_input_tokens), input);
    const write = Math.min(num(u.cache_write_input_tokens), input - read);
    t.requests++;
    t.input += input - read - write;
    t.cacheRead += read;
    t.cacheWrite += write;
    t.output += num(u.output_tokens);
  };
  for (const sub of ["sessions", "archived_sessions"]) {
    for (const f of files(join(home, sub), (n) => /^rollout-.*\.jsonl(\.zst)?$/.test(n))) {
      const ls = lines(f) as { type?: string; timestamp?: string; payload?: Record<string, unknown> }[];
      let model = false;
      const records = ls.filter((l) => l.type === "token_usage_record");
      for (const l of ls) if (l.type === "turn_context" && typeof l.payload?.model === "string") model = true;
      if (records.length) {
        for (const l of records) {
          const id = l.payload?.response_id;
          if (typeof id !== "string" || !l.payload?.usage || !inRange(l.timestamp, since, until) || !model) continue;
          if (seen.has(`r:${id}`)) continue;
          seen.add(`r:${id}`);
          add(l.payload.usage as Record<string, unknown>);
        }
        continue;
      }
      let prev = "";
      let haveModel = false;
      for (const l of ls) {
        if (l.type === "turn_context" && typeof l.payload?.model === "string") haveModel = true;
        if (l.type !== "event_msg" || l.payload?.type !== "token_count") continue;
        const info = l.payload.info as Record<string, unknown> | null | undefined;
        if (!info || !info.last_token_usage) continue;
        const total = JSON.stringify(info.total_token_usage ?? null);
        if (info.total_token_usage && total === prev) continue;
        prev = total;
        const key = `t:${l.timestamp}:${JSON.stringify(info.last_token_usage)}:${total}`;
        if (!haveModel || !inRange(l.timestamp, since, until) || seen.has(key)) continue;
        seen.add(key);
        add(info.last_token_usage as Record<string, unknown>);
      }
    }
  }
  return t;
}
