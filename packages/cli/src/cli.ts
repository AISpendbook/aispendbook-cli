/** Command-line entry: argument parsing and the report, sync and mcp commands. */
import { readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { parseArgs } from "node:util";

import { join } from "node:path";

import { auditCaching, formatAudit } from "./cache-audit.js";
import { compareUsage, formatComparison, toSavingsSummary, type ComparePeriods } from "./compare.js";
import { DEFAULTS, ENV, loadConfig, type Env, type SourcePaths } from "./config.js";
import { McpServer, type UsageQuery, type UsageService } from "./mcp.js";
import type { PriceBook } from "./pricing.js";
import { localDay, parseDay, parseRange, type DateRange } from "./range.js";
import { buildReport, collectUsage, filterTools, formatTable, GROUPINGS, PRICE_BASIS, type Grouping } from "./report.js";
import { FileSavingsState, FileSkillInstaller } from "./savings.js";
import { ClaudeCodeSource } from "./sources/claude-code.js";
import { ClaudePromptChainSource } from "./sources/claude-prefix.js";
import { CodexSource } from "./sources/codex.js";
import { GeminiSource } from "./sources/gemini.js";
import { SyncStateStore, toIngestEvent, type ComparisonPoster, type Uploader } from "./sync.js";
import { TOOLS, type Clock, type FileSystem, type LogSource, type Output, type ToolId } from "./types.js";

export interface CliDeps {
  env: Env;
  home: string;
  fs: FileSystem;
  clock: Clock;
  uploader: Uploader;
  poster: ComparisonPoster;
  /** The savings skill folder that `skill install` copies (holds SKILL.md). */
  skillSourceDir: string;
  prices: PriceBook;
  output: Output;
  stdin: Readable;
  stdout: Writable;
  version: string;
}

export function packageVersion(): string {
  try {
    return (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
  } catch {
    return "0.0.0";
  }
}

export function buildSources(fs: FileSystem, paths: SourcePaths): LogSource[] {
  return [new ClaudeCodeSource(fs, paths.claudeDirs), new CodexSource(fs, paths.codexHome), new GeminiSource(fs, paths.geminiTmpDirs)];
}

export const HELP = `aispendbook: token usage and API-equivalent cost of your AI coding tools, from their local logs.

Usage:
  aispendbook report [--since 7d|YYYY-MM-DD] [--until YYYY-MM-DD] [--by day|project|model|tool]
                     [--source claude-code|codex|gemini] [--json]
  aispendbook sync   [--key afk_...] [--api URL] [--since 30d|YYYY-MM-DD] [--source ...]
                     [--project-names hashed|plain] [--dry-run]
  aispendbook report --compare [--split YYYY-MM-DD|ISO time | --marker NAME | --before A..B --after C..D]
                     [--window ${DEFAULTS.compareWindowDays}] [--min-sessions ${DEFAULTS.compareMinSessions}] [--source ...] [--json]
                     [--sync [--key afk_...] [--api URL] [--label TEXT]]
  aispendbook cache-audit [--since 30d|YYYY-MM-DD] [--until YYYY-MM-DD] [--json]
  aispendbook skill install|uninstall|status [--dir PATH]
  aispendbook marker add NAME [--at YYYY-MM-DD|ISO time] | marker list | marker remove NAME
  aispendbook mcp    Run a local MCP server on stdin/stdout (tool: my_local_ai_usage)
  aispendbook --help | --version

Sources: Claude Code (~/.claude/projects, or $${ENV.claudeConfigDir}), OpenAI Codex CLI
(~/.codex/sessions, or $${ENV.codexHome}) and Gemini CLI (~/.gemini/tmp, or $${ENV.geminiHome}/.gemini/tmp).

report  Reads local logs only and never uploads. --since defaults to ${DEFAULTS.reportSince} (today and the
        6 days before). --until names the last day included. --source may repeat or take a comma list.
sync    Uploads counts only (no prompts, code or messages) to {api}/api/v1/ingest/batch.
        --key defaults to $${ENV.ingestionKey}; --api defaults to $${ENV.apiBase} or ${DEFAULTS.apiBase}.
        Project names are hashed unless --project-names plain. --dry-run shows what would be sent.
        Without --since it starts ${DEFAULTS.syncOverlapDays} day before the last sync (state in $${ENV.home},
        default ~/${DEFAULTS.stateDirName}), or ${DEFAULTS.firstSyncSince} back on the first run. Re-sent events are deduplicated.
--compare  Splits sessions at the savings skill install (default), a marker, or --split, using
        --window days on each side; or compares --before and --after date ranges. Shows each side's
        sessions, requests, tokens, cost, and cost per session, request and output token with the
        median and 25th to 75th percentiles. Below --min-sessions on either side it says "not enough
        data". Differences are observations, not savings: the work differs. --sync sends the summary
        (numbers only) to your workspace.
cache-audit  Claude Code only. Hashes message chains in memory to find prompts repeated from an earlier
        request, and counts repeated tokens read from cache, billed at full price or written again,
        with an estimated saving at dated list prices. Nothing is uploaded or printed but totals.
skill   Copies the savings skill to ~/${DEFAULTS.skillsDir}/${DEFAULTS.skillName} (or --dir) and records the time
        in ${DEFAULTS.savingsFileName} in the state directory, for --compare.

${PRICE_BASIS}
`;

class UsageError extends Error {}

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
  const sources = buildSources(deps.fs, loadConfig(deps.env, deps.home).sources);
  return {
    async report(q: UsageQuery) {
      const range = parseRange(q.since, q.until, deps.clock.now());
      return buildReport(await collectUsage(filterTools(sources, q.source), range), deps.prices, q.by, range);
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
    if (!at) throw new UsageError(`No marker named "${str("marker")}". Set one with: aispendbook marker add NAME`);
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
  const cfg = loadConfig(deps.env, deps.home, { api: values.api as string | undefined, key: values.key as string | undefined });
  if (values.sync && !cfg.ingestionKey) throw new UsageError(`--sync needs an ingestion key: pass --key afk_... or set ${ENV.ingestionKey}.`);
  const sources = filterTools(buildSources(deps.fs, cfg.sources), tools(values.source as string[] | undefined));
  const usage = await collectUsage(sources, { since: periods.before.since, until: periods.after.until });
  const c = compareUsage(usage.events, deps.prices, periods, { minSessions, workShift: DEFAULTS.compareWorkShift });
  deps.output.out(values.json ? JSON.stringify({ ...c, cost_unit: "USD micros" }, null, 2) : formatComparison(c));
  if (!values.sync) return 0;
  const label = (values.label as string | undefined) ?? `${periods.splitSource} ${localDay(periods.after.since)}`;
  const r = await deps.poster.post(toSavingsSummary(c, label.slice(0, 200), { name: DEFAULTS.sdkName, version: deps.version }), {
    apiBase: cfg.apiBase, path: DEFAULTS.savingsPath, key: cfg.ingestionKey as string,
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
  a.notes.push("Codex CLI and Gemini CLI are not audited: their providers cache automatically and the logs carry no message chain to hash.");
  deps.output.out(values.json ? JSON.stringify({ ...a, cost_unit: "USD micros" }, null, 2) : formatAudit(a));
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
          " Start a new Claude Code session to load it. Compare later with: aispendbook report --compare",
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
    deps.output.out(`Marker ${name} set at ${s.markers[name]}. Compare with: aispendbook report --compare --marker ${name}`);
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
  const r = await makeService(deps).report({
    since: values.since ?? DEFAULTS.reportSince, until: values.until, by: grouping(values.by), source: tools(values.source),
  });
  deps.output.out(values.json ? JSON.stringify({ ...r, cost_unit: "USD micros" }, null, 2) : formatTable(r));
  return 0;
}

async function sync(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({
    args, strict: true, allowPositionals: false,
    options: {
      key: { type: "string" }, api: { type: "string" }, since: { type: "string" }, source: { type: "string", multiple: true },
      "project-names": { type: "string" }, "dry-run": { type: "boolean" },
    },
  });
  const names = values["project-names"] ?? "hashed";
  if (names !== "hashed" && names !== "plain") throw new UsageError("--project-names must be hashed or plain");
  const cfg = loadConfig(deps.env, deps.home, { api: values.api, key: values.key });
  const dryRun = values["dry-run"] === true;
  if (!dryRun && !cfg.ingestionKey) {
    throw new UsageError(`An ingestion key is needed: pass --key afk_... or set ${ENV.ingestionKey}. Create one in AI Spendbook under Settings, Ingestion keys.`);
  }
  if (!/^https?:\/\//.test(cfg.apiBase)) throw new UsageError("--api must start with https:// or http://");

  const now = deps.clock.now();
  const state = new SyncStateStore(deps.fs, cfg.stateDir);
  const saved = await state.load();
  let range: DateRange;
  const last = saved.lastSyncAt[cfg.apiBase];
  if (values.since) range = parseRange(values.since, undefined, now);
  else if (last && !Number.isNaN(Date.parse(last))) {
    range = { since: new Date(Date.parse(last) - DEFAULTS.syncOverlapDays * 86_400_000), until: null };
  } else range = parseRange(DEFAULTS.firstSyncSince, undefined, now);
  const oldest = new Date(now.getTime() - DEFAULTS.maxEventAgeDays * 86_400_000);
  if (range.since < oldest) range = { ...range, since: oldest };

  const sources = filterTools(buildSources(deps.fs, cfg.sources), tools(values.source));
  const usage = await collectUsage(sources, range);
  const events = usage.events
    .filter((e) => e.occurredAt <= now)
    .map((e) => toIngestEvent(e, { plainProjectNames: names === "plain", version: deps.version }));
  const batches = Math.ceil(events.length / DEFAULTS.batchSize);
  deps.output.err(`Found ${events.length} request(s) since ${range.since.toISOString()} in ${batches} batch(es) of up to ${DEFAULTS.batchSize}.`);
  for (const n of usage.notes) deps.output.err(n);
  if (dryRun) {
    deps.output.out(JSON.stringify({ dry_run: true, endpoint: `${cfg.apiBase}${DEFAULTS.ingestPath}`, events: events.length, batches, sample: events.slice(0, 3) }, null, 2));
    return 0;
  }
  if (!events.length) {
    deps.output.out("Nothing to upload.");
    return 0;
  }
  const r = await deps.uploader.upload(events, {
    apiBase: cfg.apiBase, ingestPath: DEFAULTS.ingestPath, key: cfg.ingestionKey as string, batchSize: DEFAULTS.batchSize,
    maxRetries: DEFAULTS.maxRetries, maxRetryWaitMs: DEFAULTS.maxRetryWaitMs,
  });
  deps.output.out(
    `Written: ${r.accepted}. Already uploaded (duplicates): ${r.duplicates + r.crossSourceDuplicates}. Rejected: ${r.rejected}. Batches sent: ${r.batchesSent} of ${batches}.`,
  );
  for (const reason of r.rejectedReasons) deps.output.err(`Rejected: ${reason}`);
  if (r.error) {
    deps.output.err(`Upload stopped: ${r.error}`);
    return 1;
  }
  saved.lastSyncAt[cfg.apiBase] = now.toISOString();
  await state.save(saved);
  return 0;
}

async function mcp(deps: CliDeps): Promise<number> {
  const server = new McpServer(makeService(deps), { name: "aispendbook", version: deps.version }, DEFAULTS.reportSince);
  await server.serve(deps.stdin, deps.stdout);
  return 0;
}

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case undefined:
      case "help":
      case "--help":
      case "-h":
        deps.output.out(HELP);
        return 0;
      case "--version":
      case "-v":
        deps.output.out(deps.version);
        return 0;
      case "report":
        if (rest.includes("--help")) return deps.output.out(HELP), 0;
        return await report(rest, deps);
      case "sync":
        if (rest.includes("--help")) return deps.output.out(HELP), 0;
        return await sync(rest, deps);
      case "cache-audit":
        if (rest.includes("--help")) return deps.output.out(HELP), 0;
        return await cacheAudit(rest, deps);
      case "skill":
        return await skill(rest, deps);
      case "marker":
        return await marker(rest, deps);
      case "mcp":
        return await mcp(deps);
      default:
        throw new UsageError(`Unknown command "${command}". Run aispendbook --help.`);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    deps.output.err(`aispendbook: ${msg}`);
    return 2;
  }
}
