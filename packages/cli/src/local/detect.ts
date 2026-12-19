/**
 * `aispendbook local` and `local status`: find inference servers on this machine and read what each
 * exposes, read-only (GET requests only). Which endpoints and fields are read, per runtime, and the
 * documentation each comes from, are listed in ./runtimes.ts.
 *
 * Identification, in order: `GET /api/version` answering {"version"} is Ollama; `GET /metrics` with
 * llamacpp:, vllm: or sglang: metric names names the engine; `GET /v1/models` with owned_by "llamacpp"
 * is llama-server with metrics off; `GET /api/v0/models` with a `state` per model is LM Studio;
 * `GET /v1/models` whose entries are exactly mlx_lm.server's shape (object "model", a numeric created, no
 * owned_by) is taken as mlx_lm.server (the server does not name itself, so this says "not confirmed"). A server that answers none of these is
 * named after the runtime whose documented default port it uses, and says so ("by its default port");
 * a port two runtimes document (8080) names both.
 *
 * Loaded models: only what the server says is loaded is listed as loaded: Ollama's /api/ps, LM Studio's
 * state "loaded", and the one model llama-server, vLLM and SGLang serve. Other /v1/models lists (MLX
 * lists every locally available model) are shown as "loaded or not: not reported".
 *
 * Parallel slots: llama-server's /props total_slots; every other runtime gets its slotsNote (./runtimes.ts).
 * macOS: `sysctl -n iogpu.wired_limit_mb` (read-only, no root) is shown, the most memory the GPU may wire.
 */
import { LOCAL } from "../config.js";
import { maxMetric, parsePrometheus, sumMetric, type PromSample } from "./prometheus.js";
import { defaultPorts, runtimeByPort, runtimeInfo, runtimesByPort, type RuntimeId } from "./runtimes.js";

export interface HttpGetResult {
  status: number;
  contentType: string;
  body: string;
  /** True when the body was cut at maxBytes. */
  truncated?: boolean;
}

/** Read-only HTTP GET with a timeout and a size cap; null when nothing answered. */
export interface LocalHttp {
  get(url: string, o: { timeoutMs: number; maxBytes: number; headers?: Record<string, string> }): Promise<HttpGetResult | null>;
}

/** Facts about this machine, read locally. */
export interface SystemInfo {
  totalMemBytes(): number;
  platform(): string;
  arch(): string;
  cpuModel(): string | null;
  cpuCount(): number;
  /** Non-internal IPv4 addresses of this machine's network interfaces. */
  ipv4Addresses(): { iface: string; address: string }[];
  /** macOS: sysctl iogpu.wired_limit_mb (0 means not set); null elsewhere or when it cannot be read. */
  gpuWiredLimitMb?(): Promise<number | null>;
}

export interface ModelInfo {
  name: string;
  loaded: boolean | null; // null: the server does not say
  sizeBytes: number | null;
  vramBytes: number | null;
  parameterSize: string | null;
  quantization: string | null;
  expiresAt: string | null;
}

export interface MetricValue {
  metric: string;
  label: string;
  kind: "counter" | "gauge";
  value: number;
}

export interface MetricRate {
  metric: string;
  label: string;
  perSecond: number;
}

export interface ServerReport {
  url: string;
  reachable: boolean;
  runtime: RuntimeId | null;
  identifiedBy: string | null;
  version: string | null;
  slots: number | null;
  /** Where the parallel slot count is set, when the server does not report it. */
  slotsNote: string | null;
  models: ModelInfo[];
  metricsAvailable: boolean;
  metrics: MetricValue[];
  rates: { seconds: number; values: MetricRate[] } | null;
  notes: string[];
}

interface MetricDef {
  metric: string;
  label: string;
  kind: "counter" | "gauge";
  agg: "sum" | "max";
}

