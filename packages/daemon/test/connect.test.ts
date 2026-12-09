/**
 * Story 0029 — the `connect` / `disconnect` commands and the daemon wiring, against fakes. Proves:
 * the record on disk is value-free, the broker gets its Cloudflare Access provider and GitHub store
 * from the keychain with no `.env` credential, an expired approval is refused at use, one command
 * revokes everything, the signed manifest sets the lifetime, and none of it is an MCP tool.
 */

import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function generateManifestKeypair(): { publicKeyPem: string; privateKeyPem: string } {
  const k = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: k.publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: k.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}
import { SecretValue, signManifest } from "@secretsminter/core";
import { TOOL_NAMES } from "@secretsminter/mcp";
import {
  CF_REVOKE_URL,
  CF_TOKEN_URL,
  KeychainStore,
  type BootstrapVault,
  type ConnectHttp,
  type LoopbackFactory,
  type LoopbackHandler,
} from "@secretsminter/providers";
import { describe, expect, it } from "vitest";
import { buildBroker } from "../src/build.js";
import { configFromEnv } from "../src/config.js";
import {
  DEFAULT_APPROVAL_HOURS,
  approvalHours,
  connectedProviders,
  connectionsPathFor,
  parseConnections,
  runConnect,
  runDisconnect,
  statusLines,
  writeConnectionsFile,
  type ConnectDeps,
} from "../src/connect.js";

const ACCESS = "cfat_ACCESS-never-on-disk";
const REFRESH = "cfrt_REFRESH-never-on-disk";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const CLIENT = "3f1c2b8e-1111-2222-3333-444455556666";
const PEM = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const T0 = Date.parse("2026-12-02T12:00:00Z");
const REC_PATH = ".secretsminter/connections.json";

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

/**
 * `refresh: true` models a client Cloudflare issues a refresh token to. By default it does not, as
 * seen live on 2026-12-02 (a dashboard-registered client is refused `offline_access`).
 */
function world(env: Record<string, string> = {}, opts: { refresh?: boolean } = {}) {
  const files = new Map<string, string>();
  const vault = new FakeVault();
  const said: string[] = [];
  const calls: { url: string; method: string }[] = [];
  const http: ConnectHttp = async (url, init) => {
    calls.push({ url, method: init.method });
    const r = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });
    if (url === CF_TOKEN_URL) {
      return r(
        200,
        opts.refresh
          ? { access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600, scope: "access-service-token.write offline_access" }
          : { access_token: ACCESS, expires_in: 3600, scope: "access-service-token.write" },
      );
    }
    if (url.includes("api.cloudflare.com/client/v4/accounts")) return r(200, { result: [{ id: ACCOUNT }] });
    if (url === CF_REVOKE_URL) return r(200, {});
    if (url.includes("/app/installations/777") && init.method === "DELETE") return r(204, {});
    return r(404, {});
  };
  let handler: LoopbackHandler | undefined;
  const loopback: LoopbackFactory = async (h) => {
    handler = h;
    return { origin: "http://127.0.0.1:8977", close: async () => {} };
  };
  const open = async (url: string) => {
    const state = new URL(url).searchParams.get("state")!;
    setTimeout(() => void handler!({ path: "/cloudflare/callback", query: new URLSearchParams({ code: "c0de", state }), host: "127.0.0.1:8977" }), 0);
  };
  const deps: ConnectDeps = {
    config: configFromEnv(env),
    env,
    readText: (p) => files.get(p) ?? null,
    writeText: (p, d) => void files.set(p, d),
    vault,
    http,
    open,
    loopback,
    now: () => T0,
    timeoutMs: 2000,
    say: (l) => said.push(l),
  };
  return { files, vault, said, calls, deps };
}

