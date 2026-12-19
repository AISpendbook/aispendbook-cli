/**
 * The agent's security controls: the LAN token and Host allowlist of `local proxy --allow-lan`, tags only
 * from trusted headers, secrets in the OS keychain (never on a command line), `key save`, and the --key
 * warning.
 */
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { SecretAuthStore, FileAuthStore, type StoredAuth } from "../src/auth.js";
import { KEY_FLAG_WARNING, runCli } from "../src/cli.js";
import { MinuteRecorder, type RequestObserver, type RequestTags } from "../src/local/busy.js";
import { FileSecretStore, KeychainOrFile, MacKeychainStore, SecretToolStore } from "../src/secrets.js";
import type { CommandRunner } from "../src/types.js";
import { makeDeps, MemoryWriteFs } from "./helpers.js";
import { readBody, send, startProxy, startServer } from "./local-helpers.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const DEFAULTS: RequestTags = { serviceClass: "team-a", tenant: "team-a", priority: 1 };
const TOKEN = "lan-token-0123456789abcdef";

async function upstream() {
  const seen: Record<string, string | string[] | undefined>[] = [];
  const up = await startServer(async (req, res) => {
    seen.push(req.headers);
    await readBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"model":"m","done":true,"prompt_eval_count":1,"eval_count":1}');
  });
  cleanups.push(() => up.close());
  return { up, seen };
}

class TagSpy implements RequestObserver {
  tags: RequestTags[] = [];
  start(_id: number, t: RequestTags): void {
    this.tags.push(t);
  }
  end(): void {}
}

