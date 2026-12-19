import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { LOCAL } from "../src/config.js";
import { fetchHttp } from "../src/node-impl.js";
import { Forwarder, readSnapshot, SnapshotQueue, type Snapshot } from "../src/local/forward.js";
import { HttpComparisonPoster, type ComparisonPoster, type PostResult } from "../src/sync.js";
import { makeDeps, RecordingPoster } from "./helpers.js";
import { FakeHttp, fakeLocal, realNet } from "./local-fakes.js";
import { readBody, startServer, type Upstream } from "./local-helpers.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const VLLM_TEXT = [
  "# HELP vllm:prompt_tokens_total Number of prefill tokens processed.",
  "# TYPE vllm:prompt_tokens_total counter",
  'vllm:prompt_tokens_total{model_name="meta-llama/Llama-3.1-8B-Instruct"} 1234.0',
  'vllm:generation_tokens_total{model_name="meta-llama/Llama-3.1-8B-Instruct"} 567.0',
  'vllm:num_requests_running{model_name="meta-llama/Llama-3.1-8B-Instruct"} 2.0',
  "",
].join("\n");
/** What is sent of VLLM_TEXT: its sample lines (comment lines stay on the machine). */
const VLLM_SENT = `${VLLM_TEXT.split("\n").filter((l) => l && !l.startsWith("#")).join("\n")}\n`;

/** Returns each scripted result once, then the last one forever. */
class ScriptedPoster implements ComparisonPoster {
  readonly calls: { body: unknown; options: { apiBase: string; path: string; key: string } }[] = [];
  constructor(private readonly results: PostResult[]) {}
  async post(body: unknown, options: { apiBase: string; path: string; key: string }): Promise<PostResult> {
    this.calls.push({ body, options });
    return this.results.length > 1 ? this.results.shift()! : this.results[0]!;
  }
}

const OK: PostResult = { status: 200, error: null, body: { capacity_samples: 1 } };
const URL_ = "http://127.0.0.1:8000/metrics";

function forwarder(poster: ComparisonPoster, http = new FakeHttp({ [URL_]: { body: VLLM_TEXT, contentType: "text/plain" } }), extra: { sleeps?: number[]; log?: string[]; queue?: SnapshotQueue } = {}) {
  let t = Date.parse("2026-12-18T12:00:00Z");
  return new Forwarder({
    engine: "vllm", url: URL_, connectionId: "conn_1", apiBase: "https://api.example.test", token: "afk_test", poster, http,
    nowMs: () => (t += 60_000), sleep: async (ms) => void extra.sleeps?.push(ms), log: (l) => extra.log?.push(l), queue: extra.queue,
  });
}

async function metricsServer(text = VLLM_TEXT): Promise<Upstream & { gets: { accept: string | undefined }[] }> {
  const gets: { accept: string | undefined }[] = [];
  const up = await startServer((req, res) => {
    gets.push({ accept: req.headers.accept });
    if (req.method !== "GET" || req.url !== "/metrics") {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
    res.end(text);
  });
  cleanups.push(() => up.close());
  return Object.assign(up, { gets });
}

interface ApiCall {
  method: string;
  path: string;
  auth: string | undefined;
  body: unknown;
}

async function fakeApi(statuses: number[] = [200]): Promise<Upstream & { calls: ApiCall[] }> {
  const calls: ApiCall[] = [];
  const up = await startServer(async (req, res) => {
    const body = JSON.parse((await readBody(req)).toString() || "null");
    calls.push({ method: req.method ?? "", path: req.url ?? "", auth: req.headers.authorization, body });
    const status = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(status === 200 ? { records_written: 0, capacity_samples: 1, fetched: 1 } : { error: { code: "x", message: `status ${status}` } }));
  });
  cleanups.push(() => up.close());
  return Object.assign(up, { calls });
}

