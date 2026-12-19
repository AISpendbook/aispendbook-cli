/**
 * Where the CLI keeps secrets (the sign-in tokens, a saved ingestion key, the proxy's LAN token): the OS
 * keychain where there is one, else a file readable by the user only (0600), and it says which.
 *
 * - macOS: the login keychain through /usr/bin/security, as a generic password (service
 *   SECRET_SERVICE, one account per secret). The secret never goes on a command line, where `ps` would
 *   show it: the add command is given to `security -i` (interactive mode, commands read from stdin)
 *   with the value as hex (-X). Read with `find-generic-password -w`, removed with
 *   `delete-generic-password`. From `man security` (macOS 26): add-generic-password -a account
 *   -s service -X hexpassword -U (update if present), find-generic-password -w (print the password
 *   only), and -i ("Run security in interactive mode ... commands on stdin until an EOF").
 * - Linux: `secret-tool` (libsecret) when it is installed and a Secret Service answers, with
 *   attributes service SECRET_SERVICE and account. `secret-tool store --label=... attr value` reads the
 *   secret from stdin ("A password to store can also be piped in via stdin"), `lookup` prints it,
 *   `clear` removes it. https://manpages.debian.org/testing/libsecret-tools/secret-tool.1.en.html
 * - Anywhere else, or when the keychain refuses: a 0600 file in the state directory, and the CLI says
 *   so where it stores something.
 */
import { join } from "node:path";

import type { CommandRunner, FileSystem } from "./types.js";

export const SECRET_SERVICE = "aispendbook-cli";
const SECRETS_FILE = "secrets.json";
const RUN_TIMEOUT_MS = 10_000;

export interface SecretStore {
  /** Where secrets go, in words ("the macOS keychain", "~/.aispendbook/secrets.json (0600)"). */
  readonly where: string;
  /** True for an OS keychain; false for the file fallback. */
  readonly keychain: boolean;
  get(account: string): Promise<string | null>;
  /** False when the store refused (the caller falls back to the file and says so). */
  set(account: string, value: string): Promise<boolean>;
  delete(account: string): Promise<boolean>;
}

const hex = (s: string) => Buffer.from(s, "utf8").toString("hex");
const SAFE = /^[A-Za-z0-9_.:@-]{1,100}$/;

function account(a: string): string {
  if (!SAFE.test(a)) throw new Error(`Not a valid secret name: ${a}`);
  return a;
}

/** The macOS login keychain through /usr/bin/security. */
export class MacKeychainStore implements SecretStore {
  readonly where = `the macOS keychain (service ${SECRET_SERVICE})`;
  readonly keychain = true;
  constructor(private readonly run: CommandRunner) {}

  async get(a: string): Promise<string | null> {
    const r = await this.run.run("security", ["find-generic-password", "-s", SECRET_SERVICE, "-a", account(a), "-w"], { timeoutMs: RUN_TIMEOUT_MS });
    if (!r || r.code !== 0) return null;
    const v = r.stdout.replace(/\r?\n$/, "");
    return v || null;
  }

  async set(a: string, value: string): Promise<boolean> {
    const cmd = `add-generic-password -U -s ${SECRET_SERVICE} -a ${account(a)} -l ${SECRET_SERVICE} -X ${hex(value)}\n`;
    const r = await this.run.run("security", ["-i"], { input: cmd, timeoutMs: RUN_TIMEOUT_MS });
    if (!r || r.code !== 0 || /error/i.test(r.stderr)) return false;
    return (await this.get(a)) === value;
  }

  async delete(a: string): Promise<boolean> {
    const r = await this.run.run("security", ["delete-generic-password", "-s", SECRET_SERVICE, "-a", account(a)], { timeoutMs: RUN_TIMEOUT_MS });
    return !!r && r.code === 0;
  }
}

/** libsecret's secret-tool (GNOME Keyring, KWallet through the Secret Service API). */
export class SecretToolStore implements SecretStore {
  readonly where = `the Secret Service keyring (secret-tool, service ${SECRET_SERVICE})`;
  readonly keychain = true;
  constructor(private readonly run: CommandRunner) {}