describe("proxy on the LAN", () => {
  it("refuses requests without the LAN token, accepts it in Proxy-Authorization or Authorization, and strips it", async () => {
    const { up, seen } = await upstream();
    const p = await startProxy(up.url, new MinuteRecorder({ target: up.url, deployment: null, source: "local_agent" }), DEFAULTS, [], { lanToken: TOKEN, allowedHosts: new Set(["mac-mini.local"]) });
    cleanups.push(() => p.proxy.close());
    const body = '{"messages":[]}';
    expect((await send(p.url, { path: "/api/chat", body })).status).toBe(401);
    expect((await send(p.url, { path: "/api/chat", body, headers: { "proxy-authorization": "Bearer wrong-token-xxxxxxxxx" } })).status).toBe(401);
    expect((await send(p.url, { path: "/api/chat", body, headers: { "proxy-authorization": `Bearer ${TOKEN}` } })).status).toBe(200);
    expect((await send(p.url, { path: "/api/chat", body, headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(200);
    expect(seen).toHaveLength(2);
    for (const h of seen) {
      expect(h["proxy-authorization"]).toBeUndefined();
      expect(h.authorization).toBeUndefined();
    }
    // The server's own key in Authorization passes through when the token is in Proxy-Authorization.
    await send(p.url, { path: "/api/chat", body, headers: { "proxy-authorization": `Bearer ${TOKEN}`, authorization: "Bearer server-key" } });
    expect(seen.at(-1)!.authorization).toBe("Bearer server-key");
  });

  it("checks the Host header against loopback, this machine's addresses and --allow-host", async () => {
    const { up } = await upstream();
    const p = await startProxy(up.url, undefined, DEFAULTS, [], { lanToken: TOKEN, allowedHosts: new Set(["mac-mini.local", "192.168.1.20"]) });
    cleanups.push(() => p.proxy.close());
    const auth = { "proxy-authorization": `Bearer ${TOKEN}` };
    for (const [host, status] of [["evil.example.com", 403], ["mac-mini.local:11435", 200], ["192.168.1.20", 200], ["localhost:1", 200], ["192.168.1.21", 403]] as const) {
      expect((await send(p.url, { path: "/api/chat", body: "{}", headers: { ...auth, host } })).status).toBe(status);
    }
  });
});

describe("tags", () => {
  it("ignore request headers unless --trust-tag-headers, and never forward them", async () => {
    const { up, seen } = await upstream();
    const spy = new TagSpy();
    const p = await startProxy(up.url, spy, DEFAULTS, [], { trustTagHeaders: false });
    cleanups.push(() => p.proxy.close());
    await send(p.url, { path: "/api/chat", body: "{}", headers: { "x-spendbook-tenant": "someone-else", "x-spendbook-class": "paid" } });
    expect(spy.tags[0]).toEqual(DEFAULTS);
    expect(seen[0]!["x-spendbook-tenant"]).toBeUndefined();
    const trusted = await startProxy(up.url, spy, DEFAULTS, [], { trustTagHeaders: true });
    cleanups.push(() => trusted.proxy.close());
    await send(trusted.url, { path: "/api/chat", body: "{}", headers: { "x-spendbook-tenant": "acme" } });
    expect(spy.tags[1]).toMatchObject({ tenant: "acme", serviceClass: "team-a" });
  });
});

/** A fake `security` / `secret-tool`: records every call, keeps one item per account. */
class FakeKeychain implements CommandRunner {
  calls: { cmd: string; args: string[]; input?: string }[] = [];
  items = new Map<string, string>();
  constructor(private readonly refuse = false) {}
  async run(cmd: string, args: string[], o: { input?: string } = {}) {
    this.calls.push({ cmd, args, input: o.input });
    const acct = (list: string[]) => list[list.indexOf("-a") + 1] ?? list[list.indexOf("account") + 1]!;
    if (cmd === "security" && args[0] === "-i") {
      if (this.refuse) return { code: 0, stdout: "", stderr: "SecKeychainItemCreateFromContent: error" };
      const words = o.input!.trim().split(/\s+/);
      this.items.set(acct(words), Buffer.from(words[words.indexOf("-X") + 1]!, "hex").toString("utf8"));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (cmd === "security" && args[0] === "find-generic-password") {
      const v = this.items.get(acct(args));
      return v === undefined ? { code: 44, stdout: "", stderr: "not found" } : { code: 0, stdout: `${v}\n`, stderr: "" };
    }
    if (cmd === "security" && args[0] === "delete-generic-password") return { code: this.items.delete(acct(args)) ? 0 : 44, stdout: "", stderr: "" };
    if (cmd === "secret-tool" && args[0] === "store") {
      this.items.set(acct(args), o.input!);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (cmd === "secret-tool" && args[0] === "lookup") {
      const v = this.items.get(acct(args));
      return v === undefined ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: v, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  }
}

const AUTH: StoredAuth = {
  apiBase: "https://api.example.test", issuer: "i", resource: "r", clientId: "c", tokenEndpoint: "t", revocationEndpoint: null,
  accessToken: "spa_access_secret_1", refreshToken: "spr_refresh_secret_1", expiresAt: "2030-01-01T00:00:00Z", scope: "workspace.read spend.write",
};

describe("secrets in the OS keychain", () => {
  it("macOS: the secret goes over stdin as hex, never on a command line", async () => {
    const run = new FakeKeychain();
    const k = new MacKeychainStore(run);
    expect(await k.set("ingestion-key", "afk_abc_SECRETVALUE")).toBe(true);
    expect(await k.get("ingestion-key")).toBe("afk_abc_SECRETVALUE");
    for (const c of run.calls) expect(c.args.join(" ")).not.toContain("SECRETVALUE");
    expect(run.calls[0]!.input).toContain(Buffer.from("afk_abc_SECRETVALUE").toString("hex"));
    expect(await k.delete("ingestion-key")).toBe(true);
  });

  it("Linux: secret-tool reads the secret from stdin", async () => {
    const run = new FakeKeychain();
    const k = new SecretToolStore(run);
    await k.set("auth", "{\"accessToken\":\"x\"}");
    expect(run.calls[0]).toMatchObject({ cmd: "secret-tool", input: "{\"accessToken\":\"x\"}" });
    expect(run.calls[0]!.args).toEqual(["store", "--label=AI Spendbook CLI (auth)", "service", "aispendbook-cli", "account", "auth"]);
  });

  it("falls back to the 0600 file when the keychain refuses, and says where", async () => {
    const fs = new MemoryWriteFs();
    const s = new KeychainOrFile(new MacKeychainStore(new FakeKeychain(true)), new FileSecretStore(fs, "/state"));
    await s.set("lan-token", "tok_1234567890abcdef");
    expect(s.lastWhere).toMatch(/\/state\/secrets\.json \(readable by you only\)/);
    expect(await s.get("lan-token")).toBe("tok_1234567890abcdef");
  });

  it("sign-in tokens move from the old auth.json into the keychain, and logout removes both", async () => {
    const fs = new MemoryWriteFs();
    const legacy = new FileAuthStore(fs, "/state");
    await legacy.save(AUTH);
    const run = new FakeKeychain();
    const secrets = new KeychainOrFile(new MacKeychainStore(run), new FileSecretStore(fs, "/state"));
    const store = new SecretAuthStore(async () => secrets, legacy);
    expect((await store.load())!.accessToken).toBe(AUTH.accessToken);
    expect(fs.written.has("/state/auth.json")).toBe(false); // moved
    expect(JSON.parse(run.items.get("auth")!).refreshToken).toBe(AUTH.refreshToken);
    await store.save({ ...AUTH, accessToken: "spa_access_secret_2" });
    expect(store.path).toMatch(/macOS keychain/);
    expect(await store.clear()).toBe(true);
    expect(run.items.size).toBe(0);
    // Without a keychain the file is used, and the path says so.
    const plain = new SecretAuthStore(async () => new KeychainOrFile(null, new FileSecretStore(fs, "/state")), legacy);
    await plain.save(AUTH);
    expect(plain.path).toMatch(/auth\.json, readable by you only \(no OS keychain found/);
  });
});

describe("aispendbook key", () => {
  it("saves a key piped on stdin in the keychain, and local sync uses it", async () => {
    const run = new FakeKeychain();
    const stdin = new PassThrough();
    const { deps, out } = makeDeps({ runner: run, platform: "darwin", stdin });
    stdin.end("afk_abc123_secretpart\n");
    expect(await runCli(["key", "save"], deps)).toBe(0);
    expect(out.join("\n")).toMatch(/saved in the macOS keychain/);
    expect(run.items.get("ingestion-key")).toBe("afk_abc123_secretpart");
    for (const c of run.calls) expect(c.args.join(" ")).not.toContain("secretpart");
    const { deps: d2, out: o2 } = makeDeps({ runner: run, platform: "darwin" });
    expect(await runCli(["key", "status"], d2)).toBe(0);
    expect(o2.join("\n")).toMatch(/afk_abc123_\.\.\./);
    expect(o2.join("\n")).not.toContain("secretpart");
  });

  it("refuses something that is not a key, and warns when --key is on the command line", async () => {
    const stdin = new PassThrough();
    const { deps, err } = makeDeps({ stdin });
    stdin.end("hello");
    expect(await runCli(["key", "save"], deps)).toBe(2);
    expect(err.join("\n")).toMatch(/not an ingestion key/);
    const { deps: d2, err: e2 } = makeDeps();
    await runCli(["local", "sync", "--deployment", "d", "--key", "afk_x_y", "--dry-run"], d2);
    expect(e2[0]).toBe(KEY_FLAG_WARNING);
  });
});
