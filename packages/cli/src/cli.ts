/** Command-line entry: argument parsing and the commands. */
import { readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { parseArgs } from "node:util";

import { join } from "node:path";

import { App, formatSentRows, UsageError, type AppDeps, type SyncOutcome, type SyncProgress } from "./app.js";
import { AuthService } from "./auth.js";
import { SECRET_ACCOUNTS } from "./secrets.js";
import { auditCaching, formatAudit } from "./cache-audit.js";
import { compareUsage, formatComparison, toSavingsSummary, type ComparePeriods } from "./compare.js";
import { formatCoverage } from "./coverage.js";
import { DEFAULTS, ENV, loadConfig } from "./config.js";
import { McpServer, type UsageQuery, type UsageService } from "./mcp.js";
import { localDay, parseDay, parseRange, type DateRange } from "./range.js";
import { collectUsage, formatTable, GROUPINGS, PRICE_BASIS, type Grouping } from "./report.js";
import { FileSavingsState, FileSkillInstaller } from "./savings.js";
import { ClaudePromptChainSource } from "./sources/claude-prefix.js";
import type { ComparisonPoster } from "./sync.js";
import { TOOLS, type Output, type ToolId } from "./types.js";
import { cmd, INSTALLED_COMMAND } from "./command.js";
import { nodeLocalDeps, runLocal, type LocalDeps } from "./local/command.js";
import { runRateCard } from "./ratecard.js";
import type { Identity } from "./workspace.js";

export interface CliDeps extends AppDeps {
  poster: ComparisonPoster;
  /** The savings skill folder that `skill install` copies (holds SKILL.md). */
  skillSourceDir: string;
  output: Output;
  stdin: Readable;
  stdout: Writable;
  /** True when stdin and stdout are a terminal: running with no arguments opens the TUI. */
  interactive: boolean;
  /** The interactive TUI; absent in tests and non-terminal runs. */
  tui?: (app: App, login: () => Promise<number>) => Promise<number>;
  /** `aispendbook local`: HTTP, system, store and timers; Node.js implementations when absent. */
  local?: LocalDeps;
}

export function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
  } catch {
    return "0.0.0";
  }
}

