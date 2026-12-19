/**
 * `aispendbook login | logout | whoami`: browser sign-in to an AI Spendbook workspace.
 *
 * OAuth 2.1 authorization code flow with PKCE (S256) against the same authorization server the
 * workspace MCP connector uses, as a native app with a loopback redirect (RFC 8252): the CLI listens on
 * 127.0.0.1 on a free port, opens the consent page in the browser, and exchanges the returned code.
 * Endpoints and the resource come from discovery (RFC 9728, RFC 8414); the client registers itself
 * (RFC 7591) once per server. Scopes: workspace.read and spend.write.
 *
 * The tokens are kept in the OS keychain where there is one (./secrets.ts: macOS keychain, or
 * secret-tool on Linux), else in <state dir>/auth.json, readable by the user only (0600); the CLI says
 * which. A token file left from an older version is moved into the keychain on first use. The access
 * token is refreshed with the refresh token when it is about to expire (refresh tokens rotate on use).
 */
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";

import { DEFAULTS } from "./config.js";
import { SECRET_ACCOUNTS, type KeychainOrFile } from "./secrets.js";
import type { Clock, FileSystem, HttpClient } from "./types.js";
import { cmd } from "./command.js";

export const SCOPES = "workspace.read spend.write";

export interface StoredAuth {
  apiBase: string;
  issuer: string;
  resource: string;
  clientId: string;
  tokenEndpoint: string;
  revocationEndpoint: string | null;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string; // ISO
  scope: string;
}

export interface AuthStore {
  readonly path: string;
  load(): Promise<StoredAuth | null>;
  save(auth: StoredAuth): Promise<void>;
  /** True when something was removed. */
  clear(): Promise<boolean>;
}

export class FileAuthStore implements AuthStore {
  readonly path: string;

  constructor(private readonly fs: FileSystem, stateDir: string) {
    this.path = join(stateDir, DEFAULTS.authFileName);
  }

  async load(): Promise<StoredAuth | null> {
    try {
      const a = JSON.parse(await this.fs.readText(this.path)) as StoredAuth;
      return typeof a.accessToken === "string" && typeof a.apiBase === "string" ? a : null;
    } catch {
      return null;
    }
  }

  async save(auth: StoredAuth): Promise<void> {
    // FileSystem.writeText creates the file with mode 0600 (owner read and write only).
    await this.fs.writeText(this.path, `${JSON.stringify(auth, null, 2)}\n`);
  }

  async clear(): Promise<boolean> {
    if (!(await this.load())) return false;
    await this.fs.removeFile(this.path);
    return true;
  }
}

/** The tokens in the OS keychain, else in the 0600 file (FileAuthStore), which an older version used. */
export class SecretAuthStore implements AuthStore {
  private saved: string;

  constructor(private readonly secrets: () => Promise<KeychainOrFile>, private readonly legacy: FileAuthStore) {
    this.saved = legacy.path;
  }

  /** Where the tokens were last saved, in words. */
  get path(): string {
    return this.saved;
  }

  private static parse(text: string | null): StoredAuth | null {
    if (!text) return null;
    try {
      const a = JSON.parse(text) as StoredAuth;
      return typeof a.accessToken === "string" && typeof a.apiBase === "string" ? a : null;
    } catch {
      return null;
    }
  }

  async load(): Promise<StoredAuth | null> {
    const s = await this.secrets();
    if (!s.primary) return this.legacy.load();
    const stored = SecretAuthStore.parse(await s.primary.get(SECRET_ACCOUNTS.auth));
    if (stored) return stored;
    const old = await this.legacy.load();
    if (old && (await s.primary.set(SECRET_ACCOUNTS.auth, JSON.stringify(old)))) await this.legacy.clear();
    return old;
  }

  async save(auth: StoredAuth): Promise<void> {
    const s = await this.secrets();
    if (s.primary && (await s.primary.set(SECRET_ACCOUNTS.auth, JSON.stringify(auth)))) {
      await this.legacy.clear();
      this.saved = s.primary.where;
      return;
    }
    await this.legacy.save(auth);
    this.saved = `${this.legacy.path}, readable by you only (${s.primary ? "the OS keychain refused it" : "no OS keychain found on this machine"})`;
  }

