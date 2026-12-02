/**
 * Story 0029 — the Cloudflare approval-click bootstrap, against fakes: the browser, the loopback
 * listener, Cloudflare's OAuth endpoints and the keychain are all injected. No network, no keychain.
 */

import { SecretValue } from "@secretsminter/core";
import { describe, expect, it } from "vitest";
import {
  ConnectError,
  checkBrowserUrl,
  type BootstrapVault,
  type ConnectHttp,
  type LoopbackFactory,
  type LoopbackHandler,
  type LoopbackReply,
} from "../src/connect-common.js";
import {
  CF_AUTHORIZE_URL,
  CF_REVOKE_URL,
  CF_TOKEN_URL,
  cloudflareTokenSource,
  connectCloudflare,
  disconnectCloudflare,
  pkceChallenge,
  type CloudflareConnection,
} from "../src/connect-cloudflare.js";

const ACCESS = "cfat_ACCESS-TOKEN-never-printed-1111";
const REFRESH = "cfrt_REFRESH-TOKEN-never-printed-2222";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";
const CLIENT = "3f1c2b8e-1111-2222-3333-444455556666";
const ORIGIN = "http://127.0.0.1:8977";
const T0 = Date.parse("2026-12-02T12:00:00Z");

class FakeVault implements BootstrapVault {
  items = new Map<string, string>();
  async get(a: string) {
    const v = this.items.get(a);
    return v === undefined ? null : new SecretValue(v);
  }
  async put(a: string, v: SecretValue) {
    this.items.set(a, v.expose());
  }
  async remove(a: string) {
    this.items.delete(a);
    return true;
  }
}

interface Call {
  url: string;
  method: string;
  body?: string;
  headers: Record<string, string>;
}

function fakeCloudflare(opts: { tokenStatus?: number; scope?: string; accounts?: string[] | "forbidden"; refresh?: boolean; revokeStatus?: number } = {}) {
  const calls: Call[] = [];
  const http: ConnectHttp = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}) });
    const reply = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });
    if (url === CF_TOKEN_URL) {
      if (opts.tokenStatus) return reply(opts.tokenStatus, { error: "bad", leaked: ACCESS });
      const grant = new URLSearchParams(init.body).get("grant_type");
      return reply(200, {
        access_token: grant === "refresh_token" ? `${ACCESS}-r` : ACCESS,
        ...(opts.refresh === false ? {} : { refresh_token: grant === "refresh_token" ? `${REFRESH}-r` : REFRESH }),
        expires_in: 3600,
        scope: opts.scope ?? "access-service-token.write offline_access",
        token_type: "bearer",
      });
    }
    if (url.startsWith("https://api.cloudflare.com/client/v4/accounts")) {
      if (opts.accounts === "forbidden") return reply(403, { success: false });
      return reply(200, { success: true, result: (opts.accounts ?? [ACCOUNT]).map((id) => ({ id })) });
    }
    if (url === CF_REVOKE_URL) return reply(opts.revokeStatus ?? 200, {});
    return reply(404, {});
  };
  return { http, calls };
}

/** A fake listener plus a fake browser that "approves" by calling the listener with the callback. */
function fakeBrowser(behaviour: (authUrl: URL) => { path?: string; query: Record<string, string>; host?: string } | null) {
  let handler: LoopbackHandler | undefined;
  const opened: string[] = [];
  const replies: LoopbackReply[] = [];
  let closed = false;
  const loopback: LoopbackFactory = async (h) => {
    handler = h;
    return { origin: ORIGIN, close: async () => void (closed = true) };
  };
  const open = async (url: string) => {
    opened.push(url);
    const cb = behaviour(new URL(url));
    if (cb === null) return;
    setTimeout(() => {
      void handler!({ path: cb.path ?? "/cloudflare/callback", query: new URLSearchParams(cb.query), host: cb.host ?? "127.0.0.1:8977" }).then((r) => replies.push(r));
    }, 0);
  };
  return { loopback, open, opened, replies, isClosed: () => closed };
}

const approve = (u: URL) => ({ query: { code: "auth-code-xyz", state: u.searchParams.get("state")! } });

