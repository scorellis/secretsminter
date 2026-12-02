import type { MintInput, SecretDescriptor } from "@secretsminter/core";
import { describe, expect, it } from "vitest";
import { CloudflareAccessProvider, type HttpFn } from "../src/cloudflare-access.js";

const SECRET = "bdd31cbc4dec990953e39163fbbb194c93313ca9f0a6e420346af9d326b1d2a5";
const CLIENT_ID = "88bf3b6d86161464f6509f7219099e57.access";
const TOKEN_UUID = "f174e90a-fafe-4643-bbbc-4a0ed4fc8415";
const BOOTSTRAP = "BOOTSTRAP-TOKEN-do-not-leak";

const input: MintInput = {
  name: "pasadodocs-updater",
  secretClass: "api-token",
  target: {
    store: "github-actions",
    repo: "scorellis/PasadoDocs",
    name: "PASADO_UPDATER_CF_ACCESS_CLIENT_SECRET",
    companionName: "PASADO_UPDATER_CF_ACCESS_CLIENT_ID",
  },
  scopes: [],
};

function assertValueBlind(...things: unknown[]): void {
  const text = JSON.stringify(things) + things.map((t) => String(t)).join("");
  for (const v of [SECRET, CLIENT_ID, BOOTSTRAP]) expect(text).not.toContain(v);
}

const created = () => ({
  status: 201,
  text: async () =>
    JSON.stringify({ success: true, result: { id: TOKEN_UUID, client_id: CLIENT_ID, client_secret: SECRET, name: "pasadodocs-updater" } }),
});

function provider(http: HttpFn, extra: Partial<{ verifyAttempts: number; sleeps: number[] }> = {}) {
  const sleeps = extra.sleeps ?? [];
  return new CloudflareAccessProvider({
    accountId: "acct123",
    apiToken: BOOTSTRAP,
    verifyUrl: "https://pasadodocs.com/updates/latest.json",
    http,
    verifyAttempts: extra.verifyAttempts ?? 3,
    verifyDelayMs: 10,
    sleep: async (ms) => void sleeps.push(ms),
    now: () => 1_700_000_000_000,
  });
}

