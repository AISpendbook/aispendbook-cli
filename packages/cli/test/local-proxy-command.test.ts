import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import type { ClassMinute } from "../src/local/busy.js";
import { makeDeps, RecordingPoster } from "./helpers.js";
import { fakeLocal, realNet } from "./local-fakes.js";
import { readBody, send, startServer, type Upstream } from "./local-helpers.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function ollama(): Promise<Upstream> {
  const up = await startServer(async (req, res) => {
    if (req.method === "GET") {
      const body = req.url === "/api/version" ? '{"version":"0.13.0"}' : req.url === "/api/ps" ? '{"models":[{"name":"gemma3:4b","size":3}]}' : "{}";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
      return;
    }
    await readBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ model: "gemma3:4b", message: { role: "assistant", content: "hello" }, done: true, prompt_eval_count: 9, eval_count: 4, load_duration: 0 }));
  });
  cleanups.push(() => up.close());
  return up;
}

async function until<T>(f: () => T | undefined, ms = 2000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("local proxy command", () => {
  it("serves, records to the local store, writes heartbeats, and syncs on stop with --sync-every", async () => {
    const up = await ollama();
    let stop!: () => void;
    const stopped = new Promise<void>((r) => (stop = r));
    const local = fakeLocal({ http: realNet.http, nowMs: () => Date.now(), waitForStop: () => stopped });
    const poster = new RecordingPoster({ status: 200, error: null, body: { written: 1 } });
    const { deps, out } = makeDeps({ local, poster });
    const run = runCli(["local", "proxy", "--target", up.url, "--listen", "127.0.0.1:0", "--class", "internal", "--deployment", "dep_1", "--sync-every", "5m", "--key", "afk_test"], deps);
    const line = await until(() => out.find((l) => l.startsWith("Proxy listening")));
    expect(line).toMatch(/forwarding to http:\/\/127\.0\.0\.1:\d+ \(ollama\)/);
    expect(out.join("\n")).toMatch(/list http:\/\/127\.0\.0\.1:\d+ as its fallback/);
    expect(out.join("\n")).toMatch(/tag headers are ignored/);
    const port = /http:\/\/127\.0\.0\.1:(\d+),/.exec(line)![1];
    const r = await send(`http://127.0.0.1:${port}`, { path: "/api/chat", body: '{"messages":[]}' });
    expect(JSON.parse(r.body.toString()).message.content).toBe("hello");
    expect(local.ticker.timers.map((t) => t.ms).sort((a, b) => a - b)).toEqual([5_000, 30_000, 300_000, 3_600_000]);
    await until(() => (local.memory.beats.length ? true : undefined));
    stop();
    expect(await run).toBe(0);
    const c = local.memory.rows.find((x): x is ClassMinute => x.kind === "class")!;
    expect(c).toMatchObject({ service_class: "internal", deployment: "dep_1", source: "ollama_proxy", requests: 1, input_tokens: 9, output_tokens: 4 });
    expect(local.memory.beats[0]).toMatchObject({ upstream_up: true, runtime: "ollama", models_loaded: ["gemma3:4b"], deployment: "dep_1" });
    expect(local.ticker.timers).toEqual([]);
    // The final sync on stop: the minute in progress is not sent yet, but the heartbeat is.
    expect(poster.calls.map((x) => x.options.path)).toContain("/api/v1/ingest/capacity/heartbeat");
    expect(out.at(-1)).toMatch(/Proxy stopped/);
  });

  it("refuses a non-loopback listen address without --allow-lan", async () => {
    const { deps, err } = makeDeps({ local: fakeLocal() });
    expect(await runCli(["local", "proxy", "--listen", "0.0.0.0:11435"], deps)).toBe(2);
    expect(err.join("\n")).toMatch(/not a loopback address.*--allow-lan/);
  });

  it("with --allow-lan requires a token, generated, saved and printed once", async () => {
    const up = await ollama();
    const local = fakeLocal({ http: realNet.http, nowMs: () => Date.now() });
    const { deps, err, out } = makeDeps({ local });
    expect(await runCli(["local", "proxy", "--target", up.url, "--listen", "0.0.0.0:0", "--allow-lan", "--allow-host", "mac-mini.tailnet.ts.net"], deps)).toBe(0);
    expect(err.join("\n")).toMatch(/every request needs the LAN token.*mac-mini\.tailnet\.ts\.net/);
    expect(out.join("\n")).toMatch(/LAN token \(shown once; kept in .*\): [A-Za-z0-9_-]{32}/);
  });

  it("checks flags before starting", async () => {
    const cases: [string[], RegExp][] = [
      [["--sync-every", "5m"], /needs --deployment/],
      [["--sync-every", "5m", "--deployment", "d"], /needs an ingestion key/],
      [["--lan-token", "abcdefghijklmnopq"], /--allow-lan only/],
      [["--sync-every", "10s", "--deployment", "d"], /at least 1m/],
      [["--key", "afk_x"], /--sync-every only/],
      [["--priority", "high"], /--priority must be a whole number/],
      [["--class", "unclassed"], /not "unclassed"/],
      [["--target", "ftp://x"], /http:\/\/ or https:\/\//],
      [["--listen", "nope"], /--listen must look like/],
    ];
    for (const [args, re] of cases) {
      const { deps, err } = makeDeps({ local: fakeLocal() });
      expect(await runCli(["local", "proxy", ...args], deps)).toBe(2);
      expect(err.join("\n")).toMatch(re);
    }
  });

  it("starts with the server down and says so", async () => {
    const local = fakeLocal({ http: realNet.http, nowMs: () => Date.now() });
    const { deps, out } = makeDeps({ local });
    expect(await runCli(["local", "proxy", "--target", "http://127.0.0.1:9", "--listen", "127.0.0.1:0"], deps)).toBe(0);
    expect(out.join("\n")).toMatch(/not answering yet; requests get a 502/);
  });
});
