import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { App } from "../src/app.js";
import { AuthService, FileAuthStore } from "../src/auth.js";
import { formatIdentity, HELP, runCli } from "../src/cli.js";
import type { Coverage } from "../src/coverage.js";
import { anthropicUsageJson, cursorCsv, detectFormat, githubAiUsageCsv, openaiUsageJson, parseCsv } from "../src/imports.js";
import { McpServer, SYNC_TOOL_NAME } from "../src/mcp.js";
import { NodeFileSystem } from "../src/node-impl.js";
import type { ReportWithCoverage } from "../src/app.js";
import { renderTui } from "../src/tui.js";
import { HttpWorkspaceApi } from "../src/workspace.js";
import { FakeAuthServer, FakeBrowser, FakeWorkspace, FIXTURES, fixedClock, fixtureEnv, makeDeps, prices, RecordingUploader } from "./helpers.js";

const read = (name: string) => new NodeFileSystem().readText(`${FIXTURES}imports/${name}`);

describe("import formats", () => {
  it("parses quoted CSV fields and doubled quotes", () => {
    expect(parseCsv('a,"b,c","d ""e"""\r\n1,2,3\n')).toEqual([["a", "b,c", 'd "e"'], ["1", "2", "3"]]);
  });

  it("detects each format from its content", async () => {
    expect(detectFormat(await read("cursor-usage.csv"))?.id).toBe("cursor-usage-csv");
    expect(detectFormat(await read("github-ai-usage.csv"))?.id).toBe("github-ai-usage-csv");
    expect(detectFormat(await read("anthropic-usage.json"))?.id).toBe("anthropic-usage-report-json");
    expect(detectFormat(await read("openai-usage.json"))?.id).toBe("openai-usage-completions-json");
    expect(detectFormat("date,amount\n2026-01-01,3\n")).toBeNull();
  });

  it("Cursor: the four token columns are disjoint, rows checked against Total Tokens", async () => {
    const p = cursorCsv.parse(await read("cursor-usage.csv"));
    expect(p.events).toHaveLength(3); // two identical gpt-5 rows are two events; zero-token, bad-total and bad-date rows skipped
    expect(p.rowsSkipped).toBe(3);
    expect(p.events[0]).toMatchObject({ tool: "cursor", model: "claude-4.5-sonnet-thinking", provider: "anthropic", inputTokens: 200, cacheWriteTokens: 1000, cacheReadTokens: 5000, outputTokens: 300, importedFrom: "cursor-usage-csv" });
    expect(p.events[1]).toMatchObject({ inputTokens: 1500, provider: "openai" });
    expect(new Set(p.events.map((e) => e.dedupeKey)).size).toBe(3);
    expect(p.notes[0]).toMatch(/Total Tokens did not equal/);
  });

  it("GitHub AI usage report: daily rows marked as summed", async () => {
    const p = githubAiUsageCsv.parse(await read("github-ai-usage.csv"));
    expect(p.events).toHaveLength(2);
    expect(p.events[0]).toMatchObject({ tool: "github-copilot", model: "claude-sonnet-4.5", inputTokens: 12000, cacheReadTokens: 40000, aggregated: true });
    expect(p.events[0]!.occurredAt.toISOString()).toBe("2026-11-20T00:00:00.000Z");
    expect(p.notes.join(" ")).toMatch(/does not say whether input includes cached tokens/);
  });

  it("Anthropic usage report: 5-minute and 1-hour writes, batch tier noted, results without a model skipped", async () => {
    const p = anthropicUsageJson.parse(await read("anthropic-usage.json"));
    expect(p.events).toHaveLength(2);
    expect(p.events[0]).toMatchObject({ model: "claude-opus-5-5", inputTokens: 6000, cacheReadTokens: 50000, cacheWriteTokens: 3000, cacheWrite1hTokens: 1000, outputTokens: 4000 });
    expect(p.events[1]!.standardRateNote).toBe("service tier batch");
    expect(p.rowsSkipped).toBe(1);
  });

  it("OpenAI completions usage: cached and cache-write tokens split out of input", async () => {
    const p = openaiUsageJson.parse(await read("openai-usage.json"));
    expect(p.events[0]).toMatchObject({ model: "gpt-5.3-codex", provider: "openai", inputTokens: 3000, cacheReadTokens: 6000, cacheWriteTokens: 1000, outputTokens: 700 });
    expect(p.events[0]!.occurredAt.toISOString()).toBe("2026-11-20T00:00:00.000Z");
    expect(p.events[1]!.standardRateNote).toBe("batch");
  });

  it("summed rows are not priced at long-context rates", () => {
    const e = { tool: "anthropic-api" as const, provider: "anthropic", model: "claude-sonnet-4-5", occurredAt: new Date("2026-11-20T00:00:00Z"), dedupeKey: "k", sessionId: null, project: "imported", inputTokens: 10_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0 };
    const single = prices.cost(e);
    const summed = prices.cost({ ...e, aggregated: true });
    if (single.notes.includes("long-context rates")) expect(summed.costMicros!).toBeLessThan(single.costMicros!);
    expect(summed.notes.join(" ")).not.toMatch(/^long-context rates$/);
  });
});

