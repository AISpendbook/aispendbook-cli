/**
 * Machine ids, unknown token counts, and the air-gap file (`local sync --to-file`): its exact format and a
 * digest recomputed independently, in JavaScript and (when python3 is installed) with Python's json.dumps,
 * the way the workspace's import checks it.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { MinuteRecorder, type RequestTags } from "../src/local/busy.js";
import { CAPACITY_SAMPLE_FIELDS, HEARTBEAT_FIELDS } from "../src/local/contract.js";
import { machineId } from "../src/local/machine.js";
import { buildExport, canonicalJson } from "../src/local/sync.js";
import { makeDeps, RecordingPoster } from "./helpers.js";
import { fakeLocal } from "./local-fakes.js";

const NOW = Date.parse("2026-12-18T12:00:00Z");
const TARGET = "http://127.0.0.1:11434";
const at = (t: string) => Date.parse(`2026-12-18T${t}Z`);
const tags: RequestTags = { serviceClass: null, tenant: null, priority: null };

async function seeded(withoutCounts = false) {
  const local = fakeLocal({ now: NOW });
  const r = new MinuteRecorder({ target: TARGET, deployment: "dep_1", source: "local_agent" });
  r.start(1, tags, at("11:00:05"));
  r.end(1, { outcome: "ok", status: 200, ttftMs: 120, counts: { inputTokens: 10, outputTokens: 20, cachedInputTokens: null, loadMs: null, tpotMs: null, model: "qwen3" } }, at("11:00:20"));
  r.start(2, tags, at("11:01:05"));
  // A streamed OpenAI-compatible response without include_usage: no counts.
  r.end(2, { outcome: "ok", status: 200, ttftMs: 90, counts: withoutCounts ? null : { inputTokens: 1, outputTokens: 1, cachedInputTokens: null, loadMs: null, tpotMs: null, model: "qwen3" } }, at("11:01:20"));
  await local.memory.appendRows(r.drain(at("11:05:00")));
  for (const t of ["11:00:01", "11:00:31", "11:01:01", "11:02:01"]) {
    await local.memory.appendHeartbeat({ at: new Date(at(t)).toISOString(), target: TARGET, deployment: "dep_1", upstream_up: true, runtime: "vllm", models_loaded: ["/Users/jane/models/qwen3"], agent_version: "9.9.9", source: "local_agent" });
  }
  return local;
}

function samplesOf(poster: RecordingPoster): Record<string, unknown>[] {
  return poster.calls.filter((c) => c.options.path === "/api/v1/ingest/capacity").flatMap((c) => (c.body as { samples: Record<string, unknown>[] }).samples);
}

describe("machine id and unknown token counts", () => {
  it("every sample and the heartbeat carry this install's hashed machine id, stable across syncs", async () => {
    const local = await seeded();
    const poster = new RecordingPoster({ status: 200, error: null, body: { written: 1 } });
    const { deps } = makeDeps({ local, poster, env: { AISPENDBOOK_INGESTION_KEY: "afk_test_secret" } });
    expect(await runCli(["local", "sync", "--deployment", "dep_1", "--api", "https://api.example.test"], deps)).toBe(0);
    const id = machineId(local.memory.install, "dep_1");
    expect(id).toMatch(/^m_[0-9a-f]{24}$/);
    const samples = samplesOf(poster);
    expect(samples.length).toBeGreaterThan(0);
    for (const s of samples) expect(s.machine).toBe(id);
    expect((poster.calls.at(-1)!.body as { machine: string }).machine).toBe(id);
    // Another deployment from the same install gets another id: nothing links the two.
    expect(machineId(local.memory.install, "dep_2")).not.toBe(id);
  });

  it("a minute with a response without token counts says input and output are unknown, not zero", async () => {
    const local = await seeded(true);
    const poster = new RecordingPoster({ status: 200, error: null, body: { written: 1 } });
    const { deps } = makeDeps({ local, poster, env: { AISPENDBOOK_INGESTION_KEY: "afk_test_secret" } });
    expect(await runCli(["local", "sync", "--deployment", "dep_1", "--api", "https://api.example.test"], deps)).toBe(0);
    const byMinute = Object.fromEntries(samplesOf(poster).map((s) => [s.minute, s]));
    expect(byMinute["2026-12-18T11:00:00Z"]!.not_reported).toEqual([]);
    expect(byMinute["2026-12-18T11:01:00Z"]!.not_reported).toEqual(["input_tokens", "output_tokens"]);
  });
});

describe("local sync --to-file", () => {
  it("writes the samples and the heartbeats of each minute in the published format, sends nothing", async () => {
    const local = await seeded();
    const poster = new RecordingPoster();
    const { deps, out, fs } = makeDeps({ local, poster });
    expect(await runCli(["local", "sync", "--deployment", "dep_1", "--to-file", "/tmp/fx1/export.json"], deps)).toBe(0);
    expect(poster.calls).toHaveLength(0); // nothing sent, and no credential needed
    const text = fs.written.get("/tmp/fx1/export.json")!;
    const exp = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(exp)).toEqual(["format", "created_at", "deployment_id", "samples", "heartbeats", "sha256"]);
    expect(exp).toMatchObject({ format: "aispendbook.capacity.v1", created_at: "2026-12-18T12:00:00Z", deployment_id: "dep_1" });
    const samples = exp.samples as Record<string, unknown>[];
    const beats = exp.heartbeats as Record<string, unknown>[];
    for (const s of samples) expect(Object.keys(s)).toEqual([...CAPACITY_SAMPLE_FIELDS]);
    for (const b of beats) expect(Object.keys(b)).toEqual([...HEARTBEAT_FIELDS]);
    expect(beats.map((b) => b.at)).toEqual(["2026-12-18T11:00:31Z", "2026-12-18T11:01:01Z", "2026-12-18T11:02:01Z"]);
    expect(beats[0]!.models_loaded).toEqual(["qwen3"]); // the path is cut to its file name
    expect(out.join("\n")).toMatch(/Nothing was sent/);
    expect(out.join("\n")).toContain(exp.sha256 as string);
    // A second export continues from the first (with the overlap), into a new file only.
    expect(await runCli(["local", "sync", "--deployment", "dep_1", "--to-file", "/tmp/fx1/export.json"], deps)).toBe(2);
  });

  it("the digest is SHA-256 of the canonical JSON without the sha256 field, recomputed independently", async () => {
    const local = await seeded();
    const { deps, fs } = makeDeps({ local });
    await runCli(["local", "sync", "--deployment", "dep_1", "--to-file", "/tmp/fx1/d.json"], deps);
    const exp = JSON.parse(fs.written.get("/tmp/fx1/d.json")!) as Record<string, unknown>;
    const { sha256, ...body } = exp;
    // An independent canonical form: keys sorted recursively, no spaces.
    const sortDeep = (v: unknown): unknown => (Array.isArray(v) ? v.map(sortDeep)
      : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sortDeep((v as Record<string, unknown>)[k])])) : v);
    const canonical = JSON.stringify(sortDeep(body));
    expect(canonicalJson(body)).toBe(canonical);
    expect(sha256).toBe(createHash("sha256").update(canonical, "utf8").digest("hex"));
    // Non-ASCII stays as it is (ensure_ascii=False), so the digest is over the same UTF-8 bytes in Python.
    const odd = buildExport("dép_ü", [], [], NOW);
    expect(canonicalJson({ ...odd, sha256: undefined })).toContain("dép_ü");
  });

  const py = spawnSync("python3", ["--version"], { encoding: "utf8" });
  it.skipIf(py.status !== 0)("Python's json.dumps(sort_keys, separators, ensure_ascii=False) gives the same digest", async () => {
    const local = await seeded();
    const { deps, fs } = makeDeps({ local });
    await runCli(["local", "sync", "--deployment", "dep_1", "--to-file", "/tmp/fx1/p.json"], deps);
    const text = fs.written.get("/tmp/fx1/p.json")!;
    const code = [
      "import hashlib, json, sys",
      "o = json.loads(sys.stdin.read())",
      "d = o.pop('sha256')",
      "c = json.dumps(o, sort_keys=True, separators=(',', ':'), ensure_ascii=False)",
      "print('ok' if hashlib.sha256(c.encode('utf-8')).hexdigest() == d else 'mismatch')",
    ].join("\n");
    const r = spawnSync("python3", ["-I", "-c", code], { input: text, encoding: "utf8" });
    expect(r.stdout.trim()).toBe("ok");
  });
});

describe("the backdating window", () => {
  it("a sync never sends minutes older than the workspace accepts, says so, and the file export still has them", async () => {
    const local = await seeded();
    const later = NOW + 4 * 86_400_000; // four days after the measurements
    const poster = new RecordingPoster({ status: 200, error: null, body: { written: 0 } });
    const { deps, out } = makeDeps({ local: { ...local, nowMs: () => later }, poster, env: { AISPENDBOOK_INGESTION_KEY: "afk_test_secret" } });
    expect(await runCli(["local", "sync", "--deployment", "dep_1", "--api", "https://api.example.test"], deps)).toBe(0);
    expect(samplesOf(poster)).toEqual([]);
    expect(out.join("\n")).toMatch(/older than the workspace accepts \(3 days\) were not sent.*--to-file/);
    const { deps: d2, fs } = makeDeps({ local: { ...local, nowMs: () => later } });
    expect(await runCli(["local", "sync", "--deployment", "dep_1", "--to-file", "/tmp/fx1/late.json"], d2)).toBe(0);
    expect((JSON.parse(fs.written.get("/tmp/fx1/late.json")!) as { samples: unknown[] }).samples.length).toBeGreaterThan(0);
  });
});