  async clear(): Promise<boolean> {
    const s = await this.secrets();
    const k = s.primary ? await s.primary.delete(SECRET_ACCOUNTS.auth) : false;
    const f = await this.legacy.clear();
    return k || f;
  }
}

export interface ServerInfo {
  issuer: string;
  resource: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
  revocationEndpoint: string | null;
}

export interface TokenSet {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number;
  scope: string;
}

/** The authorization server's HTTP endpoints. */
export interface AuthorizationServer {
  discover(apiBase: string): Promise<ServerInfo>;
  register(info: ServerInfo, redirectUri: string): Promise<string>;
  token(endpoint: string, form: Record<string, string>): Promise<TokenSet>;
  revoke(endpoint: string, form: Record<string, string>): Promise<void>;
}

export interface CallbackResult {
  code: string | null;
  state: string | null;
  iss: string | null;
  error: string | null;
}

/** A one-shot HTTP listener on 127.0.0.1 that receives the browser redirect. */
export interface CallbackReceiver {
  start(path: string): Promise<{ redirectUri: string; result: Promise<CallbackResult>; close(): void }>;
}

export interface BrowserOpener {
  open(url: string): Promise<boolean>;
}

export class AuthError extends Error {}

class Http implements AuthorizationServer {
  constructor(private readonly http: HttpClient) {}

  private async json(url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<Record<string, unknown>> {
    const res = await this.http(url, init);
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // not JSON
    }
    if (res.status < 200 || res.status >= 300) {
      const msg = body.error_description ?? body.error ?? (body.error as { message?: string } | undefined)?.message;
      throw new AuthError(`${url}: HTTP ${res.status}${typeof msg === "string" ? `: ${msg}` : ""}`);
    }
    return body;
  }

  async discover(apiBase: string): Promise<ServerInfo> {
    const pr = await this.json(`${apiBase}/.well-known/oauth-protected-resource`, { method: "GET", headers: { accept: "application/json" } });
    const resource = typeof pr.resource === "string" ? pr.resource : null;
    const as = Array.isArray(pr.authorization_servers) && typeof pr.authorization_servers[0] === "string" ? pr.authorization_servers[0] : null;
    if (!resource || !as) throw new AuthError(`${apiBase} did not describe its authorization server.`);
    const md = await this.json(`${as.replace(/\/+$/, "")}/.well-known/oauth-authorization-server`, { method: "GET", headers: { accept: "application/json" } });
    const s = (k: string) => (typeof md[k] === "string" ? (md[k] as string) : null);
    const authz = s("authorization_endpoint");
    const token = s("token_endpoint");
    if (!authz || !token) throw new AuthError("The authorization server metadata has no authorization or token endpoint.");
    const methods = Array.isArray(md.code_challenge_methods_supported) ? md.code_challenge_methods_supported : [];
    if (!methods.includes("S256")) throw new AuthError("The authorization server does not support PKCE S256.");
    return { issuer: s("issuer") ?? as, resource, authorizationEndpoint: authz, tokenEndpoint: token,
      registrationEndpoint: s("registration_endpoint"), revocationEndpoint: s("revocation_endpoint") };
  }

  async register(info: ServerInfo, redirectUri: string): Promise<string> {
    if (!info.registrationEndpoint) throw new AuthError("The authorization server does not allow client registration.");
    const body = await this.json(info.registrationEndpoint, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: DEFAULTS.oauthClientName, redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"], token_endpoint_auth_method: "none" }),
    });
    if (typeof body.client_id !== "string") throw new AuthError("Client registration returned no client_id.");
    return body.client_id;
  }

  async token(endpoint: string, form: Record<string, string>): Promise<TokenSet> {
    const body = await this.json(endpoint, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(form).toString(),
    });
    if (typeof body.access_token !== "string") throw new AuthError("The token response has no access token.");
    return {
      accessToken: body.access_token, refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : null,
      expiresIn: typeof body.expires_in === "number" ? body.expires_in : 3600, scope: typeof body.scope === "string" ? body.scope : "",
    };
  }

  async revoke(endpoint: string, form: Record<string, string>): Promise<void> {
    await this.json(endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
  }
}

export function httpAuthorizationServer(http: HttpClient): AuthorizationServer {
  return new Http(http);
}

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32)); // 43 characters
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}

