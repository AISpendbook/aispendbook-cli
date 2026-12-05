import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import type { CliDeps } from "../src/cli.js";
import { NodeFileSystem } from "../src/node-impl.js";
import { CatalogPriceBook, loadPriceFile } from "../src/pricing.js";
import type { ComparisonPoster, IngestEvent, PostResult, Uploader, UploadOptions, UploadResult } from "../src/sync.js";
import type { Clock, FileSystem } from "../src/types.js";

export const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));
export const NOW = new Date("2026-11-25T12:00:00Z");
export const fixedClock: Clock = { now: () => new Date(NOW) };
export const prices = new CatalogPriceBook(loadPriceFile());

/** Environment pointing every source at the fixture logs. */
export function fixtureEnv(stateDir: string): Record<string, string> {
  return {
    CLAUDE_CONFIG_DIR: `${FIXTURES}claude`,
    CODEX_HOME: `${FIXTURES}codex`,
    GEMINI_CLI_HOME: `${FIXTURES}gemini`,
    AISPENDBOOK_HOME: stateDir,
  };
}

/** Node file system for reads; writes go to memory so tests never touch the disk. */
export class MemoryWriteFs extends NodeFileSystem implements FileSystem {
  readonly written = new Map<string, string>();
  override async readText(path: string): Promise<string> {
    const w = this.written.get(path);
    return w ?? super.readText(path);
  }
  override async writeText(path: string, text: string): Promise<void> {
    this.written.set(path, text);
  }
  override async isDirectory(path: string): Promise<boolean> {
    return [...this.written.keys()].some((k) => k.startsWith(`${path}/`)) || super.isDirectory(path);
  }
  readonly removed: string[] = [];
  override async removeDir(path: string): Promise<void> {
    this.removed.push(path);
    for (const k of [...this.written.keys()]) if (k.startsWith(`${path}/`)) this.written.delete(k);
  }
}

export class RecordingUploader implements Uploader {
  readonly calls: { events: IngestEvent[]; options: UploadOptions }[] = [];
  async upload(events: IngestEvent[], options: UploadOptions): Promise<UploadResult> {
    this.calls.push({ events, options });
    return { batchesSent: 1, accepted: events.length, duplicates: 0, crossSourceDuplicates: 0, rejected: 0, rejectedReasons: [], retries: 0, error: null };
  }
}

export const SKILL_DIR = fileURLToPath(new URL("../../savings-skill/skill/", import.meta.url));

export class RecordingPoster implements ComparisonPoster {
  readonly calls: { body: unknown; options: { apiBase: string; path: string; key: string } }[] = [];
  constructor(private readonly result: PostResult = { status: 200, error: null, body: { id: "sc_1" } }) {}
  async post(body: unknown, options: { apiBase: string; path: string; key: string }): Promise<PostResult> {
    this.calls.push({ body, options });
    return this.result;
  }
}

export function makeDeps(overrides: Partial<CliDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const fs = new MemoryWriteFs();
  const deps: CliDeps = {
    env: fixtureEnv("/nonexistent-state-dir"),
    home: "/nonexistent-home",
    fs,
    clock: fixedClock,
    uploader: new RecordingUploader(),
    poster: new RecordingPoster(),
    skillSourceDir: SKILL_DIR,
    prices,
    output: { out: (t) => out.push(t), err: (t) => err.push(t) },
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    version: "9.9.9",
    ...overrides,
  };
  return { deps, out, err, fs };
}