/** The engine metrics shown, per runtime, with the names their docs give (./runtimes.ts). */
export const ENGINE_METRICS: Record<"llama.cpp" | "vllm" | "sglang", MetricDef[]> = {
  "llama.cpp": [
    { metric: "llamacpp:requests_processing", label: "requests processing", kind: "gauge", agg: "sum" },
    { metric: "llamacpp:requests_deferred", label: "requests deferred (waiting)", kind: "gauge", agg: "sum" },
    { metric: "llamacpp:n_busy_slots_per_decode", label: "average busy slots per decode", kind: "gauge", agg: "max" },
    { metric: "llamacpp:prompt_tokens_total", label: "prompt tokens", kind: "counter", agg: "sum" },
    { metric: "llamacpp:tokens_predicted_total", label: "generated tokens", kind: "counter", agg: "sum" },
    { metric: "llamacpp:prompt_seconds_total", label: "prompt processing seconds", kind: "counter", agg: "sum" },
    { metric: "llamacpp:tokens_predicted_seconds_total", label: "generation seconds", kind: "counter", agg: "sum" },
  ],
  vllm: [
    { metric: "vllm:num_requests_running", label: "requests running", kind: "gauge", agg: "sum" },
    { metric: "vllm:num_requests_waiting", label: "requests waiting", kind: "gauge", agg: "sum" },
    { metric: "vllm:kv_cache_usage_perc", label: "KV cache usage (as reported)", kind: "gauge", agg: "max" },
    { metric: "vllm:prompt_tokens_total", label: "prompt tokens", kind: "counter", agg: "sum" },
    { metric: "vllm:generation_tokens_total", label: "generated tokens", kind: "counter", agg: "sum" },
    { metric: "vllm:request_success_total", label: "requests finished", kind: "counter", agg: "sum" },
  ],
  sglang: [
    { metric: "sglang:num_running_reqs", label: "requests running", kind: "gauge", agg: "sum" },
    { metric: "sglang:num_queue_reqs", label: "requests waiting", kind: "gauge", agg: "sum" },
    { metric: "sglang:token_usage", label: "KV cache usage (as reported)", kind: "gauge", agg: "max" },
    { metric: "sglang:prompt_tokens_total", label: "prompt tokens", kind: "counter", agg: "sum" },
    { metric: "sglang:generation_tokens_total", label: "generated tokens", kind: "counter", agg: "sum" },
  ],
};

const LIMITS = () => ({ timeoutMs: LOCAL.probeTimeoutMs, maxBytes: LOCAL.probeMaxBytes });