describe("import command", () => {
  it("stores records once: importing the same export again adds nothing", async () => {
    const { deps, out, fs } = makeDeps({ env: fixtureEnv("/state") });
    expect(await runCli(["import", `${FIXTURES}imports/cursor-usage.csv`], deps)).toBe(0);
    expect(out.join("\n")).toMatch(/3 record\(s\) read, 3 added, 0 already imported/);
    expect(await runCli(["import", `${FIXTURES}imports/cursor-usage.csv`], deps)).toBe(0);
    expect(out.join("\n")).toMatch(/3 record\(s\) read, 0 added, 3 already imported/);
    expect([...fs.written.keys()]).toContain("/state/imports/cursor.json");
    const stored = fs.written.get("/state/imports/cursor.json")!;
    expect(stored).not.toMatch(/Included|\$0\.02/); // counts only
  });

  it("imported records show in reports under their own tool, with the source labelled", async () => {
    const { deps, out } = makeDeps({ env: fixtureEnv("/state") });
    await runCli(["import", `${FIXTURES}imports/openai-usage.json`], deps);
    out.length = 0;
    expect(await runCli(["report", "--since", "30d", "--by", "tool", "--json"], deps)).toBe(0);
    const r = JSON.parse(out.join("\n")) as ReportWithCoverage;
    expect(r.rows.find((x) => x.key === "openai-api")).toMatchObject({ requests: 2 });
    const cov = r.coverage.tools.find((t) => t.tool === "openai-api")!;
    expect(cov).toMatchObject({ kind: "import", found: true, records: 2 });
    expect(r.coverage.warnings[0]).toMatch(/OpenAI API \(imported\) and OpenAI Codex are both counted/);
  });

  it("rejects a file of an unknown format", async () => {
    const { deps, err } = makeDeps();
    expect(await runCli(["import", `${FIXTURES}claude/projects/-Users-me-code-alpha/session-1.jsonl`], deps)).toBe(2);
    expect(err.join("")).toMatch(/Not a known usage export/);
  });
});

