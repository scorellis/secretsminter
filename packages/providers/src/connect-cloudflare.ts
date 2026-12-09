/**
 * Cloudflare approval-click bootstrap (story 0029): OAuth 2.0 authorization code with PKCE (S256),
 * loopback redirect — the way `wrangler login` works, against a private OAuth client registered in the
 * operator's own account.
 *
 * Confirmed (2026-12-02):
 *   - Endpoints, from https://dash.cloudflare.com/.well-known/openid-configuration and
 *     developers.cloudflare.com/fundamentals/oauth/integrate-with-cloudflare/:
 *     authorize `https://dash.cloudflare.com/oauth2/auth`, token `.../oauth2/token`, revoke
 *     `.../oauth2/revoke`; the discovery document lists `offline_access`, but a client registered in
 *     the dashboard is refused it (see below); S256 is a supported PKCE method; token auth method `none` is supported (a public client has no secret).
 *   - developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/: CLI clients use the
 *     authorization code flow with PKCE (S256) and token endpoint auth method `none`; new clients are
 *     private (only members of the owning account can authorize them).
 *   - GET /client/v4/oauth/scopes lists `access-service-token.write` ("Access: Service Tokens Write")
 *     (issue #5).
 *
 * Requested scope, and nothing else: `access-service-token.write`. If Cloudflare grants anything wider,
 * the grant is revoked and the flow fails. The account is read from GET /accounts when that lists it;
 * otherwise the operator names it (an account id is not a secret).
 *
 * Seen on the first live run (2026-12-02):
 *   - Requesting `offline_access` is refused for a dashboard-registered client ("invalid_scope … The
 *     OAuth 2.0 Client is not allowed to request scope 'offline_access'"). So no refresh token is
 *     issued: an approval lasts one access-token lifetime (Cloudflare's `expires_in`, recorded as
 *     `accessExpiresAt`), and the operator re-runs `connect cloudflare` when it ends. Refresh is still
 *     handled if Cloudflare ever returns a refresh token.
 *   - GET /accounts answers a token holding only `access-service-token.write` with an EMPTY list, so
 *     the operator passes `--account-id`.
 *   - Cloudflare's own `error` / `error_description` are carried into the error (sanitized).
 */

import { createHash } from "node:crypto";
import { SecretValue } from "@secretsminter/core";
import {
  ConnectError,
  DEFAULT_CONNECT_TIMEOUT_MS,
  assertNotExpired,
  errorBodyText,
  saidSuffix,
  vendorText,
  defaultBrowserOpener,
  defaultConnectHttp,
  defaultLoopback,
  hostMatches,
  jsonOrNull,
  openChecked,
  page,
  randomToken,
  stateMatches,
  waiter,
  VAULT,
  type BootstrapVault,
  type BrowserOpener,
  type ConnectHttp,
  type LoopbackFactory,
} from "./connect-common.js";

export const CF_AUTHORIZE_URL = "https://dash.cloudflare.com/oauth2/auth";
export const CF_TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
export const CF_REVOKE_URL = "https://dash.cloudflare.com/oauth2/revoke";
const CF_API = "https://api.cloudflare.com/client/v4";

/**
 * The one permission secretsminter needs, and the only scope requested. `offline_access` is NOT
 * requested: Cloudflare refuses it for a dashboard-registered client, so there is no refresh token and
 * an approval lasts one access-token lifetime; re-run `connect cloudflare` when it expires.
 */
export const CF_REQUIRED_SCOPE = "access-service-token.write";
export const CF_SCOPES: readonly string[] = [CF_REQUIRED_SCOPE];
/**
 * Tolerated in a grant though never requested: it confers no permission over any resource, only the
 * ability to refresh, and the approval's own expiry still bounds every refresh.
 */
const CF_TOLERATED_EXTRA = "offline_access";
export const CF_CALLBACK_PATH = "/cloudflare/callback";

const CLIENT_ID = /^[A-Za-z0-9-]{8,64}$/;
const ACCOUNT_ID = /^[0-9a-f]{32}$/;

/** The value-free record of a Cloudflare approval. Safe to write to disk and print. */
export interface CloudflareConnection {
  readonly clientId: string;
  readonly accountId: string;
  readonly scopes: readonly string[];
  readonly approvedAt: string;
  readonly approvedUntil: string;
  /**
   * When the stored access token stops working. With no refresh token this is also when the approval
   * ends (`approvedUntil` equals it); with one, a refresh replaces it.
   */
  readonly accessExpiresAt: string;
}