function json(r: HttpGetResult | null): unknown {
  if (!r || r.status !== 200) return null;
  try {
    return JSON.parse(r.body);
  } catch {
    return null;
  }
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** "http://127.0.0.1:11434/" -> "http://127.0.0.1:11434"; throws on anything but http(s). */
export function normalizeBase(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`Not a URL: "${url}"`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`--url must start with http:// or https://: "${url}"`);
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "")}`;
}

export function portOf(base: string): number {
  const u = new URL(base);
  return u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
}

function metricValues(runtime: "llama.cpp" | "vllm" | "sglang", samples: PromSample[]): MetricValue[] {
  const out: MetricValue[] = [];
  for (const d of ENGINE_METRICS[runtime]) {
    const v = d.agg === "sum" ? sumMetric(samples, d.metric) : maxMetric(samples, d.metric);
    if (v !== null) out.push({ metric: d.metric, label: d.label, kind: d.kind, value: v });
  }
  return out;
}

/** /v1/models entries; `loaded` is null (not reported) unless the runtime serves only what it has loaded. */
function openAiModels(body: unknown, servesLoaded: boolean): ModelInfo[] {
  return list(obj(body)?.data).map((m) => {
    const o = obj(m) ?? {};
    const meta = obj(o.meta);
    return { name: str(o.id) ?? "?", loaded: servesLoaded ? true : null, sizeBytes: num(meta?.size), vramBytes: null, parameterSize: null, quantization: null, expiresAt: null };
  });
}

/** Runtimes whose /v1/models lists the model they have loaded and serve (one server, one model). */
const SERVES_LOADED: ReadonlySet<RuntimeId> = new Set(["llama.cpp", "vllm", "sglang"]);

/** Probes one base URL and reads what its server exposes. */
export async function probeServer(http: LocalHttp, base: string): Promise<ServerReport> {
  const r: ServerReport = {
    url: base, reachable: false, runtime: null, identifiedBy: null, version: null, slots: null, slotsNote: null, models: [],
    metricsAvailable: false, metrics: [], rates: null, notes: [],
  };
  const get = (path: string) => http.get(`${base}${path}`, LIMITS());

  const version = await get("/api/version");
  if (version) r.reachable = true;
  const v = str(obj(json(version))?.version);
  if (v) {
    r.runtime = "ollama";
    r.identifiedBy = "GET /api/version";
    r.version = v;
    await readOllama(get, r);
    return r;
  }

  const metrics = await get("/metrics");
  if (metrics) r.reachable = true;
  if (metrics?.status === 200) {
    const samples = parsePrometheus(metrics.body);
    const engine = (["llama.cpp", "vllm", "sglang"] as const).find((e) => samples.some((s) => s.name.startsWith(e === "llama.cpp" ? "llamacpp:" : `${e}:`)));
    if (engine) {
      r.runtime = engine;
      r.identifiedBy = "GET /metrics";
      r.metricsAvailable = true;
      r.metrics = metricValues(engine, samples);
    }
  }

  const models = await get("/v1/models");
  if (models) r.reachable = true;
  const modelsBody = json(models);
  if (modelsBody) {
    const entries = list(obj(modelsBody)?.data);
    const owner = str(obj(entries[0])?.owned_by);
    if (!r.runtime && owner === "llamacpp") {
      r.runtime = "llama.cpp";
      r.identifiedBy = "GET /v1/models (owned_by llamacpp)";
    }
    r.models = openAiModels(modelsBody, r.runtime !== null && SERVES_LOADED.has(r.runtime));
    const mlxShape = (m: unknown) => {
      const o = obj(m);
      return !!o && !("owned_by" in o) && o.object === "model" && typeof o.created === "number";
    };
    if (!r.runtime && entries.length && entries.every(mlxShape)) {
      const lm = await get("/api/v0/models");
      if (!lm || lm.status !== 200) {
        r.runtime = "mlx";
        r.identifiedBy = "GET /v1/models (entries without owned_by, the shape mlx_lm.server returns; not confirmed by the server)";
      }
    }
  }

  if (r.runtime === "llama.cpp") {
    r.slots = num(obj(json(await get("/props")))?.total_slots);
  }

  if (!r.runtime) {
    const lm = await get("/api/v0/models");
    if (lm) r.reachable = true;
    const data = list(obj(json(lm))?.data);
    if (data.length && data.every((m) => typeof obj(m)?.state === "string")) {
      r.runtime = "lmstudio";
      r.identifiedBy = "GET /api/v0/models";
      r.models = data.map((m) => {
        const o = obj(m)!;
        const state = str(o.state);
        return {
          name: str(o.id) ?? "?", loaded: state === "not-loaded" ? false : state === "loaded" ? true : null,
          sizeBytes: null, vramBytes: null, parameterSize: null, quantization: str(o.quantization), expiresAt: null,
        };
      });
    }
  }

  if (!r.reachable) return r;
  if (!r.runtime) {
    const byPort = runtimeByPort(portOf(base));
    const several = runtimesByPort(portOf(base));
    if (byPort) {
      r.runtime = byPort.id;
      r.identifiedBy = `its default port ${portOf(base)} (not confirmed by the server)`;
    } else if (several.length > 1) {
      r.notes.push(`Runtime not identified: port ${portOf(base)} is the default of ${several.map((x) => x.name).join(" and ")}, and the server did not say which it is.`);
    } else {
      r.notes.push("Runtime not identified: it answers HTTP but none of the documented runtime endpoints.");
    }
  }
  if (r.runtime) {
    const info = runtimeInfo(r.runtime);
    if (!r.metricsAvailable && info.metricsHint) r.notes.push(info.metricsHint);
    r.notes.push(info.measurement + ".");
    if (r.slots === null) r.slotsNote = info.slotsNote;
  }
  if (r.runtime === "lmstudio") r.notes.push("LM Studio is read on a best-effort basis: model sizes are not exposed by its API.");
  return r;
}

async function readOllama(get: (p: string) => Promise<HttpGetResult | null>, r: ServerReport): Promise<void> {
  const loaded = list(obj(json(await get("/api/ps")))?.models).map((m) => {
    const o = obj(m) ?? {};
    const d = obj(o.details);
    return {
      name: str(o.name) ?? str(o.model) ?? "?", loaded: true as boolean | null, sizeBytes: num(o.size), vramBytes: num(o.size_vram),
      parameterSize: str(d?.parameter_size), quantization: str(d?.quantization_level), expiresAt: str(o.expires_at),
    };
  });
  const names = new Set(loaded.map((m) => m.name));
  const local = list(obj(json(await get("/api/tags")))?.models).flatMap((m) => {
    const o = obj(m) ?? {};
    const d = obj(o.details);
    const name = str(o.name) ?? str(o.model) ?? "?";
    if (names.has(name)) return [];
    return [{ name, loaded: false as boolean | null, sizeBytes: num(o.size), vramBytes: null, parameterSize: str(d?.parameter_size), quantization: str(d?.quantization_level), expiresAt: null }];
  });
  r.models = [...loaded, ...local];
  r.notes.push(`${runtimeInfo("ollama").measurement}.`);
  r.slotsNote = runtimeInfo("ollama").slotsNote;
}

/** The servers to look at: every --url, else every documented default port on this machine. */
export async function discover(http: LocalHttp, urls: string[]): Promise<ServerReport[]> {
  if (urls.length) return Promise.all(urls.map((u) => probeServer(http, normalizeBase(u))));
  const ports = [...new Set(defaultPorts().map((p) => p.port))];
  const all = await Promise.all(ports.map((p) => probeServer(http, `http://${LOCAL.probeHost}:${p}`)));
  return all.filter((r) => r.reachable);
}

