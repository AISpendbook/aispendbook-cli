/**
 * All configuration in one place: every default is named here, and every value can be changed by a
 * flag or an environment variable. Nothing else in the package reads process.env.
 */
import { join } from "node:path";
import { cmd } from "./command.js";

export const DEFAULTS = {
  apiBase: "https://www.aispendbook.com",
  ingestPath: "/api/v1/ingest/batch",
  /** Server limit is ingest_max_batch_events (services/api/app/core/config.py). */
  batchSize: 500,
  maxRetries: 5,
  /** Upper bound on one wait, whatever Retry-After says. */
  maxRetryWaitMs: 120_000,
  /** The server rejects events older than 400 days; one day of margin. */
  maxEventAgeDays: 399,
  reportSince: "7d",
  /** First sync with no saved state looks back this far. Later syncs start one day before the last one. */
  firstSyncSince: "30d",
  syncOverlapDays: 1,
  stateDirName: ".aispendbook",
  stateFileName: "sync-state.json",
  sdkName: "aispendbook-cli",
  /** Skill install record and comparison markers, next to the sync state. */
  savingsFileName: "savings.json",
  /** The savings skill's folder name under the Claude Code skills directory. */
  skillName: "aispendbook-savings",
  /** Personal skills directory of Claude Code, relative to the home directory. */
  skillsDir: ".claude/skills",
  /** report --compare: days on each side of the split point, and the minimum sessions per side. */
  compareWindowDays: 30,
  compareMinSessions: 20,
  /** Median requests per session differing by more than this share means the work differs in size. */
  compareWorkShift: 0.25,
  savingsPath: "/api/v1/savings-comparisons/ingest",
  /** Coverage summary sent after a sync, and the signed-in identity (services/api/app/api/cli.py). */
  coveragePath: "/api/v1/cli/coverage",
  whoamiPath: "/api/v1/cli/whoami",
  /** Sign-in: token file in the state directory, the loopback redirect path, and timings. */
  authFileName: "auth.json",
  oauthClientName: "AI Spendbook CLI",
  oauthCallbackPath: "/callback",
  loginTimeoutMs: 5 * 60_000,
  tokenRefreshMarginMs: 60_000,
  /** Imported usage exports, one file per tool, under the state directory. */
  importsDirName: "imports",
  /** `doctor` and the TUI read this far back by default. */
  doctorSince: "30d",
} as const;

/**
 * `aispendbook local`: local and self-hosted model servers. Every limit, interval and default of the
 * reader, the proxy, the local report and the capacity sync is named here.
 */
/** capacity_backdate_days' default in services/api/app/core/config.py (test/local-contract.test.ts checks it). */
const DEFAULT_BACKDATE_DAYS = 3;
const SYNC_CLOCK_MARGIN_MINUTES = 10;