export const HELP = `aispendbook: token usage and API-equivalent cost of your AI coding tools, from their local logs.

Usage:
  aispendbook                Interactive view (in a terminal): coverage, usage, sync and sign-in state
  aispendbook report [--since 7d|YYYY-MM-DD] [--until YYYY-MM-DD] [--by day|project|model|tool]
                     [--source TOOL[,TOOL]] [--json]
  aispendbook doctor [--since ${DEFAULTS.doctorSince}] [--json]    Which tools were found and what was counted
  aispendbook import FILE [--json]       Add an official usage export (format detected from the file)
  aispendbook login [--api URL] | logout | whoami
  aispendbook key save < key.txt | key clear | key status   An ingestion key in the OS keychain
  aispendbook sync   [--since 30d|YYYY-MM-DD] [--source ...] [--project-names hashed|plain] [--dry-run]
                     [--key afk_...] [--api URL]
  aispendbook report --compare [--split YYYY-MM-DD|ISO time | --marker NAME | --before A..B --after C..D]
                     [--window ${DEFAULTS.compareWindowDays}] [--min-sessions ${DEFAULTS.compareMinSessions}] [--source ...] [--json]
                     [--sync [--key afk_...] [--api URL] [--label TEXT]]
  aispendbook cache-audit [--since 30d|YYYY-MM-DD] [--until YYYY-MM-DD] [--json]
  aispendbook skill install|uninstall|status [--dir PATH]
  aispendbook marker add NAME [--at YYYY-MM-DD|ISO time] | marker list | marker remove NAME
  aispendbook mcp    Local MCP server on stdin/stdout (tools: my_local_ai_usage, sync_local_ai_usage)
  aispendbook local [status|proxy|report|sync|check|fields|forward]   Local model servers (Ollama, llama.cpp,
                     vLLM, SGLang, LM Studio): what runs, how busy, tokens served; forward sends an engine's
                     /metrics to its workspace connection. aispendbook local --help for details.
  aispendbook rate-card push --gateway litellm|langfuse --url URL --rate-card ID ...   Write a rate card price to a
                     gateway on your network (dry run first). aispendbook rate-card --help for details.
  aispendbook --help | --version

Local logs read (real token counts recorded by each tool): Claude Code (~/.claude/projects, or
$${ENV.claudeConfigDir}), OpenAI Codex CLI and IDE extension (~/.codex, or $${ENV.codexHome}), Gemini CLI
(~/.gemini/tmp, or $${ENV.geminiHome}/.gemini/tmp), opencode (~/.local/share/opencode, or $${ENV.xdgDataHome}),
goose (~/.local/share/goose/sessions, or $${ENV.goosePathRoot}) and Cline 4.x (~/.cline/data/sessions).
--source takes those ids and the import ids (${TOOLS.join(", ")}).
Tools that keep no token counts locally (Cursor, GitHub Copilot, Windsurf, Kiro, Antigravity, Zed,
Continue, Roo Code) are listed under every report with how to get their numbers.

report  Reads local logs and imports only and never uploads. --since defaults to ${DEFAULTS.reportSince} (today and
        the 6 days before). --until names the last day included. A coverage summary follows the table.
import  Cursor usage CSV, GitHub AI usage report CSV, Anthropic usage report JSON (Admin API) and OpenAI
        completions usage JSON. Records are labelled with their source and kept in the state directory;
        importing the same export again adds nothing.
login   Signs in through your browser (OAuth with PKCE, redirect to 127.0.0.1) and keeps the token in the OS
        keychain (macOS keychain, or secret-tool on Linux), else in auth.json in $${ENV.home} (default
        ~/${DEFAULTS.stateDirName}), readable by you only, and says which. logout revokes and removes it.
key     Saves an ingestion key in the OS keychain (else a 0600 file, and says so), read from stdin or
        $${ENV.ingestionKey}, never from the command line. Commands use it when no --key or $${ENV.ingestionKey}
        is given. On a machine that only sends capacity samples, save a key scoped to that deployment
        (Settings, API keys, Capacity agent): one key per machine.
sync    Sends counts only (no prompts, code or messages) to the signed-in workspace ({api}${DEFAULTS.ingestPath}),
        one record per request with a stable id, so running it again never counts twice. Prints what was sent
        per day, tool and model. Values are estimates from local logs at list prices, not billed amounts.
        --key (or $${ENV.ingestionKey}) uses an ingestion key instead of the sign-in. Project names are
        hashed unless --project-names plain. Without --since it starts ${DEFAULTS.syncOverlapDays} day before the last sync,
        or ${DEFAULTS.firstSyncSince} back on the first run. --dry-run shows what would be sent.
--compare  Splits sessions at the savings skill install (default), a marker, or --split, using
        --window days on each side; or compares --before and --after date ranges. Below --min-sessions on
        either side it says "not enough data". Differences are observations, not savings: the work differs.
cache-audit  Claude Code only. Hashes message chains in memory to find prompts repeated from an earlier
        request, and counts repeated tokens read from cache, billed at full price or written again,
        with an estimated saving at dated list prices. Nothing is uploaded or printed but totals.
mcp     For Claude Code, Codex, Cursor and other local MCP clients. Remote connectors in Claude.ai or
        ChatGPT run in the cloud and cannot read this computer's logs.
skill   Copies the savings skill to ~/${DEFAULTS.skillsDir}/${DEFAULTS.skillName} (or --dir) and records the time
        in ${DEFAULTS.savingsFileName} in the state directory, for --compare.

${PRICE_BASIS}
`;


function tools(values: string[] | undefined): ToolId[] | null {
  if (!values?.length) return null;
  const list = values.flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
  for (const t of list) if (!(TOOLS as readonly string[]).includes(t)) throw new UsageError(`--source must be one of ${TOOLS.join(", ")}`);
  return list as ToolId[];
}

function grouping(v: string | undefined): Grouping {
  const by = v ?? "day";
  if (!(GROUPINGS as readonly string[]).includes(by)) throw new UsageError(`--by must be one of ${GROUPINGS.join(", ")}`);
  return by as Grouping;
}

function makeService(deps: CliDeps): UsageService {
  return {
    report: (q: UsageQuery) => new App(deps).report(q),
    sync: async (q) => {
      const o = await new App(deps).sync({ since: q.since, source: q.source, plainProjectNames: false, dryRun: q.dryRun });
      return { text: formatSync(o), outcome: o };
    },
  };
}

const DAY_MS = 86_400_000;

