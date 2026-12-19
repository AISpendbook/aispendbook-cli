/**
 * The signed-in workspace's CLI endpoints (services/api/app/api/cli.py): who the credential acts for,
 * and the coverage list sent after each sync (which tools report, and when they last synced).
 */
import { DEFAULTS } from "./config.js";
import type { Coverage } from "./coverage.js";
import type { HttpClient } from "./types.js";

export interface Identity {
  orgId: string;
  orgName: string | null;
  email: string | null;
  role: string | null;
  scopes: string[];
  credential: "oauth" | "ingestion_key";
  /** An ingestion key limited to these deployments or connections; null when not limited (or unknown). */
  deploymentIds?: string[] | null;
  connectionIds?: string[] | null;
  expiresAt?: string | null;
  /** How many days back the workspace accepts a capacity sample (capacity_backdate_days). */
  capacityBackdateDays?: number | null;
}

export interface CoverageBody {
  sdk: { name: string; version: string };
  tools: {
    tool: string;
    name: string;
    kind: "local log" | "import" | "installed, no tokens";
    status: "reporting" | "no_records" | "not_found" | "installed_no_tokens";
    records: number;
    last_record_at: string | null;
  }[];
}

export interface WorkspaceApi {
  whoami(apiBase: string, token: string): Promise<Identity>;
  postCoverage(apiBase: string, token: string, body: CoverageBody): Promise<string | null>; // error text or null
}

export function coverageBody(c: Coverage, lastRecordAt: Record<string, string | null>, version: string): CoverageBody {
  return {
    sdk: { name: DEFAULTS.sdkName, version },
    tools: [
      ...c.tools.map((t) => ({
        tool: t.tool, name: t.name, kind: t.kind,
        status: (t.records > 0 ? "reporting" : t.found ? "no_records" : "not_found") as CoverageBody["tools"][number]["status"],
        records: t.records, last_record_at: lastRecordAt[t.tool] ?? null,
      })),
      ...c.installedWithoutTokens.map((t) => ({
        tool: t.tool, name: t.name, kind: "installed, no tokens" as const, status: "installed_no_tokens" as const, records: 0, last_record_at: null,
      })),
    ],
  };
}

const strings = (v: unknown): string[] | null => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : null);

export class HttpWorkspaceApi implements WorkspaceApi {
  constructor(private readonly http: HttpClient) {}

  async whoami(apiBase: string, token: string): Promise<Identity> {
    const res = await this.http(`${apiBase}${DEFAULTS.whoamiPath}`, { method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" } });
    const text = await res.text();
    if (res.status !== 200) throw new Error(`${apiBase}${DEFAULTS.whoamiPath}: HTTP ${res.status}`);
    const b = JSON.parse(text) as Record<string, unknown>;
    const s = (k: string) => (typeof b[k] === "string" ? (b[k] as string) : null);
    return {
      orgId: s("org_id") ?? "", orgName: s("org_name"), email: s("email"), role: s("role"),
      scopes: Array.isArray(b.scopes) ? b.scopes.filter((x): x is string => typeof x === "string") : [],
      credential: b.credential === "ingestion_key" ? "ingestion_key" : "oauth",
      deploymentIds: strings(b.deployment_ids), connectionIds: strings(b.connection_ids), expiresAt: s("expires_at"),
      capacityBackdateDays: typeof b.capacity_backdate_days === "number" ? b.capacity_backdate_days : null,
    };
  }

  async postCoverage(apiBase: string, token: string, body: CoverageBody): Promise<string | null> {
    try {
      const res = await this.http(`${apiBase}${DEFAULTS.coveragePath}`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(body),
      });
      await res.text();
      return res.status >= 200 && res.status < 300 ? null : `HTTP ${res.status}`;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }
}