export interface CloudflareConnectDeps {
  readonly clientId: string;
  /** Required when the token cannot list accounts, or can see more than one. */
  readonly accountId?: string;
  readonly lifetimeHours: number;
  readonly vault: BootstrapVault;
  readonly http?: ConnectHttp;
  readonly open?: BrowserOpener;
  readonly loopback?: LoopbackFactory;
  readonly now?: () => number;
  readonly random?: (n: number) => Buffer;
  readonly timeoutMs?: number;
  /** Operator-facing lines (stderr). Never handed a value. */
  readonly say?: (line: string) => void;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
}

function form(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}

const FORM_HEADERS = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };

/** PKCE S256: challenge = base64url(sha256(verifier)). */
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/** Run the flow: open the consent page, wait for Approve, exchange the code, store the tokens. */
export async function connectCloudflare(d: CloudflareConnectDeps): Promise<CloudflareConnection> {
  if (!CLIENT_ID.test(d.clientId)) throw new ConnectError("the OAuth client id does not look like a Cloudflare client id");
  if (d.accountId !== undefined && !ACCOUNT_ID.test(d.accountId)) {
    throw new ConnectError("the account id must be 32 hex characters");
  }
  const http = d.http ?? defaultConnectHttp;
  const open = d.open ?? defaultBrowserOpener;
  const now = d.now ?? (() => Date.now());
  const say = d.say ?? (() => {});
  const verifier = randomToken(48, d.random);
  const state = randomToken(24, d.random);
  const got = waiter<string>(d.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS, "approval from Cloudflare");

  const server = await (d.loopback ?? defaultLoopback)(async (req) => {
    if (!hostMatches(server.origin, req.host)) {
      got.reject(new ConnectError("a callback arrived addressed to another host; refused and stopped"));
      return { status: 400, html: page("Refused", "<p>Refused: wrong host.</p>") };
    }
    if (req.path !== CF_CALLBACK_PATH || got.settled) return { status: 404, html: page("Not found", "") };
    if (!stateMatches(state, req.query.get("state"))) {
      got.reject(new ConnectError("the callback's state did not match this run; refused and stopped"));
      return { status: 400, html: page("Refused", "<p>Refused: this page was not started by secretsminter.</p>") };
    }
    const err = req.query.get("error");
    const code = req.query.get("code");
    if (err !== null || code === null || code.length === 0) {
      // Cloudflare's own error code and description (e.g. invalid_scope), sanitized: they say WHY.
      const why = vendorText([err, req.query.get("error_description")], [state]);
      got.reject(new ConnectError(`Cloudflare did not grant access (declined or failed)${saidSuffix("Cloudflare", why)}; nothing was stored`));
      return { status: 200, html: page("Not approved", "<p>Not approved. Nothing was stored.</p>") };
    }
    got.resolve(code);
    return { status: 200, html: page("Approved", "<p>Approved. secretsminter has its Cloudflare permission. You can close this tab.</p>") };
  });

  try {
    const redirectUri = `${server.origin}${CF_CALLBACK_PATH}`;
    const url =
      `${CF_AUTHORIZE_URL}?` +
      form({
        response_type: "code",
        client_id: d.clientId,
        redirect_uri: redirectUri,
        scope: CF_SCOPES.join(" "),
        state,
        code_challenge: pkceChallenge(verifier),
        code_challenge_method: "S256",
      });
    say(`Opening Cloudflare's consent page (${CF_AUTHORIZE_URL}). Approve it only if this command just opened it.`);
    await openChecked(open, url, server.origin);
    const code = await got.promise;

    const res = await http(CF_TOKEN_URL, {
      method: "POST",
      headers: FORM_HEADERS,
      body: form({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: d.clientId, code_verifier: verifier }),
    });
    if (res.status >= 400) {
      const why = await errorBodyText(res, [code, verifier]);
      throw new ConnectError(`Cloudflare token exchange failed (HTTP ${res.status})${saidSuffix("Cloudflare", why)}; nothing was stored`);
    }
    const tok = (await jsonOrNull(res)) as TokenResponse | null;
    if (tok === null || typeof tok.access_token !== "string" || tok.access_token.length === 0) {
      throw new ConnectError("Cloudflare token exchange returned no access token; nothing was stored");
    }
    const access = new SecretValue(tok.access_token);
    const refresh = typeof tok.refresh_token === "string" && tok.refresh_token.length > 0 ? new SecretValue(tok.refresh_token) : null;

    try {
      const granted = typeof tok.scope === "string" ? tok.scope.split(/\s+/).filter((s) => s.length > 0) : [...CF_SCOPES];
      const extra = granted.filter((s) => !CF_SCOPES.includes(s) && s !== CF_TOLERATED_EXTRA);
      if (extra.length > 0) throw new ConnectError(`Cloudflare granted more than was asked (${extra.join(", ")}); refused`);
      if (!granted.includes(CF_REQUIRED_SCOPE)) throw new ConnectError(`Cloudflare did not grant ${CF_REQUIRED_SCOPE}; refused`);

      const accountId = await pickAccount(http, access, d.accountId);
      const t = now();
      const lifetimeMs = d.lifetimeHours * 3_600_000;
      const statedExpiry = typeof tok.expires_in === "number" && tok.expires_in > 0;
      const accessMs = (statedExpiry ? (tok.expires_in as number) : 3600) * 1000;
      // Without a refresh token the approval can last no longer than the access token itself.
      const untilMs = refresh === null ? Math.min(lifetimeMs, accessMs) : lifetimeMs;
      const lifetime = statedExpiry ? `${tok.expires_in} s, as Cloudflare stated` : "Cloudflare stated none; assumed 3600 s";
      say(
        refresh === null
          ? `Cloudflare issued no refresh token, so this approval lasts one access-token lifetime (${lifetime}), until ${new Date(t + untilMs).toISOString()}. Re-run \`secretsminter connect cloudflare\` when it expires.`
          : `Cloudflare issued a refresh token; the access token (${lifetime}) renews itself until the approval ends.`,
      );

      await d.vault.put(VAULT.cfAccess, access);
      if (refresh !== null) await d.vault.put(VAULT.cfRefresh, refresh);
      else await d.vault.remove(VAULT.cfRefresh);
      return {
        clientId: d.clientId,
        accountId,
        scopes: granted,
        approvedAt: new Date(t).toISOString(),
        approvedUntil: new Date(t + untilMs).toISOString(),
        accessExpiresAt: new Date(t + accessMs).toISOString(),
      };
    } catch (err) {
      // Never leave a live grant behind a failed connect.
      await revokeAtCloudflare(http, d.clientId, [refresh, access]);
      await d.vault.remove(VAULT.cfAccess).catch(() => false);
      await d.vault.remove(VAULT.cfRefresh).catch(() => false);
      throw err;
    }
  } finally {
    await server.close();
  }
}