export const LOCAL = {
  /** Under the state directory: per-minute rows, proxy heartbeats and the capacity sync state. */
  dirName: "local",
  minutesFileName: "minutes.jsonl",
  heartbeatsFileName: "heartbeats.jsonl",
  syncStateFileName: "sync-state.json",
  /** A random id for this install, hashed with the deployment id into the machine id (local/machine.ts). */
  installIdFileName: "install-id",
  /** `local sync --to-file`: the format name the workspace's admin file import checks, and the sync state key prefix. */
  exportFormat: "aispendbook.capacity.v1",
  exportStatePrefix: "file:",
  /** Rows and heartbeats older than this are removed when the proxy starts and every hour after. */
  retentionDays: 30,
  pruneIntervalMs: 60 * 60_000,
  /** Detection only ever probes this host (plus --url overrides). */
  probeHost: "127.0.0.1",
  probeTimeoutMs: 1_500,
  probeMaxBytes: 4 * 1024 * 1024,
  proxyListen: "127.0.0.1:11435",
  /** Ollama's documented default address (https://docs.ollama.com/faq). */
  proxyTarget: "http://127.0.0.1:11434",
  /** Closed minutes are written to disk this often. */
  flushIntervalMs: 5_000,
  /** The proxy writes a heartbeat (and checks that the server answers) this often: at least once a minute. */
  heartbeatIntervalMs: 30_000,
  upstreamProbeTimeoutMs: 2_000,
  /** Response parsing limits: a whole JSON body up to maxBody, else only its last tailBytes; lines up to maxLine. */
  parseMaxBodyBytes: 8 * 1024 * 1024,
  parseTailBytes: 64 * 1024,
  parseMaxLineBytes: 1024 * 1024,
  /** On sync, minutes this far before the last one sent are sent again (a resend replaces, never adds). */
  syncOverlapMinutes: 10,
  /** The workspace accepts samples and heartbeats at most capacity_backdate_days old (3 by default, set per
   * workspace, and returned by whoami); a sync first sends nothing older than the default less a margin for the
   * clock. When the workspace refuses a batch as too old, its answer names the oldest minute it accepts and the
   * sync resends only the minutes from there plus syncClockMarginMinutes, and says so (--to-file has no limit). */
  syncMaxAgeMs: DEFAULT_BACKDATE_DAYS * 86_400_000 - SYNC_CLOCK_MARGIN_MINUTES * 60_000,
  defaultBackdateDays: DEFAULT_BACKDATE_DAYS,
  syncClockMarginMinutes: SYNC_CLOCK_MARGIN_MINUTES,
  /** capacity_max_tenants_per_sample's default on the server: tenants kept per sample, the rest folded into "other". */
  maxTenantsPerSample: 20,
  /** One capacity POST is given up (and retried) after this long. */
  syncPostTimeoutMs: 30_000,
  /** --allow-lan: a generated LAN token has this many random bytes; a given one at least this many characters. */
  lanTokenBytes: 24,
  lanTokenMinChars: 16,
  /** --sync-every: the shortest interval allowed. */
  minSyncEveryMs: 60_000,
  capacityPath: "/api/v1/ingest/capacity",
  heartbeatPath: "/api/v1/ingest/capacity/heartbeat",
  /** MAX_SAMPLES_PER_REQUEST in services/api/app/finance/capacity_samples.py. */
  maxSamplesPerRequest: 2_000,
  reportSince: "24h",
  /** `local check`: how long one TCP connection attempt may take. */
  checkTimeoutMs: 1_000,
  /** Label limits of the capacity sample contract (MAX_LABEL_CHARS, service_class, priority range). */
  maxLabelChars: 200,
  maxClassChars: 64,
  priorityMin: -1000,
  priorityMax: 1000,
  /** Busiest hours listed in the local report. */
  reportTopHours: 5,
  /** `local report --slots`: the most parallel slots accepted (CapacitySampleInput.max_concurrency's bound). */
  maxReportSlots: 10_000_000,
  /**
   * `local forward`: engine /metrics snapshots to POST {api}/api/v1/ingest/push/{connection_id}. The limits
   * mirror services/api/app/core/config.py: capacity_engine_max_snapshots_per_push (30),
   * capacity_engine_max_snapshot_bytes (2,000,000), max_request_body_bytes (5 MiB) and
   * capacity_engine_max_interval_seconds (150: two snapshots further apart only reset the baseline, so
   * the longest --every leaves room for a slow read).
   */
  pushPathPrefix: "/api/v1/ingest/push/",
  forwardEveryMs: 60_000,
  forwardMinEveryMs: 10_000,
  forwardMaxEveryMs: 120_000,
  forwardReadTimeoutMs: 10_000,
  forwardMaxSnapshotsPerPost: 30,
  forwardMaxSnapshotBytes: 2_000_000,
  /** The most of a raw /metrics answer read before filtering (engines with many adapters or ranks expose a lot). */
  forwardMaxReadBytes: 16 * 1024 * 1024,
  forwardMaxPostBytes: 4 * 1024 * 1024,
  /** Snapshots kept while the API cannot be reached; the oldest are dropped past this. */
  forwardMaxQueueBytes: 64 * 1024 * 1024,
  /** The Prometheus text format (https://prometheus.io/docs/instrumenting/exposition_formats/). */
  metricsAccept: "text/plain; version=0.0.4",
} as const;

/**
 * Prompt caching facts used by the cache audit, from Anthropic's prompt caching page
 * (read on CACHE_FACTS.observedAt). Prices themselves come from prices.json, per model and date.
 */
export const CACHE_FACTS = {
  sourceUrl: "https://platform.claude.com/docs/en/build-with-claude/prompt-caching",
  observedAt: "2026-12-01",
  ttl5mMs: 5 * 60_000,
  ttl1hMs: 60 * 60_000,
  /** Shortest cacheable prompt by model id prefix (longest prefix wins); others use the default. */
  minTokens: {
    "claude-fable-5": 512, "claude-mythos-5": 512, "claude-opus-5": 512, "claude-sonnet-5-5": 512, "claude-haiku-5-5": 512,
    "claude-opus-4-8": 1024, "claude-sonnet-5": 1024, "claude-sonnet-4-6": 1024, "claude-opus-4-1": 1024,
    "claude-opus-4": 1024, "claude-sonnet-4": 1024,
    "claude-mythos-preview": 2048, "claude-opus-4-7": 2048,
    "claude-opus-4-6": 4096, "claude-opus-4-5": 4096, "claude-haiku-4-5": 4096,
  } as Record<string, number>,
  defaultMinTokens: 1024,
} as const;