/** A point in time: YYYY-MM-DD (start of that local day), Nd, or an ISO timestamp with a time. */
function parsePoint(value: string, now: Date, flag: string): Date {
  if (/^\d{4}-\d{2}-\d{2}T/.test(value.trim())) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) throw new UsageError(`${flag} is not a valid time: "${value}"`);
    return d;
  }
  try {
    return parseDay(value, now, flag);
  } catch (e) {
    throw new UsageError((e as Error).message);
  }
}

function parseSpan(value: string, now: Date, flag: string): DateRange & { until: Date } {
  const [a, b] = value.split("..");
  if (!a || !b) throw new UsageError(`${flag} must look like 2026-10-01..2026-10-31`);
  const r = parseRange(a, b, now);
  return { since: r.since, until: r.until as Date };
}

function positiveInt(v: string | undefined, fallback: number, flag: string): number {
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`${flag} must be a whole number of at least 1`);
  return n;
}

async function comparePeriods(values: Record<string, string | boolean | string[] | undefined>, deps: CliDeps): Promise<ComparePeriods> {
  const now = deps.clock.now();
  const str = (k: string) => values[k] as string | undefined;
  if (str("before") || str("after")) {
    if (!str("before") || !str("after")) throw new UsageError("--before and --after go together");
    const before = parseSpan(str("before")!, now, "--before");
    const after = parseSpan(str("after")!, now, "--after");
    if (after.since < before.until) throw new UsageError("--after must start after --before ends");
    return { before, after: { ...after, until: after.until > now ? now : after.until }, splitAt: null, splitSource: "date ranges" };
  }
  const state = await new FileSavingsState(deps.fs, loadConfig(deps.env, deps.home).stateDir).load();
  let split: Date;
  let source: string;
  let end = now;
  if (str("split")) {
    split = parsePoint(str("split")!, now, "--split");
    source = "split";
  } else if (str("marker")) {
    const at = state.markers[str("marker")!];
    if (!at) throw new UsageError(`No marker named "${str("marker")}". Set one with: ${cmd("marker add NAME")}`);
    split = new Date(at);
    source = `marker ${str("marker")}`;
  } else if (state.skill.installedAt) {
    split = new Date(state.skill.installedAt);
    source = "skill install";
    if (state.skill.uninstalledAt) end = new Date(Math.min(now.getTime(), Date.parse(state.skill.uninstalledAt)));
  } else {
    throw new UsageError("Nothing to split on: install the skill (aispendbook skill install), add a marker (aispendbook marker add NAME), or pass --split, or --before and --after.");
  }
  if (split >= now) throw new UsageError("The split point is in the future; nothing to compare yet.");
  const window = positiveInt(str("window"), DEFAULTS.compareWindowDays, "--window") * DAY_MS;
  return {
    before: { since: new Date(split.getTime() - window), until: split },
    after: { since: split, until: new Date(Math.min(split.getTime() + window, end.getTime())) },
    splitAt: split, splitSource: source,
  };
}

async function compare(values: Record<string, string | boolean | string[] | undefined>, deps: CliDeps): Promise<number> {
  const periods = await comparePeriods(values, deps);
  const minSessions = positiveInt(values["min-sessions"] as string | undefined, DEFAULTS.compareMinSessions, "--min-sessions");
  const app = new App(deps, { api: values.api as string | undefined, key: values.key as string | undefined });
  const cfg = app.config;
  const cred = values.sync ? await app.credential() : null;
  if (values.sync && !cred) throw new UsageError(`--sync needs a sign-in (${cmd("login")}) or an ingestion key (--key afk_... or ${ENV.ingestionKey}).`);
  const usage = await collectUsage(app.sources(tools(values.source as string[] | undefined)), { since: periods.before.since, until: periods.after.until });
  const c = compareUsage(usage.events, deps.prices, periods, { minSessions, workShift: DEFAULTS.compareWorkShift });
  deps.output.out(values.json ? JSON.stringify({ ...c, cost_unit: "USD micros" }, null, 2) : formatComparison(c));
  if (!values.sync) return 0;
  const label = (values.label as string | undefined) ?? `${periods.splitSource} ${localDay(periods.after.since)}`;
  const r = await deps.poster.post(toSavingsSummary(c, label.slice(0, 200), { name: DEFAULTS.sdkName, version: deps.version }), {
    apiBase: cfg.apiBase, path: DEFAULTS.savingsPath, key: cred!.token,
  });
  if (r.error) {
    deps.output.err(`Comparison not sent: ${r.error}`);
    return 1;
  }
  deps.output.err(`Comparison summary sent to ${cfg.apiBase} (numbers only). It shows on the Usage page.`);
  return 0;
}

