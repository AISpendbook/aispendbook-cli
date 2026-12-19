/** `local proxy install-service | uninstall-service`: launchd and systemd files, the commands run, no secrets. */
import { describe, expect, it } from "vitest";

import { runCli } from "../src/cli.js";
import { LAUNCHD_LABEL, launchdPlist, SYSTEMD_UNIT, systemdUnit, systemdWord } from "../src/local/service.js";
import type { CommandRunner } from "../src/types.js";
import { makeDeps } from "./helpers.js";
import { FakeSystem, fakeLocal } from "./local-fakes.js";

class Runner implements CommandRunner {
  calls: string[][] = [];
  async run(cmd: string, args: string[]) {
    this.calls.push([cmd, ...args]);
    return { code: 0, stdout: "", stderr: "" };
  }
}

const SELF = ["/usr/local/bin/node", "/opt/aispendbook/dist/bin.js"];

function deps(os: string) {
  const runner = new Runner();
  const local = fakeLocal({ system: new FakeSystem([], os), uid: () => 501, selfCommand: () => SELF });
  const made = makeDeps({ local, runner, platform: os, home: "/Users/me", env: { AISPENDBOOK_HOME: "/Users/me/.aispendbook", AISPENDBOOK_INGESTION_KEY: "afk_never_written" } });
  return { ...made, runner };
}

describe("install-service --allow-lan", () => {
  it("keeps a LAN token given in the environment where the service reads it, never in the service file", async () => {
    const runner = new Runner();
    const local = fakeLocal({ system: new FakeSystem([], "darwin"), uid: () => 501, selfCommand: () => SELF });
    const token = "lan-token-from-env-0123456789";
    const { deps: d, out, fs } = makeDeps({ local, runner, platform: "darwin", home: "/Users/me", env: { AISPENDBOOK_HOME: "/Users/me/.aispendbook", AISPENDBOOK_LAN_TOKEN: token } });
    expect(await runCli(["local", "proxy", "install-service", "--listen", "0.0.0.0:11435", "--allow-lan"], d)).toBe(0);
    const plist = fs.written.get(`/Users/me/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`)!;
    expect(plist).not.toContain(token);
    expect(out.join("\n")).toMatch(/AISPENDBOOK_LAN_TOKEN.*saved .* for the service/);
    expect([...fs.written.values()].some((t) => t.includes(token))).toBe(true); // in the 0600 secrets file (no keychain here)
  });
});

describe("install-service", () => {
  it("macOS: writes a KeepAlive launchd agent with the proxy flags and bootstraps it", async () => {
    const { deps: d, runner, out, fs } = deps("darwin");
    expect(await runCli(["local", "proxy", "install-service", "--target", "http://127.0.0.1:11434", "--class", "chat"], d)).toBe(0);
    const path = `/Users/me/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`;
    const plist = fs.written.get(path)!;
    expect(plist).toContain("<key>KeepAlive</key><true/>");
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    for (const a of [...SELF, "local", "proxy", "--target", "http://127.0.0.1:11434", "--class", "chat"]) expect(plist).toContain(`<string>${a}</string>`);
    expect(plist).toContain("<key>AISPENDBOOK_HOME</key><string>/Users/me/.aispendbook</string>");
    expect(plist).not.toContain("afk_never_written"); // no secret in the service file
    expect(runner.calls).toContainEqual(["launchctl", "bootstrap", "gui/501", path]);
    expect(out.join("\n")).toMatch(/restarts it if it stops/);
    expect(await runCli(["local", "proxy", "uninstall-service"], d)).toBe(0);
    expect(runner.calls).toContainEqual(["launchctl", "bootout", `gui/501/${LAUNCHD_LABEL}`]);
    expect(fs.written.has(path)).toBe(false);
  });

  it("Linux: writes a Restart=always systemd user unit and enables it", async () => {
    const { deps: d, runner, fs } = deps("linux");
    expect(await runCli(["local", "proxy", "install-service", "--listen", "127.0.0.1:11435"], d)).toBe(0);
    const unit = fs.written.get(`/Users/me/.config/systemd/user/${SYSTEMD_UNIT}`)!;
    expect(unit).toContain("Restart=always");
    expect(unit).toContain('ExecStart="/usr/local/bin/node" "/opt/aispendbook/dist/bin.js" "local" "proxy" "--listen" "127.0.0.1:11435"');
    expect(runner.calls).toEqual([["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", "--now", SYSTEMD_UNIT]]);
  });

  it("refuses secrets on the command line, and --sync-every without a saved key", async () => {
    const { deps: d, err } = deps("darwin");
    expect(await runCli(["local", "proxy", "install-service", "--key", "afk_x_y"], d)).toBe(2);
    expect(err.join("\n")).toMatch(/writes no secret into the service file/);
    expect(await runCli(["local", "proxy", "install-service", "--deployment", "d", "--sync-every", "5m"], d)).toBe(2);
    expect(err.join("\n")).toMatch(/cannot read \$AISPENDBOOK_INGESTION_KEY/);
  });

  it("quotes ExecStart words and escapes XML", () => {
    expect(systemdWord('/a b/"c"$%')).toBe('"/a b/\\"c\\"$$%%"');
    expect(launchdPlist(["/A & B/<x>"], "/log", {})).toContain("<string>/A &amp; B/&lt;x&gt;</string>");
    expect(systemdUnit(["/x y"], { AISPENDBOOK_HOME: "/h h" })).toContain('Environment="AISPENDBOOK_HOME=/h h"');
  });
});
