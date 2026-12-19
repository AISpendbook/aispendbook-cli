/**
 * `aispendbook local proxy install-service | uninstall-service`: runs the proxy as a per-user service
 * that the OS starts at login and restarts when it stops, so a crash or a reboot does not leave apps
 * with "connection refused".
 *
 * - macOS: a launchd agent, ~/Library/LaunchAgents/<LABEL>.plist with ProgramArguments, RunAtLoad and
 *   KeepAlive true ("kept continuously running"), loaded with `launchctl bootstrap gui/<uid> <plist>`
 *   and removed with `launchctl bootout gui/<uid>/<label>`. From `man launchd.plist` and `man launchctl`
 *   (macOS 26).
 * - Linux: a systemd user unit, ~/.config/systemd/user/<UNIT>, with Restart=always, enabled with
 *   `systemctl --user daemon-reload` and `systemctl --user enable --now <unit>`; removed with
 *   `systemctl --user disable --now <unit>`. https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html
 *   and https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html. A user unit stops
 *   when the user logs out unless lingering is on (`loginctl enable-linger`), which this does not change.
 *
 * No secret is written into the service definition: the ingestion key and the LAN token are read from
 * the OS keychain (`aispendbook key save`, and the token the install stores), so --key, --lan-token and
 * an ingestion key in the environment are refused here.
 */
import { join } from "node:path";

import type { CommandRunner } from "../types.js";

export const LAUNCHD_LABEL = "com.aispendbook.local-proxy";
export const SYSTEMD_UNIT = "aispendbook-local-proxy.service";
const LOG_FILE = "proxy.log";

export interface ServiceFiles {
  writeText(path: string, text: string): Promise<void>;
  removeFile(path: string): Promise<void>;
}

export interface ServiceDeps {
  platform: string;
  home: string;
  uid: number;
  run: CommandRunner;
  files: ServiceFiles;
  /** [node, the CLI script]: what the service runs, followed by "local", "proxy" and the flags. */
  command: string[];
  /** Directory for the proxy's log file (the local state directory). */
  logDir: string;
  /** Environment the service needs (AISPENDBOOK_HOME, AISPENDBOOK_API); never a secret. */
  env: Record<string, string>;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function launchdPlist(args: string[], logPath: string, env: Record<string, string>): string {
  const envXml = Object.keys(env).length
    ? `  <key>EnvironmentVariables</key>\n  <dict>\n${Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join("\n")}\n  </dict>\n`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
${envXml}  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(logPath)}</string>
  <key>StandardErrorPath</key><string>${xml(logPath)}</string>
</dict>
</plist>
`;
}

/** One ExecStart word: quoted, with the characters systemd treats specially escaped (\, ", % and $). */
export function systemdWord(a: string): string {
  return `"${a.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;
}

export function systemdUnit(args: string[], env: Record<string, string>): string {
  return `[Unit]
Description=AI Spendbook local proxy (counts and timings of local model requests)
After=network-online.target

[Service]
ExecStart=${args.map(systemdWord).join(" ")}
${Object.entries(env).map(([k, v]) => `Environment=${systemdWord(`${k}=${v}`)}`).join("\n")}${Object.keys(env).length ? "\n" : ""}Restart=always
RestartSec=2

[Install]
WantedBy=default.target
`;
}

export interface ServiceResult {
  path: string;
  kind: "launchd" | "systemd";
  ok: boolean;
  detail: string;
}

async function must(run: CommandRunner, cmd: string, args: string[]): Promise<string | null> {
  const r = await run.run(cmd, args, { timeoutMs: 15_000 });
  if (!r) return `${cmd} was not found`;
  return r.code === 0 ? null : `${cmd} ${args.join(" ")} failed: ${(r.stderr || r.stdout).trim().slice(0, 300)}`;
}

export async function installService(d: ServiceDeps, proxyArgs: string[]): Promise<ServiceResult> {
  const args = [...d.command, "local", "proxy", ...proxyArgs];
  if (d.platform === "darwin") {
    const path = join(d.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
    await d.files.writeText(path, launchdPlist(args, join(d.logDir, LOG_FILE), d.env));
    await d.run.run("launchctl", ["bootout", `gui/${d.uid}/${LAUNCHD_LABEL}`], { timeoutMs: 15_000 }); // an older copy, if loaded
    const err = await must(d.run, "launchctl", ["bootstrap", `gui/${d.uid}`, path]);
    return { path, kind: "launchd", ok: !err, detail: err ?? `launchd starts it at login and restarts it if it stops. Log: ${join(d.logDir, LOG_FILE)}` };
  }
  if (d.platform === "linux") {
    const path = join(d.home, ".config", "systemd", "user", SYSTEMD_UNIT);
    await d.files.writeText(path, systemdUnit(args, d.env));
    const err = (await must(d.run, "systemctl", ["--user", "daemon-reload"])) ?? (await must(d.run, "systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT]));
    return {
      path, kind: "systemd", ok: !err,
      detail: err ?? `systemd starts it at login and restarts it if it stops (journalctl --user -u ${SYSTEMD_UNIT}). It stops at logout unless lingering is on: loginctl enable-linger.`,
    };
  }
  throw new Error(`install-service supports macOS (launchd) and Linux (systemd); this is ${d.platform}.`);
}

export async function uninstallService(d: ServiceDeps): Promise<ServiceResult> {
  if (d.platform === "darwin") {
    const path = join(d.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
    await d.run.run("launchctl", ["bootout", `gui/${d.uid}/${LAUNCHD_LABEL}`], { timeoutMs: 15_000 });
    await d.files.removeFile(path);
    return { path, kind: "launchd", ok: true, detail: "Stopped and removed." };
  }
  if (d.platform === "linux") {
    const path = join(d.home, ".config", "systemd", "user", SYSTEMD_UNIT);
    await d.run.run("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT], { timeoutMs: 15_000 });
    await d.files.removeFile(path);
    await d.run.run("systemctl", ["--user", "daemon-reload"], { timeoutMs: 15_000 });
    return { path, kind: "systemd", ok: true, detail: "Stopped and removed." };
  }
  throw new Error(`uninstall-service supports macOS (launchd) and Linux (systemd); this is ${d.platform}.`);
}