  async get(a: string): Promise<string | null> {
    const r = await this.run.run("secret-tool", ["lookup", "service", SECRET_SERVICE, "account", account(a)], { timeoutMs: RUN_TIMEOUT_MS });
    if (!r || r.code !== 0) return null;
    const v = r.stdout.replace(/\r?\n$/, "");
    return v || null;
  }

  async set(a: string, value: string): Promise<boolean> {
    const r = await this.run.run("secret-tool", ["store", `--label=AI Spendbook CLI (${a})`, "service", SECRET_SERVICE, "account", account(a)], { input: value, timeoutMs: RUN_TIMEOUT_MS });
    if (!r || r.code !== 0) return false;
    return (await this.get(a)) === value;
  }

  async delete(a: string): Promise<boolean> {
    const r = await this.run.run("secret-tool", ["clear", "service", SECRET_SERVICE, "account", account(a)], { timeoutMs: RUN_TIMEOUT_MS });
    return !!r && r.code === 0;
  }
}

/** The fallback: one JSON file in the state directory, written 0600 (FileSystem.writeText). */
export class FileSecretStore implements SecretStore {
  readonly keychain = false;
  readonly path: string;
  constructor(private readonly fs: FileSystem, stateDir: string) {
    this.path = join(stateDir, SECRETS_FILE);
  }

  get where(): string {
    return `${this.path} (readable by you only)`;
  }

  private async all(): Promise<Record<string, string>> {
    try {
      const v = JSON.parse(await this.fs.readText(this.path)) as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  async get(a: string): Promise<string | null> {
    const v = (await this.all())[account(a)];
    return typeof v === "string" && v ? v : null;
  }

  async set(a: string, value: string): Promise<boolean> {
    const all = await this.all();
    all[account(a)] = value;
    await this.fs.writeText(this.path, `${JSON.stringify(all, null, 2)}\n`);
    return true;
  }

  async delete(a: string): Promise<boolean> {
    const all = await this.all();
    if (!(account(a) in all)) return false;
    delete all[a];
    if (Object.keys(all).length) await this.fs.writeText(this.path, `${JSON.stringify(all, null, 2)}\n`);
    else await this.fs.removeFile(this.path);
    return true;
  }
}

/**
 * The OS keychain, falling back to the file when the keychain is missing or refuses. `lastWhere` says
 * where the last secret was stored, so the command can say so.
 */
export class KeychainOrFile implements SecretStore {
  lastWhere: string;
  constructor(readonly primary: SecretStore | null, readonly file: FileSecretStore) {
    this.lastWhere = primary?.where ?? file.where;
  }

  get where(): string {
    return this.primary?.where ?? this.file.where;
  }

  get keychain(): boolean {
    return this.primary !== null;
  }

  async get(a: string): Promise<string | null> {
    return (this.primary ? await this.primary.get(a) : null) ?? (await this.file.get(a));
  }

  async set(a: string, value: string): Promise<boolean> {
    if (this.primary && (await this.primary.set(a, value))) {
      await this.file.delete(a); // never leave an older copy in the file
      this.lastWhere = this.primary.where;
      return true;
    }
    await this.file.set(a, value);
    this.lastWhere = this.file.where;
    return true;
  }

  async delete(a: string): Promise<boolean> {
    const k = this.primary ? await this.primary.delete(a) : false;
    const f = await this.file.delete(a);
    return k || f;
  }
}

/** The keychain this OS has, if any: macOS security, or secret-tool when installed. */
export async function osKeychain(platform: string, run: CommandRunner | undefined): Promise<SecretStore | null> {
  if (!run) return null;
  if (platform === "darwin") return new MacKeychainStore(run);
  if (platform === "linux") {
    const r = await run.run("secret-tool", ["--version"], { timeoutMs: RUN_TIMEOUT_MS });
    return r ? new SecretToolStore(run) : null; // null: not installed
  }
  return null;
}

export async function secretStore(platform: string, run: CommandRunner | undefined, fs: FileSystem, stateDir: string): Promise<KeychainOrFile> {
  return new KeychainOrFile(await osKeychain(platform, run), new FileSecretStore(fs, stateDir));
}

/** The secret names this CLI uses. */
export const SECRET_ACCOUNTS = {
  auth: "auth",
  ingestionKey: "ingestion-key",
  lanToken: "lan-token",
} as const;
