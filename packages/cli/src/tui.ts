/**
 * Interactive view for `aispendbook` with no arguments in a terminal. Plain ANSI, no dependencies:
 * the sign-in and sync state, usage by tool, model or day over the last 30 days, and the coverage list.
 * Keys: t/m/d switch the grouping, r reloads, l signs in (browser), s syncs (after a dry run and a yes), q quits.
 */
import type { Readable, Writable } from "node:stream";

import type { App, SyncOutcome } from "./app.js";
import { formatCoverage, type Coverage } from "./coverage.js";
import { formatUsd } from "./pricing.js";
import type { Grouping, Report } from "./report.js";
import { formatProgress } from "./cli.js";
import { cmd } from "./command.js";

export interface TuiState {
  by: Grouping;
  since: string;
  report: (Report & { coverage: Coverage }) | null;
  signedIn: string | null; // "workspace (email)" or null
  credential: "oauth" | "ingestion_key" | null;
  lastSync: string | null;
  pendingSync: SyncOutcome | null; // dry run awaiting a yes
  message: string;
}

const BOLD = "\u001b[1m";
const DIM = "\u001b[2m";
const RESET = "\u001b[0m";
const CLEAR = "\u001b[2J\u001b[H";
const n = (v: number) => v.toLocaleString("en-US");

/** The whole screen as text (ANSI styles only, no cursor moves), so it can be tested. */
export function renderTui(s: TuiState, maxRows = 15): string {
  const out: string[] = [`${BOLD}AI Spendbook${RESET}  local AI coding usage`];
  out.push(s.signedIn
    ? `Signed in: ${s.signedIn}${s.credential === "ingestion_key" ? " (ingestion key)" : ""}`
    : `Not signed in: sync is off. Press l to sign in in your browser (or run ${cmd("login")} in another terminal, then press r).`);
  out.push(`Last sync: ${s.lastSync ?? "never"}`);
  out.push("");
  if (!s.report) {
    out.push("Reading local logs...");
  } else {
    const r = s.report;
    out.push(`${BOLD}Usage ${r.since} to ${r.until ?? "now"}, by ${r.by}${RESET}`);
    const rows = (r.by === "day" ? [...r.rows].reverse() : r.rows).slice(0, maxRows);
    const w = Math.max(r.by.length, ...rows.map((x) => x.key.length));
    out.push(`${DIM}${r.by.padEnd(w)}  ${"requests".padStart(9)}  ${"tokens".padStart(15)}  ${"cost (list)".padStart(12)}${RESET}`);
    for (const x of rows) {
      const cost = x.unpricedRequests === x.requests ? "unpriced" : formatUsd(x.costMicros) + (x.unpricedRequests ? " *" : "");
      out.push(`${x.key.padEnd(w)}  ${n(x.requests).padStart(9)}  ${n(x.totalTokens).padStart(15)}  ${cost.padStart(12)}`);
    }
    if (r.rows.length > rows.length) out.push(`${DIM}(${r.rows.length - rows.length} more; ${cmd(`report --by ${r.by}`)} shows all)${RESET}`);
    out.push(`Total: ${n(r.totals.requests)} requests, ${n(r.totals.totalTokens)} tokens, ${formatUsd(r.totals.costMicros)} API-equivalent cost at list prices (estimate, not a bill).`);
    out.push("");
    out.push(formatCoverage(r.coverage));
  }
  if (s.pendingSync) {
    const p = s.pendingSync;
    out.push("", `${BOLD}Send ${n(p.events)} record(s) since ${p.since} to ${p.endpoint}? (y/n)${RESET}`,
      `${DIM}Counts only, estimates at list prices, stable ids (re-sending never double counts).${RESET}`);
  }
  if (s.message) out.push("", s.message);
  out.push("", `${DIM}t tool  m model  d day  r reload  ${s.signedIn ? "" : "l sign in  "}s sync  q quit${RESET}`);
  return out.join("\n");
}

