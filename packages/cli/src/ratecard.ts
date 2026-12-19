/**
 * `aispendbook rate-card push`: fetches a rate card from the signed-in workspace (GET /api/v1/cli/rate-cards/ID,
 * read only) and writes one row's price to a LiteLLM proxy or a Langfuse project that this machine can reach, for
 * gateways on a private network that AI Spendbook cannot call. A dry run (--dry-run) reads the gateway and prints
 * the exact request without writing. The rules are the server's (services/api/app/finance/rate_card.py):
 *
 * LiteLLM (https://docs.litellm.ai/docs/proxy/custom_pricing, https://docs.litellm.ai/docs/proxy/model_management):
 *   a deployment is priced from its own config, and `PATCH /model/{model_id}/update` changes one deployment named
 *   by its model_info.id. The push targets that one id (--model-id) and checks its model_name, so a fallback in
 *   the same model group keeps its own price. input_cost_per_token and output_cost_per_token go in litellm_params.
 * Langfuse (https://langfuse.com/docs/observability/features/cost-tracking, OpenAPI CreateModelRequest): POST
 *   /api/public/models; among matching definitions the latest start date wins, then the most recently updated,
 *   and the start date is not compared with the generation time. So a card is written only on or after its
 *   effective date, a same-date correction is sent, and an identical definition is left alone.
 * After the first push, the user opens the model in the gateway and confirms the price matches the card.
 *
 * Gateway secrets come from environment variables, never from flags: AISPENDBOOK_LITELLM_KEY (the proxy's master
 * or admin key), AISPENDBOOK_LANGFUSE_PUBLIC_KEY and AISPENDBOOK_LANGFUSE_SECRET_KEY.
 */
import { parseArgs } from "node:util";

import { App, UsageError } from "./app.js";
import type { CliDeps } from "./cli.js";
import { cmd } from "./command.js";
import type { HttpClient } from "./types.js";

export const RATE_CARD_ENV = {
  litellmKey: "AISPENDBOOK_LITELLM_KEY",
  langfusePublic: "AISPENDBOOK_LANGFUSE_PUBLIC_KEY",
  langfuseSecret: "AISPENDBOOK_LANGFUSE_SECRET_KEY",
} as const;
export const RATE_CARD_PATH = "/api/v1/cli/rate-cards/";
const LITELLM_INFO = "/model/info";
const LANGFUSE_MODELS = "/api/public/models";
const LANGFUSE_PAGE_LIMIT = 100;
const LANGFUSE_MAX_PAGES = 20;
const MICROS_PER_USD_MTOK = 1e12; // micros per million tokens -> USD per token
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export const RATE_CARD_HELP = `aispendbook rate-card push: write a rate card price to a gateway on your network.

Usage:
  aispendbook rate-card push --gateway litellm --url http://127.0.0.1:4000 --rate-card ID --pool POOL
                             --model NAME --model-id ID [--class blended] [--dry-run] [--api URL] [--json]
  aispendbook rate-card push --gateway langfuse --url http://127.0.0.1:3000 --rate-card ID --pool POOL
                             --model NAME [--class blended] [--per-class-tiers] [--dry-run] [--api URL] [--json]

Fetches the card from your workspace (sign in first: ${"aispendbook login"}), then reads the gateway and writes the
price of one row (the pool's blended row unless --class names a class). --dry-run reads and prints the request
without writing. A card is written only on or after its effective date: both gateways apply a price at once.
LiteLLM: --model-id is the deployment's model_info.id; only that deployment changes. Key: $${RATE_CARD_ENV.litellmKey}.
Langfuse: keys $${RATE_CARD_ENV.langfusePublic} and $${RATE_CARD_ENV.langfuseSecret}.
After the first push, open the model in LiteLLM (or Langfuse) and confirm the price shown matches the card.
`;

export interface RateCardRow {
  pool_id: string;
  service_class: string;
  kind: string;
  input_per_mtok_micros: number | null;
  output_per_mtok_micros: number | null;
}

