import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import type { AuthorizationServer, BrowserOpener, CallbackReceiver, CallbackResult, ServerInfo, TokenSet } from "../src/auth.js";
import type { CliDeps } from "../src/cli.js";
import { NodeFileSystem, NodeSqliteReader } from "../src/node-impl.js";
import type { CoverageBody, Identity, WorkspaceApi } from "../src/workspace.js";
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
  override async removeFile(path: string): Promise<void> {
    this.removed.push(path);
    this.written.delete(path);
  }
}

/** Fake authorization server: records calls, issues numbered tokens. */
export class FakeAuthServer implements AuthorizationServer {
  readonly calls: { op: string; form?: Record<string, string> }[] = [];
  private n = 0;
  readonly info: ServerInfo = {
    issuer: "https://auth.example.test", resource: "https://auth.example.test/api/v1/mcp",
    authorizationEndpoint: "https://auth.example.test/api/v1/oauth/authorize", tokenEndpoint: "https://auth.example.test/api/v1/oauth/token",
    registrationEndpoint: "https://auth.example.test/api/v1/oauth/register", revocationEndpoint: "https://auth.example.test/api/v1/oauth/revoke",
  };
  async discover(): Promise<ServerInfo> {
    this.calls.push({ op: "discover" });
    return this.info;
  }
  async register(): Promise<string> {
    this.calls.push({ op: "register" });
    return "spcl_test";
  }
  async token(_e: string, form: Record<string, string>): Promise<TokenSet> {
    this.calls.push({ op: "token", form });
    this.n++;
    return { accessToken: `spa_access_${this.n}`, refreshToken: `spr_refresh_${this.n}`, expiresIn: 3600, scope: "workspace.read spend.write" };
  }
  async revoke(_e: string, form: Record<string, string>): Promise<void> {
    this.calls.push({ op: "revoke", form });
  }
}

/** Answers the sign-in redirect with the state from the URL the opener was given. */
export class FakeBrowser implements BrowserOpener, CallbackReceiver {
  opened: string[] = [];
  private resolve: ((r: CallbackResult) => void) | null = null;
  constructor(private readonly answer: (url: URL) => Partial<CallbackResult> = (u) => ({ code: "spc_code", state: u.searchParams.get("state") })) {}
  async start(path: string) {
    return {
      redirectUri: `http://127.0.0.1:54321${path}`,
      result: new Promise<CallbackResult>((r) => (this.resolve = r)),
      close: () => undefined,
    };
  }
  async open(url: string): Promise<boolean> {
    this.opened.push(url);
    const a = this.answer(new URL(url));
    queueMicrotask(() => this.resolve?.({ code: null, state: null, iss: null, error: null, ...a }));
    return true;
  }
}

export class FakeWorkspace implements WorkspaceApi {
  readonly coverage: CoverageBody[] = [];
  readonly tokens: string[] = [];
  async whoami(_api: string, token: string): Promise<Identity> {
    this.tokens.push(token);
    return { orgId: "org_1", orgName: "Acme", email: "dev@example.test", role: "admin", scopes: ["workspace.read", "spend.write"], credential: "oauth" };
  }
  async postCoverage(_api: string, token: string, body: CoverageBody): Promise<string | null> {
    this.tokens.push(token);
    this.coverage.push(body);
    return null;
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
  const browser = new FakeBrowser();
  const deps: CliDeps = {
    env: fixtureEnv("/nonexistent-state-dir"),
    home: "/nonexistent-home",
    fs,
    sqlite: new NodeSqliteReader(),
    clock: fixedClock,
    uploader: new RecordingUploader(),
    poster: new RecordingPoster(),
    workspace: new FakeWorkspace(),
    authServer: new FakeAuthServer(),
    receiver: browser,
    opener: browser,
    interactive: false,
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