export async function loadState(app: App, s: TuiState): Promise<TuiState> {
  const [report, auth, lastSync] = await Promise.all([
    app.report({ since: s.since, by: s.by, source: null }),
    app.credential().catch(() => null),
    app.lastSync(),
  ]);
  let signedIn: string | null = null;
  if (auth) {
    try {
      const id = await app.whoami();
      signedIn = id ? `${id.orgName ?? id.orgId}${id.email ? ` (${id.email})` : ""}` : null;
    } catch {
      signedIn = `${app.config.apiBase} (could not reach the server)`;
    }
  }
  return { ...s, report, signedIn, credential: auth?.kind ?? null, lastSync };
}

/** Runs until q, Ctrl+C or the input closes. */
export async function runTui(
  app: App,
  input: Readable & { setRawMode?: (on: boolean) => void },
  output: Writable,
  login?: () => Promise<number>,
): Promise<number> {
  let state: TuiState = { by: "tool", since: "30d", report: null, signedIn: null, credential: null, lastSync: null, pendingSync: null, message: "" };
  const draw = () => output.write(CLEAR + renderTui(state, Math.max(5, ((output as { rows?: number }).rows ?? 40) - 30)) + "\n");
  const reload = async (message = "") => {
    state = { ...state, message: state.report ? "Reading local logs..." : "" };
    draw();
    try {
      state = { ...(await loadState(app, state)), message };
    } catch (e) {
      state = { ...state, message: `Error: ${(e as Error).message}` };
    }
    draw();
  };
  input.setRawMode?.(true);
  input.resume();
  await reload();
  return new Promise<number>((resolve) => {
    const stop = (code: number) => {
      input.setRawMode?.(false);
      input.pause();
      input.off("data", onKey);
      output.write("\n");
      resolve(code);
    };
    let busy = false;
    const onKey = async (buf: Buffer) => {
      const key = buf.toString();
      if (key === "q" || key === "\u0003") return stop(0);
      if (busy) return;
      busy = true;
      try {
        if (state.pendingSync) {
          const go = key === "y" || key === "Y";
          state = { ...state, pendingSync: null, message: go ? "Sending..." : "Sync cancelled." };
          draw();
          if (go) {
            try {
              const o = await app.sync({
                source: null, plainProjectNames: false, dryRun: false,
                onProgress: (p) => {
                  state = { ...state, message: formatProgress(p) };
                  draw();
                },
              });
              const r = o.result;
              await reload(r ? `Sent: ${r.accepted} written, ${r.duplicates + r.crossSourceDuplicates} already in the workspace, ${r.rejected} rejected.${r.error ? ` Stopped: ${r.error}` : ""}` : "Nothing to send.");
            } catch (e) {
              state = { ...state, message: `Sync failed: ${(e as Error).message}` };
              draw();
            }
          }
        } else if (key === "t" || key === "m" || key === "d") {
          state = { ...state, by: key === "t" ? "tool" : key === "m" ? "model" : "day" };
          await reload();
        } else if (key === "r") {
          await reload();
        } else if (key === "l" && login && !state.signedIn) {
          // Hand the terminal to the browser sign-in (it prints the URL and waits), then come back.
          input.setRawMode?.(false);
          output.write(CLEAR);
          let ok = false;
          try {
            ok = (await login()) === 0;
          } catch (e) {
            output.write(`Sign-in failed: ${(e as Error).message}\n`);
          }
          input.setRawMode?.(true);
          input.resume();
          await reload(ok ? "Signed in. Press s to send your usage." : "Not signed in. Press l to try again.");
        } else if (key === "s") {
          if (!state.credential) {
            state = { ...state, message: "Sign in first: press l (nothing is synced anonymously)." };
            draw();
          } else {
            const dry = await app.sync({ source: null, plainProjectNames: false, dryRun: true });
            state = { ...state, pendingSync: dry, message: "" };
            draw();
          }
        }
      } finally {
        busy = false;
      }
    };
    input.on("data", onKey);
    input.on("end", () => stop(0));
  });
}
