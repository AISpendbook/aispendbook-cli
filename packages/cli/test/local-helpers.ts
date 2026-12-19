import { randomBytes } from "node:crypto";
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { MinuteRecorder, type RequestObserver, type RequestTags } from "../src/local/busy.js";
import { LocalProxy, type ProxyConfig } from "../src/local/proxy.js";

export const LIMITS = { maxBodyBytes: 1024 * 1024, tailBytes: 8192, maxLineBytes: 64 * 1024 };
export const NO_TAGS: RequestTags = { serviceClass: null, tenant: null, priority: null };

export interface Upstream {
  url: string;
  port: number;
  server: Server;
  close(): Promise<void>;
}

export async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void, host = "127.0.0.1"): Promise<Upstream> {
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, host, () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`, port, server,
    close: () => new Promise<void>((r) => {
      server.close(() => r());
      server.closeAllConnections();
    }),
  };
}

/** A port nothing listens on. */
export async function deadPort(): Promise<number> {
  const s = await startServer(() => undefined);
  await s.close();
  return s.port;
}

export async function startProxy(target: string, observer: RequestObserver = new MinuteRecorder({ target, deployment: null, source: "ollama_proxy" }), defaults: RequestTags = NO_TAGS, log: string[] = [], extra: Partial<ProxyConfig> = { trustTagHeaders: true }) {
  const px = new LocalProxy({ listenHost: "127.0.0.1", listenPort: 0, target, defaults, observer, now: () => Date.now(), limits: LIMITS, log: (l) => log.push(l), ...extra });
  const a = await px.start();
  return { proxy: px, url: `http://127.0.0.1:${a.port}`, observer, log };
}

export interface Sent {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export function send(url: string, o: { method?: string; path: string; headers?: Record<string, string>; body?: Buffer | string; onChunk?: (c: Buffer) => void }): Promise<Sent> {
  return new Promise((resolve, reject) => {
    const u = new URL(o.path, url);
    const req = request(u, { method: o.method ?? "POST", headers: o.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => {
        chunks.push(c);
        o.onChunk?.(c);
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("error", reject);
    if (o.body !== undefined) req.write(o.body);
    req.end();
  });
}

export function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

export { randomBytes };