export const ENV = {
  ingestionKey: "AISPENDBOOK_INGESTION_KEY",
  apiBase: "AISPENDBOOK_API",
  home: "AISPENDBOOK_HOME", // directory of the sync state file
  deployment: "AISPENDBOOK_DEPLOYMENT", // `local proxy` and `local sync`: the workspace deployment id
  connection: "AISPENDBOOK_CONNECTION", // `local forward`: the engine metrics connection id
  lanToken: "AISPENDBOOK_LAN_TOKEN", // `local proxy --allow-lan`: the token every request must carry
  claudeConfigDir: "CLAUDE_CONFIG_DIR", // Claude Code's own variable (comma-separated list allowed)
  codexHome: "CODEX_HOME", // Codex CLI's own variable
  geminiHome: "GEMINI_CLI_HOME", // Gemini CLI's home override (holds .gemini)
  xdgDataHome: "XDG_DATA_HOME", // opencode (every OS) and goose (macOS, Linux)
  xdgConfigHome: "XDG_CONFIG_HOME",
  appData: "APPDATA", // Windows roaming application data
  localAppData: "LOCALAPPDATA",
  opencodeDb: "OPENCODE_DB", // opencode's database file override
  goosePathRoot: "GOOSE_PATH_ROOT", // goose's root override (holds data/)
  clineDir: "CLINE_DIR",
  clineDataDir: "CLINE_DATA_DIR",
  clineSessionDir: "CLINE_SESSION_DATA_DIR",
  continueDir: "CONTINUE_GLOBAL_DIR",
} as const;

export interface SourcePaths {
  /** Directories that hold Claude Code `projects/`. */
  claudeDirs: string[];
  /** Codex home: holds `sessions/` and `archived_sessions/`. */
  codexHome: string;
  /** Gemini CLI `tmp` directories that hold `<project>/chats/`. */
  geminiTmpDirs: string[];
  /** opencode data directories (hold opencode*.db and storage/), and an explicit database file. */
  opencodeDirs: string[];
  opencodeDb: string | null;
  /** goose data directories (hold sessions/sessions.db). */
  gooseDataDirs: string[];
  /** Cline 4.x session directories (hold <id>/<id>.messages.json). */
  clineSessionDirs: string[];
  /** Tools detected by their folders that keep no usable token counts locally. */
  noTokenTools: NoTokenTool[];
}

/** A tool that is detected by its folders but stores no per-request token counts that can be read. */
export interface NoTokenTool {
  tool: string;
  name: string;
  paths: string[];
  reason: string;
  howTo: string;
}

export interface CliConfig {
  apiBase: string;
  ingestionKey: string | null;
  stateDir: string;
  sources: SourcePaths;
}

export type Env = Record<string, string | undefined>;

function nonEmpty(v: string | undefined): string | null {
  const s = v?.trim();
  return s ? s : null;
}

/** The per-user application settings folder of VS Code-style apps on each OS. */
function appSupport(env: Env, home: string, platform: string): string {
  if (platform === "darwin") return join(home, "Library", "Application Support");
  if (platform === "win32") return nonEmpty(env[ENV.appData]) ?? join(home, "AppData", "Roaming");
  return nonEmpty(env[ENV.xdgConfigHome]) ?? join(home, ".config");
}

const EDITORS = ["Code", "Code - Insiders", "VSCodium", "Cursor", "Windsurf"];