describe("coverage", () => {
  it("is printed under the report and alone by doctor, with paths, counts and unpriced models", async () => {
    const { deps, out } = makeDeps();
    expect(await runCli(["report", "--since", "30d"], deps)).toBe(0);
    const text = out.join("\n");
    expect(text).toMatch(/Coverage:\n  Claude Code: found .*4 record\(s\) counted, 2 duplicate\(s\) removed, 1 non-API or synthetic entry skipped/);
    expect(text).toMatch(/1 record\(s\) without a known list price: anthropic\/claude-mystery-9/);
    expect(text).toMatch(/opencode: not found \(checked \/nonexistent-home\/.local\/share\/opencode\)/);
    out.length = 0;
    expect(await runCli(["doctor", "--json"], deps)).toBe(0);
    const c = JSON.parse(out.join("\n")) as Coverage;
    expect(c.tools.map((t) => t.tool)).toEqual(["claude-code", "codex", "gemini", "opencode", "goose", "cline", "cursor", "github-copilot", "anthropic-api", "openai-api"]);
    expect(c.tools.find((t) => t.tool === "codex")).toMatchObject({ found: true, records: 4, filesRead: 2 });
  });

  it("lists tools installed without token counts, with how to get their numbers", async () => {
    const home = mkdtempSync(join(tmpdir(), "aispendbook-home-"));
    try {
      const fs = new NodeFileSystem();
      await fs.writeText(join(home, ".kiro", "x"), "");
      await fs.writeText(join(home, ".gemini", "antigravity", "x"), "");
      const { deps, out } = makeDeps({ home, env: fixtureEnv("/state") });
      expect(await runCli(["doctor"], deps)).toBe(0);
      const text = out.join("\n");
      expect(text).toMatch(/Installed, but no token counts are stored locally:/);
      expect(text).toMatch(/Kiro \(.*\.kiro\): it bills in credits/);
      expect(text).toMatch(/Google Antigravity .*opaque binary/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("whoami for an ingestion key", () => {
  it("shows the key's real scopes, bindings, expiry and the workspace's backdating window", async () => {
    const body = { org_id: "org_1", org_name: "Acme", email: null, role: null, scopes: ["capacity.write"], credential: "ingestion_key",
      deployment_ids: ["dep_1"], connection_ids: null, expires_at: "2027-01-01T00:00:00Z", capacity_backdate_days: 2 };
    const api = new HttpWorkspaceApi(async () => ({ status: 200, headers: {}, text: async () => JSON.stringify(body) }) as never);
    const id = await api.whoami("https://api.example.test", "afk_x");
    expect(id).toMatchObject({ scopes: ["capacity.write"], deploymentIds: ["dep_1"], connectionIds: null, expiresAt: "2027-01-01T00:00:00Z", capacityBackdateDays: 2 });
    expect(formatIdentity(id, "https://api.example.test")).toBe(
      "Acme at https://api.example.test, using an ingestion key. Scopes: capacity.write. Limited to deployments: dep_1. Expires 2027-01-01T00:00:00Z. Capacity samples may be dated up to 2 days back.");
  });
});

describe("login, logout, whoami", () => {
  it("signs in with PKCE through the loopback redirect and stores the token readable by the owner only", async () => {
    const state = mkdtempSync(join(tmpdir(), "aispendbook-auth-"));
    try {
      const server = new FakeAuthServer();
      const browser = new FakeBrowser();
      const { deps, out } = makeDeps({ fs: new NodeFileSystem() as never, env: fixtureEnv(state), authServer: server, receiver: browser, opener: browser });
      expect(await runCli(["login", "--api", "https://auth.example.test"], deps)).toBe(0);
      const url = new URL(browser.opened[0]!);
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("scope")).toBe("workspace.read spend.write");
      expect(url.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      expect(url.searchParams.get("resource")).toBe(server.info.resource);
      const tokenCall = server.calls.find((c) => c.op === "token")!;
      expect(tokenCall.form).toMatchObject({ grant_type: "authorization_code", code: "spc_code", client_id: "spcl_test" });
      expect(tokenCall.form!.code_verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const file = join(state, "auth.json");
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(out.join("\n")).toMatch(/Signed in to Acme as dev@example.test/);

      out.length = 0;
      expect(await runCli(["whoami", "--api", "https://auth.example.test"], deps)).toBe(0);
      expect(out.join("\n")).toMatch(/Acme, dev@example.test \(admin\) at https:\/\/auth.example.test, using the browser sign-in/);

      out.length = 0;
      expect(await runCli(["logout"], deps)).toBe(0);
      expect(out.join("\n")).toMatch(/Signed out and revoked the token/);
      expect(server.calls.at(-1)).toMatchObject({ op: "revoke", form: { token: "spr_refresh_1", token_type_hint: "refresh_token" } });
      expect(() => statSync(file)).toThrow();
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });

  it("refuses a redirect whose state does not match and saves nothing", async () => {
    const { deps, err, fs } = makeDeps({ env: fixtureEnv("/state") });
    const browser = new FakeBrowser(() => ({ code: "spc_code", state: "forged" }));
    expect(await runCli(["login"], { ...deps, receiver: browser, opener: browser })).toBe(2);
    expect(err.join("")).toMatch(/did not match this request; nothing was saved/);
    expect(fs.written.has("/state/auth.json")).toBe(false);
  });

  it("refreshes an expired access token with the refresh token", async () => {
    const { fs } = makeDeps();
    const store = new FileAuthStore(fs, "/state");
    await store.save({
      apiBase: "https://www.aispendbook.com", issuer: "https://auth.example.test", resource: "r", clientId: "spcl_test", tokenEndpoint: "t",
      revocationEndpoint: null, accessToken: "spa_old", refreshToken: "spr_old", expiresAt: "2026-11-25T11:59:00Z", scope: "workspace.read spend.write",
    });
    const server = new FakeAuthServer();
    const auth = new AuthService({ server, receiver: new FakeBrowser(), opener: new FakeBrowser(), store, clock: fixedClock, say: () => undefined });
    expect(await auth.accessToken("https://www.aispendbook.com")).toBe("spa_access_1");
    expect(server.calls[0]!.form).toMatchObject({ grant_type: "refresh_token", refresh_token: "spr_old" });
    expect((await store.load())!.refreshToken).toBe("spr_refresh_1");
    expect(await auth.accessToken("https://other.example.test")).toBeNull();
  });
});

describe("sync with the browser sign-in", () => {
  async function signedIn() {
    const made = makeDeps({ env: fixtureEnv("/state") });
    await new FileAuthStore(made.fs, "/state").save({
      apiBase: "https://www.aispendbook.com", issuer: "i", resource: "r", clientId: "c", tokenEndpoint: "t", revocationEndpoint: null,
      accessToken: "spa_token", refreshToken: "spr_token", expiresAt: "2026-11-25T13:00:00Z", scope: "workspace.read spend.write",
    });
    return made;
  }

  it("is idempotent: running it twice sends the same stable record ids", async () => {
    const { deps, out } = await signedIn();
    expect(await runCli(["sync", "--since", "30d"], deps)).toBe(0);
    expect(await runCli(["sync", "--since", "30d"], deps)).toBe(0);
    const calls = (deps.uploader as RecordingUploader).calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]!.options.key).toBe("spa_token");
    const ids = (i: number) => calls[i]!.events.map((e) => e.event_id).sort();
    expect(ids(1)).toEqual(ids(0));
    expect(new Set(ids(0)).size).toBe(ids(0).length);
    const text = out.join("\n");
    expect(text).toMatch(/day \(UTC\)\s+tool\s+model\s+records/);
    expect(text).toMatch(/2026-11-20\s+codex\s+gpt-5.3-codex\s+2/);
    expect(text).toMatch(/estimates, not billed amounts/);
  });

  it("sends the coverage list with the last record time per tool", async () => {
    const { deps } = await signedIn();
    await runCli(["sync", "--since", "30d"], deps);
    const body = (deps.workspace as FakeWorkspace).coverage[0]!;
    expect(body.tools.find((t) => t.tool === "codex")).toMatchObject({ status: "reporting", records: 4 });
    expect(body.tools.find((t) => t.tool === "goose")).toMatchObject({ status: "not_found", last_record_at: null });
    expect(JSON.stringify(body)).not.toMatch(/\/Users\/|alpha/);
  });
});

describe("MCP sync tool", () => {
  it("reports not signed in as a tool error", async () => {
    const { deps } = makeDeps();
    const app = new App(deps);
    const server = new McpServer({
      report: (q) => app.report(q),
      sync: async (q) => {
        const o = await app.sync({ ...q, plainProjectNames: false });
        return { text: "", outcome: o };
      },
    }, { name: "x", version: "1" }, "7d");
    const r = (await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: SYNC_TOOL_NAME, arguments: {} } })) as { result: { isError: boolean; content: { text: string }[] } };
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0]!.text).toMatch(/Not signed in/);
    const dry = (await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: SYNC_TOOL_NAME, arguments: { dry_run: true, since: "30d" } } })) as { result: { isError: boolean; structuredContent: { events: number } } };
    expect(dry.result).toMatchObject({ isError: false, structuredContent: { events: 11 } });
  });
});

