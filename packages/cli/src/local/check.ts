/**
 * `aispendbook local check`: is a local model server open to your network, or only to this machine?
 *
 * For each server port, it connects to 127.0.0.1, then to each non-internal IPv4 address of this machine
 * (from os.networkInterfaces), from that same address. A server bound to 127.0.0.1 refuses the second
 * kind; one bound to 0.0.0.0 or a LAN address accepts it, so other devices on the network can reach it
 * unless a firewall stops them (this check cannot see the firewall). Where the port is open, it sends one
 * read-only GET (/api/version, else /v1/models) to see whether the server answers without
 * authentication. Ollama binds 127.0.0.1 by default and documents OLLAMA_HOST=0.0.0.0 to expose it
 * (https://docs.ollama.com/faq); LM Studio requires no authentication by default
 * (https://lmstudio.ai/docs/developer/core/authentication).
 *
 * Read-only: nothing is changed, sent off the machine or stored. IPv6 addresses are not checked.
 */
import { LOCAL } from "../config.js";
import type { LocalHttp, SystemInfo } from "./detect.js";
import { defaultPorts, runtimeByPort } from "./runtimes.js";

export interface PortProbe {
  /** True when a TCP connection to host:port succeeds (from localAddress, when given). */
  canConnect(host: string, port: number, o: { localAddress?: string; timeoutMs: number }): Promise<boolean>;
}

export type Verdict = "open to your network" | "loopback only" | "not running";

export interface ExposedAddress {
  iface: string;
  address: string;
  open: boolean;
  /** true: answered the GET with 200; false: asked for credentials (401/403); null: unknown. */
  answersWithoutAuth: boolean | null;
}

export interface CheckFinding {
  port: number;
  runtime: string | null;
  loopback: boolean;
  addresses: ExposedAddress[];
  verdict: Verdict;
}

async function answersWithoutAuth(http: LocalHttp, address: string, port: number): Promise<boolean | null> {
  for (const path of ["/api/version", "/v1/models"]) {
    const r = await http.get(`http://${address}:${port}${path}`, { timeoutMs: LOCAL.probeTimeoutMs, maxBytes: 64 * 1024 });
    if (!r) continue;
    if (r.status === 200) return true;
    if (r.status === 401 || r.status === 403) return false;
  }
  return null;
}

export async function checkExposure(probe: PortProbe, http: LocalHttp, sys: SystemInfo, ports: number[]): Promise<CheckFinding[]> {
  const addrs = sys.ipv4Addresses();
  const out: CheckFinding[] = [];
  for (const port of ports) {
    const loopback = await probe.canConnect(LOCAL.probeHost, port, { timeoutMs: LOCAL.checkTimeoutMs });
    const addresses: ExposedAddress[] = [];
    for (const a of addrs) {
      const open = await probe.canConnect(a.address, port, { localAddress: a.address, timeoutMs: LOCAL.checkTimeoutMs });
      addresses.push({ ...a, open, answersWithoutAuth: open ? await answersWithoutAuth(http, a.address, port) : null });
    }
    const exposed = addresses.some((a) => a.open);
    out.push({
      port, runtime: runtimeByPort(port)?.name ?? null, loopback, addresses,
      verdict: exposed ? "open to your network" : loopback ? "loopback only" : "not running",
    });
  }
  return out;
}

/** The ports to check: those of the given URLs, else every documented default port. */
export function portsToCheck(urls: string[]): number[] {
  if (urls.length) {
    return [...new Set(urls.map((u) => {
      const x = new URL(u);
      return x.port ? Number(x.port) : x.protocol === "https:" ? 443 : 80;
    }))];
  }
  return [...new Set(defaultPorts().map((p) => p.port))];
}

export function formatCheck(findings: CheckFinding[], o: { urlsGiven: boolean; interfaces: number }): string {
  const shown = o.urlsGiven ? findings : findings.filter((f) => f.verdict !== "not running");
  const out: string[] = [];
  if (!shown.length) {
    out.push(`No model server is listening on the documented default ports (${findings.map((f) => f.port).join(", ")}). Pass --url for another port.`);
  }
  for (const f of shown) {
    const name = f.runtime ? `${f.runtime} port ${f.port}` : `Port ${f.port}`;
    if (f.verdict === "not running") {
      out.push(`${name}: not running (nothing accepts connections on it).`);
      continue;
    }
    if (f.verdict === "loopback only") {
      out.push(`${name}: loopback only. Only programs on this machine can reach it.`);
      continue;
    }
    const open = f.addresses.filter((a) => a.open);
    out.push(`${name}: OPEN TO YOUR NETWORK on ${open.map((a) => `${a.address}:${f.port} (${a.iface})`).join(", ")}.`);
    for (const a of open) {
      if (a.answersWithoutAuth === true) out.push(`  ${a.address}:${f.port} answers without authentication: anyone who can reach this address can use the model.`);
      else if (a.answersWithoutAuth === false) out.push(`  ${a.address}:${f.port} asks for credentials.`);
    }
    out.push("  A firewall may still block other devices; this check cannot see it. To limit it to this machine, bind the server to 127.0.0.1 (for Ollama: unset OLLAMA_HOST or set it to 127.0.0.1:11434).");
  }
  if (!o.interfaces) out.push("This machine has no non-loopback IPv4 address, so nothing can be open to a network.");
  out.push("Read-only: connection attempts and GET requests on this machine only. IPv6 is not checked.");
  return out.join("\n");
}