async function cacheAudit(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({
    args, strict: true, allowPositionals: false,
    options: { since: { type: "string" }, until: { type: "string" }, json: { type: "boolean" } },
  });
  const range = parseRange(values.since ?? DEFAULTS.firstSyncSince, values.until, deps.clock.now());
  const src = new ClaudePromptChainSource(deps.fs, loadConfig(deps.env, deps.home).sources.claudeDirs);
  const { links } = await src.read({ since: range.since });
  const inRange = links.filter((l) => l.at >= range.since && (range.until === null || l.at < range.until));
  const lastDay = range.until ? localDay(new Date(range.until.getTime() - 1)) : null;
  const a = auditCaching(inRange, deps.prices, { since: localDay(range.since), until: lastDay });
  a.notes.push("Only Claude Code is audited: the other tools' logs carry no message chain to hash, and OpenAI and Google cache automatically.");
  const { coverage } = await new App(deps).collect(range, null);
  deps.output.out(values.json ? JSON.stringify({ ...a, coverage, cost_unit: "USD micros" }, null, 2) : `${formatAudit(a)}

${formatCoverage(coverage)}`);
  return 0;
}

async function skill(args: string[], deps: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { dir: { type: "string" } } });
  const cfg = loadConfig(deps.env, deps.home);
  const state = new FileSavingsState(deps.fs, cfg.stateDir);
  const installer = new FileSkillInstaller(deps.fs, deps.skillSourceDir, values.dir ?? join(deps.home, DEFAULTS.skillsDir), state, deps.clock);
  switch (positionals[0]) {
    case "install": {
      const r = await installer.install();
      deps.output.out(
        `Installed the savings skill (${r.files} file(s)) in ${r.path}. ` +
          (r.alreadyInstalled ? `Kept the first install time, ${r.installedAt}.` : `Install time recorded: ${r.installedAt}.`) +
          " Start a new Claude Code session to load it. Compare later with: " + cmd("report --compare"),
      );
      return 0;
    }
    case "uninstall": {
      const r = await installer.uninstall();
      deps.output.out(r.removed ? `Removed ${r.path}. Removal time recorded for --compare.` : `Nothing at ${r.path}; removal time recorded.`);
      return 0;
    }
    case "status": {
      const s = (await state.load()).skill;
      deps.output.out(
        s.installedAt
          ? `Installed ${s.installedAt}${s.uninstalledAt ? `, removed ${s.uninstalledAt}` : ""} at ${s.path ?? "unknown path"}.`
          : "The savings skill has not been installed with this tool.",
      );
      return 0;
    }
    default:
      throw new UsageError("Use: aispendbook skill install | uninstall | status");
  }
}

async function marker(args: string[], deps: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { at: { type: "string" } } });
  const store = new FileSavingsState(deps.fs, loadConfig(deps.env, deps.home).stateDir);
  const s = await store.load();
  const [action, name] = positionals;
  if (action === "list") {
    const rows = Object.entries(s.markers).sort((a, b) => a[1].localeCompare(b[1]));
    deps.output.out(rows.length ? rows.map(([k, v]) => `${v}  ${k}`).join("\n") : "No markers.");
    return 0;
  }
  if (!name || !/^[\w.@:-]{1,64}$/.test(name)) throw new UsageError("A marker name is 1 to 64 letters, digits, '.', '_', '-', '@' or ':'.");
  if (action === "add") {
    const at = values.at ? parsePoint(values.at, deps.clock.now(), "--at") : deps.clock.now();
    s.markers[name] = at.toISOString();
    await store.save(s);
    deps.output.out(`Marker ${name} set at ${s.markers[name]}. Compare with: ${cmd(`report --compare --marker ${name}`)}`);
    return 0;
  }
  if (action === "remove") {
    const had = name in s.markers;
    delete s.markers[name];
    await store.save(s);
    deps.output.out(had ? `Removed marker ${name}.` : `No marker named ${name}.`);
    return 0;
  }
  throw new UsageError("Use: aispendbook marker add NAME [--at TIME] | marker list | marker remove NAME");
}

