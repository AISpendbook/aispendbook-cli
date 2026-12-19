/** Node.js implementations of the `aispendbook local` interfaces: HTTP GET, system facts, TCP probe. */
import { execFile } from "node:child_process";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect } from "node:net";
import { arch, cpus, networkInterfaces, platform, totalmem } from "node:os";

import type { PortProbe } from "./check.js";
import type { HttpGetResult, LocalHttp, SystemInfo } from "./detect.js";

export class NodeLocalHttp implements LocalHttp {
  get(url: string, o: { timeoutMs: number; maxBytes: number; headers?: Record<string, string> }): Promise<HttpGetResult | null> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (v: HttpGetResult | null) => {
        if (!settled) {
          settled = true;
          resolve(v);
        }
      };
      let req: ReturnType<typeof httpRequest>;
      try {
        const u = new URL(url);
        const send = u.protocol === "https:" ? httpsRequest : httpRequest;
        req = send(u, { method: "GET", headers: { accept: "application/json, text/plain, */*", ...o.headers }, timeout: o.timeoutMs }, (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (c: Buffer) => {
            size += c.length;
            if (size > o.maxBytes) {
              res.destroy();
              done({ status: res.statusCode ?? 0, contentType: String(res.headers["content-type"] ?? ""), body: Buffer.concat(chunks).toString("utf8"), truncated: true });
              return;
            }
            chunks.push(c);
          });
          res.on("end", () => done({ status: res.statusCode ?? 0, contentType: String(res.headers["content-type"] ?? ""), body: Buffer.concat(chunks).toString("utf8") }));
          res.on("error", () => done(null));
        });
      } catch {
        done(null);
        return;
      }
      req.on("timeout", () => req.destroy());
      req.on("error", () => done(null));
      req.end();
    });
  }
}

export class NodeSystemInfo implements SystemInfo {
  totalMemBytes(): number {
    return totalmem();
  }
  platform(): string {
    return platform();
  }
  arch(): string {
    return arch();
  }
  cpuModel(): string | null {
    return cpus()[0]?.model?.trim() || null;
  }
  cpuCount(): number {
    return cpus().length;
  }
  ipv4Addresses(): { iface: string; address: string }[] {
    const out: { iface: string; address: string }[] = [];
    for (const [iface, list] of Object.entries(networkInterfaces())) {
      for (const a of list ?? []) {
        // `family` is "IPv4" (a number 4 on Node.js 18.0 to 18.3).
        if (!a.internal && (a.family === "IPv4" || (a.family as unknown) === 4)) out.push({ iface, address: a.address });
      }
    }
    return out;
  }
  /** `sysctl -n iogpu.wired_limit_mb`: read-only, no root needed; macOS only. */
  gpuWiredLimitMb(): Promise<number | null> {
    if (platform() !== "darwin") return Promise.resolve(null);
    return new Promise((resolve) => {
      execFile("/usr/sbin/sysctl", ["-n", "iogpu.wired_limit_mb"], { timeout: 2_000 }, (err, stdout) => {
        const v = Number(String(stdout).trim());
        resolve(err || !Number.isFinite(v) || v < 0 ? null : v);
      });
    });
  }
}

export class NodePortProbe implements PortProbe {
  canConnect(host: string, port: number, o: { localAddress?: string; timeoutMs: number }): Promise<boolean> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v: boolean) => {
        if (done) return;
        done = true;
        socket.destroy();
        resolve(v);
      };
      const socket = connect({ host, port, localAddress: o.localAddress, timeout: o.timeoutMs });
      socket.once("connect", () => finish(true));
      socket.once("timeout", () => finish(false));
      socket.once("error", () => finish(false));
    });
  }
}

/** Resolves on the first Ctrl-C (SIGINT) or SIGTERM. */
export function waitForSignal(): Promise<void> {
  return new Promise((resolve) => {
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
}

/**
 * While the proxy runs, an unexpected error is reported and the proxy keeps serving rather than taking
 * the app's traffic down with it. Returns the function that removes the guard.
 */
export function guardProcess(log: (line: string) => void): () => void {
  // Only the error's name and code: a message can quote the data it failed on (JSON.parse does).
  const onError = (e: unknown) => {
    const code = (e as { code?: unknown })?.code;
    log(`aispendbook local proxy: unexpected error (${e instanceof Error ? e.name : "error"}${typeof code === "string" ? ` ${code}` : ""}), still serving.`);
  };
  process.on("uncaughtException", onError);
  process.on("unhandledRejection", onError);
  return () => {
    process.off("uncaughtException", onError);
    process.off("unhandledRejection", onError);
  };
}
