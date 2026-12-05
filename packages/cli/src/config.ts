/**
 * All configuration in one place: every default is named here, and every value can be changed by a
 * flag or an environment variable. Nothing else in the package reads process.env.
 */
import { join } from "node:path";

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
  claudeConfigDir: "CLAUDE_CONFIG_DIR", // Claude Code's own variable (comma-separated list allowed)
  codexHome: "CODEX_HOME", // Codex CLI's own variable
  geminiHome: "GEMINI_CLI_HOME", // Gemini CLI's home override (holds .gemini)
} as const;

export interface SourcePaths {
  /** Directories that hold Claude Code `projects/`. */
  claudeDirs: string[];
  /** Codex home: holds `sessions/` and `archived_sessions/`. */
  codexHome: string;
  /** Gemini CLI `tmp` directories that hold `<project>/chats/`. */
  geminiTmpDirs: string[];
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

export function sourcePaths(env: Env, home: string): SourcePaths {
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
  };
}

export function loadConfig(env: Env, home: string, flags: { api?: string; key?: string } = {}): CliConfig {
  return {
    apiBase: (flags.api ?? nonEmpty(env[ENV.apiBase]) ?? DEFAULTS.apiBase).replace(/\/+$/, ""),
    ingestionKey: nonEmpty(flags.key) ?? nonEmpty(env[ENV.ingestionKey]),
    stateDir: nonEmpty(env[ENV.home]) ?? join(home, DEFAULTS.stateDirName),
    sources: sourcePaths(env, home),
  };
}