async function until<T>(f: () => T | undefined, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("readSnapshot", () => {
  it("keeps only the sample lines the server reads and stamps the read time", async () => {
    const r = await readSnapshot(new FakeHttp({ [URL_]: { body: VLLM_TEXT } }), URL_, () => Date.parse("2026-12-18T12:00:05Z"), "vllm");
    const samples = VLLM_TEXT.split("\n").filter((l) => l && !l.startsWith("#")).join("\n") + "\n";
    expect(r).toEqual({ snapshot: { at: "2026-12-18T12:00:05.000Z", text: samples }, problem: null, status: 200 });
  });

  it("drops other metric families and cuts model paths in labels to file names", async () => {
    const raw = [
      ...VLLM_TEXT.split("\n"),
      'vllm:lora_requests_info{max_lora="4",running_lora_adapters="acme-merger-matter-2231",waiting_lora_adapters=""} 1.0',
      'python_gc_objects_collected_total{generation="0"} 123.0',
      'vllm:cache_config_info{block_size="16",num_gpu_blocks="9000"} 1.0',
      'vllm:generation_tokens_total{model_name="/Users/jane.doe/models/qwen3-8b",engine="0"} 9.0',
      'vllm:time_to_first_token_seconds_bucket{model_name="q",le="0.5"} 3.0',
      'vllm:time_to_first_token_seconds_count{model_name="q"} 3.0',
      'process_resident_memory_bytes 1e9',
    ].join("\n");
    const r = await readSnapshot(new FakeHttp({ [URL_]: { body: raw } }), URL_, () => 0, "vllm");
    const text = (r.snapshot as { text: string }).text;
    for (const gone of ["lora", "acme-merger", "python_gc", "cache_config", "jane.doe", "/Users", "process_resident", "# HELP"]) expect(text).not.toContain(gone);
    expect(text).toContain('vllm:generation_tokens_total{model_name="qwen3-8b",engine="0"} 9.0');
    expect(text).toContain('vllm:time_to_first_token_seconds_bucket{model_name="q",le="0.5"} 3.0');
    expect(text).toContain("vllm:time_to_first_token_seconds_count");
  });

  it("sends a failed read as up: false (no answer, or an HTTP error)", async () => {
    const none = await readSnapshot(new FakeHttp(), URL_, () => 0, "vllm");
    expect(none.snapshot).toEqual({ at: "1970-01-01T00:00:00.000Z", up: false });
    const err = await readSnapshot(new FakeHttp({ [URL_]: { status: 503, body: "busy" } }), URL_, () => 0, "vllm");
    expect(err).toMatchObject({ snapshot: { up: false }, problem: "HTTP 503" });
    expect(Object.keys(err.snapshot!)).toEqual(["at", "up"]);
  });

  it("does not send a text cut off while reading, or one larger than the API accepts", async () => {
    const r = await readSnapshot(new FakeHttp({ [URL_]: { body: "vllm:x 1\n", truncated: true } }), URL_, () => 0, "vllm");
    expect(r.snapshot).toBeNull();
    expect(r.problem).toMatch(/not read/);
    const big = Array.from({ length: 40_000 }, (_, i) => `vllm:num_requests_running{model_name="m${i}",engine="${"e".repeat(30)}"} 1.0`).join("\n");
    const r2 = await readSnapshot(new FakeHttp({ [URL_]: { body: big } }), URL_, () => 0, "vllm");
    expect(r2.snapshot).toBeNull();
    expect(r2.problem).toMatch(/over 2000000 bytes/);
  });
});

describe("SnapshotQueue", () => {
  const snap = (i: number, text = "x"): Snapshot => ({ at: `2026-12-18T12:${String(i).padStart(2, "0")}:00.000Z`, text });

  it("batches at most 30 snapshots and stays under the post size", () => {
    const q = new SnapshotQueue();
    for (let i = 0; i < 45; i++) q.push(snap(i));
    expect(q.peek()).toHaveLength(LOCAL.forwardMaxSnapshotsPerPost);
    const big = new SnapshotQueue();
    for (let i = 0; i < 4; i++) big.push(snap(i, "v".repeat(1_500_000)));
    expect(big.peek()).toHaveLength(2); // 3 x 1.5 MB would pass the 4 MiB post limit
    big.remove(2);
    expect(big.peek().map((s) => s.at)).toEqual([snap(2).at, snap(3).at]);
  });

  it("drops the oldest past its byte cap, oldest first", () => {
    const q = new SnapshotQueue(250);
    for (let i = 0; i < 5; i++) q.push(snap(i, "y".repeat(50)));
    expect(q.dropped).toBeGreaterThan(0);
    expect(q.peek().at(-1)!.at).toBe(snap(4).at);
    expect(q.peek()[0]!.at).not.toBe(snap(0).at);
  });
});

describe("Forwarder", () => {
  it("posts {snapshots: [...]} to the push path with the ingestion key, and nothing else", async () => {
    const poster = new ScriptedPoster([OK]);
    const f = forwarder(poster);
    await f.read();
    await f.read();
    await f.flush();
    expect(poster.calls).toHaveLength(1);
    const c = poster.calls[0]!;
    expect(c.options).toEqual({ apiBase: "https://api.example.test", path: "/api/v1/ingest/push/conn_1", key: "afk_test" });
    expect(Object.keys(c.body as object)).toEqual(["snapshots"]);
    const snaps = (c.body as { snapshots: Snapshot[] }).snapshots;
    expect(snaps).toHaveLength(2);
    for (const s of snaps) expect(s).toEqual({ at: expect.stringMatching(/^2026-12-18T12:0\d:00\.000Z$/), text: VLLM_SENT });
    expect(f.queue.length).toBe(0);
    expect(f.stats).toMatchObject({ reads: 2, snapshotsSent: 2, posts: 1, samplesWritten: 1 });
  });

  it("retries 503, 429 and network errors with backoff, then sends", async () => {
    const sleeps: number[] = [];
    const poster = new ScriptedPoster([
      { status: 503, error: "HTTP 503", body: null }, { status: 429, error: "HTTP 429", body: null },
      { status: 0, error: "Could not reach", body: null }, OK,
    ]);
    const f = forwarder(poster, undefined, { sleeps });
    await f.read();
    await f.flush();
    expect(poster.calls).toHaveLength(4);
    expect(sleeps).toEqual([2000, 4000, 8000]);
    expect(f.queue.length).toBe(0);
  });

  it("keeps snapshots while the API cannot be reached, and sends them with later ones", async () => {
    const log: string[] = [];
    const poster = new ScriptedPoster([{ status: 0, error: "Could not reach api", body: null }]);
    const f = forwarder(poster, undefined, { log });
    await f.read();
    await f.flush();
    expect(f.queue.length).toBe(1);
    expect(log.join("\n")).toMatch(/could not post .* 1 snapshot\(s\) kept/);
    const ok = new ScriptedPoster([OK]);
    (f as unknown as { o: { poster: ComparisonPoster } }).o.poster = ok;
    await f.read();
    await f.flush();
    expect((ok.calls[0]!.body as { snapshots: unknown[] }).snapshots).toHaveLength(2);
  });

  it("drops a batch the server refuses (422) and goes on; stops on 404", async () => {
    const log: string[] = [];
    const q = new SnapshotQueue();
    const f = forwarder(new ScriptedPoster([{ status: 422, error: "HTTP 422: A snapshot time is outside the accepted range", body: null }, OK]), undefined, { log, queue: q });
    for (let i = 0; i < 31; i++) await f.read();
    await f.flush();
    expect(f.stats.rejectedBatches).toBe(1);
    expect(f.stats.snapshotsSent).toBe(1);
    expect(log.join("\n")).toMatch(/30 snapshot\(s\) refused and dropped/);

    let fatal = 0;
    const g = new Forwarder({ ...(f as unknown as { o: object }).o, poster: new ScriptedPoster([{ status: 404, error: "HTTP 404: Connection not found", body: null }]), queue: new SnapshotQueue(), onFatal: () => void fatal++ } as never);
    await g.read();
    await g.flush();
    expect(g.fatal).toMatch(/Connection not found/);
    expect(fatal).toBe(1);
    expect(g.queue.length).toBe(1);
  });
});

describe("aispendbook local forward", () => {
  it("reads a real /metrics server on a timer and posts to a fake API; a stopped engine is sent as failed reads", async () => {
    const engine = await metricsServer();
    const api = await fakeApi();
    let stop!: () => void;
    const stopped = new Promise<void>((r) => (stop = r));
    const local = fakeLocal({ http: realNet.http, nowMs: () => Date.now(), waitForStop: () => stopped });
    const { deps, out, err } = makeDeps({ local, poster: new HttpComparisonPoster(fetchHttp) });
    const run = runCli(["local", "forward", "--engine", "vllm", "--url", `${engine.url}/metrics`, "--connection", "conn_abc", "--every", "30s", "--key", "afk_test", "--api", api.url], deps);
    await until(() => (api.calls.length >= 1 ? true : undefined));
    expect(local.ticker.timers.map((t) => t.ms)).toEqual([30_000]);
    expect(out[0]).toMatch(/^Forwarding http:\/\/127\.0\.0\.1:\d+\/metrics \(vllm\) every 30s to http:\/\/127\.0\.0\.1:\d+\/api\/v1\/ingest\/push\/conn_abc\./);
    local.ticker.tick(30_000);
    await until(() => (api.calls.length >= 2 ? true : undefined));
    await engine.close();
    local.ticker.tick(30_000);
    await until(() => (api.calls.length >= 3 ? true : undefined));
    stop();
    expect(await run).toBe(0);

    expect(engine.gets[0]!.accept).toBe("text/plain; version=0.0.4");
    for (const c of api.calls) {
      expect(c).toMatchObject({ method: "POST", path: "/api/v1/ingest/push/conn_abc", auth: "Bearer afk_test" });
      expect(Object.keys(c.body as object)).toEqual(["snapshots"]);
    }
    const snaps = api.calls.flatMap((c) => (c.body as { snapshots: Snapshot[] }).snapshots);
    expect(snaps.slice(0, 2).map((s) => ("text" in s ? s.text : null))).toEqual([VLLM_SENT, VLLM_SENT]);
    expect(snaps[2]).toEqual({ at: expect.any(String), up: false });
    expect(err.join("\n")).toMatch(/no answer \(sent as a failed read\)/);
    expect(out.join("\n")).toMatch(/Posted 3 snapshot\(s\) in 3 request\(s\); the server wrote 3 minute sample\(s\)/);
  });

  it("stops with exit 1 when the API says the connection is wrong", async () => {
    const engine = await metricsServer();
    const api = await fakeApi([409]);
    const local = fakeLocal({ http: realNet.http, nowMs: () => Date.now(), waitForStop: () => new Promise(() => undefined) });
    const { deps, err } = makeDeps({ local, poster: new HttpComparisonPoster(fetchHttp) });
    expect(await runCli(["local", "forward", "--engine", "vllm", "--url", engine.url, "--connection", "conn_1", "--key", "afk_test", "--api", api.url], deps)).toBe(1);
    expect(api.calls).toHaveLength(1);
    expect(err.join("\n")).toMatch(/Stopped: HTTP 409/);
  });

  it("--dry-run reads once, prints the exact body and sends nothing (no key needed)", async () => {
    const engine = await metricsServer();
    const poster = new RecordingPoster();
    const { deps, out } = makeDeps({ local: fakeLocal({ http: realNet.http }), poster });
    expect(await runCli(["local", "forward", "--engine", "vllm", "--url", engine.url, "--connection", "conn_1", "--dry-run"], deps)).toBe(0);
    const text = out.join("\n");
    expect(text).toMatch(/POST https:\/\/www\.aispendbook\.com\/api\/v1\/ingest\/push\/conn_1/);
    const body = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    expect(body).toEqual({ snapshots: [{ at: expect.any(String), text: VLLM_SENT }] });
    expect(text).toMatch(/Nothing was sent \(--dry-run\)/);
    expect(poster.calls).toHaveLength(0);
  });

  it("uses the engine's default port when --url is not given", async () => {
    const http = new FakeHttp({ "http://127.0.0.1:30000/metrics": { body: "sglang:num_running_reqs 1\n" } });
    const { deps, out } = makeDeps({ local: fakeLocal({ http }) });
    expect(await runCli(["local", "forward", "--engine", "sglang", "--connection", "conn_1", "--dry-run"], deps)).toBe(0);
    expect(http.calls).toEqual(["http://127.0.0.1:30000/metrics"]);
    expect(out.join("\n")).toMatch(/Read http:\/\/127\.0\.0\.1:30000\/metrics: ok\./);
  });

  it("refuses the wrong engine, metrics that are off, and a non-loopback URL without --allow-lan", async () => {
    const wrong = new FakeHttp({ [URL_]: { body: "sglang:num_running_reqs 1\n" } });
    let r = makeDeps({ local: fakeLocal({ http: wrong }) });
    expect(await runCli(["local", "forward", "--engine", "vllm", "--connection", "conn_1", "--key", "afk_test"], r.deps)).toBe(2);
    expect(r.err.join("\n")).toMatch(/has no vllm: metrics/);

    const off = new FakeHttp({ "http://127.0.0.1:9931/metrics": { status: 404, body: "" } });
    r = makeDeps({ local: fakeLocal({ http: off }) });
    expect(await runCli(["local", "forward", "--engine", "llama_cpp", "--connection", "conn_1", "--key", "afk_test"], r.deps)).toBe(2);
    expect(r.err.join("\n")).toMatch(/answered 404.*start llama-server with --metrics/);

    r = makeDeps({ local: fakeLocal() });
    expect(await runCli(["local", "forward", "--engine", "vllm", "--url", "http://10.0.0.5:8000/metrics", "--connection", "conn_1", "--key", "afk_test"], r.deps)).toBe(2);
    expect(r.err.join("\n")).toMatch(/not a loopback address/);

    const lan = new FakeHttp({ "http://10.0.0.5:8000/metrics": { body: VLLM_TEXT } });
    r = makeDeps({ local: fakeLocal({ http: lan }) });
    expect(await runCli(["local", "forward", "--engine", "vllm", "--url", "http://10.0.0.5:8000/metrics", "--connection", "conn_1", "--allow-lan", "--dry-run"], r.deps)).toBe(0);
    expect(r.err.join("\n")).toMatch(/WARNING: reading metrics from 10\.0\.0\.5:8000, not loopback/);
  });

  it("validates its flags", async () => {
    const cases: [string[], RegExp][] = [
      [["--connection", "conn_1"], /--engine is required: vllm, sglang, llama_cpp/],
      [["--engine", "ollama", "--connection", "conn_1"], /--engine is required/],
      [["--engine", "vllm"], /--connection is required/],
      [["--engine", "vllm", "--connection", "../x"], /--connection is required/],
      [["--engine", "vllm", "--connection", "c", "--every", "5s"], /--every must be a duration from 10s to 120s/],
      [["--engine", "vllm", "--connection", "c", "--every", "5m"], /--every must be/],
      [["--engine", "vllm", "--connection", "c", "--url", "ftp://127.0.0.1/metrics"], /must start with http/],
      [["--engine", "vllm", "--connection", "c", "--url", "http://u:p@127.0.0.1:8000/metrics"], /user name or password/],
      [["--engine", "vllm", "--connection", "c"], /needs a sign-in .* or an ingestion key \(--key afk_\.\.\. or AISPENDBOOK_INGESTION_KEY\)/],
    ];
    for (const [args, msg] of cases) {
      const { deps, err } = makeDeps({ local: fakeLocal({ http: new FakeHttp({ [URL_]: { body: VLLM_TEXT } }) }) });
      expect(await runCli(["local", "forward", ...args], deps)).toBe(2);
      expect(err.join("\n")).toMatch(msg);
    }
  });

  it("uses the sign-in when there is no ingestion key", async () => {
    const poster = new ScriptedPoster([{ status: 409, error: "HTTP 409: not a push connection", body: null }]);
    const { deps } = makeDeps({ local: fakeLocal({ http: new FakeHttp({ [URL_]: { body: VLLM_TEXT, contentType: "text/plain" } }), waitForStop: () => new Promise(() => undefined) }), poster });
    expect(await runCli(["login"], deps)).toBe(0);
    expect(await runCli(["local", "forward", "--engine", "vllm", "--connection", "conn_1"], deps)).toBe(1);
    expect(poster.calls).toHaveLength(1);
    expect(poster.calls[0]!.options.key).not.toMatch(/^afk_/);
    expect(poster.calls[0]!.options.key.length).toBeGreaterThan(0);
  });

  it("is listed in local --help", async () => {
    const { deps, out } = makeDeps({ local: fakeLocal() });
    expect(await runCli(["local", "forward", "--help"], deps)).toBe(0);
    expect(out.join("\n")).toMatch(/local forward --engine vllm\|sglang\|llama_cpp --connection ID/);
  });
});

describe("API address", () => {
  it("refuses http:// to another host and accepts https:// and loopback http://", async () => {
    const { checkApiBase } = await import("../src/app.js");
    expect(() => checkApiBase("http://api.example.test")).toThrow(/must use https/);
    expect(() => checkApiBase("ftp://api.example.test")).toThrow(/must use https/);
    expect(() => checkApiBase("not a url")).toThrow(/is not a URL/);
    for (const ok of ["https://www.aispendbook.com", "http://127.0.0.1:8011", "http://localhost:8011", "http://[::1]:8011"]) {
      expect(() => checkApiBase(ok)).not.toThrow();
    }
  });
});
