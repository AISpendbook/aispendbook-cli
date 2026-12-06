/**
 * How the user started the CLI, so every hint names a command they can actually type. Run with `npx`, the
 * `aispendbook` command is not installed, so "run aispendbook login" would fail; hints then say
 * `npx -y @aispendbook/cli login`. Set once at startup (bin.ts); tests keep the installed form.
 */
import type { Env } from "./config.js";

export const INSTALLED_COMMAND = "aispendbook";
export const NPX_COMMAND = "npx -y @aispendbook/cli";

let current = INSTALLED_COMMAND;

/** `npx` (npm exec) sets npm_command=exec and runs the package from npm's _npx cache. */
export function detectCommand(env: Env, scriptPath: string | undefined): string {
  if (env.npm_command === "exec" || /[\\/]_npx[\\/]/.test(scriptPath ?? "")) return NPX_COMMAND;
  return INSTALLED_COMMAND;
}

export function setCommand(command: string): void {
  current = command;
}

/** The full command line for a subcommand, e.g. cmd("login") -> "npx -y @aispendbook/cli login". */
export function cmd(sub: string): string {
  return `${current} ${sub}`;
}