/** Findings of docs/tool-coverage.md for tools without a reader, with how to get their numbers. */
function noTokenTools(env: Env, home: string, platform: string): NoTokenTool[] {
  const app = appSupport(env, home, platform);
  const ext = (id: string) => EDITORS.map((e) => join(app, e, "User", "globalStorage", id));
  const zed = platform === "darwin" ? join(app, "Zed")
    : platform === "win32" ? join(nonEmpty(env[ENV.localAppData]) ?? join(home, "AppData", "Local"), "Zed")
    : join(nonEmpty(env[ENV.xdgDataHome]) ?? join(home, ".local", "share"), "zed");
  const providerExport = `If it calls your own API key, export that provider's usage report and run: ${cmd("import <file>")}.`;
  return [
    {
      tool: "cursor", name: "Cursor", paths: [join(app, "Cursor", "User", "globalStorage")],
      reason: "its local per-message token fields (state.vscdb tokenCount) are almost always zero; Cursor says they are not a source of truth",
      howTo: `Export the usage CSV at cursor.com/dashboard (Usage, Export CSV), then run: ${cmd("import <file>")}.`,
    },
    {
      tool: "github-copilot", name: "GitHub Copilot (VS Code)", paths: ext("github.copilot-chat"),
      reason: "chat sessions keep token counts for some requests only (none on cancelled and some agent-mode requests)",
      howTo: `Download the AI usage report CSV from GitHub billing (AI usage), then run: ${cmd("import <file>")}.`,
    },
    {
      tool: "windsurf", name: "Windsurf / Devin Desktop", paths: [join(app, "Windsurf"), join(home, ".codeium", "windsurf")],
      reason: "no readable per-request token counts are stored locally",
      howTo: "Token counts are only in the Devin Desktop consumption API, for Enterprise teams billed in dollars; credit plans report credits only.",
    },
    {
      tool: "kiro", name: "Kiro", paths: [join(app, "Kiro"), join(home, ".kiro")],
      reason: "it bills in credits; its local token counts are its own tokenizer estimates with no model name",
      howTo: "Kiro's user activity report has credits and messages, not tokens. No token export exists.",
    },
    {
      tool: "antigravity", name: "Google Antigravity",
      paths: [join(home, ".gemini", "antigravity"), join(home, ".gemini", "antigravity-ide"), join(app, "Antigravity")],
      reason: "conversations are stored as opaque binary (.pb) files with no readable token counts",
      howTo: "No official token export was found (checked 2026-12-05).",
    },
    {
      tool: "zed", name: "Zed agent", paths: [join(zed, "threads")],
      reason: "it stores one running token total per thread and the thread's latest model, not each request",
      howTo: `${providerExport} Zed-hosted usage is shown on your zed.dev account.`,
    },
    {
      tool: "continue", name: "Continue", paths: [nonEmpty(env[ENV.continueDir]) ?? join(home, ".continue")],
      reason: "its dev_data token counts are estimated with its own tokenizer, not reported by the provider",
      howTo: providerExport,
    },
    {
      tool: "roo-code", name: "Roo Code", paths: ext("rooveterinaryinc.roo-cline"),
      reason: "requests carry no model, and whether the input count includes the cache changed in October 2025",
      howTo: providerExport,
    },
    {
      tool: "cline-3", name: "Cline 3.x tasks", paths: ext("saoudrizwan.claude-dev"),
      reason: "requests carry no model, and whether the input count includes the cache depends on the provider",
      howTo: `Cline 4.x sessions (~/.cline/data/sessions) are read. For older tasks: ${providerExport}`,
    },
  ];
}

export function sourcePaths(env: Env, home: string, platform: string = process.platform): SourcePaths {
  const claude = nonEmpty(env[ENV.claudeConfigDir]);
  const claudeDirs = claude
    ? claude.split(",").map((s) => s.trim()).filter(Boolean)
    : [join(home, ".claude"), join(home, ".config", "claude")];
  const geminiHome = nonEmpty(env[ENV.geminiHome]) ?? home;
  return {
    claudeDirs,
    codexHome: nonEmpty(env[ENV.codexHome]) ?? join(home, ".codex"),
    // Gemini CLI keeps runtime files under ~/.cache/.gemini when it runs in the macOS sandbox.
    geminiTmpDirs: [join(geminiHome, ".gemini", "tmp"), join(geminiHome, ".cache", ".gemini", "tmp")],
    opencodeDirs: [join(nonEmpty(env[ENV.xdgDataHome]) ?? join(home, ".local", "share"), "opencode")],
    opencodeDb: nonEmpty(env[ENV.opencodeDb]),
    gooseDataDirs: gooseDirs(env, home, platform),
    clineSessionDirs: [clineSessions(env, home)],
    noTokenTools: noTokenTools(env, home, platform),
  };
}

function gooseDirs(env: Env, home: string, platform: string): string[] {
  const root = nonEmpty(env[ENV.goosePathRoot]);
  if (root) return [join(root, "data")];
  if (platform === "win32") return [join(appSupport(env, home, platform), "Block", "goose", "data")];
  return [join(nonEmpty(env[ENV.xdgDataHome]) ?? join(home, ".local", "share"), "goose")];
}

function clineSessions(env: Env, home: string): string {
  const explicit = nonEmpty(env[ENV.clineSessionDir]);
  if (explicit) return explicit;
  const data = nonEmpty(env[ENV.clineDataDir]);
  if (data) return join(data, "sessions");
  return join(nonEmpty(env[ENV.clineDir]) ?? join(home, ".cline"), "data", "sessions");
}

export function loadConfig(env: Env, home: string, flags: { api?: string; key?: string } = {}): CliConfig {
  return {
    apiBase: (flags.api ?? nonEmpty(env[ENV.apiBase]) ?? DEFAULTS.apiBase).replace(/\/+$/, ""),
    ingestionKey: nonEmpty(flags.key) ?? nonEmpty(env[ENV.ingestionKey]),
    stateDir: nonEmpty(env[ENV.home]) ?? join(home, DEFAULTS.stateDirName),
    sources: sourcePaths(env, home),
  };
}
