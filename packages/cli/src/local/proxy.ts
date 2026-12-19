/**
 * `aispendbook local proxy`: a pass-through HTTP proxy in front of Ollama or any OpenAI-compatible
 * server, on this machine.
 *
 * - Bytes pass through unchanged in both directions, streamed chunk by chunk with backpressure: the
 *   response is never buffered before it is forwarded. Request bodies are piped to the server and never
 *   read by the proxy.
 * - Only token counts and timings are read from responses (./usage.ts), in memory, after each chunk
 *   has been forwarded. Prompt and response text is never stored, logged or sent anywhere.
 * - Metering never breaks a response: a parsing or recording error never touches the proxied response.
 *   If the server is unreachable the client gets a 502 with a JSON error and the proxy keeps serving.
 *   The proxy itself is not fail-open: if its process stops, clients get "connection refused" until it
 *   is back. Run it as a service that restarts it (`local proxy install-service`), and give clients the
 *   server's own address as a fallback (for example LiteLLM fallbacks).
 * - Per-request tags: by default the proxy's --class, --tenant and --priority apply to every request on
 *   its port, so a client cannot claim another team's tenant or class. With --trust-tag-headers the
 *   X-Spendbook-Class, X-Spendbook-Tenant and X-Spendbook-Priority headers set them per request (for a
 *   gateway you trust in front of the proxy). Every X-Spendbook-* header is removed before the request is
 *   forwarded, trusted or not.
 * - With --allow-lan every request must carry the proxy's LAN token, as `Proxy-Authorization: Bearer
 *   <token>` or `Authorization: Bearer <token>` (that header is then removed before forwarding), checked
 *   in constant time; and the Host header must name loopback, one of this machine's addresses, or a name
 *   given with --allow-host.
 * - Only inference requests (INFERENCE_PATHS, POST) are counted; model lists and other calls pass
 *   through without being recorded.
 * - DNS rebinding: a request whose Host header is not a loopback name or address (localhost,
 *   127.x.x.x, [::1]), or with --allow-lan one of the allowed hosts, is refused with 403, so a web page
 *   cannot reach the model server through the proxy by pointing its own domain at this machine. The
 *   Origin header is forwarded unchanged, so the server's own origin checks (Ollama's OLLAMA_ORIGINS)
 *   still apply.
 */
import { timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";

import { LOCAL } from "../config.js";
import type { RequestObserver, RequestOutcome, RequestTags } from "./busy.js";
import { OTHER_TENANT, UNCLASSED } from "./contract.js";
import { ResponseMeter, type MeterLimits, type ResponseCounts } from "./usage.js";

/** Inference endpoints of Ollama, the OpenAI-compatible API and llama-server's native API. */
export const INFERENCE_PATHS: ReadonlySet<string> = new Set([
  "/api/generate", "/api/chat", "/api/embed", "/api/embeddings",
  "/v1/chat/completions", "/v1/completions", "/v1/embeddings", "/v1/responses", "/v1/messages",
  "/chat/completions", "/completions", "/embeddings", "/completion", "/embedding",
]);

export const TAG_HEADERS = { serviceClass: "x-spendbook-class", tenant: "x-spendbook-tenant", priority: "x-spendbook-priority" } as const;
const TAG_PREFIX = "x-spendbook-";

/** RFC 9110 section 7.6.1 connection-specific headers, plus Expect (the proxy answers 100-continue itself). */
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "expect"]);

const CONTROL = /[\u0000-\u001f\u007f]/;

function header(h: IncomingHttpHeaders, name: string): string | null {
  const v = h[name];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" ? s.trim() : null;
}

/** A service class tag: a label that is not the server's own name for "no class" (UNCLASSED in capacity_samples.py). */
export function validClass(v: string | null | undefined): string | null {
  const s = validLabel(v, LOCAL.maxClassChars);
  return s && s.toLowerCase() !== UNCLASSED ? s : null;
}

/** A tenant tag: a label, and not OTHER_TENANT, the name tenants beyond the per-sample limit are folded into. */
export function validTenant(v: string | null | undefined): string | null {
  const s = validLabel(v, LOCAL.maxLabelChars);
  return s && s.toLowerCase() !== OTHER_TENANT ? s : null;
}

export function validLabel(v: string | null | undefined, max: number): string | null {
  if (v === null || v === undefined) return null;
  const s = v.trim();
  return s && s.length <= max && !CONTROL.test(s) ? s : null;
}

export function validPriority(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(String(v).trim());
  return Number.isInteger(n) && n >= LOCAL.priorityMin && n <= LOCAL.priorityMax ? n : null;
}

