/**
 * Fix round 3 (VERIFY2-R1): per-request token coverage, the workspace's own backdating window, "Sent" counts what
 * was posted, minutes at the parallel slots in the local report, the forwarder names its machine, and "other" is
 * not a tenant tag.
 */
import { describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { MinuteRecorder, type RequestTags } from "../src/local/busy.js";
import { machineId } from "../src/local/machine.js";
import { tagsFrom, validTenant } from "../src/local/proxy.js";
import { buildLocalReport } from "../src/local/report.js";
import { toSample } from "../src/local/sync.js";
import type { LocalHeartbeat } from "../src/local/store.js";
import type { PostResult } from "../src/sync.js";
import type { Identity } from "../src/workspace.js";
import { FakeWorkspace, makeDeps } from "./helpers.js";
import { fakeLocal } from "./local-fakes.js";

const NOW = Date.parse("2026-12-18T12:00:00Z");
const TARGET = "http://127.0.0.1:11434";
const at = (hhmmss: string) => Date.parse(`2026-12-18T${hhmmss}Z`);
const tags = (serviceClass: string | null = null, tenant: string | null = null): RequestTags => ({ serviceClass, tenant, priority: null });
const counted = { outcome: "ok" as const, status: 200, ttftMs: null, counts: { inputTokens: 10, outputTokens: 300, cachedInputTokens: null, loadMs: null, tpotMs: null, model: "gemma3" } };
const uncounted = { outcome: "ok" as const, status: 200, ttftMs: 120, counts: null };

function beat(t: number, deployment: string | null = "dep_1"): LocalHeartbeat {
  return { at: new Date(t).toISOString(), target: TARGET, deployment, upstream_up: true, runtime: "ollama", models_loaded: [], agent_version: "9.9.9", source: "ollama_proxy" };
}

describe("per-request token coverage", () => {
  it("one streamed request without usage among twenty leaves the other nineteen counted", () => {
    const r = new MinuteRecorder({ target: TARGET, deployment: "dep_1", source: "ollama_proxy" });
    for (let i = 0; i < 20; i++) {
      r.start(i, tags(), at("11:00:01") + i * 1000);
      r.end(i, i === 7 ? uncounted : counted, at("11:00:01") + i * 1000 + 500);
    }
    const [row] = r.drain(at("11:05:00")).filter((x) => x.kind === "class");
    const s = toSample("dep_1", row as never, undefined);
    expect(s).toMatchObject({ requests: 20, requests_without_counts: 1, not_reported: [], output_tokens: 19 * 300 });
  });

  it("a class-minute in which no request reported counts says so", () => {
    const r = new MinuteRecorder({ target: TARGET, deployment: "dep_1", source: "ollama_proxy" });
    r.start(1, tags(), at("11:00:01"));
    r.end(1, uncounted, at("11:00:02"));
    const [row] = r.drain(at("11:05:00")).filter((x) => x.kind === "class");
    expect(toSample("dep_1", row as never, undefined)).toMatchObject({ requests: 1, requests_without_counts: 1, not_reported: ["input_tokens", "output_tokens"] });
  });
});

class WindowWorkspace extends FakeWorkspace {
  constructor(private readonly days: number | null) {
    super();
  }
  override async whoami(api: string, token: string): Promise<Identity> {
    return { ...(await super.whoami(api, token)), credential: "ingestion_key", capacityBackdateDays: this.days };
  }
}

describe("local sync and the workspace's own window", () => {
  it("sends minutes as old as whoami says the workspace accepts (7 days), not the 3-day default", async () => {
    const local = fakeLocal({ now: NOW });
    for (const d of [5, 0.01]) await local.memory.appendHeartbeat(beat(NOW - d * 86_400_000));
    const bodies: { samples?: { minute: string }[] }[] = [];
    const poster = { post: async (b: unknown) => (bodies.push(b as never), { status: 200, error: null, body: { written: 2, ok: true } } as PostResult) };
    const { deps, out } = makeDeps({ local, poster, workspace: new WindowWorkspace(7) });
    expect(await runCli(["local", "sync", "--deployment", "dep_1", "--key", "afk_test"], deps)).toBe(0);
    expect(bodies[0]!.samples!.map((s) => s.minute)).toEqual(["2026-12-13T12:00:00Z", "2026-12-18T11:45:00Z"]);
    expect(out.join("\n")).not.toContain("older than the workspace accepts");
  });

  it("says how many samples it posted and how many were written, not how many it built", async () => {
    const local = fakeLocal({ now: NOW });
    for (const m of ["11:00:30", "11:01:30", "11:02:30", "11:03:30"]) await local.memory.appendHeartbeat(beat(at(m)));
    const refused: PostResult = { status: 422, error: "HTTP 422", body: { error: { code: "validation_failed", details: { oldest_accepted: "2026-12-18T10:51:00+00:00", max_age_days: 1 } } } };
    const results: PostResult[] = [refused, { status: 200, error: null, body: { written: 3 } }, { status: 200, error: null, body: { ok: true } }];
    const poster = { post: async () => results.shift()! };
    const { deps, out } = makeDeps({ local, poster, workspace: new WindowWorkspace(null) });
    expect(await runCli(["local", "sync", "--deployment", "dep_1", "--key", "afk_test"], deps)).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("Sent 3 capacity sample(s)");
    expect(text).toContain("Written: 3.");
    expect(text).toContain("older than the workspace accepts (1 days)");
  });
});

describe("local report --slots", () => {
  it("counts per hour the minutes with requests in flight at the parallel slots", async () => {
    const r = new MinuteRecorder({ target: TARGET, deployment: null, source: "ollama_proxy" });
    r.start(3, tags(), at("10:15:00"));
    r.end(3, counted, at("10:15:30"));
    r.start(1, tags(), at("11:20:00"));
    r.start(2, tags(), at("11:20:10"));
    r.end(1, counted, at("11:21:40"));
    r.end(2, counted, at("11:21:50"));
    const rows = r.drain(at("11:30:00"));
    const s = buildLocalReport(rows, [], { sinceMs: at("10:00:00"), nowMs: NOW, by: "hour", slots: 2 }).servers[0]!;
    expect(s.slots).toBe(2);
    expect(s.periods.map((p) => [p.period.slice(11, 16), p.minutes_at_slots])).toEqual([["10:00", 0], ["11:00", 2]]);
    // The capacity calculator reads both on each busiest hour: the minutes at the slots and the slots they count against.
    expect(s.busiest_hours[0]).toMatchObject({ period: "2026-12-18T11:00:00.000Z", minutes_at_slots: 2, slots: 2 });
    for (const h of s.busiest_hours) {
      expect(typeof h.minutes_at_slots).toBe("number");
      expect(h.minutes_at_slots).toBeGreaterThanOrEqual(0);
      expect(h.slots).toBe(2);
    }
    const none = buildLocalReport(rows, [], { sinceMs: at("10:00:00"), nowMs: NOW, by: "hour" }).servers[0]!;
    expect(none.slots).toBeNull();
    expect(none.periods.every((p) => p.minutes_at_slots === null && p.slots === null)).toBe(true);
    expect(none.busiest_hours.every((h) => h.minutes_at_slots === null && h.slots === null)).toBe(true);

    const local = fakeLocal({ now: NOW });
    await local.memory.appendRows(rows);
    const { deps, out } = makeDeps({ local });
    expect(await runCli(["local", "report", "--since", "2026-12-18", "--json", "--slots", "2"], deps)).toBe(0);
    const json = JSON.parse(out.join("\n")).servers[0];
    expect(json.slots).toBe(2);
    expect(json.busiest_hours[0]).toMatchObject({ minutes_at_slots: 2, slots: 2 });
    await expect(runCli(["local", "report", "--slots", "0"], makeDeps({ local }).deps)).resolves.toBe(2);
  });
});

describe("local forward --deployment", () => {
  it("names this machine in the push, the id the proxy on this machine sends for that deployment", async () => {
    const local = fakeLocal({ now: NOW, http: { get: async () => ({ status: 200, contentType: "text/plain", body: "vllm:num_requests_running 1\n" }) } });
    const { deps, out } = makeDeps({ local });
    expect(await runCli(["local", "forward", "--engine", "vllm", "--connection", "conn_1", "--deployment", "dep_1", "--dry-run"], deps)).toBe(0);
    const text = out.join("\n");
    const body = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    const id = machineId(await local.store("/nonexistent-state-dir").installId(), "dep_1");
    expect(body).toEqual({ snapshots: [expect.any(Object)], machine: id });
  });
});

describe("tenant tags", () => {
  it('"other" is the name tenants beyond the limit fold into, so it is not a tag', async () => {
    expect(validTenant("other")).toBeNull();
    expect(validTenant(" Other ")).toBeNull();
    expect(validTenant("acme")).toBe("acme");
    expect(tagsFrom({ "x-spendbook-tenant": "other" }, tags(null, "team-a"), true).tenant).toBe("team-a");
    const { deps } = makeDeps({ local: fakeLocal({ now: NOW }) });
    expect(await runCli(["local", "proxy", "--tenant", "other"], deps)).toBe(2);
  });
});