/** Reads the engine counters again after `seconds` and adds the per-second change. */
export async function addRates(http: LocalHttp, reports: ServerReport[], seconds: number, sleep: (ms: number) => Promise<void>): Promise<void> {
  const withMetrics = reports.filter((r) => r.metricsAvailable && r.runtime && r.runtime in ENGINE_METRICS);
  if (!withMetrics.length) return;
  await sleep(seconds * 1000);
  for (const r of withMetrics) {
    const res = await http.get(`${r.url}/metrics`, LIMITS());
    if (res?.status !== 200) continue;
    const after = metricValues(r.runtime as "llama.cpp" | "vllm" | "sglang", parsePrometheus(res.body));
    const values: MetricRate[] = [];
    for (const b of r.metrics.filter((m) => m.kind === "counter")) {
      const a = after.find((m) => m.metric === b.metric);
      if (a && a.value >= b.value) values.push({ metric: b.metric, label: b.label, perSecond: (a.value - b.value) / seconds });
    }
    r.rates = { seconds, values };
  }
}

const GB = 1024 ** 3;
const gb = (b: number) => `${(b / GB).toFixed(1)} GB`;
const n0 = (v: number) => v.toLocaleString("en-US");
const fmt = (n: number) => (Number.isInteger(n) ? n.toLocaleString("en-US") : n.toLocaleString("en-US", { maximumFractionDigits: 3 }));