/** The proxy's defaults; with `trustHeaders`, tags from the request headers first (an invalid value is ignored). */
export function tagsFrom(h: IncomingHttpHeaders, defaults: RequestTags, trustHeaders = false): RequestTags {
  if (!trustHeaders) return { ...defaults };
  return {
    serviceClass: validClass(header(h, TAG_HEADERS.serviceClass)) ?? defaults.serviceClass,
    tenant: validTenant(header(h, TAG_HEADERS.tenant)) ?? defaults.tenant,
    priority: validPriority(header(h, TAG_HEADERS.priority)) ?? defaults.priority,
  };
}

function filtered(h: IncomingHttpHeaders): OutgoingHttpHeaders {
  const listed = new Set((header(h, "connection") ?? "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean));
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(h)) {
    const key = k.toLowerCase();
    if (v === undefined || HOP_BY_HOP.has(key) || listed.has(key)) continue;
    out[k] = v;
  }
  return out;
}

/** Request headers as forwarded: hop-by-hop and every X-Spendbook-* header removed, Host set to the server, and
 * Authorization removed when it carried the proxy's LAN token. */
export function forwardHeaders(h: IncomingHttpHeaders, target: URL, dropAuthorization = false): OutgoingHttpHeaders {
  const out = filtered(h);
  for (const k of Object.keys(out)) {
    if (k.toLowerCase().startsWith(TAG_PREFIX) || (dropAuthorization && k.toLowerCase() === "authorization")) delete out[k];
  }
  out.host = target.host;
  return out;
}

/** Which header carried the LAN token, or null when neither did. Constant time per comparison. */
export function lanTokenIn(h: IncomingHttpHeaders, token: string): "proxy-authorization" | "authorization" | null {
  const want = Buffer.from(`bearer ${token}`, "utf8");
  for (const name of ["proxy-authorization", "authorization"] as const) {
    const v = header(h, name);
    if (v === null) continue;
    const got = Buffer.from(v.replace(/^bearer\s+/i, "bearer "), "utf8");
    if (got.length === want.length && timingSafeEqual(got, want)) return name;
  }
  return null;
}

export function isInference(method: string | undefined, url: string | undefined): boolean {
  if (method !== "POST" || !url) return false;
  let path: string;
  try {
    path = new URL(url, "http://proxy.invalid").pathname;
  } catch {
    return false;
  }
  return INFERENCE_PATHS.has(path.length > 1 ? path.replace(/\/+$/, "") : path);
}

export interface ProxyConfig {
  listenHost: string;
  listenPort: number;
  /** The server's base URL, e.g. http://127.0.0.1:11434 */
  target: string;
  defaults: RequestTags;
  observer: RequestObserver;
  now: () => number;
  limits: MeterLimits;
  /** One line for the operator (stderr). Never given request or response content. */
  log: (line: string) => void;
  /** --allow-lan: Host names accepted besides loopback (this machine's addresses and --allow-host), lowercase. */
  allowedHosts?: ReadonlySet<string>;
  /** --allow-lan: the token every request must carry; null or absent on loopback only. */
  lanToken?: string | null;
  /** --trust-tag-headers: read X-Spendbook-* tags from requests; otherwise the defaults apply. */
  trustTagHeaders?: boolean;
}

export class LocalProxy {
  private server: Server | null = null;
  private seq = 0;
  private readonly target: URL;
  private readonly basePath: string;
  private warned = false;

  constructor(private readonly cfg: ProxyConfig) {
    this.target = new URL(cfg.target);
    this.basePath = this.target.pathname.replace(/\/+$/, "");
  }

  async start(): Promise<{ host: string; port: number }> {
    const server = createServer((req, res) => this.handle(req, res));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.cfg.listenPort, this.cfg.listenHost, () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", (e) => this.cfg.log(`aispendbook local proxy: ${e.message}`));
    const a = server.address() as AddressInfo;
    return { host: a.address, port: a.port };
  }

  async close(): Promise<void> {
    const s = this.server;
    if (!s) return;
    this.server = null;
    await new Promise<void>((resolve) => {
      s.close(() => resolve());
      (s as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
    });
  }

  /** Runs `fn`, and on error notes it once and carries on: metering never breaks a response. */
  private safe<T>(fn: () => T): T | null {
    try {
      return fn();
    } catch (e) {
      if (!this.warned) {
        this.warned = true;
        this.cfg.log(`aispendbook local proxy: a measurement step failed and was skipped (${e instanceof Error ? e.name : "error"}); traffic is unaffected.`);
      }
      return null;
    }
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const { now, observer, limits } = this.cfg;
    if (!loopbackHostHeader(req.headers.host) && !allowedHostHeader(req.headers.host, this.cfg.allowedHosts)) {
      this.refuse(res, req, 403, "refused, the Host header is not an address of this machine.");
      return;
    }
    let tokenHeader: string | null = null;
    if (this.cfg.lanToken) {
      tokenHeader = lanTokenIn(req.headers, this.cfg.lanToken);
      if (!tokenHeader) {
        this.refuse(res, req, 401, "refused, this proxy needs its LAN token (Proxy-Authorization: Bearer <token>).");
        return;
      }
    }
    const id = ++this.seq;
    const t0 = now();
    const counted = this.safe(() => isInference(req.method, req.url)) === true;
    if (counted) this.safe(() => observer.start(id, tagsFrom(req.headers, this.cfg.defaults, this.cfg.trustTagHeaders === true), t0));

    let done = false;
    let meter: ResponseMeter | null = null;
    let firstByteAt: number | null = null;
    let status: number | null = null;
    const finish = (outcome: RequestOutcome) => {
      if (done) return;
      done = true;
      if (!counted) return;
      this.safe(() => {
        const counts: ResponseCounts | null = meter ? this.safe(() => meter!.finish()) : null;
        const ttftMs = meter?.streaming && firstByteAt !== null ? firstByteAt - t0 : null;
        observer.end(id, { outcome, status, counts, ttftMs }, now());
      });
    };

    const send = this.target.protocol === "https:" ? httpsRequest : httpRequest;
    let upstream: ReturnType<typeof httpRequest>;
    try {
      upstream = send({
        protocol: this.target.protocol, hostname: this.target.hostname.replace(/^\[|\]$/g, ""), port: this.target.port || undefined,
        method: req.method, path: `${this.basePath}${req.url ?? "/"}`, headers: forwardHeaders(req.headers, this.target, tokenHeader === "authorization"),
      });
    } catch (e) {
      req.resume();
      this.badGateway(res, e);
      finish("no_response");
      return;
    }

    upstream.on("response", (up) => {
      status = up.statusCode ?? 502;
      // Error responses carry no usage, and may echo the request: they are not read.
      if (counted && status < 400) meter = this.safe(() => new ResponseMeter(header(up.headers, "content-type") ?? undefined, header(up.headers, "content-encoding") ?? undefined, limits));
      res.writeHead(status, up.statusMessage, filtered(up.headers));
      res.flushHeaders();
      up.on("data", (chunk: Buffer) => {
        if (firstByteAt === null) firstByteAt = now();
        if (!res.write(chunk)) {
          up.pause();
          res.once("drain", () => up.resume());
        }
        if (meter) this.safe(() => meter!.push(chunk));
      });
      up.on("end", () => {
        res.end();
        finish(status !== null && status >= 500 ? "server_error" : "ok");
      });
      up.on("error", () => undefined); // reported through "close" below
      up.on("close", () => {
        if (!up.complete) {
          res.destroy();
          finish("cut_off");
        }
      });
    });

    upstream.on("error", (e) => {
      if (status === null) {
        // Read and drop the rest of the upload, so a keep-alive connection stays usable for the next request.
        req.unpipe(upstream);
        req.resume();
        this.badGateway(res, e);
        finish("no_response");
      } else {
        res.destroy();
        finish("cut_off");
      }
    });

    res.on("close", () => {
      if (!res.writableFinished) {
        upstream.destroy();
        finish("client_closed");
      }
    });
    req.on("error", () => upstream.destroy());
    req.pipe(upstream);
  }

  private refuse(res: ServerResponse, req: IncomingMessage, status: number, why: string): void {
    const body = JSON.stringify({ error: { message: `aispendbook local proxy: ${why}` } });
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
    req.resume();
  }

  private badGateway(res: ServerResponse, e: unknown): void {
    try {
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      const code = (e as { code?: string })?.code ?? (e instanceof Error ? e.message : "error");
      const body = JSON.stringify({ error: { message: `aispendbook local proxy: could not reach ${this.target.origin} (${code}). Call the server directly while it is down.` } });
      res.writeHead(502, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      res.end(body);
    } catch {
      res.destroy();
    }
  }
}

/** Splits "host:port" or "[v6]:port". */
export function parseListen(value: string): { host: string; port: number } {
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(value) ?? /^([^:]+):(\d+)$/.exec(value);
  if (!m) throw new Error(`--listen must look like 127.0.0.1:11435, got "${value}"`);
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`--listen port must be 0 to 65535, got "${m[2]}"`);
  return { host: m[1]!, port };
}

/** True for a Host header naming a loopback host ("localhost:11435", "127.0.0.1", "[::1]:8"). */
export function loopbackHostHeader(host: string | undefined): boolean {
  if (!host) return false;
  const m = /^\[([^\]]+)\](?::\d+)?$/.exec(host) ?? /^([^:]+)(?::\d+)?$/.exec(host);
  return !!m && isLoopback(m[1]!);
}

/** True for a Host header naming one of `allowed` (lowercase names or addresses), with or without a port. */
export function allowedHostHeader(host: string | undefined, allowed: ReadonlySet<string> | undefined): boolean {
  if (!host || !allowed?.size) return false;
  const m = /^\[([^\]]+)\](?::\d+)?$/.exec(host) ?? /^([^:]+)(?::\d+)?$/.exec(host);
  return !!m && allowed.has(m[1]!.toLowerCase());
}

export function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) || h === "::ffff:127.0.0.1";
}
