/**
 * Story 0029 — the GitHub App Manifest bootstrap, against fakes: browser, loopback listener, GitHub's
 * API and the keychain are injected. A real RSA key is generated so the App JWT is genuinely signed.
 */

import { generateKeyPairSync } from "node:crypto";
import { SecretValue } from "@secretsminter/core";
import { describe, expect, it } from "vitest";
import type { BootstrapVault, ConnectHttp, LoopbackFactory, LoopbackHandler, LoopbackReply } from "../src/connect-common.js";
import {
  GH_CREATE_APP_URL,
  connectGithub,
  disconnectGithub,
  githubAppManifest,
  githubKeySource,
  type GithubConnection,
} from "../src/connect-github.js";

const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const CLIENT_SECRET = "gh-client-secret-NEVER-STORED";
const WEBHOOK_SECRET = "gh-webhook-secret-NEVER-STORED";
const INSTALL_TOKEN = "ghs_installation-token-never-printed";
const ORIGIN = "http://127.0.0.1:8977";
const REPO = "scorellis/PasadoDocs";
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

interface GhOpts {
  owner?: string;
  selection?: string;
  repos?: string[];
  permissions?: Record<string, string>;
  conversionStatus?: number;
  conversionBody?: Record<string, unknown>;
  installReadStatus?: number;
}

function fakeGithub(o: GhOpts = {}) {
  const calls: { url: string; method: string; auth?: string }[] = [];
  const http: ConnectHttp = async (url, init) => {
    calls.push({ url, method: init.method, ...(init.headers["Authorization"] ? { auth: init.headers["Authorization"] } : {}) });
    const reply = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });
    if (url.endsWith("/app-manifests/temp-code-123/conversions")) {
      if (o.conversionStatus) return reply(o.conversionStatus, o.conversionBody ?? { pem: PEM });
      return reply(201, {
        id: 424242,
        slug: "secretsminter-abc123",
        pem: PEM,
        client_id: "Iv1.abc",
        client_secret: CLIENT_SECRET,
        webhook_secret: WEBHOOK_SECRET,
        owner: { login: o.owner ?? "scorellis" },
      });
    }
    if (url.endsWith("/app/installations/777") && init.method === "GET") {
      if (o.installReadStatus) return reply(o.installReadStatus, { message: "Bad credentials", documentation_url: "https://docs.github.com/rest", pem: PEM });
      return reply(200, {
        app_id: 424242,
        account: { login: "scorellis" },
        repository_selection: o.selection ?? "selected",
        permissions: o.permissions ?? { secrets: "write", metadata: "read" },
      });
    }
    if (url.endsWith("/app/installations/777/access_tokens")) return reply(201, { token: INSTALL_TOKEN });
    if (url.includes("/installation/repositories")) {
      return reply(200, { repositories: (o.repos ?? [REPO]).map((full_name) => ({ full_name })) });
    }
    if (url.endsWith("/app/installations/777") && init.method === "DELETE") return reply(204, {});
    return reply(404, {});
  };
  return { http, calls };
}

/**
 * A fake listener plus a fake browser that walks GitHub's pages: it loads the start page, "submits"
 * the form (GitHub redirects back with a code), follows the 302 to the install page, and "installs".
 */