export function formatStatus(reports: ServerReport[], sys: SystemInfo, opts: { urlsGiven: boolean; wiredLimitMb?: number | null }): string {
  const out: string[] = [];
  const total = sys.totalMemBytes();
  out.push(`This machine: ${sys.platform()} ${sys.arch()}${sys.cpuModel() ? `, ${sys.cpuModel()}` : ""}, ${sys.cpuCount()} CPU threads, ${gb(total)} RAM.`);
  if (sys.platform() === "darwin") {
    const w = opts.wiredLimitMb;
    out.push(w === undefined || w === null
      ? "On Apple Silicon the GPU uses part of this RAM; sysctl iogpu.wired_limit_mb could not be read."
      : w === 0
        ? "On Apple Silicon the GPU uses part of this RAM. sysctl iogpu.wired_limit_mb is 0: not set, so macOS uses its own default GPU limit (not read here)."
        : `On Apple Silicon the GPU uses part of this RAM. sysctl iogpu.wired_limit_mb is ${n0(w)} MB: the most memory the GPU may wire (${((w * 1024 ** 2 / total) * 100).toFixed(0)}% of RAM).`);
    out.push("Read only: this tool never changes the GPU limit.");
  }
  out.push("");
  if (!reports.length) {
    out.push(opts.urlsGiven ? "Nothing answered at the given --url." : `No local model server answered on the documented default ports (${[...new Set(defaultPorts().map((p) => p.port))].join(", ")}) of ${LOCAL.probeHost}.`);
    out.push("Pass --url http://127.0.0.1:PORT for a server on another port.");
    return out.join("\n");
  }
  for (const r of reports) {
    if (!r.reachable) {
      out.push(`${r.url}: not reachable.`, "");
      continue;
    }
    const name = r.runtime ? runtimeInfo(r.runtime).name : "Unidentified server";
    out.push(`${name} at ${r.url}${r.version ? `, version ${r.version}` : ""}${r.identifiedBy ? ` (identified by ${r.identifiedBy})` : ""}`);
    if (r.slots !== null) out.push(`  Parallel slots: ${r.slots} (GET /props total_slots)`);
    else if (r.slotsNote) out.push(`  ${r.slotsNote}`);
    const loaded = r.models.filter((m) => m.loaded === true);
    const other = r.models.filter((m) => m.loaded !== true);
    const line = (m: ModelInfo) => {
      const facts = [m.parameterSize, m.quantization, m.sizeBytes !== null ? gb(m.sizeBytes) : null,
        m.vramBytes !== null && m.sizeBytes !== null && m.vramBytes !== m.sizeBytes ? `${gb(m.vramBytes)} on GPU` : null,
        m.expiresAt ? `unloads at ${m.expiresAt}` : null].filter(Boolean);
      return `    ${m.name}${facts.length ? `  ${facts.join(", ")}` : ""}`;
    };
    out.push(`  Loaded models: ${loaded.length ? "" : "none"}`);
    out.push(...loaded.map(line));
    const loadedBytes = loaded.reduce((a, m) => a + (m.sizeBytes ?? 0), 0);
    if (loadedBytes && total) out.push(`  Loaded models take ${gb(loadedBytes)}, ${((loadedBytes / total) * 100).toFixed(1)}% of RAM (sizes as the server reports them).`);
    if (other.length) {
      out.push(`  ${other.every((m) => m.loaded === null) ? "Available (the server does not say which are loaded)" : `Available, not loaded${other.some((m) => m.loaded === null) ? " or state unknown" : ""}`}: ${other.length}`);
      out.push(...other.map(line));
    }
    if (r.metrics.length) {
      out.push("  Engine metrics (counters are totals since the server started):");
      for (const m of r.metrics) out.push(`    ${m.label.padEnd(30)} ${fmt(m.value).padStart(16)}  ${m.metric}`);
    }
    if (r.rates) {
      out.push(`  Change over ${r.rates.seconds} s (measured; what was served, not what the machine can serve):`);
      for (const m of r.rates.values) out.push(`    ${`${m.label} per second`.padEnd(30)} ${fmt(Math.round(m.perSecond * 1000) / 1000).padStart(16)}`);
    }
    for (const n of r.notes) out.push(`  ${n}`);
    out.push("");
  }
  out.push("Read-only: GET requests on this machine only. Nothing was sent anywhere.");
  return out.join("\n");
}
