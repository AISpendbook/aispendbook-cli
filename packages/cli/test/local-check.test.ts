import { afterEach, describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { checkExposure } from "../src/local/check.js";
import { NodeSystemInfo } from "../src/local/node.js";
import { makeDeps } from "./helpers.js";
import { FakeHttp, FakeProbe, FakeSystem, fakeLocal, realNet } from "./local-fakes.js";
import { startServer } from "./local-helpers.js";

const LAN = [{ iface: "en0", address: "192.168.1.20" }];

describe("check logic", () => {
  it("open to the network, answering without authentication: exit 1", async () => {
    const local = fakeLocal({
      system: new FakeSystem(LAN),
      probe: new FakeProbe(new Set(["127.0.0.1:11434", "192.168.1.20:11434"])),
      http: new FakeHttp({ "http://192.168.1.20:11434/api/version": { body: '{"version":"0.13.0"}' } }),
    });
    const { deps, out } = makeDeps({ local });
    expect(await runCli(["local", "check"], deps)).toBe(1);
    const t = out.join("\n");
    expect(t).toMatch(/Ollama port 11434: OPEN TO YOUR NETWORK on 192\.168\.1\.20:11434 \(en0\)/);
    expect(t).toMatch(/answers without authentication/);
    expect(t).not.toMatch(/port 1234/); // nothing listens there: not shown
  });

  it("loopback only: exit 0", async () => {
    const local = fakeLocal({ system: new FakeSystem(LAN), probe: new FakeProbe(new Set(["127.0.0.1:11434"])) });
    const { deps, out } = makeDeps({ local });
    expect(await runCli(["local", "check"], deps)).toBe(0);
    expect(out.join("\n")).toMatch(/Ollama port 11434: loopback only/);
  });

  it("asks for credentials", async () => {
    const f = await checkExposure(new FakeProbe(new Set(["127.0.0.1:1234", "192.168.1.20:1234"])), new FakeHttp({
      "http://192.168.1.20:1234/v1/models": { body: "", status: 401 },
    }), new FakeSystem(LAN), [1234]);
    expect(f[0]).toMatchObject({ verdict: "open to your network", addresses: [{ open: true, answersWithoutAuth: false }] });
  });

  it("--url checks that port and reports it even when nothing runs", async () => {
    const { deps, out } = makeDeps({ local: fakeLocal({ system: new FakeSystem(LAN) }) });
    expect(await runCli(["local", "check", "--url", "http://127.0.0.1:7777", "--json"], deps)).toBe(0);
    expect(JSON.parse(out.join("\n")).findings).toEqual([{ port: 7777, runtime: null, loopback: false, addresses: [{ iface: "en0", address: "192.168.1.20", open: false, answersWithoutAuth: null }], verdict: "not running" }]);
  });
});

const lan = new NodeSystemInfo().ipv4Addresses();

describe.skipIf(!lan.length)("check against real servers on this machine", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  it("a server bound to 127.0.0.1 is loopback only", async () => {
    const s = await startServer((_q, r) => r.end("{}"), "127.0.0.1");
    cleanups.push(() => s.close());
    const f = await checkExposure(realNet.probe, realNet.http, new NodeSystemInfo(), [s.port]);
    expect(f[0]!.verdict).toBe("loopback only");
  });

  it("a server bound to 0.0.0.0 is open to the network and answers without authentication", async () => {
    const s = await startServer((req, r) => {
      r.writeHead(req.url === "/api/version" ? 200 : 404, { "content-type": "application/json" });
      r.end('{"version":"0.13.0"}');
    }, "0.0.0.0");
    cleanups.push(() => s.close());
    const f = await checkExposure(realNet.probe, realNet.http, new NodeSystemInfo(), [s.port]);
    expect(f[0]!.verdict).toBe("open to your network");
    expect(f[0]!.addresses.some((a) => a.open && a.answersWithoutAuth === true)).toBe(true);
  });
});
