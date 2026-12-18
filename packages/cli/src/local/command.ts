/**
 * `aispendbook local ...`: the commands for local and self-hosted model servers.
 *
 *   local [status]  find servers on this machine and read what they expose (read-only)
 *   local proxy     pass-through proxy that measures busy time and token counts
 *   local report    what the proxy measured, from local files (no account)
 *   local sync      send per-minute samples and a heartbeat to a workspace deployment
 *   local check     is a model server open to your network?
 *   local fields    every field `local sync` can send
 *   local forward   post an engine's /metrics snapshots to its engine metrics connection
 */
import { parseArgs } from "node:util";

import { App, UsageError } from "../app.js";
import type { CliDeps } from "../cli.js";
import { cmd } from "../command.js";
import { DEFAULTS, ENV, LOCAL, loadConfig } from "../config.js";
import { MinuteRecorder, type RequestTags } from "./busy.js";
import { checkExposure, formatCheck, portsToCheck, type PortProbe } from "./check.js";
import { defaultMetricsUrl, ENGINES, Forwarder, formatStats, hasEngineMetrics, isEngine, pushPath, readSnapshot, type EngineId } from "./forward.js";
import { CAPACITY_SAMPLE_FIELDS, FIELD_NOTES, HEARTBEAT_FIELDS, safeModelName, UNCLASSED } from "./contract.js";
import { addRates, discover, formatStatus, normalizeBase, probeServer, type LocalHttp, type SystemInfo } from "./detect.js";
import { guardProcess, NodeLocalHttp, NodePortProbe, NodeSystemInfo, waitForSignal } from "./node.js";
import { isLoopback, LocalProxy, parseListen, TAG_HEADERS, validClass, validLabel, validPriority } from "./proxy.js";
import { buildLocalReport, formatLocalReport } from "./report.js";
import { NodeLocalStore, retentionStart, type LocalHeartbeat, type LocalStore } from "./store.js";
import { runtimeInfo } from "./runtimes.js";
import { formatLocalSync, runLocalSync, type LocalSyncOutcome } from "./sync.js";

/** Everything the local commands touch outside the process, so tests can replace it. */
export interface LocalDeps {
  http: LocalHttp;
  system: SystemInfo;
  probe: PortProbe;
  store(stateDir: string): LocalStore;
  nowMs(): number;
  sleep(ms: number): Promise<void>;
  /** Resolves when the proxy should stop (Ctrl-C or SIGTERM). */
  waitForStop(): Promise<void>;
  /** Calls `fn` every `ms`; returns the function that stops it. */
  every(ms: number, fn: () => void): () => void;
  /** Keeps the proxy serving through unexpected errors; returns the function that removes the guard. */
  guard?(log: (line: string) => void): () => void;
}

export function nodeLocalDeps(): LocalDeps {
  return {
    http: new NodeLocalHttp(),
    system: new NodeSystemInfo(),
    probe: new NodePortProbe(),
    store: (dir) => new NodeLocalStore(dir),
    nowMs: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    waitForStop: waitForSignal,
    every: (ms, fn) => {
      const t = setInterval(fn, ms);
      return () => clearInterval(t);
    },
    guard: guardProcess,
  };
}