async function report(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({
    args, strict: true, allowPositionals: false,
    options: {
      since: { type: "string" }, until: { type: "string" }, by: { type: "string" }, source: { type: "string", multiple: true }, json: { type: "boolean" },
      compare: { type: "boolean" }, split: { type: "string" }, marker: { type: "string" }, before: { type: "string" }, after: { type: "string" },
      window: { type: "string" }, "min-sessions": { type: "string" }, sync: { type: "boolean" }, key: { type: "string" }, api: { type: "string" },
      label: { type: "string" },
    },
  });
  if (values.compare) {
    if (values.since || values.until || values.by) throw new UsageError("--compare takes --split, --marker, --window or --before/--after, not --since, --until or --by");
    return compare(values, deps);
  }
  for (const k of ["split", "marker", "before", "after", "window", "min-sessions", "sync", "key", "api", "label"] as const) {
    if (values[k] !== undefined) throw new UsageError(`--${k} works with --compare only`);
  }
  const r = await new App(deps).report({
    since: values.since ?? DEFAULTS.reportSince, until: values.until, by: grouping(values.by), source: tools(values.source),
  });
  deps.output.out(values.json ? JSON.stringify({ ...r, cost_unit: "USD micros" }, null, 2) : `${formatTable(r)}\n\n${formatCoverage(r.coverage)}`);
  return 0;
}

async function doctor(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({ args, strict: true, allowPositionals: false, options: { since: { type: "string" }, json: { type: "boolean" } } });
  const c = await new App(deps).coverage(values.since ?? DEFAULTS.doctorSince);
  deps.output.out(values.json ? JSON.stringify(c, null, 2) : formatCoverage(c));
  return 0;
}

async function importCmd(args: string[], deps: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: { json: { type: "boolean" } } });
  if (positionals.length !== 1) throw new UsageError(`Use: ${cmd("import FILE")}`);
  const r = await new App(deps).importFile(positionals[0]!);
  if (values.json) {
    deps.output.out(JSON.stringify(r, null, 2));
    return 0;
  }
  deps.output.out(
    `${r.label}: ${r.parsed} record(s) read, ${r.added} added, ${r.duplicates} already imported, ${r.rowsSkipped} row(s) skipped (no date, model or token counts). ` +
      `They are labelled "${r.tool}" in reports.`,
  );
  for (const note of r.notes) deps.output.out(note);
  return 0;
}

async function login(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({ args, strict: true, allowPositionals: false, options: { api: { type: "string" } } });
  const app = new App(deps, { api: values.api });
  const auth = new AuthService({
    server: deps.authServer, receiver: deps.receiver, opener: deps.opener,
    store: app.authStore, clock: deps.clock, say: (t) => deps.output.err(t),
  });
  const a = await auth.login(app.config.apiBase, DEFAULTS.loginTimeoutMs);
  let who = "";
  try {
    const id = await deps.workspace.whoami(app.config.apiBase, a.accessToken);
    who = ` to ${id.orgName ?? id.orgId}${id.email ? ` as ${id.email}` : ""}`;
  } catch {
    who = "";
  }
  deps.output.out(`Signed in${who} (${a.scope}). The token is saved in ${app.authStore.path}. Send usage with: ${cmd("sync")}`);
  return 0;
}

/** Reads all of a piped stdin, up to `max` characters. */
async function readStdin(stdin: NodeJS.ReadableStream, max: number): Promise<string> {
  let out = "";
  for await (const chunk of stdin) {
    out += typeof chunk === "string" ? chunk : (chunk as Buffer).toString("utf8");
    if (out.length > max) throw new UsageError("The input is too long to be an ingestion key.");
  }
  return out;
}

const KEY_MAX_CHARS = 400;
const KEY_PATTERN = /^afk_[A-Za-z0-9]{1,64}_[A-Za-z0-9_-]{1,256}$/;

