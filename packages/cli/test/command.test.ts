import { afterEach, describe, expect, it } from "vitest";

import { help, HELP } from "../src/cli.js";
import { cmd, detectCommand, INSTALLED_COMMAND, NPX_COMMAND, setCommand } from "../src/command.js";
import { renderTui, type TuiState } from "../src/tui.js";

const signedOut: TuiState = {
  by: "tool", since: "30d", report: null, signedIn: null, credential: null, lastSync: null, pendingSync: null, message: "",
};

describe("hints name a command the user can type", () => {
  afterEach(() => setCommand(INSTALLED_COMMAND));

  it("detects npx from npm exec or the _npx cache path", () => {
    expect(detectCommand({ npm_command: "exec" }, "/usr/local/bin/aispendbook")).toBe(NPX_COMMAND);
    expect(detectCommand({}, "/Users/x/.npm/_npx/abc123/node_modules/.bin/aispendbook")).toBe(NPX_COMMAND);
    expect(detectCommand({}, "/usr/local/bin/aispendbook")).toBe(INSTALLED_COMMAND);
    expect(detectCommand({}, undefined)).toBe(INSTALLED_COMMAND);
  });

  it("uses the npx form in hints when started with npx", () => {
    setCommand(NPX_COMMAND);
    expect(cmd("login")).toBe("npx -y @aispendbook/cli login");
    const screen = renderTui(signedOut);
    expect(screen).toContain("Press l to sign in");
    expect(screen).toContain("npx -y @aispendbook/cli login");
    expect(screen).toContain("l sign in");
    expect(help()).toContain('type "npx -y @aispendbook/cli" where the lines above say "aispendbook"');
  });

  it("keeps the installed form and plain help otherwise", () => {
    expect(cmd("sync")).toBe("aispendbook sync");
    expect(help()).toBe(HELP);
  });

  it("shows the loading line once and hides the sign-in key once signed in", () => {
    const loading = renderTui(signedOut);
    expect(loading.split("Reading local logs...").length - 1).toBe(1);
    expect(renderTui({ ...signedOut, signedIn: "Personal workspace (a@b.c)" })).not.toContain("l sign in");
  });
});