export interface RateCard {
  id: string;
  version: number;
  effective_date: string; // YYYY-MM-DD
  rows: RateCardRow[];
}

export interface PushOptions {
  gateway: "litellm" | "langfuse";
  url: string;
  pool: string;
  model: string;
  modelId: string | null;
  serviceClass: string;
  perClassTiers: boolean;
  dryRun: boolean;
  today: string; // YYYY-MM-DD, UTC
}

export interface PushOutcome {
  status: "planned" | "sent" | "unchanged" | "not_found" | "not_yet_effective";
  method: string;
  url: string;
  body: Record<string, unknown>;
  message: string | null;
}

export interface RateCardDeps {
  http: HttpClient;
  /** The workspace credential: the signed-in token (an ingestion key cannot read a rate card). */
  credential(): Promise<{ kind: "oauth" | "ingestion_key"; token: string } | null>;
}

const usdPerToken = (micros: number) => micros / MICROS_PER_USD_MTOK;

function row(card: RateCard, pool: string, serviceClass: string): RateCardRow {
  const r = card.rows.find((x) => x.pool_id === pool && x.service_class === serviceClass);
  if (!r) throw new UsageError(`Rate card v${card.version} has no row for pool ${pool} and class ${serviceClass}.`);
  if (r.input_per_mtok_micros === null || r.output_per_mtok_micros === null) {
    throw new UsageError(`That row had no usage in its month, so it has no rate.`);
  }
  return r;
}

export function litellmBody(r: RateCardRow): Record<string, unknown> {
  return { litellm_params: { input_cost_per_token: usdPerToken(r.input_per_mtok_micros!), output_cost_per_token: usdPerToken(r.output_per_mtok_micros!) } };
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\\-&~#\s]/g, "\\$&"); // what Python's re.escape escapes, as the server does
}

export function langfuseBody(card: RateCard, o: PushOptions, r: RateCardRow): Record<string, unknown> {
  const tiers: Record<string, unknown>[] = [{
    name: "Standard", isDefault: true, priority: 0, conditions: [],
    prices: { input: usdPerToken(r.input_per_mtok_micros!), output: usdPerToken(r.output_per_mtok_micros!) },
  }];
  if (o.perClassTiers) {
    for (const c of card.rows) {
      if (c.pool_id !== o.pool || c.kind !== "class" || c.input_per_mtok_micros === null || c.output_per_mtok_micros === null) continue;
      tiers.push({
        name: `Class ${c.service_class}`, isDefault: false, priority: tiers.length,
        conditions: [{ source: "metadata", key: "service_class", operator: "in", values: [c.service_class] }],
        prices: { input: usdPerToken(c.input_per_mtok_micros), output: usdPerToken(c.output_per_mtok_micros) },
      });
    }
  }
  return { modelName: o.model, matchPattern: `(?i)^${escapeRegex(o.model)}$`, startDate: `${card.effective_date}T00:00:00Z`, unit: "TOKENS", pricingTiers: tiers };
}

function pricePairs(pairs: [string, number][]): string {
  return pairs.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join(",");
}

/** Comparable prices of a Langfuse definition by tier, as the server compares them (rate_card.py
 * langfuse_prices): pricingTiers, else the flat `prices` map ({usage type: {price}} or {usage type: price}), else
 * inputPrice / outputPrice; null when none can be read. */
export function langfusePrices(m: Record<string, unknown>): string | null {
  const tiers = m.pricingTiers;
  if (Array.isArray(tiers) && tiers.length) {
    if (tiers.some((t) => t === null || typeof t !== "object" || Array.isArray(t))) return null;
    const out = tiers.map((t: Record<string, unknown>) => {
      const prices = (t.prices ?? {}) as Record<string, unknown>;
      const name = t.isDefault ? "default" : String(t.name);
      return `${name}:${pricePairs(Object.entries(prices).map(([k, v]) => [k, Number(v)]))}`;
    });
    return out.sort().join("|");
  }
  const flat = m.prices;
  if (flat && typeof flat === "object" && !Array.isArray(flat) && Object.keys(flat).length) {
    const pairs = Object.entries(flat as Record<string, unknown>).map(([k, v]): [string, number] => {
      const p = v !== null && typeof v === "object" ? (v as Record<string, unknown>).price : v;
      return [k, Number(p ?? 0) || 0];
    });
    return `default:${pricePairs(pairs)}`;
  }
  if (m.inputPrice != null || m.outputPrice != null) {
    const pairs: [string, number][] = [];
    if (m.inputPrice != null) pairs.push(["input", Number(m.inputPrice)]);
    if (m.outputPrice != null) pairs.push(["output", Number(m.outputPrice)]);
    return `default:${pricePairs(pairs)}`;
  }
  return null;
}

