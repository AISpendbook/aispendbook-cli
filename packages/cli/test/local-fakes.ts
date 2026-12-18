import type { PortProbe } from "../src/local/check.js";
import type { LocalDeps } from "../src/local/command.js";
import type { HttpGetResult, LocalHttp, SystemInfo } from "../src/local/detect.js";
import { NodeLocalHttp, NodePortProbe } from "../src/local/node.js";
import { MemoryLocalStore } from "../src/local/store.js";

/** Answers GETs from a map of URL -> response; anything else is "not reachable". */
export class FakeHttp implements LocalHttp {
  readonly calls: string[] = [];
  constructor(readonly routes: Record<string, Partial<HttpGetResult> & { body: string }> = {}) {}
  async get(url: string): Promise<HttpGetResult | null> {
    this.calls.push(url);
    const r = this.routes[url];
    return r ? { status: 200, contentType: "application/json", ...r } : null;
  }
}

export class FakeSystem implements SystemInfo {
  constructor(private readonly addrs: { iface: string; address: string }[] = [], private readonly os = "darwin") {}
  totalMemBytes() {
    return 32 * 1024 ** 3;
  }
  platform() {
    return this.os;
  }
  arch() {
    return "arm64";
  }
  cpuModel() {
    return "Apple M4";
  }
  cpuCount() {
    return 10;
  }
  ipv4Addresses() {
    return this.addrs;
  }
}

export class FakeProbe implements PortProbe {
  constructor(private readonly open: Set<string>) {}
  async canConnect(host: string, port: number): Promise<boolean> {
    return this.open.has(`${host}:${port}`);
  }
}

export interface Ticker {
  timers: { ms: number; fn: () => void }[];
  tick(ms: number): void;
}

export function fakeLocal(o: Partial<LocalDeps> & { store?: MemoryLocalStore; now?: number } = {}): LocalDeps & { memory: MemoryLocalStore; ticker: Ticker } {
  const memory = o.store ?? new MemoryLocalStore();
  const ticker: Ticker = {
    timers: [],
    tick(ms) {
      for (const t of this.timers) if (ms % t.ms === 0) t.fn();
    },
  };
  return {
    http: new FakeHttp(),
    system: new FakeSystem(),
    probe: new FakeProbe(new Set()),
    store: () => memory,
    nowMs: () => o.now ?? Date.parse("2026-12-18T12:00:00Z"),
    sleep: async () => undefined,
    waitForStop: async () => undefined,
    every: (ms, fn) => {
      const t = { ms, fn };
      ticker.timers.push(t);
      return () => {
        ticker.timers = ticker.timers.filter((x) => x !== t);
      };
    },
    ...o,
    memory,
    ticker,
  };
}

/** Real network implementations, for tests against servers started in the test. */
export const realNet = { http: new NodeLocalHttp(), probe: new NodePortProbe() };