export const LOCAL_HELP = `aispendbook local: local and self-hosted model servers (Ollama, llama.cpp llama-server, vLLM, SGLang, LM Studio).

Usage:
  aispendbook local [status] [--url URL ...] [--interval SECONDS] [--json]
  aispendbook local proxy [--target ${LOCAL.proxyTarget}] [--listen ${LOCAL.proxyListen}] [--class X] [--tenant Y]
                          [--priority N] [--deployment ID] [--sync-every 5m [--key afk_...] [--api URL]] [--allow-lan]
  aispendbook local report [--since ${LOCAL.reportSince}|7d|YYYY-MM-DD] [--by hour|minute] [--target URL] [--json]
  aispendbook local sync --deployment ID [--target URL] [--since 24h|YYYY-MM-DD] [--dry-run] [--key afk_...] [--api URL] [--json]
  aispendbook local check [--url URL ...] [--json]
  aispendbook local fields [--json]
  aispendbook local forward --engine vllm|sglang|llama_cpp --connection ID [--url http://127.0.0.1:PORT/metrics]
                            [--every ${LOCAL.forwardEveryMs / 1000}s] [--dry-run] [--key afk_...] [--api URL] [--allow-lan]

status  Finds servers on 127.0.0.1 at each project's documented default port (Ollama 11434, llama-server 9931
        and 8080, vLLM 8000, SGLang 30000, LM Studio 1234) or at --url, and shows the runtime, loaded models with
        their sizes, engine metrics where the server exposes them, and this machine's RAM. --interval reads the
        engine counters twice, SECONDS apart, and shows what was served per second. GET requests only.
proxy   Pass-through proxy in front of the server at --target. Point your app at the --listen address. Streams
        responses through unbuffered and records, per minute: busy time (at least one request in flight),
        requests, failures, tokens in and out, most requests at once, and model load time. Tags per request:
        ${TAG_HEADERS.serviceClass}, ${TAG_HEADERS.tenant} and ${TAG_HEADERS.priority} headers (removed before
        forwarding), else --class, --tenant and --priority. Prompts and responses are never stored or sent.
        Listens on loopback only; another address needs --allow-lan. If the proxy stops, point your app back at
        the server directly. --sync-every sends the minutes to --deployment while it runs. Stop with Ctrl-C.
report  Per hour (or --by minute): busy share, requests, failures, tokens in and out, most requests at once,
        how long the proxy ran, and the busiest hour. Reads local files only; no account needed.
sync    Sends per-minute samples and the last heartbeat to the workspace deployment (the id on the Infrastructure
        page), signed in (${cmd("login")}) or with an ingestion key. Sending again replaces, never adds.
        --dry-run prints the exact JSON and sends nothing.
check   Is a model server reachable from your network (bound to a network interface) or loopback only? Exits 1
        when one is open to the network. Read-only.
fields  Every field local sync can send. Nothing else is ever sent.
forward Reads the engine's Prometheus /metrics on this machine every --every (default ${LOCAL.forwardEveryMs / 1000}s, ${LOCAL.forwardMinEveryMs / 1000}s to
        ${LOCAL.forwardMaxEveryMs / 1000}s) and posts the text unchanged, with the time it was read, to the engine metrics connection
        --connection (a vLLM, SGLang or llama.cpp connection with push delivery, created on the Integrations page):
        POST {api}${LOCAL.pushPathPrefix}{connection}. A read that fails is sent as a failed read, so the minute counts
        as down. Needs a sign-in (${cmd("login")}, as an admin) or an ingestion key (--key afk_... or
        $${ENV.ingestionKey}). --url defaults to the engine's default port on 127.0.0.1 (vLLM 8000, SGLang 30000, llama-server
        9931); a non-loopback --url needs --allow-lan. Snapshots wait in memory while the API cannot be reached and
        are retried. --dry-run reads once and prints the exact body without sending. Only the metrics text and read
        times are sent: counts, timings and model names, never prompts. Stop with Ctrl-C.

Files: <state dir>/${LOCAL.dirName}/ (default ~/${DEFAULTS.stateDirName}/${LOCAL.dirName}), readable by you only, kept ${LOCAL.retentionDays} days.
--deployment can also come from $${ENV.deployment}, and --connection from $${ENV.connection}.
`;

/** "24h", "90m", "7d", "30s" -> milliseconds; null when it is not a duration. */
export function parseDuration(value: string): number | null {
  const m = /^(\d+)\s*([smhd])$/.exec(value.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return n * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "s" | "m" | "h" | "d"];
}

/** A duration back from now, a YYYY-MM-DD day (UTC) or an ISO time. */
export function parseSince(value: string, nowMs: number, flag = "--since"): number {
  const d = parseDuration(value);
  if (d !== null) return nowMs - d;
  const day = /^\d{4}-\d{2}-\d{2}$/.test(value.trim()) ? Date.parse(`${value.trim()}T00:00:00Z`) : Date.parse(value);
  if (Number.isNaN(day)) throw new UsageError(`${flag} must look like 24h, 7d, 90m, 2026-12-01 or an ISO time, got "${value}"`);
  return day;
}

function deploymentOf(value: string | undefined, deps: CliDeps): string | null {
  const v = value ?? deps.env[ENV.deployment];
  if (v === undefined || v === "") return null;
  const d = validLabel(v, LOCAL.maxLabelChars);
  if (!d) throw new UsageError(`--deployment must be 1 to ${LOCAL.maxLabelChars} characters with no control characters`);
  return d;
}

