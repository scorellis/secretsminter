/**
 * `secretsminter connect cloudflare | connect github | connect status | disconnect` (story 0029).
 *
 * These commands give secretsminter its OWN starting permissions through the operator's approval
 * clicks: no token, key or id-with-power is ever shown, copied or pasted. The credentials go to the
 * macOS keychain (service `secretsminter-bootstrap`); a value-free record of each approval (ids,
 * scopes, expiry) goes to `connections.json` beside the manifest, which is what the daemon reads to
 * wire the Cloudflare Access provider and the GitHub provider + Actions store without `.env` values.
 *
 * Deliberately NOT MCP tools: like approvals and the kill switch (ADR 0005), the bootstrap is
 * authority over the broker itself, so an agent must not be able to start, widen or sever it. They
 * run only from the operator's terminal. Every line they print goes to stderr and is value-free.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { verifyAndLoadManifest } from "@secretsminter/core";
import {
  CloudflareAccessProvider,
  ConnectError,
  GithubProvider,
  cloudflareTokenSource,
  connectCloudflare,
  connectGithub,
  disconnectCloudflare,
  disconnectGithub,
  githubKeySource,
  type BootstrapVault,
  type BrowserOpener,
  type CloudflareConnection,
  type ConnectHttp,
  type GithubConnection,
  type LoopbackFactory,
} from "@secretsminter/providers";
import type { DaemonConfig } from "./config.js";

/** Default approval lifetime when the manifest does not set `bootstrapApprovalHours`: seven days. */
export const DEFAULT_APPROVAL_HOURS = 168;

export interface ConnectionsRecord {
  readonly version: 1;
  readonly cloudflare?: CloudflareConnection;
  /** The GitHub App registered by `connect github`, recorded as soon as it exists. */
  readonly githubApp?: { readonly appId: string; readonly slug: string };
  readonly github?: GithubConnection;
}

const EMPTY: ConnectionsRecord = { version: 1 };

const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** Parse the record; anything malformed is treated as absent (never as a partial connection). */
export function parseConnections(text: string | null): ConnectionsRecord {
  if (text === null) return EMPTY;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return EMPTY;
  }
  if (typeof raw !== "object" || raw === null || raw["version"] !== 1) return EMPTY;
  const out: { -readonly [K in keyof ConnectionsRecord]: ConnectionsRecord[K] } = { version: 1 };
  const cf = raw["cloudflare"] as Record<string, unknown> | undefined;
  if (
    cf && isStr(cf["clientId"]) && isStr(cf["accountId"]) && Array.isArray(cf["scopes"]) &&
    isStr(cf["approvedAt"]) && isStr(cf["approvedUntil"]) && isStr(cf["accessExpiresAt"])
  ) {
    out.cloudflare = {
      clientId: cf["clientId"],
      accountId: cf["accountId"],
      scopes: (cf["scopes"] as unknown[]).filter(isStr),
      approvedAt: cf["approvedAt"],
      approvedUntil: cf["approvedUntil"],
      accessExpiresAt: cf["accessExpiresAt"],
    };
  }
  const ga = raw["githubApp"] as Record<string, unknown> | undefined;
  if (ga && isStr(ga["appId"]) && isStr(ga["slug"])) out.githubApp = { appId: ga["appId"], slug: ga["slug"] };
  const gh = raw["github"] as Record<string, unknown> | undefined;
  if (
    gh && isStr(gh["appId"]) && isStr(gh["slug"]) && isStr(gh["installationId"]) && isStr(gh["repo"]) &&
    isStr(gh["approvedAt"]) && isStr(gh["approvedUntil"])
  ) {
    out.github = {
      appId: gh["appId"],
      slug: gh["slug"],
      installationId: gh["installationId"],
      repo: gh["repo"],
      approvedAt: gh["approvedAt"],
      approvedUntil: gh["approvedUntil"],
    };
  }
  return out;
}

/** Where the record lives: `SECRETSMINTER_CONNECTIONS`, else beside the manifest, else `./.secretsminter/`. */
export function connectionsPathFor(config: Pick<DaemonConfig, "connectionsPath" | "manifestPath">): string {
  if (config.connectionsPath !== undefined) return config.connectionsPath;
  if (config.manifestPath !== undefined) return join(dirname(config.manifestPath), "connections.json");
  return join(".secretsminter", "connections.json");
}

