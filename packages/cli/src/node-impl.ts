/** Node.js implementations of the FileSystem, Clock, Sleeper, HttpClient and Output interfaces. */
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import * as zlib from "node:zlib";

import type { BrowserOpener, CallbackReceiver, CallbackResult } from "./auth.js";
import type { Clock, CommandRunner, FileInfo, FileSystem, HttpClient, Output, Sleeper, SqliteReader } from "./types.js";

export class NodeFileSystem implements FileSystem {
  async listFiles(root: string, accept: (name: string) => boolean): Promise<FileInfo[]> {
    const out: FileInfo[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        return; // missing or unreadable directory
      }
      for (const e of entries) {
        const p = join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.isFile() && accept(e.name)) {
          try {
            out.push({ path: p, mtimeMs: (await fsp.stat(p)).mtimeMs });
          } catch {
            // vanished between readdir and stat
          }
        }
      }
    };
    await walk(root);
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  readText(path: string): Promise<string> {
    return fsp.readFile(path, "utf8");
  }

  async readZstdText(path: string): Promise<string | null> {
    const decode = (zlib as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer }).zstdDecompressSync;
    if (typeof decode !== "function") return null; // Node.js before 22.15 / 23.8
    return decode(await fsp.readFile(path)).toString("utf8");
  }

  async isDirectory(path: string): Promise<boolean> {
    try {
      return (await fsp.stat(path)).isDirectory();
    } catch {
      return false;
    }
  }

  async writeText(path: string, text: string): Promise<void> {
    await fsp.mkdir(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    await fsp.writeFile(tmp, text, { mode: 0o600 });
    await fsp.rename(tmp, path);
  }

  async removeDir(path: string): Promise<void> {
    await fsp.rm(path, { recursive: true, force: true });
  }

  async removeFile(path: string): Promise<void> {
    await fsp.rm(path, { force: true });
  }
}

/** The browser redirect after sign-in, received on 127.0.0.1 on a free port (RFC 8252 section 7.3). */
export class LoopbackReceiver implements CallbackReceiver {
  async start(path: string): Promise<{ redirectUri: string; result: Promise<CallbackResult>; close(): void }> {
    let resolve!: (r: CallbackResult) => void;
    const result = new Promise<CallbackResult>((r) => (resolve = r));
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== path) {
        res.writeHead(404).end();
        return;
      }
      const q = (k: string) => url.searchParams.get(k);
      const ok = !q("error") && !!q("code");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(`<!doctype html><meta charset="utf-8"><title>AI Spendbook CLI</title><p>${ok ? "Signed in. You can close this tab and return to the terminal." : "Sign-in was not completed. You can close this tab."}</p>`);
      resolve({ code: q("code"), state: q("state"), iss: q("iss"), error: q("error") });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    return { redirectUri: `http://127.0.0.1:${port}${path}`, result, close: () => server.close() };
  }
}

/** Opens a URL in the default browser; false when no opener could be started. */
export class SystemBrowserOpener implements BrowserOpener {
  constructor(private readonly platform: string = process.platform) {}

  open(url: string): Promise<boolean> {
    const [cmd, args] = this.platform === "darwin" ? ["open", [url]]
      : this.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
      : ["xdg-open", [url]];
    return new Promise((resolve) => {
      try {
        const child = spawn(cmd, args as string[], { stdio: "ignore", detached: true });
        child.on("error", () => resolve(false));
        child.on("spawn", () => {
          child.unref();
          resolve(true);
        });
      } catch {
        resolve(false);
      }
    });
  }
}

interface SqliteModule {
  DatabaseSync: new (path: string, options: { readOnly: boolean }) => {
    prepare(sql: string): { all(...params: (string | number)[]): Record<string, unknown>[] };
    close(): void;
  };
}

/** node:sqlite (Node.js 22.13 and later), opened read-only. Older Node.js reports it unavailable. */
export class NodeSqliteReader implements SqliteReader {
  private mod: Promise<SqliteModule | null> | null = null;

  private load(): Promise<SqliteModule | null> {
    this.mod ??= (async () => {
      // node:sqlite prints an ExperimentalWarning on load; this tool only reads, so keep stderr clean.
      const emit = process.emitWarning;
      process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
        if (String(typeof w === "string" ? w : w.message).includes("SQLite")) return;
        (emit as (...a: unknown[]) => void).call(process, w, ...rest);
      }) as typeof process.emitWarning;
      try {
        return (await import("node:sqlite" as string)) as SqliteModule;
      } catch {
        return null;
      } finally {
        process.emitWarning = emit;
      }
    })();
    return this.mod;
  }

  async available(): Promise<boolean> {
    return (await this.load()) !== null;
  }

  async query(path: string, sql: string, params: (string | number)[] = []): Promise<Record<string, unknown>[]> {
    const mod = await this.load();
    if (!mod) throw new Error("node:sqlite is not available");
    const db = new mod.DatabaseSync(path, { readOnly: true });
    try {
      return db.prepare(sql).all(...params);
    } finally {
      db.close();
    }
  }
}

export const systemClock: Clock = { now: () => new Date() };

export const realSleeper: Sleeper = { sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

export const fetchHttp: HttpClient = async (url, init) => {
  const res = await fetch(url, init);
  return { status: res.status, headers: res.headers, text: () => res.text() };
};

export const processOutput: Output = {
  out: (t) => process.stdout.write(t.endsWith("\n") ? t : `${t}\n`),
  err: (t) => process.stderr.write(t.endsWith("\n") ? t : `${t}\n`),
  progress: process.stderr.isTTY ? (t) => process.stderr.write(`\r\u001b[2K${t}`) : undefined,
};

/** Runs a program directly (no shell), feeding `input` on stdin; null when it cannot be started. */
export const nodeRunner: CommandRunner = {
  run(cmd, args, o = {}) {
    return new Promise((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], shell: false });
      } catch {
        resolve(null);
        return;
      }
      let stdout = "";
      let stderr = "";
      let settled = false;
      const done = (v: { code: number; stdout: string; stderr: string } | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(v);
      };
      const timer = setTimeout(() => {
        child.kill();
        done({ code: -1, stdout, stderr: `${stderr}timed out` });
      }, o.timeoutMs ?? 10_000);
      child.stdout?.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
      child.stderr?.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
      child.on("error", () => done(null));
      child.on("close", (code) => done({ code: code ?? -1, stdout, stderr }));
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(o.input ?? "");
    });
  },
};