function urlsOf(values: string[] | undefined): string[] {
  try {
    return (values ?? []).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean).map(normalizeBase);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

async function status(args: string[], deps: CliDeps, local: LocalDeps): Promise<number> {
  const { values } = parseArgs({ args, strict: true, allowPositionals: false, options: { url: { type: "string", multiple: true }, json: { type: "boolean" }, interval: { type: "string" } } });
  const urls = urlsOf(values.url);
  let interval: number | null = null;
  if (values.interval !== undefined) {
    interval = Number(values.interval);
    if (!Number.isInteger(interval) || interval < 1 || interval > 3600) throw new UsageError("--interval must be a whole number of seconds from 1 to 3600");
  }
  const reports = await discover(local.http, urls);
  if (interval) await addRates(local.http, reports, interval, local.sleep);
  const sys = local.system;
  if (values.json) {
    deps.output.out(JSON.stringify({
      system: { platform: sys.platform(), arch: sys.arch(), cpu_model: sys.cpuModel(), cpu_threads: sys.cpuCount(), total_memory_bytes: sys.totalMemBytes() },
      servers: reports,
    }, null, 2));
  } else {
    deps.output.out(formatStatus(reports, sys, { urlsGiven: urls.length > 0 }));
  }
  return 0;
}

async function check(args: string[], deps: CliDeps, local: LocalDeps): Promise<number> {
  const { values } = parseArgs({ args, strict: true, allowPositionals: false, options: { url: { type: "string", multiple: true }, json: { type: "boolean" } } });
  const urls = urlsOf(values.url);
  const findings = await checkExposure(local.probe, local.http, local.system, portsToCheck(urls));
  deps.output.out(values.json ? JSON.stringify({ findings }, null, 2) : formatCheck(findings, { urlsGiven: urls.length > 0, interfaces: local.system.ipv4Addresses().length }));
  return findings.some((f) => f.verdict === "open to your network") ? 1 : 0;
}

function fields(args: string[], deps: CliDeps): number {
  const { values } = parseArgs({ args, strict: true, allowPositionals: false, options: { json: { type: "boolean" } } });
  if (values.json) {
    deps.output.out(JSON.stringify({
      capacity_endpoint: LOCAL.capacityPath, capacity_body: { samples: "[sample, ...]" }, capacity_sample_fields: CAPACITY_SAMPLE_FIELDS,
      heartbeat_endpoint: LOCAL.heartbeatPath, heartbeat_fields: HEARTBEAT_FIELDS,
    }, null, 2));
    return 0;
  }
  const w = Math.max(...[...CAPACITY_SAMPLE_FIELDS, ...HEARTBEAT_FIELDS].map((f) => f.length));
  deps.output.out([
    `POST {api}${LOCAL.capacityPath}  body {"samples": [...]}, at most ${LOCAL.maxSamplesPerRequest} samples per request. Each sample has exactly these fields:`,
    ...CAPACITY_SAMPLE_FIELDS.map((f) => `  ${f.padEnd(w)}  ${FIELD_NOTES[f]}`),
    "",
    `POST {api}${LOCAL.heartbeatPath}  body with exactly these fields:`,
    ...HEARTBEAT_FIELDS.map((f) => `  ${f.padEnd(w)}  ${FIELD_NOTES[f]}`),
    "",
    "Nothing else is sent: no prompt or response text, no request headers, no API keys, no IP addresses or URLs of",
    "your servers. Model names are sent as the server reports them; a model given as a file path is cut to its file",
    "name. See the exact payload with: aispendbook local sync --deployment ID --dry-run",
  ].join("\n"));
  return 0;
}

async function report(args: string[], deps: CliDeps, local: LocalDeps): Promise<number> {
  const { values } = parseArgs({ args, strict: true, allowPositionals: false, options: { since: { type: "string" }, by: { type: "string" }, target: { type: "string" }, json: { type: "boolean" } } });
  const by = values.by ?? "hour";
  if (by !== "hour" && by !== "minute") throw new UsageError("--by must be hour or minute");
  const now = local.nowMs();
  const sinceMs = Math.max(parseSince(values.since ?? LOCAL.reportSince, now), retentionStart(now));
  const store = local.store(loadConfig(deps.env, deps.home).stateDir);
  const target = values.target ? urlsOf([values.target])[0] : undefined;
  const r = buildLocalReport(await store.readRows(sinceMs), await store.readHeartbeats(sinceMs), { sinceMs, nowMs: now, by, target });
  deps.output.out(values.json ? JSON.stringify(r, null, 2) : formatLocalReport(r));
  return 0;
}

async function sync(args: string[], deps: CliDeps, local: LocalDeps): Promise<number> {
  const { values } = parseArgs({
    args, strict: true, allowPositionals: false,
    options: { deployment: { type: "string" }, target: { type: "string" }, since: { type: "string" }, "dry-run": { type: "boolean" }, key: { type: "string" }, api: { type: "string" }, json: { type: "boolean" } },
  });
  const deployment = deploymentOf(values.deployment, deps);
  if (!deployment) throw new UsageError(`--deployment is required: the deployment id from the Infrastructure page (or set ${ENV.deployment}).`);
  const app = new App(deps, { api: values.api, key: values.key });
  if (!/^https?:\/\//.test(app.config.apiBase)) throw new UsageError("--api must start with https:// or http://");
  const dryRun = values["dry-run"] === true;
  const cred = await app.credential();
  if (!dryRun && !cred) throw new UsageError(`Not signed in. Run: ${cmd("login")} (or pass --key afk_... / set ${ENV.ingestionKey}). Nothing is synced anonymously.`);
  const now = local.nowMs();
  let o: LocalSyncOutcome;
  try {
    o = await runLocalSync({
      deployment, target: values.target ? urlsOf([values.target])[0] : undefined, sinceMs: values.since ? parseSince(values.since, now) : undefined,
      dryRun, apiBase: app.config.apiBase, token: cred?.token ?? null, version: deps.version, nowMs: now,
      store: local.store(app.config.stateDir), poster: deps.poster, sleep: local.sleep,
    });
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  deps.output.out(values.json ? JSON.stringify(o, null, 2) : formatLocalSync(o));
  return o.error ? 1 : 0;
}

async function proxy(args: string[], deps: CliDeps, local: LocalDeps): Promise<number> {
  const { values } = parseArgs({
    args, strict: true, allowPositionals: false,
    options: {
      target: { type: "string" }, listen: { type: "string" }, class: { type: "string" }, tenant: { type: "string" }, priority: { type: "string" },
      deployment: { type: "string" }, "allow-lan": { type: "boolean" }, "sync-every": { type: "string" }, key: { type: "string" }, api: { type: "string" },
    },
  });
  const say = (t: string) => deps.output.err(t);
  let target: string;
  let listen: { host: string; port: number };
  try {
    target = normalizeBase(values.target ?? LOCAL.proxyTarget);
    listen = parseListen(values.listen ?? LOCAL.proxyListen);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
  if (!isLoopback(listen.host)) {
    if (!values["allow-lan"]) {
      throw new UsageError(`--listen ${listen.host} is not a loopback address. The proxy forwards to your model server without authentication, so it listens on this machine only unless you pass --allow-lan.`);
    }
    say(`WARNING: listening on ${listen.host}, not loopback. Any device that can reach ${listen.host}:${listen.port} can use your model server through this proxy, without authentication.`);
  }
  const defaults: RequestTags = {
    serviceClass: values.class === undefined ? null : validClass(values.class),
    tenant: values.tenant === undefined ? null : validLabel(values.tenant, LOCAL.maxLabelChars),
    priority: values.priority === undefined ? null : validPriority(values.priority),
  };
  if (values.class !== undefined && !defaults.serviceClass) throw new UsageError(`--class must be 1 to ${LOCAL.maxClassChars} characters, and not "${UNCLASSED}"`);
  if (values.tenant !== undefined && !defaults.tenant) throw new UsageError(`--tenant must be 1 to ${LOCAL.maxLabelChars} characters`);
  if (values.priority !== undefined && defaults.priority === null) throw new UsageError(`--priority must be a whole number from ${LOCAL.priorityMin} to ${LOCAL.priorityMax}`);
  const deployment = deploymentOf(values.deployment, deps);

  let syncEvery: number | null = null;
  const app = new App(deps, { api: values.api, key: values.key });
  if (values["sync-every"] !== undefined) {
    syncEvery = parseDuration(values["sync-every"]);
    if (syncEvery === null || syncEvery < LOCAL.minSyncEveryMs) throw new UsageError(`--sync-every must be a duration of at least ${LOCAL.minSyncEveryMs / 60_000}m, like 5m`);
    if (!deployment) throw new UsageError(`--sync-every needs --deployment (or ${ENV.deployment}).`);
    if (!(await app.credential())) throw new UsageError(`--sync-every needs a sign-in (${cmd("login")}) or an ingestion key (--key afk_... or ${ENV.ingestionKey}).`);
  } else if (values.key || values.api) {
    throw new UsageError("--key and --api work with --sync-every only");
  }

  const identified = await probeServer(local.http, target);
  const runtime = identified.runtime;
  const source = runtime === "ollama" ? "ollama_proxy" : "local_agent";
  const recorder = new MinuteRecorder({ target, deployment, source });
  const store = local.store(app.config.stateDir);
  await store.prune(local.nowMs());

  // Writes go one after another, in order.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = (what: string, fn: () => Promise<unknown>) => {
    queue = queue.then(fn).catch((e) => say(`aispendbook local proxy: could not ${what}: ${e instanceof Error ? e.message : String(e)}`));
    return queue;
  };
  const flush = (all = false) => enqueue("write the local measurements", () => store.appendRows(recorder.drain(local.nowMs(), all)));
  const heartbeat = () => {
    const at = new Date(local.nowMs()).toISOString(); // when the timer fired, even if the write waits
    return enqueue("write a heartbeat", async () => {
      const b = await upstreamBeat(local, target, runtime);
      const h: LocalHeartbeat = { at, target, deployment, upstream_up: b.up, runtime, models_loaded: b.models, agent_version: deps.version, source };
      await store.appendHeartbeat(h);
    });
  };
  // Sync runs beside the write queue, never in it, so a slow or unreachable API cannot hold up local writes.
  let syncing: Promise<void> | null = null;
  const syncNow = (): Promise<void> => {
    if (syncing || !deployment) return syncing ?? Promise.resolve();
    syncing = doSync().catch((e) => say(`aispendbook local proxy: sync failed: ${e instanceof Error ? e.message : String(e)}`)).finally(() => {
      syncing = null;
    });
    return syncing;
  };
  const doSync = async () => {
    if (!deployment) return;
    const cred = await app.credential();
    if (!cred) {
      say("aispendbook local proxy: sync skipped, no sign-in or ingestion key.");
      return;
    }
    const o = await runLocalSync({ deployment, target, dryRun: false, apiBase: app.config.apiBase, token: cred.token, version: deps.version, nowMs: local.nowMs(), store, poster: deps.poster, sleep: local.sleep });
    say(o.error ? `aispendbook local proxy: sync stopped: ${o.error}` : `aispendbook local proxy: synced ${o.samples} sample(s) to ${deployment}.`);
  };

  const px = new LocalProxy({
    listenHost: listen.host, listenPort: listen.port, target, defaults, observer: recorder, now: () => local.nowMs(),
    limits: { maxBodyBytes: LOCAL.parseMaxBodyBytes, tailBytes: LOCAL.parseTailBytes, maxLineBytes: LOCAL.parseMaxLineBytes }, log: say,
    allowAnyHost: values["allow-lan"] === true,
  });
  let addr: { host: string; port: number };
  try {
    addr = await px.start();
  } catch (e) {
    throw new UsageError(`Could not listen on ${listen.host}:${listen.port}: ${(e as Error).message}`);
  }
  const unguard = local.guard?.(say) ?? (() => undefined);
  const host = addr.host.includes(":") ? `[${addr.host}]` : addr.host;
  deps.output.out([
    `Proxy listening on http://${host}:${addr.port}, forwarding to ${target}${runtime ? ` (${runtime})` : identified.reachable ? "" : " (not answering yet; requests get a 502 until it does)"}.`,
    `Point your app at http://${host}:${addr.port}. If the proxy stops, point it back at ${target}.`,
    `Recording counts and timings only, per minute, in ${store.dir}. Prompts and responses are not stored or sent.`,
    deployment ? `Deployment: ${deployment}.${syncEvery ? ` Sending to ${app.config.apiBase} every ${values["sync-every"]}.` : ` Send with: ${cmd(`local sync --deployment ${deployment}`)}`}` : "See the numbers with: aispendbook local report",
    "Stop with Ctrl-C.",
  ].join("\n"));

  const stops = [
    local.every(LOCAL.flushIntervalMs, () => void flush()),
    local.every(LOCAL.heartbeatIntervalMs, () => void heartbeat()),
    local.every(LOCAL.pruneIntervalMs, () => void enqueue("prune old measurements", () => store.prune(local.nowMs()))),
    ...(syncEvery ? [local.every(syncEvery, () => void syncNow())] : []),
  ];
  void heartbeat();
  await local.waitForStop();
  for (const s of stops) s();
  await px.close();
  await flush(true);
  await queue;
  if (syncEvery) {
    await syncing;
    await syncNow();
  }
  unguard();
  deps.output.out("Proxy stopped. Point your app back at the server directly.");
  return 0;
}

/** --url for `local forward`: http(s), no user name or password, /metrics when no path is given. */
function metricsUrl(value: string | undefined, engine: EngineId): URL {
  let u: URL;
  try {
    u = new URL(value ?? defaultMetricsUrl(engine));
  } catch {
    throw new UsageError(`--url is not a URL: "${value}"`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new UsageError("--url must start with http:// or https://");
  if (u.username || u.password) throw new UsageError("--url must not contain a user name or password");
  if (u.pathname === "/" || u.pathname === "") u.pathname = "/metrics";
  u.hash = "";
  return u;
}

const CONNECTION_ID = /^[A-Za-z0-9_-]{1,200}$/;

async function forward(args: string[], deps: CliDeps, local: LocalDeps): Promise<number> {
  const { values } = parseArgs({
    args, strict: true, allowPositionals: false,
    options: {
      engine: { type: "string" }, url: { type: "string" }, connection: { type: "string" }, every: { type: "string" },
      "dry-run": { type: "boolean" }, key: { type: "string" }, api: { type: "string" }, "allow-lan": { type: "boolean" },
    },
  });
  const say = (t: string) => deps.output.err(t);
  const engine = values.engine;
  if (!engine || !isEngine(engine)) throw new UsageError(`--engine is required: ${Object.keys(ENGINES).join(", ")}`);
  const connection = values.connection ?? deps.env[ENV.connection];
  if (!connection || !CONNECTION_ID.test(connection)) {
    throw new UsageError(`--connection is required: the id of the ${engine} metrics connection with push delivery (letters, digits, _ and - only), or set ${ENV.connection}.`);
  }
  const u = metricsUrl(values.url, engine);
  const url = u.toString();
  if (!isLoopback(u.hostname)) {
    if (!values["allow-lan"]) throw new UsageError(`--url ${u.host} is not a loopback address. The forwarder reads metrics on this machine; pass --allow-lan to read them from another address.`);
    say(`WARNING: reading metrics from ${u.host}, not loopback. The request is a plain GET over your network.`);
  }
  let everyMs: number = LOCAL.forwardEveryMs;
  if (values.every !== undefined) {
    const d = parseDuration(values.every);
    if (d === null || d < LOCAL.forwardMinEveryMs || d > LOCAL.forwardMaxEveryMs) {
      throw new UsageError(`--every must be a duration from ${LOCAL.forwardMinEveryMs / 1000}s to ${LOCAL.forwardMaxEveryMs / 1000}s, like 60s (the server joins two snapshots into a minute only when they are at most 150 s apart)`);
    }
    everyMs = d;
  }
  const app = new App(deps, { api: values.api, key: values.key });
  if (!/^https?:\/\//.test(app.config.apiBase)) throw new UsageError("--api must start with https:// or http://");
  const endpoint = `${app.config.apiBase}${pushPath(connection)}`;
  const hint = runtimeInfo(ENGINES[engine].runtime).metricsHint;

  if (values["dry-run"]) {
    const r = await readSnapshot(local.http, url, local.nowMs);
    deps.output.out([
      r.problem ? `Read ${url}: ${r.problem}.${r.status === 404 && hint ? ` ${hint}` : ""}` : `Read ${url}: ${r.snapshot && "text" in r.snapshot && !hasEngineMetrics(r.snapshot.text, engine) ? `the text has no ${ENGINES[engine].prefix} metrics; check --engine and --url.` : "ok."}`,
      ...(r.snapshot ? ["Would send:", "", `POST ${endpoint}`, JSON.stringify({ snapshots: [r.snapshot] }, null, 2)] : []),
      "",
      "Nothing was sent (--dry-run).",
    ].join("\n"));
    return 0;
  }

  const cred = await app.credential();
  if (!cred) {
    throw new UsageError(`local forward needs a sign-in (${cmd("login")}) or an ingestion key (--key afk_... or ${ENV.ingestionKey}). Nothing is sent anonymously.`);
  }
  const key = cred.token;

  let stopFatal!: () => void;
  const fatal = new Promise<void>((r) => (stopFatal = r));
  const fwd = new Forwarder({ engine, url, connectionId: connection, apiBase: app.config.apiBase, token: key, poster: deps.poster, http: local.http, nowMs: local.nowMs, sleep: local.sleep, log: say, onFatal: () => stopFatal() });
  // The first read checks that this is the engine's /metrics before anything is sent.
  const first = await fwd.read();
  if (first.status === 404) throw new UsageError(`${url} answered 404: no metrics there.${hint ? ` ${hint}` : ""}`);
  if (first.snapshot && "text" in first.snapshot && !hasEngineMetrics(first.snapshot.text, engine)) {
    throw new UsageError(`${url} answered, but the text has no ${ENGINES[engine].prefix} metrics. Check --engine and --url.`);
  }
  deps.output.out([
    `Forwarding ${url} (${engine}) every ${everyMs / 1000}s to ${endpoint}.`,
    first.problem ? `The engine is not answering yet (${first.problem}); failed reads are sent so the minutes count as down.` : "",
    "Sending the metrics text and the time it was read only. Stop with Ctrl-C.",
  ].filter(Boolean).join("\n"));
  void fwd.flush();

  const stopTimer = local.every(everyMs, () => void fwd.tick());
  await Promise.race([local.waitForStop(), fatal]);
  stopTimer();
  await fwd.flush();
  deps.output.out(formatStats(fwd.stats, fwd.queue.length));
  if (fwd.fatal) {
    deps.output.err(`Stopped: ${fwd.fatal}`);
    return 1;
  }
  return 0;
}

/** Is the server answering, and which models does it report as loaded? One read-only GET. */
async function upstreamBeat(local: LocalDeps, target: string, runtime: string | null): Promise<{ up: boolean; models: string[] }> {
  const path = runtime === "ollama" ? "/api/ps" : "/v1/models";
  const r = await local.http.get(`${target}${path}`, { timeoutMs: LOCAL.upstreamProbeTimeoutMs, maxBytes: LOCAL.probeMaxBytes });
  if (!r) return { up: false, models: [] };
  let models: string[] = [];
  try {
    const body = JSON.parse(r.body) as { models?: { name?: unknown }[]; data?: { id?: unknown }[] };
    const list = runtime === "ollama" ? (body.models ?? []).map((m) => m.name) : (body.data ?? []).map((m) => m.id);
    models = list.map(safeModelName).filter((m): m is string => m !== null);
  } catch {
    models = [];
  }
  return { up: r.status < 500, models };
}

export async function runLocal(args: string[], deps: CliDeps, local: LocalDeps): Promise<number> {
  const [sub, ...rest] = args;
  if (args.includes("--help") || args.includes("-h") || sub === "help") {
    deps.output.out(LOCAL_HELP);
    return 0;
  }
  switch (sub) {
    case undefined:
      return status([], deps, local);
    case "status":
      return status(rest, deps, local);
    case "proxy":
      return proxy(rest, deps, local);
    case "report":
      return report(rest, deps, local);
    case "sync":
      return sync(rest, deps, local);
    case "check":
      return check(rest, deps, local);
    case "fields":
      return fields(rest, deps);
    case "forward":
      return forward(rest, deps, local);
    default:
      if (sub.startsWith("--")) return status(args, deps, local);
      throw new UsageError(`Unknown local command "${sub}". Run: aispendbook local --help`);
  }
}