describe("CloudflareAccessProvider", () => {
  it("mints via POST /access/service_tokens: both values sealed, vendor id recorded, value-blind", async () => {
    let seen: { url: string; method: string; body?: string; auth?: string } | null = null;
    const p = provider(async (url, init) => {
      seen = { url, method: init.method, ...(init.body ? { body: init.body } : {}), ...(init.headers["Authorization"] ? { auth: init.headers["Authorization"] } : {}) };
      return created();
    });
    const m = await p.mint(input);
    expect(seen!.url).toBe("https://api.cloudflare.com/client/v4/accounts/acct123/access/service_tokens");
    expect(seen!.method).toBe("POST");
    expect(JSON.parse(seen!.body!)).toEqual({ name: "pasadodocs-updater", duration: "8760h" });
    expect(seen!.auth).toBe(`Bearer ${BOOTSTRAP}`);
    expect(m.material.expose()).toBe(SECRET);
    expect(m.companion?.expose()).toBe(CLIENT_ID);
    expect(m.descriptor.vendorRef).toBe(TOKEN_UUID);
    expect(m.descriptor.provider).toBe("cloudflare-access");
    expect(m.expiresAt).toBe(new Date(1_700_000_000_000 + 8760 * 3_600_000).toISOString());
    assertValueBlind(m, m.descriptor);
  });

  it("errors carry a status only — never the body, the bootstrap, or a value", async () => {
    const p = provider(async () => ({ status: 403, text: async () => `denied ${SECRET} ${BOOTSTRAP}` }));
    const err = await p.mint(input).catch((e: unknown) => e as Error);
    expect(err.message).toMatch(/HTTP 403/);
    assertValueBlind(err.message, err.stack);
  });

  it("rejects a malformed or unsuccessful response without echoing it", async () => {
    for (const body of ["not json", JSON.stringify({ success: false, result: { client_secret: SECRET } }), JSON.stringify({ success: true, result: { id: "../evil", client_id: CLIENT_ID, client_secret: SECRET } })]) {
      const err = await provider(async () => ({ status: 201, text: async () => body })).mint(input).catch((e: unknown) => e as Error);
      expect(err).toBeInstanceOf(Error);
      assertValueBlind(err.message);
    }
  });

  it("refuses scopes rather than ignoring them (story 0015)", async () => {
    let called = false;
    const p = provider(async () => ((called = true), created()));
    await expect(p.mint({ ...input, scopes: ["admin"] })).rejects.toThrow(/no scopes/);
    expect(called).toBe(false);
  });

  it("rotate creates a NEW token (never Cloudflare's revoke-first /rotate endpoint)", async () => {
    const urls: string[] = [];
    const p = provider(async (url) => (urls.push(url), created()));
    const d: SecretDescriptor = { id: "x", name: "pasadodocs-updater", provider: "cloudflare-access", secretClass: "api-token", target: input.target, scopes: [], vendorRef: "11111111-2222-3333-4444-555555555555" };
    await p.rotate(d);
    expect(urls).toEqual(["https://api.cloudflare.com/client/v4/accounts/acct123/access/service_tokens"]);
    expect(urls.some((u) => u.includes("/rotate"))).toBe(false);
  });

  it("revoke DELETEs exactly the descriptor's token; 404 counts as revoked; bad ids never reach a URL", async () => {
    const calls: string[] = [];
    const p = provider(async (url, init) => (calls.push(`${init.method} ${url}`), { status: 200, text: async () => "" }));
    const d: SecretDescriptor = { id: "x", name: "n", provider: "cloudflare-access", secretClass: "api-token", target: input.target, scopes: [], vendorRef: TOKEN_UUID };
    await p.revoke(d);
    expect(calls).toEqual([`DELETE https://api.cloudflare.com/client/v4/accounts/acct123/access/service_tokens/${TOKEN_UUID}`]);
    await expect(provider(async () => ({ status: 404, text: async () => "" })).revoke(d)).resolves.toBeUndefined();
    await expect(provider(async () => ({ status: 500, text: async () => SECRET })).revoke(d)).rejects.toThrow(/HTTP 500/);
    await expect(p.revoke({ ...d, vendorRef: "../../zones" })).rejects.toThrow(/no valid service-token id/);
    const { vendorRef: _v, ...noRef } = d;
    await expect(p.revoke(noRef)).rejects.toThrow(/no valid service-token id/);
    expect(calls).toHaveLength(1);
  });

  it("verify sends both headers to the gated URL, refuses redirects, retries while Access propagates", async () => {
    const m = await provider(async () => created()).mint(input);
    const statuses = [302, 403, 200];
    const seen: Record<string, string>[] = [];
    const sleeps: number[] = [];
    const p = provider(async (url, init) => {
      expect(url).toBe("https://pasadodocs.com/updates/latest.json");
      expect(init.redirect).toBe("manual");
      seen.push(init.headers);
      return { status: statuses.shift()!, text: async () => "" };
    }, { sleeps });
    expect(await p.verify(m.descriptor, m)).toBe(true);
    expect(seen[0]).toEqual({ "CF-Access-Client-Id": CLIENT_ID, "CF-Access-Client-Secret": SECRET });
    expect(sleeps).toEqual([10, 10]);
  });

  it("verify reports false (never throws) on persistent failure or a network error, and with no client id", async () => {
    const m = await provider(async () => created()).mint(input);
    expect(await provider(async () => ({ status: 302, text: async () => "" })).verify(m.descriptor, m)).toBe(false);
    expect(await provider(async () => { throw new Error(`net down ${SECRET}`); }).verify(m.descriptor, m)).toBe(false);
    const { companion: _c, ...half } = m;
    expect(await provider(async () => ({ status: 200, text: async () => "" })).verify(m.descriptor, half)).toBe(false);
  });

  it("fromEnv needs account, Access bootstrap and verify URL; refuses a non-https verify URL", () => {
    expect(() => CloudflareAccessProvider.fromEnv({})).toThrow(/SECRETSMINTER_CF_\*/);
    const env = { SECRETSMINTER_CF_ACCOUNT_ID: "a", SECRETSMINTER_CF_ACCESS_API_TOKEN: BOOTSTRAP, SECRETSMINTER_CF_ACCESS_VERIFY_URL: "https://x.example/u" };
    expect(CloudflareAccessProvider.fromEnv(env).describe().id).toBe("cloudflare-access");
    expect(() => CloudflareAccessProvider.fromEnv({ ...env, SECRETSMINTER_CF_ACCESS_VERIFY_URL: "http://x" })).toThrow(/https/);
    expect(() => CloudflareAccessProvider.fromEnv({ ...env, SECRETSMINTER_CF_ACCESS_DURATION: "1 year" })).toThrow(/duration/);
    expect(CloudflareAccessProvider.fromEnv({ ...env, SECRETSMINTER_CF_ACCESS_DURATION: "720h" }).describe().supportsEphemeral).toBe(false);
  });
});