function fakeBrowser(
  opts: {
    createdState?: (s: string) => string;
    installState?: (s: string) => string | null;
    host?: string;
    /** Replaces the query GitHub sends back to /github/created (given this run's state). */
    createdQuery?: (s: string) => Record<string, string>;
    /** Replaces the query GitHub sends back to /github/installed (given this run's state). */
    installQuery?: (s: string) => Record<string, string>;
  } = {},
) {
  let handler: LoopbackHandler | undefined;
  const opened: string[] = [];
  const pages: LoopbackReply[] = [];
  const visit = async (path: string, query: Record<string, string>): Promise<LoopbackReply> => {
    const r = await handler!({ path, query: new URLSearchParams(query), host: opts.host ?? "127.0.0.1:8977" });
    pages.push(r);
    return r;
  };
  const install = async (installUrl: string) => {
    const st = new URL(installUrl).searchParams.get("state")!;
    const sent = opts.installState ? opts.installState(st) : st;
    await visit(
      "/github/installed",
      opts.installQuery ? opts.installQuery(st) : { installation_id: "777", setup_action: "install", ...(sent !== null ? { state: sent } : {}) },
    );
  };
  const loopback: LoopbackFactory = async (h) => {
    handler = h;
    return { origin: ORIGIN, close: async () => {} };
  };
  const open = async (url: string) => {
    opened.push(url);
    setTimeout(() => {
      void (async () => {
        if (url.startsWith(ORIGIN)) {
          const start = await visit("/github/start", {});
          const action = /action="([^"]+)"/.exec(start.html ?? "")?.[1]?.replace(/&#38;/g, "&");
          if (!action) return;
          opened.push(action); // what the browser would POST to
          const st = new URL(action).searchParams.get("state")!;
          const created = await visit(
            "/github/created",
            opts.createdQuery ? opts.createdQuery(st) : { code: "temp-code-123", state: opts.createdState ? opts.createdState(st) : st },
          );
          if (created.location) {
            opened.push(created.location);
            await install(created.location);
          }
        } else {
          await install(url);
        }
      })();
    }, 0);
  };
  return { loopback, open, opened, pages };
}

function setup(gh: GhOpts = {}, browser: Parameters<typeof fakeBrowser>[0] = {}) {
  const vault = new FakeVault();
  const api = fakeGithub(gh);
  const b = fakeBrowser(browser);
  const said: string[] = [];
  const created: unknown[] = [];
  return {
    vault,
    api,
    b,
    said,
    created,
    d: {
      repo: REPO,
      lifetimeHours: 168,
      vault,
      http: api.http,
      open: b.open,
      loopback: b.loopback,
      now: () => T0,
      timeoutMs: 2000,
      say: (l: string) => said.push(l),
      onAppCreated: (a: unknown) => created.push(a),
    },
  };
}

describe("the manifest asks GitHub for exactly the permissions secretsminter needs", () => {
  it("Secrets write + Metadata read, private, no webhook events, callbacks on the loopback listener", () => {
    expect(githubAppManifest("secretsminter-x", ORIGIN)).toEqual({
      name: "secretsminter-x",
      url: "https://github.com/scorellis/secretsminter",
      description: expect.any(String),
      public: false,
      redirect_url: `${ORIGIN}/github/created`,
      setup_url: `${ORIGIN}/github/installed`,
      setup_on_update: true,
      request_oauth_on_install: false,
      default_permissions: { secrets: "write", metadata: "read" },
      default_events: [],
    });
  });
});

