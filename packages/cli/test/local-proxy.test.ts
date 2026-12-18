import { Agent } from "node:http";
import { afterEach, describe, expect, it } from "vitest";

import { MinuteRecorder, type ClassMinute, type RequestObserver } from "../src/local/busy.js";
import { forwardHeaders, isInference, isLoopback, loopbackHostHeader, parseListen, tagsFrom } from "../src/local/proxy.js";
import { request } from "node:http";
import { deadPort, NO_TAGS, randomBytes, readBody, send, startProxy, startServer, type Upstream } from "./local-helpers.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function upstream(handler: Parameters<typeof startServer>[0]): Promise<Upstream> {
  const u = await startServer(handler);
  cleanups.push(() => u.close());
  return u;
}

async function proxyTo(target: string, observer?: RequestObserver, defaults = NO_TAGS) {
  const p = await startProxy(target, observer, defaults);
  cleanups.push(() => p.proxy.close());
  return p;
}

function classRows(r: MinuteRecorder): ClassMinute[] {
  return r.drain(Date.now() + 120_000, true).filter((x): x is ClassMinute => x.kind === "class");
}

describe("pass-through", () => {
  it("forwards request and response bytes unchanged, with status and headers", async () => {
    const reqBody = randomBytes(256 * 1024);
    const resBody = randomBytes(300 * 1024);
    let seen: Buffer | null = null;
    let seenPath = "";
    const up = await upstream(async (req, res) => {
      seen = await readBody(req);
      seenPath = req.url ?? "";
      res.writeHead(201, { "content-type": "application/octet-stream", "x-upstream": "yes" });
      res.end(resBody);
    });
    const { url } = await proxyTo(up.url);
    const r = await send(url, { path: "/api/generate?x=1", body: reqBody, headers: { "content-type": "application/octet-stream" } });
    expect(r.status).toBe(201);
    expect(r.headers["x-upstream"]).toBe("yes");
    expect(Buffer.compare(r.body, resBody)).toBe(0);
    expect(Buffer.compare(seen!, reqBody)).toBe(0);
    expect(seenPath).toBe("/api/generate?x=1");
  });

  it("streams: the first chunk reaches the client before the server has finished", async () => {
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let upstreamEnded = false;
    const up = await upstream(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.write(`${JSON.stringify({ model: "gemma3", response: "first", done: false })}\n`);
      await released;
      res.end(`${JSON.stringify({ model: "gemma3", response: "", done: true, prompt_eval_count: 7, eval_count: 3, load_duration: 5e8, eval_duration: 3e7 })}\n`);
      upstreamEnded = true;
    });
    const rec = new MinuteRecorder({ target: up.url, deployment: null, source: "ollama_proxy" });
    const { url } = await proxyTo(up.url, rec);
    let firstWhileOpen: boolean | null = null;
    const r = await send(url, {
      path: "/api/generate", body: JSON.stringify({ model: "gemma3", prompt: "hi" }),
      onChunk: () => {
        if (firstWhileOpen === null) {
          firstWhileOpen = !upstreamEnded;
          release();
        }
      },
    });
    expect(firstWhileOpen).toBe(true);
    expect(r.body.toString()).toContain('"first"');
    const c = classRows(rec)[0]!;
    expect(c).toMatchObject({ requests: 1, input_tokens: 7, output_tokens: 3, model_load_ms: 500, models: ["gemma3"] });
    expect(c.ttft_p50_ms).not.toBeNull();
  });

  it("server down: the client gets a 502 with a JSON error and the proxy keeps serving", async () => {
    const port = await deadPort();
    const rec = new MinuteRecorder({ target: `http://127.0.0.1:${port}`, deployment: null, source: "local_agent" });
    const { url } = await proxyTo(`http://127.0.0.1:${port}`, rec);
    for (let i = 0; i < 2; i++) {
      const r = await send(url, { path: "/v1/chat/completions", body: "{}" });
      expect(r.status).toBe(502);
      expect(JSON.parse(r.body.toString()).error.message).toMatch(/could not reach/);
    }
    expect(classRows(rec)[0]).toMatchObject({ requests: 2, failed_requests: 2, no_response: 2 });
  });

  it("server down with a large upload on a keep-alive connection: every request gets a quick 502", async () => {
    const port = await deadPort();
    const { url } = await proxyTo(`http://127.0.0.1:${port}`);
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      for (let i = 0; i < 3; i++) {
        const t = Date.now();
        const r = await new Promise<number>((resolve, reject) => {
          const req = request(new URL("/api/chat", url), { method: "POST", agent }, (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          });
          req.on("error", reject);
          req.end(randomBytes(400 * 1024));
        });
        expect(r).toBe(502);
        expect(Date.now() - t).toBeLessThan(2000);
      }
    } finally {
      agent.destroy();
    }
  });

  it("error responses are not read for counts", async () => {
    const up = await upstream(async (req, res) => {
      await readBody(req);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad", usage: { prompt_tokens: 5, completion_tokens: 5 }, model: "gemma3" }));
    });
    const rec = new MinuteRecorder({ target: up.url, deployment: null, source: "local_agent" });
    const { url } = await proxyTo(up.url, rec);
    await send(url, { path: "/v1/chat/completions", body: "{}" });
    expect(classRows(rec)[0]).toMatchObject({ requests: 1, input_tokens: 0, client_errors: 1, without_counts: 0, models: [] });
  });

  it("a class tag equal to the server's name for no class is ignored", () => {
    expect(tagsFrom({ "x-spendbook-class": "Unclassed" }, NO_TAGS).serviceClass).toBeNull();
  });

  it("removes X-Spendbook-* headers before forwarding, keeps the rest, and records the tags", async () => {
    let headers: Record<string, unknown> = {};
    const up = await upstream(async (req, res) => {
      headers = req.headers;
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ usage: { prompt_tokens: 1, completion_tokens: 2 } }));
    });
    const rec = new MinuteRecorder({ target: up.url, deployment: null, source: "local_agent" });
    const { url } = await proxyTo(up.url, rec, { serviceClass: "default-class", tenant: null, priority: null });
    await send(url, {
      path: "/v1/chat/completions", body: "{}",
      headers: { "X-Spendbook-Class": "free", "X-Spendbook-Tenant": "acme", "X-Spendbook-Priority": "3", "X-Spendbook-Other": "x", authorization: "Bearer local-test", "content-type": "application/json" },
    });
    expect(Object.keys(headers).filter((k) => k.startsWith("x-spendbook"))).toEqual([]);
    expect(headers.authorization).toBe("Bearer local-test");
    expect(headers.host).toBe(new URL(up.url).host);
    const c = classRows(rec)[0]!;
    expect(c).toMatchObject({ service_class: "free", priorities: [3], input_tokens: 1, output_tokens: 2 });
    expect(Object.keys(c.tenants)).toEqual(["acme"]);
  });

  it("falls back to the proxy's tags when there are no headers", async () => {
    const up = await upstream(async (req, res) => {
      await readBody(req);
      res.end("{}");
    });
    const rec = new MinuteRecorder({ target: up.url, deployment: null, source: "local_agent" });
    const { url } = await proxyTo(up.url, rec, { serviceClass: "internal", tenant: "team-a", priority: -1 });
    await send(url, { path: "/api/chat", body: "{}" });
    expect(classRows(rec)[0]).toMatchObject({ service_class: "internal", priorities: [-1], tenants: { "team-a": expect.any(Object) } });
  });

  it("a response that cannot be parsed still passes through unchanged", async () => {
    const bad = '{"usage": {"prompt_tokens": oops';
    const up = await upstream(async (req, res) => {
      await readBody(req);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(bad);
    });
    const { url } = await proxyTo(up.url);
    const r = await send(url, { path: "/v1/completions", body: "{}" });
    expect(r.body.toString()).toBe(bad);
  });

  it("a failing observer never breaks the response (fails open)", async () => {
    const up = await upstream(async (req, res) => {
      await readBody(req);
      res.end("ok");
    });
    const broken: RequestObserver = {
      start: () => {
        throw new Error("boom");
      },
      end: () => {
        throw new Error("boom");
      },
    };
    const p = await proxyTo(up.url, broken);
    const r = await send(p.url, { path: "/api/chat", body: "{}" });
    expect(r.status).toBe(200);
    expect(r.body.toString()).toBe("ok");
    expect(p.log.join("\n")).toMatch(/traffic is unaffected/);
    expect(p.log.join("\n")).not.toMatch(/boom/);
  });

  it("other requests pass through without being recorded", async () => {
    const up = await upstream((_req, res) => res.end('{"models":[]}'));
    const rec = new MinuteRecorder({ target: up.url, deployment: null, source: "ollama_proxy" });
    const { url } = await proxyTo(up.url, rec);
    const r = await send(url, { method: "GET", path: "/api/tags" });
    expect(r.body.toString()).toBe('{"models":[]}');
    expect(rec.drain(Date.now() + 120_000, true)).toEqual([]);
  });

  it("a 5xx is a failed request; a 4xx is not", async () => {
    const up = await upstream(async (req, res) => {
      await readBody(req);
      res.writeHead(req.url === "/api/chat" ? 500 : 404);
      res.end();
    });
    const rec = new MinuteRecorder({ target: up.url, deployment: null, source: "ollama_proxy" });
    const { url } = await proxyTo(up.url, rec);
    await send(url, { path: "/api/chat", body: "{}" });
    await send(url, { path: "/api/generate", body: "{}" });
    expect(classRows(rec)[0]).toMatchObject({ requests: 2, failed_requests: 1, client_errors: 1 });
  });
});