describe("no arguments", () => {
  it("prints the help when not in a terminal, as before", async () => {
    const { deps, out } = makeDeps();
    let opened = false;
    expect(await runCli([], { ...deps, interactive: false, tui: async () => ((opened = true), 0) })).toBe(0);
    expect(opened).toBe(false);
    expect(out.join("")).toBe(HELP);
  });

  it("opens the TUI in a terminal, and --help still prints the help", async () => {
    const { deps, out } = makeDeps();
    let opened = 0;
    const tui = async () => ((opened++), 0);
    expect(await runCli([], { ...deps, interactive: true, tui })).toBe(0);
    expect(opened).toBe(1);
    expect(await runCli(["--help"], { ...deps, interactive: true, tui })).toBe(0);
    expect(opened).toBe(1);
    expect(out.join("")).toBe(HELP);
  });

  it("the TUI screen shows sign-in, usage with its basis, and coverage", async () => {
    const { deps } = makeDeps();
    const report = await new App(deps).report({ since: "30d", by: "tool", source: null });
    const screen = renderTui({ by: "tool", since: "30d", report, signedIn: null, credential: null, lastSync: null, pendingSync: null, message: "" });
    expect(screen).toMatch(/Not signed in: sync is off/);
    expect(screen).toMatch(/claude-code\s+4\s+/);
    expect(screen).toMatch(/estimate, not a bill/);
    expect(screen).toMatch(/Coverage:/);
    expect(screen).not.toMatch(/—/);
  });
});
