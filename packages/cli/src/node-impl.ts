/** Node.js implementations of the FileSystem, Clock, Sleeper, HttpClient and Output interfaces. */
import { promises as fsp } from "node:fs";
import { dirname, join } from "node:path";
import * as zlib from "node:zlib";

import type { Clock, FileInfo, FileSystem, HttpClient, Output, Sleeper } from "./types.js";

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
};