async function pickAccount(http: ConnectHttp, access: SecretValue, wanted: string | undefined): Promise<string> {
  const res = await http(`${CF_API}/accounts?per_page=50`, {
    method: "GET",
    headers: { Authorization: `Bearer ${access.expose()}`, Accept: "application/json" },
  });
  const body = res.status < 400 ? ((await jsonOrNull(res)) as { result?: { id?: unknown }[] } | null) : null;
  const ids = Array.isArray(body?.result)
    ? body.result.map((a) => a.id).filter((x): x is string => typeof x === "string" && ACCOUNT_ID.test(x))
    : null;
  // A token holding only access-service-token.write answers GET /accounts with an empty list (seen
  // 2026-12-02), so an empty list means "cannot see accounts", not "reaches none". The operator's
  // --account-id is then trusted; a wrong id fails loudly at the first mint.
  if (ids === null || ids.length === 0) {
    if (wanted !== undefined) return wanted;
    throw new ConnectError(
      `the approval cannot list accounts (HTTP ${res.status}); pass --account-id <id> (the id is not a secret)`,
    );
  }
  if (wanted !== undefined) {
    if (!ids.includes(wanted)) throw new ConnectError("the approval does not reach the account you named; refused");
    return wanted;
  }
  if (ids.length === 1) return ids[0] as string;
  throw new ConnectError(`the approval reaches ${ids.length} accounts; pass --account-id <id> to pick one`);
}