describe("connect github — Create, then Install", () => {
  it("creates the app, converts the code in-process, stores only the key, verifies the one-repo install", async () => {
    const t = setup();
    const conn = await connectGithub(t.d);

    // It opened its own one-button page first; the form posts only to github.com; then GitHub's install page.
    expect(t.b.opened[0]).toBe(`${ORIGIN}/github/start`);
    expect(t.b.opened[1]!.startsWith(`${GH_CREATE_APP_URL}?state=`)).toBe(true);
    expect(t.b.opened[2]!.startsWith("https://github.com/apps/secretsminter-abc123/installations/new?state=")).toBe(true);
    const form = t.b.pages[0]!.html!;
    expect(form).toContain("{&#34;secrets&#34;:&#34;write&#34;,&#34;metadata&#34;:&#34;read&#34;}");
    expect(form.match(/action="/g)).toHaveLength(1);

    expect(conn).toEqual({
      appId: "424242",
      slug: "secretsminter-abc123",
      installationId: "777",
      repo: REPO,
      approvedAt: "2026-12-02T12:00:00.000Z",
      approvedUntil: "2026-12-09T12:00:00.000Z",
    });
    expect(t.created).toEqual([{ appId: "424242", slug: "secretsminter-abc123" }]);
    expect(Buffer.from(t.vault.items.get("github-app-private-key")!, "base64").toString("utf8")).toBe(PEM);
    expect([...t.vault.items.keys()]).toEqual(["github-app-private-key"]);
    // The installation was checked through the API with an App JWT, then an installation token.
    const urls = t.api.calls.map((c) => `${c.method} ${c.url.replace("https://api.github.com", "")}`);
    expect(urls).toEqual([
      "POST /app-manifests/temp-code-123/conversions",
      "GET /app/installations/777",
      "POST /app/installations/777/access_tokens",
      "GET /installation/repositories?per_page=100",
    ]);
  });

  it("value-blind: the key, the client secret, the webhook secret and the installation token appear nowhere visible", async () => {
    const t = setup();
    const conn = await connectGithub(t.d);
    const visible = JSON.stringify(conn) + t.said.join("\n") + t.b.opened.join("\n") + JSON.stringify(t.b.pages) + JSON.stringify(t.created);
    for (const v of [PEM.slice(40, 80), CLIENT_SECRET, WEBHOOK_SECRET, INSTALL_TOKEN]) expect(visible).not.toContain(v);
    expect(JSON.stringify([...t.vault.items.values()])).not.toContain(CLIENT_SECRET);
  });

  it("an app registered by an earlier run is reused: only the Install click remains", async () => {
    const t = setup();
    t.vault.items.set("github-app-private-key", Buffer.from(PEM).toString("base64"));
    const conn = await connectGithub({ ...t.d, existing: { appId: "424242", slug: "secretsminter-abc123" } });
    expect(t.b.opened[0]!.startsWith("https://github.com/apps/secretsminter-abc123/installations/new")).toBe(true);
    expect(t.api.calls.some((c) => c.url.includes("app-manifests"))).toBe(false);
    expect(conn.installationId).toBe("777");
  });

  it("a setup redirect without state is accepted (the installation is verified through the API instead)", async () => {
    const t = setup({}, { installState: () => null });
    expect((await connectGithub(t.d)).installationId).toBe("777");
  });
});

describe("connect github — refusals", () => {
  it("a redirect with the wrong state is refused before the code is converted", async () => {
    const t = setup({}, { createdState: () => "forged" });
    await expect(connectGithub(t.d)).rejects.toThrow(/state did not match/);
    expect(t.api.calls).toHaveLength(0);
    expect(t.vault.items.size).toBe(0);
  });

  it("a request addressed to another host stops the flow", async () => {
    const t = setup({}, { host: "evil.example:8977" });
    await expect(connectGithub(t.d)).rejects.toThrow(/another host/);
    expect(t.vault.items.size).toBe(0);
  });

  it("an install-page redirect with a forged state is refused", async () => {
    const t = setup({}, { installState: () => "forged" });
    await expect(connectGithub(t.d)).rejects.toThrow(/install redirect's state did not match/);
  });

  it("an app created on another account is refused and nothing is stored", async () => {
    const t = setup({ owner: "someone-else" });
    await expect(connectGithub(t.d)).rejects.toThrow(/created on someone-else, not scorellis/);
    expect(t.vault.items.size).toBe(0);
  });

  it("a failed conversion reports the HTTP status only when GitHub gave no message (the key in the body is never read)", async () => {
    const t = setup({ conversionStatus: 422 });
    const err = (await connectGithub(t.d).catch((e: Error) => e)) as Error;
    expect(err.message).toBe("GitHub app conversion failed (HTTP 422); nothing was stored");
  });

  it("a failed conversion carries GitHub's own message, with the code redacted and nothing else from the body", async () => {
    const t = setup({ conversionStatus: 404, conversionBody: { message: "Code temp-code-123 not found or expired", documentation_url: "https://docs.github.com", pem: PEM } });
    const err = (await connectGithub(t.d).catch((e: Error) => e)) as Error;
    expect(err.message).toBe("GitHub app conversion failed (HTTP 404) — GitHub said: Code [redacted] not found or expired; nothing was stored");
    expect(t.vault.items.size).toBe(0);
  });

  it("a created-redirect with GitHub's error instead of a code says why", async () => {
    const t = setup({}, { createdQuery: (st) => ({ error: "access_denied", error_description: "The user cancelled.\u0000", state: st }) });
    await expect(connectGithub(t.d)).rejects.toThrow(/^GitHub did not return an app code — GitHub said: access_denied: The user cancelled\.; nothing was stored$/);
    expect(t.vault.items.size).toBe(0);
  });

  it("an install that was only REQUESTED (setup_action=request, no installation id) says an owner must approve it", async () => {
    const t = setup({}, { installQuery: (st) => ({ setup_action: "request", state: st }) });
    await expect(connectGithub(t.d)).rejects.toThrow(/did not return an installation id \(the install was only requested; an owner of the account must approve it/);
  });

  it("an installation that cannot be read carries GitHub's message (never the rest of the body) and is uninstalled", async () => {
    const t = setup({ installReadStatus: 401 });
    const err = (await connectGithub(t.d).catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/^the installation could not be read \(HTTP 401\) — GitHub said: Bad credentials; the installation was removed/);
    expect(err.message).not.toContain("BEGIN");
  });

  it.each([
    [{ repos: [REPO, "scorellis/other"] }, /reaches 2 repositories/],
    [{ repos: ["scorellis/other"] }, /reaches 1 repositories; it must reach exactly/],
    [{ selection: "all" }, /all repositories/],
    [{ permissions: { secrets: "write", metadata: "read", contents: "write" } }, /permission it should not \(contents: write\)/],
  ])("an installation wider than one repo / two permissions is refused and uninstalled (%o)", async (gh, msg) => {
    const t = setup(gh);
    await expect(connectGithub(t.d)).rejects.toThrow(msg);
    expect(t.api.calls.at(-1)).toMatchObject({ method: "DELETE", url: "https://api.github.com/app/installations/777" });
  });

  it("--repo must be owner/name", async () => {
    const t = setup();
    await expect(connectGithub({ ...t.d, repo: "PasadoDocs" })).rejects.toThrow(/owner\/name/);
  });
});

describe("GitHub key source and disconnect", () => {
  const conn: GithubConnection = {
    appId: "424242",
    slug: "secretsminter-abc123",
    installationId: "777",
    repo: REPO,
    approvedAt: "2026-12-02T12:00:00.000Z",
    approvedUntil: "2026-12-09T12:00:00.000Z",
  };
  const filled = () => {
    const v = new FakeVault();
    v.items.set("github-app-private-key", Buffer.from(PEM).toString("base64"));
    return v;
  };

  it("yields the PEM while the approval holds, refuses after it expires, and when the key is gone", async () => {
    expect(await githubKeySource({ connection: conn, vault: filled(), now: () => T0 })()).toBe(PEM);
    await expect(githubKeySource({ connection: conn, vault: filled(), now: () => Date.parse(conn.approvedUntil) + 1 })()).rejects.toThrow(
      /GitHub approval expired/,
    );
    await expect(githubKeySource({ connection: conn, vault: new FakeVault(), now: () => T0 })()).rejects.toThrow(/not in the keychain/);
  });

  it("disconnect uninstalls the app with an App JWT and deletes the key", async () => {
    const api = fakeGithub();
    const vault = filled();
    const r = await disconnectGithub({ connection: conn, vault, http: api.http, now: () => T0 });
    expect(r).toEqual({ vendorRevoked: true, localRemoved: true, deleteAppUrl: "https://github.com/settings/apps/secretsminter-abc123/advanced" });
    expect(api.calls).toEqual([{ url: "https://api.github.com/app/installations/777", method: "DELETE", auth: expect.stringMatching(/^Bearer ey/) }]);
    expect(vault.items.size).toBe(0);
  });

  it("disconnect still deletes the key when the uninstall cannot be made", async () => {
    const vault = new FakeVault(); // no key: cannot sign a JWT
    const r = await disconnectGithub({ connection: conn, vault, http: fakeGithub().http });
    expect(r.vendorRevoked).toBe(false);
    expect(r.localRemoved).toBe(true);
  });
});