export interface LoginDeps {
  server: AuthorizationServer;
  receiver: CallbackReceiver;
  opener: BrowserOpener;
  store: AuthStore;
  clock: Clock;
  say(text: string): void;
}

/** Sign-in, token refresh and sign-out. */
export class AuthService {
  constructor(private readonly d: LoginDeps) {}

  async login(apiBase: string, timeoutMs: number): Promise<StoredAuth> {
    const info = await this.d.server.discover(apiBase);
    const cb = await this.d.receiver.start(DEFAULTS.oauthCallbackPath);
    try {
      const prior = await this.d.store.load();
      const clientId = prior && prior.issuer === info.issuer && prior.clientId ? prior.clientId : await this.d.server.register(info, cb.redirectUri);
      const { verifier, challenge } = pkcePair();
      const state = b64url(randomBytes(16));
      const url = new URL(info.authorizationEndpoint);
      for (const [k, v] of Object.entries({
        response_type: "code", client_id: clientId, redirect_uri: cb.redirectUri, scope: SCOPES, state,
        code_challenge: challenge, code_challenge_method: "S256", resource: info.resource,
      })) url.searchParams.set(k, v);
      const opened = await this.d.opener.open(url.toString());
      this.d.say(`${opened ? "Opened your browser to sign in. If it did not open, visit" : "Open this address to sign in"}:\n  ${url.toString()}`);
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new AuthError(`Sign-in timed out. Run ${cmd("login")} again.`)), timeoutMs);
      });
      const r = await Promise.race([cb.result, timeout]).finally(() => clearTimeout(timer));
      if (r.error) throw new AuthError(`Sign-in was not completed: ${r.error}.`);
      if (!r.code || r.state !== state) throw new AuthError("The sign-in response did not match this request; nothing was saved.");
      if (r.iss && r.iss !== info.issuer) throw new AuthError("The sign-in response came from another issuer; nothing was saved.");
      const t = await this.d.server.token(info.tokenEndpoint, {
        grant_type: "authorization_code", code: r.code, redirect_uri: cb.redirectUri, client_id: clientId,
        code_verifier: verifier, resource: info.resource,
      });
      const auth: StoredAuth = {
        apiBase, issuer: info.issuer, resource: info.resource, clientId, tokenEndpoint: info.tokenEndpoint,
        revocationEndpoint: info.revocationEndpoint, accessToken: t.accessToken, refreshToken: t.refreshToken,
        expiresAt: new Date(this.d.clock.now().getTime() + t.expiresIn * 1000).toISOString(), scope: t.scope || SCOPES,
      };
      await this.d.store.save(auth);
      return auth;
    } finally {
      cb.close();
    }
  }

  /** A valid access token for apiBase, refreshed when needed; null when not signed in there. */
  async accessToken(apiBase: string): Promise<string | null> {
    const a = await this.d.store.load();
    if (!a || a.apiBase !== apiBase) return null;
    if (Date.parse(a.expiresAt) - this.d.clock.now().getTime() > DEFAULTS.tokenRefreshMarginMs) return a.accessToken;
    if (!a.refreshToken) return null;
    const t = await this.d.server.token(a.tokenEndpoint, {
      grant_type: "refresh_token", refresh_token: a.refreshToken, client_id: a.clientId, resource: a.resource,
    });
    const next: StoredAuth = {
      ...a, accessToken: t.accessToken, refreshToken: t.refreshToken ?? a.refreshToken,
      expiresAt: new Date(this.d.clock.now().getTime() + t.expiresIn * 1000).toISOString(), scope: t.scope || a.scope,
    };
    await this.d.store.save(next);
    return next.accessToken;
  }

  async status(): Promise<StoredAuth | null> {
    return this.d.store.load();
  }

  /** Revokes the grant at the server (best effort) and removes the local file. */
  async logout(): Promise<{ removed: boolean; revoked: boolean }> {
    const a = await this.d.store.load();
    let revoked = false;
    if (a?.revocationEndpoint && a.refreshToken) {
      try {
        await this.d.server.revoke(a.revocationEndpoint, { token: a.refreshToken, token_type_hint: "refresh_token", client_id: a.clientId });
        revoked = true;
      } catch {
        revoked = false;
      }
    }
    return { removed: await this.d.store.clear(), revoked };
  }
}