/** Best effort: POST each present token to the revoke endpoint. True when every call answered 2xx. */
async function revokeAtCloudflare(http: ConnectHttp, clientId: string, tokens: readonly (SecretValue | null)[]): Promise<boolean> {
  let ok = true;
  for (const t of tokens) {
    if (t === null) continue;
    try {
      const res = await http(CF_REVOKE_URL, {
        method: "POST",
        headers: FORM_HEADERS,
        body: form({ token: t.expose(), client_id: clientId }),
      });
      if (res.status >= 400) ok = false;
    } catch {
      ok = false;
    }
  }
  return ok;
}

export interface CloudflareTokenSourceDeps {
  readonly connection: CloudflareConnection;
  readonly vault: BootstrapVault;
  readonly http?: ConnectHttp;
  readonly now?: () => number;
  /** Persist the new access-token expiry after a refresh (the record file). */
  readonly onRefreshed?: (accessExpiresAt: string) => void;
}

/**
 * A function the Cloudflare Access provider calls for its bearer token. It refuses once the approval
 * has expired, returns the stored access token while it is fresh, and otherwise refreshes it with the
 * stored refresh token, writing both new tokens back to the keychain before returning.
 */
export function cloudflareTokenSource(d: CloudflareTokenSourceDeps): () => Promise<string> {
  const http = d.http ?? defaultConnectHttp;
  const now = d.now ?? (() => Date.now());
  let accessExpiresAt = d.connection.accessExpiresAt;
  return async () => {
    const t = now();
    assertNotExpired(d.connection.approvedUntil, t, "Cloudflare", "secretsminter connect cloudflare");
    const stored = await d.vault.get(VAULT.cfAccess);
    if (stored !== null && t < Date.parse(accessExpiresAt) - 60_000) return stored.expose();
    const refresh = await d.vault.get(VAULT.cfRefresh);
    if (refresh === null) {
      throw new ConnectError(
        "the Cloudflare access token expired and there is no refresh token (this approval lasts one access-token lifetime); run `secretsminter connect cloudflare` again",
      );
    }
    const res = await http(CF_TOKEN_URL, {
      method: "POST",
      headers: FORM_HEADERS,
      body: form({ grant_type: "refresh_token", refresh_token: refresh.expose(), client_id: d.connection.clientId }),
    });
    if (res.status >= 400) {
      const why = await errorBodyText(res, [refresh.expose()]);
      throw new ConnectError(`Cloudflare token refresh failed (HTTP ${res.status})${saidSuffix("Cloudflare", why)}; run \`secretsminter connect cloudflare\``);
    }
    const tok = (await jsonOrNull(res)) as TokenResponse | null;
    if (tok === null || typeof tok.access_token !== "string" || tok.access_token.length === 0) {
      throw new ConnectError("Cloudflare token refresh returned no access token");
    }
    await d.vault.put(VAULT.cfAccess, new SecretValue(tok.access_token));
    if (typeof tok.refresh_token === "string" && tok.refresh_token.length > 0) {
      await d.vault.put(VAULT.cfRefresh, new SecretValue(tok.refresh_token));
    }
    const accessMs = (typeof tok.expires_in === "number" && tok.expires_in > 0 ? tok.expires_in : 3600) * 1000;
    accessExpiresAt = new Date(t + accessMs).toISOString();
    d.onRefreshed?.(accessExpiresAt);
    return tok.access_token;
  };
}

export interface CloudflareDisconnectResult {
  /** True when Cloudflare accepted every revoke call (or there was nothing to revoke). */
  readonly vendorRevoked: boolean;
  /** True when both keychain items are gone. */
  readonly localRemoved: boolean;
}

/** Revoke the grant at Cloudflare, then delete the keychain items whatever Cloudflare answered. */
export async function disconnectCloudflare(d: {
  readonly clientId: string;
  readonly vault: BootstrapVault;
  readonly http?: ConnectHttp;
}): Promise<CloudflareDisconnectResult> {
  const http = d.http ?? defaultConnectHttp;
  const refresh = await d.vault.get(VAULT.cfRefresh);
  const access = await d.vault.get(VAULT.cfAccess);
  const vendorRevoked = await revokeAtCloudflare(http, d.clientId, [refresh, access]);
  const a = await d.vault.remove(VAULT.cfAccess);
  const r = await d.vault.remove(VAULT.cfRefresh);
  return { vendorRevoked, localRemoved: a && r };
}