/**
 * Write the value-free connections record, creating its directory first (owner-only, 0700, with any
 * missing parents) so a first `connect` works in a checkout that has no `.secretsminter/` yet. The
 * file itself is owner-only (0600). An existing directory's mode is left as the operator set it.
 */
export function writeConnectionsFile(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, data, { mode: 0o600 });
}

export interface ConnectDeps {
  readonly config: DaemonConfig;
  readonly env: Record<string, string | undefined>;
  readonly readText: (path: string) => string | null;
  readonly writeText: (path: string, data: string) => void;
  /** Null when the keychain is unavailable (not macOS). */
  readonly vault: BootstrapVault | null;
  readonly http?: ConnectHttp;
  readonly open?: BrowserOpener;
  readonly loopback?: LoopbackFactory;
  readonly now?: () => number;
  readonly random?: (n: number) => Buffer;
  readonly timeoutMs?: number;
  readonly say: (line: string) => void;
}

function flags(argv: readonly string[]): Map<string, string> {
  const m = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a.startsWith("--")) {
      const v = argv[i + 1];
      if (v !== undefined && !v.startsWith("--")) {
        m.set(a.slice(2), v);
        i++;
      } else m.set(a.slice(2), "");
    }
  }
  return m;
}

/** The approval lifetime: the signed manifest's `bootstrapApprovalHours`, else the short default. */
export function approvalHours(deps: Pick<ConnectDeps, "config" | "readText">): number {
  const c = deps.config;
  if (c.manifestPath && c.manifestSigPath && c.manifestPublicKeyPath) {
    const json = deps.readText(c.manifestPath);
    const sig = deps.readText(c.manifestSigPath);
    const pub = deps.readText(c.manifestPublicKeyPath);
    if (json !== null && sig !== null && pub !== null) {
      return verifyAndLoadManifest(json, sig, pub).bootstrapApprovalHours ?? DEFAULT_APPROVAL_HOURS;
    }
  }
  return DEFAULT_APPROVAL_HOURS;
}

function needVault(deps: ConnectDeps): BootstrapVault {
  if (deps.vault === null) throw new ConnectError("`connect` stores its credentials in the macOS keychain; run it on the Mac, as yourself");
  return deps.vault;
}

/** Dispatch `connect <vendor>`. */
export async function runConnect(argv: readonly string[], deps: ConnectDeps): Promise<void> {
  const [vendor, ...rest] = argv;
  const f = flags(rest);
  const path = connectionsPathFor(deps.config);
  const load = (): ConnectionsRecord => parseConnections(deps.readText(path));
  const save = (r: ConnectionsRecord): void => deps.writeText(path, `${JSON.stringify(r, null, 2)}\n`);
  const common = {
    ...(deps.http ? { http: deps.http } : {}),
    ...(deps.open ? { open: deps.open } : {}),
    ...(deps.loopback ? { loopback: deps.loopback } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.random ? { random: deps.random } : {}),
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    say: deps.say,
  };

  if (vendor === "status" || vendor === undefined) {
    for (const line of statusLines(load(), (deps.now ?? Date.now)())) deps.say(line);
    return;
  }
  if (vendor === "cloudflare") {
    const vault = needVault(deps);
    const rec = load();
    const clientId = f.get("client-id") || deps.env["SECRETSMINTER_CF_OAUTH_CLIENT_ID"] || rec.cloudflare?.clientId;
    if (!clientId) {
      throw new ConnectError(
        "no Cloudflare OAuth client yet. One-time: register it (USING.md section 8.1 step 2), then run " +
          "`connect cloudflare --client-id <its client id>` (a public client's id is not a secret)",
      );
    }
    const accountId = f.get("account-id") || deps.env["SECRETSMINTER_CF_ACCOUNT_ID"] || rec.cloudflare?.accountId;
    const conn = await connectCloudflare({
      ...common,
      clientId,
      ...(accountId ? { accountId } : {}),
      lifetimeHours: approvalHours(deps),
      vault,
    });
    save({ ...load(), cloudflare: conn });
    deps.say(`Cloudflare connected: account ${conn.accountId}, scopes [${conn.scopes.join(", ")}], approved until ${conn.approvedUntil}.`);
    if (!cloudflareRenews(conn)) {
      deps.say("No refresh token: when that time passes, run `secretsminter connect cloudflare` again (one Approve click).");
    }
    deps.say("The credential is in your login keychain (service secretsminter-bootstrap). Restart the MCP server to use it.");
    return;
  }
  if (vendor === "github") {
    const vault = needVault(deps);
    const repo = f.get("repo");
    if (!repo) throw new ConnectError("missing --repo owner/name (the one repository the app may reach)");
    const rec = load();
    // Reuse an app an earlier run registered, if its key is still here: only the install click remains.
    const existing = rec.githubApp && (await vault.get("github-app-private-key")) !== null ? rec.githubApp : undefined;
    const conn = await connectGithub({
      ...common,
      repo,
      lifetimeHours: approvalHours(deps),
      vault,
      ...(existing ? { existing } : {}),
      onAppCreated: (app) => save({ ...load(), githubApp: { appId: app.appId, slug: app.slug } }),
    });
    save({ ...load(), githubApp: { appId: conn.appId, slug: conn.slug }, github: conn });
    deps.say(`GitHub connected: app ${conn.slug} (id ${conn.appId}), installation ${conn.installationId} on ${conn.repo} only, approved until ${conn.approvedUntil}.`);
    deps.say("The private key is in your login keychain (service secretsminter-bootstrap). Restart the MCP server to use it.");
    return;
  }
  throw new ConnectError("usage: secretsminter connect cloudflare [--client-id <id>] [--account-id <id>] | connect github --repo owner/name | connect status");
}