/** `aispendbook key save|clear|status`: an ingestion key kept in the OS keychain, never on the command line. */
async function key(args: string[], deps: CliDeps): Promise<number> {
  const { positionals } = parseArgs({ args, strict: true, allowPositionals: true, options: {} });
  const app = new App(deps);
  const secrets = await app.secrets();
  switch (positionals[0]) {
    case "save": {
      const fromEnv = deps.env[ENV.ingestionKey]?.trim();
      const value = fromEnv || (deps.interactive ? "" : (await readStdin(deps.stdin, KEY_MAX_CHARS)).trim());
      if (!value) {
        throw new UsageError(`Pipe the key in, so it never appears on a command line or in shell history: ${cmd("key save")} < key.txt (or set ${ENV.ingestionKey} for this one command).`);
      }
      if (!KEY_PATTERN.test(value)) throw new UsageError("That is not an ingestion key (afk_...).");
      await secrets.set(SECRET_ACCOUNTS.ingestionKey, value);
      deps.output.out(`Ingestion key saved in ${secrets.lastWhere}.${secrets.keychain ? "" : " No OS keychain was found, so it is in a file readable by you only."} ${cmd("local sync")}, ${cmd("local forward")} and ${cmd("sync")} use it when no --key or ${ENV.ingestionKey} is given.`);
      return 0;
    }
    case "clear": {
      const removed = await secrets.delete(SECRET_ACCOUNTS.ingestionKey);
      deps.output.out(removed ? "Saved ingestion key removed." : "No ingestion key was saved.");
      return 0;
    }
    case "status": {
      const saved = await secrets.get(SECRET_ACCOUNTS.ingestionKey);
      deps.output.out(saved ? `An ingestion key (${saved.slice(0, saved.lastIndexOf("_"))}_...) is saved in ${secrets.where}.` : `No ingestion key is saved. Secrets go to ${secrets.where}.`);
      return 0;
    }
    default:
      throw new UsageError(`Use: ${cmd("key save")} < key.txt | ${cmd("key clear")} | ${cmd("key status")}`);
  }
}

/** --key on the command line shows in `ps` and shell history. */
export const KEY_FLAG_WARNING = `WARNING: --key puts the key in your shell history and in the process list (ps) on this machine. Use ${ENV.ingestionKey}, or save it once in the OS keychain with: aispendbook key save < key.txt`;

async function logout(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({ args, strict: true, allowPositionals: false, options: { api: { type: "string" } } });
  const r = await new App(deps, { api: values.api }).auth.logout();
  deps.output.out(r.removed ? `Signed out${r.revoked ? " and revoked the token" : " (the server could not be reached to revoke it; remove it in Settings, Connected apps)"}.` : "Not signed in.");
  return 0;
}

async function whoami(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({ args, strict: true, allowPositionals: false, options: { json: { type: "boolean" }, api: { type: "string" } } });
  const app = new App(deps, { api: values.api });
  const id = await app.whoami();
  if (!id) {
    deps.output.out(values.json ? JSON.stringify({ signed_in: false }) : `Not signed in. Run: ${cmd("login")}`);
    return 1;
  }
  deps.output.out(values.json ? JSON.stringify({ signed_in: true, api: app.config.apiBase, ...id }, null, 2) : formatIdentity(id, app.config.apiBase));
  return 0;
}

/** One line: who the credential acts for, its scopes, and for an ingestion key its bindings and expiry. */
export function formatIdentity(id: Identity, apiBase: string): string {
  const parts = [`${id.orgName ?? id.orgId}${id.email ? `, ${id.email}` : ""}${id.role ? ` (${id.role})` : ""} at ${apiBase}, using ${id.credential === "oauth" ? "the browser sign-in" : "an ingestion key"}.`,
    `Scopes: ${id.scopes.join(" ") || "none"}.`];
  if (id.deploymentIds?.length) parts.push(`Limited to deployments: ${id.deploymentIds.join(", ")}.`);
  if (id.connectionIds?.length) parts.push(`Limited to connections: ${id.connectionIds.join(", ")}.`);
  if (id.expiresAt) parts.push(`Expires ${id.expiresAt}.`);
  if (id.capacityBackdateDays) parts.push(`Capacity samples may be dated up to ${id.capacityBackdateDays} days back.`);
  return parts.join(" ");
}

/** The status line while a sync runs, e.g. "Sending 12 of 61 batches (20%), about 6,000 of 30,001 records". */
export function formatProgress(p: SyncProgress): string {
  if (p.stage === "reading") return "Reading local logs...";
  const pct = p.batches ? Math.floor((p.batchesSent / p.batches) * 100) : 100;
  const done = Math.min(p.records, Math.round((p.batchesSent / Math.max(1, p.batches)) * p.records));
  return `Sending ${p.batchesSent} of ${p.batches} batches (${pct}%), about ${done.toLocaleString("en-US")} of ${p.records.toLocaleString("en-US")} records`;
}