describe("DNS rebinding", () => {
  it("refuses a request whose Host is not loopback, without reaching the server", async () => {
    let reached = false;
    const up = await upstream((_req, res) => {
      reached = true;
      res.end("{}");
    });
    const { url } = await proxyTo(up.url);
    const r = await send(url, { path: "/api/chat", body: "{}", headers: { host: "attacker.example:11435" } });
    expect(r.status).toBe(403);
    expect(reached).toBe(false);
    const ok = await send(url, { path: "/api/chat", body: "{}", headers: { host: "localhost:11435" } });
    expect(ok.status).toBe(200);
  });

  it("loopbackHostHeader", () => {
    expect(loopbackHostHeader("127.0.0.1:11435")).toBe(true);
    expect(loopbackHostHeader("localhost")).toBe(true);
    expect(loopbackHostHeader("[::1]:8")).toBe(true);
    expect(loopbackHostHeader("127.0.0.1.attacker.example")).toBe(false);
    expect(loopbackHostHeader("evil.example:11435")).toBe(false);
    expect(loopbackHostHeader(undefined)).toBe(false);
  });
});

describe("helpers", () => {
  it("isInference: POST to inference paths only", () => {
    expect(isInference("POST", "/api/chat")).toBe(true);
    expect(isInference("POST", "/v1/chat/completions/")).toBe(true);
    expect(isInference("GET", "/api/chat")).toBe(false);
    expect(isInference("POST", "/api/pull")).toBe(false);
  });

  it("tagsFrom ignores invalid values", () => {
    expect(tagsFrom({ "x-spendbook-priority": "9999", "x-spendbook-class": "x".repeat(65) }, { serviceClass: "d", tenant: null, priority: 2 }))
      .toEqual({ serviceClass: "d", tenant: null, priority: 2 });
  });

  it("forwardHeaders drops hop-by-hop headers and those named in Connection", () => {
    const h = forwardHeaders({ connection: "keep-alive, x-secret-hop", "x-secret-hop": "1", "keep-alive": "5", "transfer-encoding": "chunked", accept: "a", "x-spendbook-tenant": "t" }, new URL("http://127.0.0.1:11434"));
    expect(h).toEqual({ accept: "a", host: "127.0.0.1:11434" });
  });

  it("parseListen and isLoopback", () => {
    expect(parseListen("127.0.0.1:11435")).toEqual({ host: "127.0.0.1", port: 11435 });
    expect(parseListen("[::1]:8")).toEqual({ host: "::1", port: 8 });
    expect(() => parseListen("11435")).toThrow();
    expect(isLoopback("127.0.0.1")).toBe(true);
    expect(isLoopback("localhost")).toBe(true);
    expect(isLoopback("::1")).toBe(true);
    expect(isLoopback("0.0.0.0")).toBe(false);
    expect(isLoopback("192.168.1.5")).toBe(false);
  });
});