async function call(http: HttpClient, url: string, method: string, headers: Record<string, string>, body?: unknown): Promise<{ status: number; json: unknown }> {
  let res;
  try {
    res = await http(url, { method, headers: { accept: "application/json", ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch (e) {
    throw new UsageError(`${method} ${url}: ${(e as Error).message}`);
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

export async function fetchCard(deps: RateCardDeps, apiBase: string, id: string): Promise<RateCard> {
  const cred = await deps.credential();
  if (!cred || cred.kind !== "oauth") {
    throw new UsageError(`Sign in to read a rate card: ${cmd("login")}. An ingestion key can only send data.`);
  }
  const r = await call(deps.http, `${apiBase}${RATE_CARD_PATH}${encodeURIComponent(id)}`, "GET", { authorization: `Bearer ${cred.token}` });
  if (r.status !== 200) {
    const detail = (r.json as { error?: { message?: string } } | null)?.error?.message;
    throw new UsageError(`Could not read rate card ${id}: HTTP ${r.status}${detail ? `, ${detail}` : ""}`);
  }
  return r.json as RateCard;
}

export async function pushLiteLLM(http: HttpClient, card: RateCard, o: PushOptions, key: string): Promise<PushOutcome> {
  if (!o.modelId) throw new UsageError("--model-id is required for LiteLLM: the deployment's model_info.id, so only that deployment changes.");
  const r = row(card, o.pool, o.serviceClass);
  const body = litellmBody(r);
  const auth = { authorization: `Bearer ${key}` };
  const url = `${o.url}/model/${encodeURIComponent(o.modelId)}/update`;
  const info = await call(http, `${o.url}${LITELLM_INFO}`, "GET", auth);
  if (info.status !== 200) throw new UsageError(`Could not read the proxy's models: HTTP ${info.status}`);
  const models = (((info.json as { data?: unknown[] } | null)?.data ?? []) as Record<string, unknown>[]);
  const match = models.find((m) => ((m.model_info ?? {}) as { id?: unknown }).id === o.modelId && m.model_name === o.model);
  if (!match) return { status: "not_found", method: "PATCH", url, body, message: `No deployment with model id ${o.modelId} and model name ${o.model} in the proxy.` };
  const params = (match.litellm_params ?? {}) as Record<string, unknown>;
  const wanted = body.litellm_params as Record<string, number>;
  if (Object.keys(wanted).every((k) => params[k] === wanted[k])) return { status: "unchanged", method: "PATCH", url, body, message: null };
  if (card.effective_date > o.today) {
    return { status: o.dryRun ? "planned" : "not_yet_effective", method: "PATCH", url, body, message: `The card is effective from ${card.effective_date}; push on or after that date.` };
  }
  if (o.dryRun) return { status: "planned", method: "PATCH", url, body, message: null };
  const res = await call(http, url, "PATCH", auth, body);
  if (res.status < 200 || res.status >= 300) throw new UsageError(`PATCH ${url}: HTTP ${res.status}`);
  return { status: "sent", method: "PATCH", url, body, message: null };
}

const LANGFUSE_LATER_START = "Langfuse will not apply this definition while the one starting {date} exists: the latest start date wins. Delete or re-date that definition in Langfuse to use this card.";
const LANGFUSE_NEWER_OTHER = "The definition Langfuse uses for this name and start date has other prices; this one is newer, so Langfuse uses it.";
const LANGFUSE_BACKDATED = "Langfuse does not recalculate costs it already stored: generations since {date} keep the price they were costed at, and this card applies to new generations only.";

/** When the definition was last updated (updatedAt, else createdAt) in milliseconds; null when absent or
 * unreadable. Compared as instants, so two formats of one time agree; a time with no offset is UTC. */
function stamp(m: Record<string, unknown>): number | null {
  const v = m.updatedAt || m.createdAt;
  if (typeof v !== "string" || !v.includes("T")) return null;
  const withZone = /(Z|[+-]\d{2}:?\d{2})$/i.test(v) ? v : `${v}Z`;
  const ms = Date.parse(withZone);
  return Number.isNaN(ms) ? null : ms;
}

/** Same rule as the server (services/api/app/finance/rate_card.py langfuse_check): among same-dated definitions,
 * Langfuse uses the most recently updated one (updatedAt, else createdAt, as instants); when any has no readable
 * timestamp the card is left alone only when every same-dated definition has its prices. A later-dated definition
 * wins over this card. Checked against the server with shared vectors (test/fixtures/langfuse-check.json). */
export function langfuseCheck(named: Record<string, unknown>[], body: Record<string, unknown>, day: string): { unchanged: boolean; warnings: string[] } {
  const startOf = (m: Record<string, unknown>) => String(m.startDate ?? "").slice(0, 10);
  const same = named.filter((m) => startOf(m) === day);
  const later = named.map(startOf).filter((d) => d && d > day).sort();
  const warnings = later.length ? [LANGFUSE_LATER_START.replace("{date}", later[later.length - 1]!)] : [];
  if (!same.length) return { unchanged: false, warnings };
  const mine = langfusePrices(body);
  let unchanged: boolean;
  if (same.every((m) => stamp(m) !== null)) {
    const current = same.reduce((a, b) => (stamp(b)! > stamp(a)! ? b : a));
    unchanged = langfusePrices(current) === mine;
  } else {
    unchanged = same.every((m) => langfusePrices(m) === mine);
  }
  return { unchanged, warnings: unchanged ? warnings : [LANGFUSE_NEWER_OTHER, ...warnings] };
}

export async function pushLangfuse(http: HttpClient, card: RateCard, o: PushOptions, publicKey: string, secretKey: string): Promise<PushOutcome> {
  const r = row(card, o.pool, o.serviceClass);
  const body = langfuseBody(card, o, r);
  const auth = { authorization: `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString("base64")}` };
  const url = `${o.url}${LANGFUSE_MODELS}`;
  const named: Record<string, unknown>[] = [];
  for (let page = 1; page <= LANGFUSE_MAX_PAGES; page++) {
    const res = await call(http, `${url}?page=${page}&limit=${LANGFUSE_PAGE_LIMIT}`, "GET", auth);
    if (res.status !== 200) throw new UsageError(`Could not read the Langfuse models: HTTP ${res.status}`);
    const listing = (res.json ?? {}) as { data?: Record<string, unknown>[]; meta?: { totalPages?: number } };
    const items = listing.data ?? [];
    for (const m of items) if (m.modelName === o.model) named.push(m);
    if (!items.length || page >= Number(listing.meta?.totalPages ?? page)) break;
  }
  const check = langfuseCheck(named, body, card.effective_date);
  const notes = [...check.warnings, LANGFUSE_BACKDATED.replace("{date}", card.effective_date)];
  if (check.unchanged) return { status: "unchanged", method: "POST", url, body, message: ["The definition Langfuse uses for this name and start date already has these prices.", ...check.warnings].join("\n") };
  const message: string | null = notes.join("\n");
  if (card.effective_date > o.today) {
    return { status: o.dryRun ? "planned" : "not_yet_effective", method: "POST", url, body, message: `The card is effective from ${card.effective_date}; push on or after that date.` };
  }
  if (o.dryRun) return { status: "planned", method: "POST", url, body, message };
  const res = await call(http, url, "POST", auth, body);
  if (res.status < 200 || res.status >= 300) throw new UsageError(`POST ${url}: HTTP ${res.status}`);
  return { status: "sent", method: "POST", url, body, message };
}

function gatewayUrl(raw: string): { url: string; warning: string | null } {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new UsageError("--url must be the gateway's address, for example http://127.0.0.1:4000");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UsageError("--url must start with http:// or https://");
  const warning = u.protocol === "http:" && !LOOPBACK.has(u.hostname)
    ? `Warning: ${u.host} is reached over plain http, so the gateway key crosses your network unencrypted.` : null;
  return { url: raw.replace(/\/+$/, ""), warning };
}

export function formatOutcome(card: RateCard, o: PushOptions, out: PushOutcome): string {
  const lines = [
    `Rate card v${card.version} (effective ${card.effective_date}), pool ${o.pool}, row ${o.serviceClass} -> ${o.gateway} ${o.model}${o.modelId ? ` (model id ${o.modelId})` : ""}`,
    `${out.status}: ${out.method} ${out.url}`,
    JSON.stringify(out.body, null, 2),
  ];
  if (out.message) lines.push(out.message);
  if (o.dryRun) lines.push("Dry run: nothing was written.");
  lines.push(`After the first push, open the model in ${o.gateway === "litellm" ? "LiteLLM" : "Langfuse"} and confirm the price shown matches the card.`);
  return lines.join("\n");
}

export async function runRateCard(argv: string[], deps: CliDeps, rc?: RateCardDeps): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub !== "push" || rest.includes("--help")) {
    deps.output.out(RATE_CARD_HELP);
    return sub === undefined || sub === "--help" || rest.includes("--help") ? 0 : 2;
  }
  const { values } = parseArgs({
    args: rest, allowPositionals: false, options: {
      gateway: { type: "string" }, url: { type: "string" }, "rate-card": { type: "string" }, pool: { type: "string" },
      model: { type: "string" }, "model-id": { type: "string" }, class: { type: "string" },
      "per-class-tiers": { type: "boolean" }, "dry-run": { type: "boolean" }, api: { type: "string" }, json: { type: "boolean" },
    },
  });
  const gateway = values.gateway;
  if (gateway !== "litellm" && gateway !== "langfuse") throw new UsageError("--gateway must be litellm or langfuse");
  for (const f of ["url", "rate-card", "pool", "model"] as const) if (!values[f]) throw new UsageError(`--${f} is required`);
  const app = new App(deps, { api: values.api });
  const target = gatewayUrl(values.url!);
  if (target.warning) deps.output.err(target.warning);
  const env = deps.env;
  const secret = (name: string) => {
    const v = env[name]?.trim();
    if (!v) throw new UsageError(`Set ${name} to the gateway's key (it is read from the environment, never from a flag).`);
    return v;
  };
  const keys = gateway === "litellm" ? [secret(RATE_CARD_ENV.litellmKey)] : [secret(RATE_CARD_ENV.langfusePublic), secret(RATE_CARD_ENV.langfuseSecret)];
  const io: RateCardDeps = rc ?? { http: (await import("./node-impl.js")).fetchHttp, credential: () => app.credential() };
  const card = await fetchCard(io, app.config.apiBase, values["rate-card"]!);
  const o: PushOptions = {
    gateway, url: target.url, pool: values.pool!, model: values.model!, modelId: values["model-id"] ?? null,
    serviceClass: values.class ?? "blended", perClassTiers: Boolean(values["per-class-tiers"]),
    dryRun: Boolean(values["dry-run"]), today: deps.clock.now().toISOString().slice(0, 10),
  };
  const outcome = gateway === "litellm" ? await pushLiteLLM(io.http, card, o, keys[0]!) : await pushLangfuse(io.http, card, o, keys[0]!, keys[1]!);
  deps.output.out(values.json ? JSON.stringify({ rate_card: card.id, version: card.version, ...outcome }, null, 2) : formatOutcome(card, o, outcome));
  return outcome.status === "not_found" || outcome.status === "not_yet_effective" ? 1 : 0;
}