export function formatSync(o: SyncOutcome): string {
  const out = [
    `${o.dryRun ? "Would send" : "Sending"} ${o.events} record(s) since ${o.since} to ${o.endpoint} in ${o.batches} batch(es).`,
  ];
  if (o.rows.length) out.push("", formatSentRows(o.rows), "");
  out.push(o.basis);
  if (o.result) {
    const r = o.result;
    out.push(`Written: ${r.accepted}. Already in the workspace (duplicates): ${r.duplicates + r.crossSourceDuplicates}. Rejected: ${r.rejected}. Batches sent: ${r.batchesSent} of ${o.batches}.`);
    for (const reason of r.rejectedReasons) out.push(`Rejected: ${reason}`);
    if (r.error) out.push(`Upload stopped: ${r.error}`);
  } else if (!o.dryRun && !o.events) out.push("Nothing to upload.");
  if (!o.dryRun && o.coverageError) out.push(`The coverage list was not sent: ${o.coverageError}`);
  out.push(...o.notes);
  return out.join("\n");
}

async function sync(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({
    args, strict: true, allowPositionals: false,
    options: {
      key: { type: "string" }, api: { type: "string" }, since: { type: "string" }, source: { type: "string", multiple: true },
      "project-names": { type: "string" }, "dry-run": { type: "boolean" }, json: { type: "boolean" },
    },
  });
  const names = values["project-names"] ?? "hashed";
  if (names !== "hashed" && names !== "plain") throw new UsageError("--project-names must be hashed or plain");
  const progress = values.json ? undefined : deps.output.progress?.bind(deps.output);
  let o: SyncOutcome;
  try {
    o = await new App(deps, { api: values.api, key: values.key }).sync({
      since: values.since, source: tools(values.source), plainProjectNames: names === "plain", dryRun: values["dry-run"] === true,
      onProgress: progress ? (p) => progress(formatProgress(p)) : undefined,
    });
  } finally {
    progress?.("");
  }
  deps.output.out(values.json ? JSON.stringify(o, null, 2) : formatSync(o));
  return o.result?.error ? 1 : 0;
}

async function mcp(deps: CliDeps): Promise<number> {
  const server = new McpServer(makeService(deps), { name: "aispendbook", version: deps.version }, DEFAULTS.reportSince);
  await server.serve(deps.stdin, deps.stdout);
  return 0;
}

/** HELP, plus how to type the commands when the CLI was started with npx (no `aispendbook` installed). */
export function help(): string {
  const prefix = cmd("").trim();
  if (prefix === INSTALLED_COMMAND) return HELP;
  return `${HELP}\nStarted with npx: type "${prefix}" where the lines above say "${INSTALLED_COMMAND}", or install the command with: npm install -g @aispendbook/cli\n`;
}

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const [command, ...rest] = argv;
  if (argv.some((a) => a === "--key" || a.startsWith("--key="))) deps.output.err(KEY_FLAG_WARNING);
  try {
    if (rest.includes("--help") && command !== undefined && !["skill", "marker", "local", "rate-card"].includes(command)) {
      deps.output.out(help());
      return 0;
    }
    switch (command) {
      case undefined:
        if (deps.interactive && deps.tui) return await deps.tui(new App(deps), () => login([], deps));
        deps.output.out(help());
        return 0;
      case "help":
      case "--help":
      case "-h":
        deps.output.out(help());
        return 0;
      case "--version":
      case "-v":
        deps.output.out(deps.version);
        return 0;
      case "report":
        return await report(rest, deps);
      case "doctor":
        return await doctor(rest, deps);
      case "import":
        return await importCmd(rest, deps);
      case "login":
        return await login(rest, deps);
      case "logout":
        return await logout(rest, deps);
      case "whoami":
        return await whoami(rest, deps);
      case "sync":
        return await sync(rest, deps);
      case "cache-audit":
        return await cacheAudit(rest, deps);
      case "skill":
        return await skill(rest, deps);
      case "marker":
        return await marker(rest, deps);
      case "mcp":
        return await mcp(deps);
      case "local":
        return await runLocal(rest, deps, deps.local ?? nodeLocalDeps());
      case "key":
        return await key(rest, deps);
      case "rate-card":
        return await runRateCard(rest, deps);
      default:
        throw new UsageError(`Unknown command "${command}". Run aispendbook --help.`);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    deps.output.err(`aispendbook: ${msg}`);
    return 2;
  }
}