/** `disconnect [cloudflare|github]` — revoke at the vendor, delete the keychain items, clear the record. */
export async function runDisconnect(argv: readonly string[], deps: ConnectDeps): Promise<void> {
  const which = argv[0] === undefined || argv[0].startsWith("--") ? "all" : argv[0];
  if (!["all", "cloudflare", "github"].includes(which)) throw new ConnectError("usage: secretsminter disconnect [cloudflare|github]");
  const vault = needVault(deps);
  const path = connectionsPathFor(deps.config);
  const rec: { -readonly [K in keyof ConnectionsRecord]: ConnectionsRecord[K] } = { ...parseConnections(deps.readText(path)) };
  let clean = true;

  if (which !== "github") {
    const clientId = rec.cloudflare?.clientId ?? deps.env["SECRETSMINTER_CF_OAUTH_CLIENT_ID"];
    if (clientId) {
      const r = await disconnectCloudflare({ clientId, vault, ...(deps.http ? { http: deps.http } : {}) });
      deps.say(`Cloudflare: ${r.vendorRevoked ? "grant revoked at Cloudflare" : "REVOKE AT CLOUDFLARE FAILED (remove it under My Profile → Authorized apps)"}; keychain items ${r.localRemoved ? "deleted" : "NOT deleted"}.`);
      clean = clean && r.vendorRevoked && r.localRemoved;
    } else {
      const a = await vault.remove("cloudflare-access-token");
      const b = await vault.remove("cloudflare-refresh-token");
      deps.say(`Cloudflare: no connection recorded; keychain items ${a && b ? "absent or deleted" : "NOT deleted"}.`);
      clean = clean && a && b;
    }
    delete rec.cloudflare;
  }
  if (which !== "cloudflare") {
    if (rec.github) {
      const r = await disconnectGithub({ connection: rec.github, vault, ...(deps.http ? { http: deps.http } : {}), ...(deps.now ? { now: deps.now } : {}) });
      deps.say(`GitHub: ${r.vendorRevoked ? "app uninstalled" : "UNINSTALL FAILED (remove it under Settings → Applications)"}; private key ${r.localRemoved ? "deleted" : "NOT deleted"}.`);
      deps.say(`GitHub has no API to delete the app registration itself; it can no longer reach anything. To delete it too: ${r.deleteAppUrl}`);
      clean = clean && r.vendorRevoked && r.localRemoved;
    } else {
      const k = await vault.remove("github-app-private-key");
      deps.say(`GitHub: no installation recorded; private key ${k ? "absent or deleted" : "NOT deleted"}.`);
      if (rec.githubApp) deps.say(`To delete the app registration: https://github.com/settings/apps/${rec.githubApp.slug}/advanced`);
      clean = clean && k;
    }
    delete rec.github;
    delete rec.githubApp;
  }
  deps.writeText(path, `${JSON.stringify(rec, null, 2)}\n`);
  if (!clean) throw new ConnectError("disconnect finished with failures (above); local state was cleared where it could be");
}