describe("secretsminter connect cloudflare", () => {
  it("first run needs the OAuth client's id (a public identifier) and says how to get one", async () => {
    const w = world();
    await expect(runConnect(["cloudflare"], w.deps)).rejects.toThrow(/no Cloudflare OAuth client yet/);
  });

  it("stores tokens in the vault, writes a value-free record, prints only ids and expiry", async () => {
    const w = world();
    await runConnect(["cloudflare", "--client-id", CLIENT], w.deps);
    const onDisk = w.files.get(REC_PATH)!;
    // No refresh token: the approval is one access-token lifetime, and the operator is told to re-run.
    expect(parseConnections(onDisk).cloudflare).toMatchObject({ clientId: CLIENT, accountId: ACCOUNT, approvedUntil: "2026-12-02T13:00:00.000Z" });
    expect(w.vault.items.get("cloudflare-access-token")).toBe(ACCESS);
    expect(w.said.join("\n")).toContain("3600 s, as Cloudflare stated");
    expect(w.said.join("\n")).toContain("No refresh token: when that time passes, run `secretsminter connect cloudflare` again");
    for (const v of [ACCESS, REFRESH, "c0de"]) {
      expect(onDisk).not.toContain(v);
      expect(w.said.join("\n")).not.toContain(v);
    }
    // A second run (a refresh of the approval) needs no flags: the client id is in the record.
    await runConnect(["cloudflare"], w.deps);
  });

  it("with a refresh token, the approval runs the manifest lifetime and no re-run warning is printed", async () => {
    const w = world({}, { refresh: true });
    await runConnect(["cloudflare", "--client-id", CLIENT], w.deps);
    expect(parseConnections(w.files.get(REC_PATH)!).cloudflare?.approvedUntil).toBe("2026-12-09T12:00:00.000Z");
    expect(w.vault.items.get("cloudflare-refresh-token")).toBe(REFRESH);
    expect(w.said.join("\n")).not.toContain("No refresh token");
  });

  it("a first connect writes the record even when its directory does not exist yet (created 0700, file 0600)", async () => {
    const root = mkdtempSync(join(tmpdir(), "sm-connect-"));
    try {
      const path = join(root, "nested", ".secretsminter", "connections.json");
      const w = world({ SECRETSMINTER_CONNECTIONS: path });
      await runConnect(["cloudflare", "--client-id", CLIENT], {
        ...w.deps,
        readText: (p) => (existsSync(p) ? readFileSync(p, "utf8") : null),
        writeText: writeConnectionsFile,
      });
      expect(parseConnections(readFileSync(path, "utf8")).cloudflare?.accountId).toBe(ACCOUNT);
      expect(statSync(join(root, "nested", ".secretsminter")).mode & 0o777).toBe(0o700);
      expect(statSync(join(root, "nested")).mode & 0o777).toBe(0o700);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      // Writing again over an existing directory and file works too.
      writeConnectionsFile(path, "{}\n");
      expect(readFileSync(path, "utf8")).toBe("{}\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses to run where there is no keychain", async () => {
    const w = world();
    await expect(runConnect(["cloudflare", "--client-id", CLIENT], { ...w.deps, vault: null })).rejects.toThrow(/macOS keychain/);
  });

  it("unknown vendor prints usage; status lists both connections value-free", async () => {
    const w = world();
    await expect(runConnect(["gitlab"], w.deps)).rejects.toThrow(/usage/);
    await runConnect(["status"], w.deps);
    expect(w.said).toEqual(["cloudflare: not connected (secretsminter connect cloudflare)", "github: not connected (secretsminter connect github --repo owner/name)"]);
  });

  it("connect github requires --repo", async () => {
    await expect(runConnect(["github"], world().deps)).rejects.toThrow(/--repo/);
  });
});

const GH = {
  appId: "424242",
  slug: "secretsminter-abc123",
  installationId: "777",
  repo: "scorellis/PasadoDocs",
  approvedAt: "2026-12-02T12:00:00.000Z",
  approvedUntil: "2026-12-09T12:00:00.000Z",
};
const CF = {
  clientId: CLIENT,
  accountId: ACCOUNT,
  scopes: ["access-service-token.write", "offline_access"],
  approvedAt: "2026-12-02T12:00:00.000Z",
  approvedUntil: "2026-12-09T12:00:00.000Z",
  accessExpiresAt: "2026-12-02T13:00:00.000Z",
};
const connectedRecord = JSON.stringify({ version: 1, cloudflare: CF, githubApp: { appId: GH.appId, slug: GH.slug }, github: GH });

describe("secretsminter disconnect — one command revokes everything", () => {
  it("revokes at Cloudflare, uninstalls on GitHub, empties the vault and the record", async () => {
    const w = world();
    w.files.set(REC_PATH, connectedRecord);
    w.vault.items.set("cloudflare-access-token", ACCESS);
    w.vault.items.set("cloudflare-refresh-token", REFRESH);
    w.vault.items.set("github-app-private-key", Buffer.from(PEM).toString("base64"));
    await runDisconnect([], w.deps);
    expect(w.vault.items.size).toBe(0);
    expect(JSON.parse(w.files.get(REC_PATH)!)).toEqual({ version: 1 });
    expect(w.calls.filter((c) => c.url === CF_REVOKE_URL)).toHaveLength(2);
    expect(w.calls).toContainEqual({ url: "https://api.github.com/app/installations/777", method: "DELETE" });
    expect(w.said.join("\n")).toContain("https://github.com/settings/apps/secretsminter-abc123/advanced");
  });

  it("disconnect cloudflare leaves GitHub alone; a failed vendor revoke still clears local state and exits non-zero", async () => {
    const w = world();
    w.files.set(REC_PATH, connectedRecord);
    w.vault.items.set("cloudflare-access-token", ACCESS);
    const failing: ConnectHttp = async () => ({ status: 500, text: async () => "" });
    await expect(runDisconnect(["cloudflare"], { ...w.deps, http: failing })).rejects.toThrow(/failures/);
    expect(w.vault.items.has("cloudflare-access-token")).toBe(false);
    expect(parseConnections(w.files.get(REC_PATH)!).github).toEqual(GH);
    expect(parseConnections(w.files.get(REC_PATH)!).cloudflare).toBeUndefined();
  });

  it("with nothing recorded it still deletes any stray keychain items", async () => {
    const w = world();
    w.vault.items.set("github-app-private-key", "x");
    await runDisconnect(["--env-file", "x"], w.deps);
    expect(w.vault.items.size).toBe(0);
    await expect(runDisconnect(["everything"], w.deps)).rejects.toThrow(/usage/);
  });
});

describe("the daemon uses recorded approvals instead of .env credentials", () => {
  const env = { SECRETSMINTER_CF_ACCESS_VERIFY_URL: "https://pasadodocs.com/updates/latest.json" };

  it("wires cloudflare-access, github and the github-actions store from the record + vault", () => {
    const w = world(env);
    const io = { readText: (p: string) => (p === REC_PATH ? connectedRecord : null), env, platform: "linux", vault: w.vault };
    const built = buildBroker(configFromEnv(env), io);
    expect(built.providers).toEqual(expect.arrayContaining(["cloudflare-access", "github"]));
    expect(built.stores).toContain("github-actions");
  });

  it("nothing recorded, or no verify URL: the providers are simply absent", () => {
    const w = world();
    const none = buildBroker(configFromEnv({}), { readText: () => null, env: {}, platform: "linux", vault: w.vault });
    expect(none.providers).not.toContain("cloudflare-access");
    const noUrl = buildBroker(configFromEnv({}), { readText: (p) => (p === REC_PATH ? connectedRecord : null), env: {}, platform: "linux", vault: w.vault });
    expect(noUrl.providers).not.toContain("cloudflare-access");
    expect(noUrl.providers).toContain("github");
  });

  it("an expired approval is refused at use, with the command that renews it, and no vendor call", async () => {
    const w = world(env);
    w.vault.items.set("cloudflare-access-token", ACCESS);
    w.vault.items.set("github-app-private-key", Buffer.from(PEM).toString("base64"));
    const past = "2026-01-01T00:00:00.000Z";
    const p = connectedProviders({
      record: { version: 1, cloudflare: { ...CF, approvedUntil: past }, github: { ...GH, approvedUntil: past } },
      vault: w.vault,
      env,
      http: w.deps.http!,
      now: () => T0,
    });
    const input = { name: "pasadodocs-updater", secretClass: "api-token", target: { store: "keychain" }, scopes: [] } as never;
    const cfErr = (await p.cloudflareAccess!.mint(input).catch((e: Error) => e)) as Error;
    expect(cfErr.message).toMatch(/Cloudflare approval expired.*secretsminter connect cloudflare/);
    await expect(p.github!.installationToken()).rejects.toThrow(/GitHub approval expired.*secretsminter connect github/);
    expect(w.calls).toHaveLength(0);
    expect(cfErr.message).not.toContain(ACCESS);
  });

  it("a .env-configured provider wins over the record", () => {
    const w = world();
    const envCf = { ...env, SECRETSMINTER_CF_ACCOUNT_ID: ACCOUNT, SECRETSMINTER_CF_ACCESS_API_TOKEN: "env-token" };
    const built = buildBroker(configFromEnv(envCf), { readText: (p) => (p === REC_PATH ? connectedRecord : null), env: envCf, platform: "linux", vault: w.vault });
    expect(built.providers).toContain("cloudflare-access");
  });
});

describe("record, lifetime and boundaries", () => {
  it("a malformed record is treated as no connection, never as a partial one", () => {
    expect(parseConnections("not json")).toEqual({ version: 1 });
    expect(parseConnections(JSON.stringify({ version: 2, github: GH }))).toEqual({ version: 1 });
    expect(parseConnections(JSON.stringify({ version: 1, github: { ...GH, installationId: 7 } }))).toEqual({ version: 1 });
  });

  it("the record lives beside the manifest unless SECRETSMINTER_CONNECTIONS says otherwise", () => {
    expect(connectionsPathFor({ manifestPath: "/etc/sm/manifest.json" })).toBe("/etc/sm/connections.json");
    expect(connectionsPathFor({ connectionsPath: "/x/c.json", manifestPath: "/etc/sm/manifest.json" })).toBe("/x/c.json");
  });

  it("status says an approval without a refresh token lasts one access-token lifetime, and to re-run connect when it expires", () => {
    const once = { ...CF, approvedUntil: CF.accessExpiresAt };
    const live = statusLines({ version: 1, cloudflare: once }, T0);
    expect(live[0]).toContain(`approved until ${once.approvedUntil} (no refresh token: lasts one access-token lifetime; when it expires, run \`secretsminter connect cloudflare\` again)`);
    expect(statusLines({ version: 1, cloudflare: once }, Date.parse(once.approvedUntil))[0]).toContain(`EXPIRED ${once.approvedUntil} (no refresh token`);
    // A renewable approval says nothing extra while it holds.
    expect(statusLines({ version: 1, cloudflare: CF }, T0)[0]).toMatch(/approved until 2026-12-09T12:00:00\.000Z$/);
  });

  it("status marks an expired approval and an app registered but not installed", () => {
    const lines = statusLines({ version: 1, cloudflare: CF, githubApp: { appId: "1", slug: "s" } }, Date.parse("2027-01-01T00:00:00Z"));
    expect(lines[0]).toContain("EXPIRED 2026-12-09T12:00:00.000Z (run `secretsminter connect cloudflare` again)");
    expect(lines[1]).toContain("registered but not installed");
  });

  it("the signed manifest sets the approval lifetime; otherwise it is the short default", () => {
    const { publicKeyPem, privateKeyPem } = generateManifestKeypair();
    const json = JSON.stringify({ version: 1, allow: [], bootstrapApprovalHours: 24 });
    const files: Record<string, string> = { m: json, s: signManifest(json, privateKeyPem), p: publicKeyPem };
    const config = { ...configFromEnv({}), manifestPath: "m", manifestSigPath: "s", manifestPublicKeyPath: "p" };
    expect(approvalHours({ config, readText: (p) => files[p] ?? null })).toBe(24);
    expect(approvalHours({ config: configFromEnv({}), readText: () => null })).toBe(DEFAULT_APPROVAL_HOURS);
  });

  it("an out-of-range bootstrapApprovalHours makes the manifest invalid", () => {
    const { publicKeyPem, privateKeyPem } = generateManifestKeypair();
    const json = JSON.stringify({ version: 1, allow: [], bootstrapApprovalHours: 0 });
    const files: Record<string, string> = { m: json, s: signManifest(json, privateKeyPem), p: publicKeyPem };
    const config = { ...configFromEnv({}), manifestPath: "m", manifestSigPath: "s", manifestPublicKeyPath: "p" };
    expect(() => approvalHours({ config, readText: (p) => files[p] ?? null })).toThrow(/bootstrapApprovalHours/);
  });

  it("the keychain store refuses any placement into the reserved bootstrap service", async () => {
    const store = new KeychainStore({ platform: "darwin", runner: async () => ({ code: 0, stdout: new SecretValue("") }) });
    await expect(
      store.place({ store: "keychain", service: "secretsminter-bootstrap", name: "github-app-private-key" }, {
        descriptor: {} as never,
        material: new SecretValue("x"),
      }),
    ).rejects.toThrow(/reserved/);
  });

  it("connect and disconnect are not MCP tools: an agent cannot start, widen or sever the bootstrap", () => {
    for (const n of TOOL_NAMES) expect(n).not.toMatch(/connect|bootstrap|oauth/i);
  });
});