function deps(extra: Partial<Parameters<typeof connectCloudflare>[0]> = {}) {
  const vault = new FakeVault();
  const cf = fakeCloudflare();
  const browser = fakeBrowser(approve);
  const said: string[] = [];
  return {
    vault,
    cf,
    browser,
    said,
    d: {
      clientId: CLIENT,
      lifetimeHours: 168,
      vault,
      http: cf.http,
      open: browser.open,
      loopback: browser.loopback,
      now: () => T0,
      timeoutMs: 2000,
      say: (l: string) => said.push(l),
      ...extra,
    },
  };
}

describe("connect cloudflare — the happy path is one Approve click", () => {
  it("opens only Cloudflare's consent page, asks for exactly the two scopes, uses PKCE S256, stores the tokens in the vault", async () => {
    const t = deps();
    const conn = await connectCloudflare(t.d);

    expect(t.browser.opened).toHaveLength(1);
    const u = new URL(t.browser.opened[0]!);
    expect(`${u.origin}${u.pathname}`).toBe(CF_AUTHORIZE_URL);
    expect(u.searchParams.get("scope")).toBe("access-service-token.write offline_access");
    expect(u.searchParams.get("response_type")).toBe("code");
    expect(u.searchParams.get("client_id")).toBe(CLIENT);
    expect(u.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/cloudflare/callback`);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");

    const exchange = t.cf.calls.find((c) => c.url === CF_TOKEN_URL)!;
    const body = new URLSearchParams(exchange.body);
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("code")).toBe("auth-code-xyz");
    expect(body.get("client_secret")).toBeNull(); // a public client: no secret anywhere
    expect(pkceChallenge(body.get("code_verifier")!)).toBe(u.searchParams.get("code_challenge"));

    expect(t.vault.items.get("cloudflare-access-token")).toBe(ACCESS);
    expect(t.vault.items.get("cloudflare-refresh-token")).toBe(REFRESH);
    expect(conn).toEqual({
      clientId: CLIENT,
      accountId: ACCOUNT,
      scopes: ["access-service-token.write", "offline_access"],
      approvedAt: "2026-12-02T12:00:00.000Z",
      approvedUntil: "2026-12-09T12:00:00.000Z",
      accessExpiresAt: "2026-12-02T13:00:00.000Z",
    });
    expect(t.browser.isClosed()).toBe(true);
  });

  it("value-blind: no token appears in the record, the operator's lines, or the browser's page", async () => {
    const t = deps();
    const conn = await connectCloudflare(t.d);
    const visible = JSON.stringify(conn) + t.said.join("\n") + t.browser.opened.join("\n") + JSON.stringify(t.browser.replies);
    for (const v of [ACCESS, REFRESH, "auth-code-xyz"]) expect(visible).not.toContain(v);
  });

  it("takes the named account when it is among those the approval reaches", async () => {
    const t = deps({ accountId: OTHER });
    const cf = fakeCloudflare({ accounts: [ACCOUNT, OTHER] });
    const conn = await connectCloudflare({ ...t.d, http: cf.http });
    expect(conn.accountId).toBe(OTHER);
  });

  it("uses the named account when the approval cannot list accounts", async () => {
    const t = deps({ accountId: ACCOUNT });
    const cf = fakeCloudflare({ accounts: "forbidden" });
    expect((await connectCloudflare({ ...t.d, http: cf.http })).accountId).toBe(ACCOUNT);
  });

  it("without a refresh token, the approval lasts no longer than the access token", async () => {
    const t = deps();
    const cf = fakeCloudflare({ refresh: false });
    const conn = await connectCloudflare({ ...t.d, http: cf.http });
    expect(conn.approvedUntil).toBe("2026-12-02T13:00:00.000Z");
    expect(t.vault.items.has("cloudflare-refresh-token")).toBe(false);
  });
});

describe("connect cloudflare — refusals", () => {
  it("a callback addressed to another host stops the flow before any code is exchanged", async () => {
    const t = deps();
    const b = fakeBrowser((u) => ({ query: { code: "c", state: u.searchParams.get("state")! }, host: "evil.example:8977" }));
    await expect(connectCloudflare({ ...t.d, open: b.open, loopback: b.loopback })).rejects.toThrow(/another host/);
    expect(t.cf.calls).toHaveLength(0);
    expect(t.vault.items.size).toBe(0);
  });

  it("a callback with the wrong state (a page this run did not start) stops the flow", async () => {
    const t = deps();
    const b = fakeBrowser(() => ({ query: { code: "c", state: "forged-state" } }));
    await expect(connectCloudflare({ ...t.d, open: b.open, loopback: b.loopback })).rejects.toThrow(/state did not match/);
    expect(t.cf.calls).toHaveLength(0);
  });

  it("a declined consent stores nothing", async () => {
    const t = deps();
    const b = fakeBrowser((u) => ({ query: { error: "access_denied", state: u.searchParams.get("state")! } }));
    await expect(connectCloudflare({ ...t.d, open: b.open, loopback: b.loopback })).rejects.toThrow(/did not grant/);
    expect(t.vault.items.size).toBe(0);
  });

  it("no click within the timeout: gives up, stores nothing, closes the listener", async () => {
    const t = deps();
    const b = fakeBrowser(() => null);
    await expect(connectCloudflare({ ...t.d, open: b.open, loopback: b.loopback, timeoutMs: 20 })).rejects.toThrow(/no approval/);
    expect(b.isClosed()).toBe(true);
  });

  it("a grant wider than asked is refused AND revoked at Cloudflare", async () => {
    const t = deps();
    const cf = fakeCloudflare({ scope: "access-service-token.write offline_access account-settings.write" });
    await expect(connectCloudflare({ ...t.d, http: cf.http })).rejects.toThrow(/more than was asked \(account-settings\.write\)/);
    const revokes = cf.calls.filter((c) => c.url === CF_REVOKE_URL).map((c) => new URLSearchParams(c.body).get("token"));
    expect(revokes).toEqual([REFRESH, ACCESS]);
    expect(t.vault.items.size).toBe(0);
  });

  it("a grant without the service-tokens scope is refused", async () => {
    const t = deps();
    const cf = fakeCloudflare({ scope: "offline_access" });
    await expect(connectCloudflare({ ...t.d, http: cf.http })).rejects.toThrow(/did not grant access-service-token\.write/);
  });

  it("a failed token exchange reports the HTTP status only, never the body", async () => {
    const t = deps();
    const cf = fakeCloudflare({ tokenStatus: 400 });
    const err = await connectCloudflare({ ...t.d, http: cf.http }).catch((e: Error) => e);
    expect((err as Error).message).toBe("Cloudflare token exchange failed (HTTP 400); nothing was stored");
    expect((err as Error).message).not.toContain(ACCESS);
  });

  it("an approval that reaches several accounts needs --account-id; a named account it does not reach is refused", async () => {
    const t = deps();
    await expect(connectCloudflare({ ...t.d, http: fakeCloudflare({ accounts: [ACCOUNT, OTHER] }).http })).rejects.toThrow(/reaches 2 accounts/);
    await expect(
      connectCloudflare({ ...t.d, accountId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", http: fakeCloudflare({ accounts: [ACCOUNT] }).http }),
    ).rejects.toThrow(/does not reach the account/);
    await expect(connectCloudflare({ ...t.d, http: fakeCloudflare({ accounts: "forbidden" }).http })).rejects.toThrow(/--account-id/);
  });

  it("malformed client or account ids are refused before anything opens", async () => {
    const t = deps();
    await expect(connectCloudflare({ ...t.d, clientId: "x y" })).rejects.toThrow(ConnectError);
    await expect(connectCloudflare({ ...t.d, accountId: "nope" })).rejects.toThrow(/32 hex/);
    expect(t.browser.opened).toHaveLength(0);
  });
});

describe("browser allow-list — the flow opens only real vendor pages", () => {
  it.each([
    "http://dash.cloudflare.com/oauth2/auth",
    "https://dash.cloudflare.com.evil.example/oauth2/auth",
    "https://evil.example/",
    "https://github.com@evil.example/",
    "https://user:pw@github.com/",
    "https://github.com:8443/",
    "http://127.0.0.1:9999/",
    "javascript:alert(1)",
    "not a url",
  ])("refuses %s", (url) => {
    expect(() => checkBrowserUrl(url, ORIGIN)).toThrow(ConnectError);
  });

  it.each(["https://dash.cloudflare.com/oauth2/auth?x=1", "https://github.com/settings/apps/new", `${ORIGIN}/github/start`])("allows %s", (url) => {
    expect(() => checkBrowserUrl(url, ORIGIN)).not.toThrow();
  });
});

describe("token source — expiry and refresh", () => {
  const conn: CloudflareConnection = {
    clientId: CLIENT,
    accountId: ACCOUNT,
    scopes: ["access-service-token.write", "offline_access"],
    approvedAt: "2026-12-02T12:00:00.000Z",
    approvedUntil: "2026-12-09T12:00:00.000Z",
    accessExpiresAt: "2026-12-02T13:00:00.000Z",
  };
  const filled = () => {
    const v = new FakeVault();
    v.items.set("cloudflare-access-token", ACCESS);
    v.items.set("cloudflare-refresh-token", REFRESH);
    return v;
  };

  it("returns the stored access token while it is fresh, without a network call", async () => {
    const cf = fakeCloudflare();
    const src = cloudflareTokenSource({ connection: conn, vault: filled(), http: cf.http, now: () => T0 + 60_000 });
    expect(await src()).toBe(ACCESS);
    expect(cf.calls).toHaveLength(0);
  });

  it("refreshes a stale access token, writes both new tokens back, reports the new expiry", async () => {
    const cf = fakeCloudflare();
    const vault = filled();
    const seen: string[] = [];
    const src = cloudflareTokenSource({ connection: conn, vault, http: cf.http, now: () => T0 + 2 * 3_600_000, onRefreshed: (e) => seen.push(e) });
    expect(await src()).toBe(`${ACCESS}-r`);
    expect(new URLSearchParams(cf.calls[0]!.body).get("grant_type")).toBe("refresh_token");
    expect(vault.items.get("cloudflare-refresh-token")).toBe(`${REFRESH}-r`);
    expect(seen).toEqual(["2026-12-02T15:00:00.000Z"]);
    // The next call within the hour uses the refreshed token without another refresh.
    expect(await src()).toBe(`${ACCESS}-r`);
    expect(cf.calls).toHaveLength(1);
  });

  it("refuses once the approval has expired, even with a fresh token in the vault", async () => {
    const src = cloudflareTokenSource({ connection: conn, vault: filled(), http: fakeCloudflare().http, now: () => Date.parse(conn.approvedUntil) });
    await expect(src()).rejects.toThrow(/approval expired .*secretsminter connect cloudflare/);
  });

  it("a stale token with no refresh token, or a failed refresh, says to reconnect", async () => {
    const v = filled();
    v.items.delete("cloudflare-refresh-token");
    const late = () => T0 + 2 * 3_600_000;
    await expect(cloudflareTokenSource({ connection: conn, vault: v, http: fakeCloudflare().http, now: late })()).rejects.toThrow(/no refresh token/);
    await expect(
      cloudflareTokenSource({ connection: conn, vault: filled(), http: fakeCloudflare({ tokenStatus: 401 }).http, now: late })(),
    ).rejects.toThrow(/refresh failed \(HTTP 401\)/);
  });
});

describe("disconnect cloudflare — one command revokes everything", () => {
  it("revokes both tokens at Cloudflare and deletes both keychain items", async () => {
    const cf = fakeCloudflare();
    const vault = new FakeVault();
    vault.items.set("cloudflare-access-token", ACCESS);
    vault.items.set("cloudflare-refresh-token", REFRESH);
    const r = await disconnectCloudflare({ clientId: CLIENT, vault, http: cf.http });
    expect(r).toEqual({ vendorRevoked: true, localRemoved: true });
    expect(cf.calls.map((c) => new URLSearchParams(c.body).get("token"))).toEqual([REFRESH, ACCESS]);
    expect(vault.items.size).toBe(0);
  });

  it("still deletes the local items when Cloudflare's revoke fails, and says so", async () => {
    const vault = new FakeVault();
    vault.items.set("cloudflare-access-token", ACCESS);
    const r = await disconnectCloudflare({ clientId: CLIENT, vault, http: fakeCloudflare({ revokeStatus: 500 }).http });
    expect(r).toEqual({ vendorRevoked: false, localRemoved: true });
    expect(vault.items.size).toBe(0);
  });
});