/**
 * True when the approval outlives its first access token, which only a refresh token allows. Without
 * one, `connect cloudflare` records `approvedUntil` equal to `accessExpiresAt`.
 */
export function cloudflareRenews(c: Pick<CloudflareConnection, "approvedUntil" | "accessExpiresAt">): boolean {
  return Date.parse(c.approvedUntil) > Date.parse(c.accessExpiresAt);
}

/** Value-free status lines. */
export function statusLines(rec: ConnectionsRecord, now: number): string[] {
  const exp = (until: string): string => (now >= Date.parse(until) ? `EXPIRED ${until}` : `approved until ${until}`);
  const lines: string[] = [];
  const cf = rec.cloudflare;
  lines.push(
    cf
      ? `cloudflare: account ${cf.accountId}, scopes [${cf.scopes.join(", ")}], ${exp(cf.approvedUntil)}` +
          (cloudflareRenews(cf)
            ? now >= Date.parse(cf.approvedUntil) ? " (run `secretsminter connect cloudflare` again)" : ""
            : " (no refresh token: lasts one access-token lifetime; when it expires, run `secretsminter connect cloudflare` again)")
      : "cloudflare: not connected (secretsminter connect cloudflare)",
  );
  lines.push(
    rec.github
      ? `github: app ${rec.github.slug} (id ${rec.github.appId}), installation ${rec.github.installationId} on ${rec.github.repo}, ${exp(rec.github.approvedUntil)}`
      : rec.githubApp
        ? `github: app ${rec.githubApp.slug} registered but not installed (secretsminter connect github --repo owner/name)`
        : "github: not connected (secretsminter connect github --repo owner/name)",
  );
  return lines;
}

/**
 * The providers a recorded approval supplies, for `buildBroker`. A provider already configured from
 * `.env` wins; the keychain route fills only what is missing. The Cloudflare Access provider also needs
 * `SECRETSMINTER_CF_ACCESS_VERIFY_URL` (a URL, not a secret). An expired approval still registers the
 * provider, which then refuses each call with the command that renews it.
 */
export function connectedProviders(opts: {
  readonly record: ConnectionsRecord;
  readonly vault: BootstrapVault;
  readonly env: Record<string, string | undefined>;
  readonly persistAccessExpiry?: (accessExpiresAt: string) => void;
  readonly http?: ConnectHttp;
  readonly now?: () => number;
}): { cloudflareAccess?: CloudflareAccessProvider; github?: GithubProvider } {
  const out: { cloudflareAccess?: CloudflareAccessProvider; github?: GithubProvider } = {};
  const cf = opts.record.cloudflare;
  const verifyUrl = opts.env["SECRETSMINTER_CF_ACCESS_VERIFY_URL"];
  if (cf && verifyUrl) {
    try {
      const duration = opts.env["SECRETSMINTER_CF_ACCESS_DURATION"];
      out.cloudflareAccess = new CloudflareAccessProvider({
        accountId: cf.accountId,
        verifyUrl,
        ...(duration ? { duration } : {}),
        apiToken: cloudflareTokenSource({
          connection: cf,
          vault: opts.vault,
          ...(opts.http ? { http: opts.http } : {}),
          ...(opts.now ? { now: opts.now } : {}),
          ...(opts.persistAccessExpiry ? { onRefreshed: opts.persistAccessExpiry } : {}),
        }),
      });
    } catch {
      /* a bad verify URL or duration: not configured, same as the env route */
    }
  }
  const gh = opts.record.github;
  if (gh) {
    out.github = new GithubProvider({
      appId: gh.appId,
      installationId: gh.installationId,
      privateKeyPem: githubKeySource({ connection: gh, vault: opts.vault, ...(opts.now ? { now: opts.now } : {}) }),
      ...(opts.now ? { now: opts.now } : {}),
    });
  }
  return out;
}
