/**
 * GitHub approval-click bootstrap (story 0029): the GitHub App Manifest flow.
 *
 * Confirmed (docs.github.com, "Registering a GitHub App from a manifest", 2026-12-02): the browser
 * POSTs a form field `manifest` (JSON) to `https://github.com/settings/apps/new?state=…`; after the
 * operator clicks **Create GitHub App**, GitHub redirects to the manifest's `redirect_url` with `code`
 * and `state`; `POST https://api.github.com/app-manifests/{code}/conversions` returns the app `id`
 * and private key `pem`; all steps must finish within an hour.
 *
 * The flow, and the clicks:
 *   1. secretsminter opens its own loopback page, which holds one form whose only action is
 *      github.com's create-app URL (a POST cannot be made by opening a URL). The operator clicks
 *      **Create GitHub App** on GitHub's page.
 *   2. The redirect lands on the loopback listener; the code is converted inside this process. The app
 *      id and slug are kept; the private key goes straight into the keychain; the client secret and
 *      webhook secret the conversion also returns are dropped unread.
 *   3. The listener redirects the browser to GitHub's install page for the new app. The operator picks
 *      **Only select repositories → the one repository** and clicks **Install**. GitHub sends the
 *      browser to the manifest's `setup_url` (the listener) with the installation id.
 *   4. The installation is verified through GitHub's API, not trusted from the query string: it must
 *      belong to this app, be on the repository's owner, be limited to selected repositories, hold no
 *      permission beyond Secrets write and Metadata read, and reach exactly the one repository.
 *      Anything else uninstalls it. The key stays in the keychain and the app id is reported through
 *      `onAppCreated`, so a rerun installs the same app rather than creating a second one.
 *
 * Permissions in the manifest: `secrets: write`, `metadata: read`. No webhook, no events, not public.
 * The app is registered on the operator's personal account; the repository's owner must be that account.
 *
 * NOT run live yet: whether GitHub accepts an http://127.0.0.1 redirect_url/setup_url, whether `state`
 * comes back on the setup_url, and the exact install page.
 */

import { SecretValue } from "@secretsminter/core";
import {
  ConnectError,
  DEFAULT_CONNECT_TIMEOUT_MS,
  assertNotExpired,
  defaultBrowserOpener,
  defaultConnectHttp,
  defaultLoopback,
  escapeHtml,
  hostMatches,
  errorBodyText,
  jsonOrNull,
  saidSuffix,
  vendorText,
  openChecked,
  page,
  randomToken,
  stateMatches,
  waiter,
  VAULT,
  checkBrowserUrl,
  type BootstrapVault,
  type BrowserOpener,
  type ConnectHttp,
  type LoopbackFactory,
} from "./connect-common.js";
import { makeAppJwt } from "./github.js";

const GH_API = "https://api.github.com";
const GH_HEADERS = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
export const GH_CREATE_APP_URL = "https://github.com/settings/apps/new";
export const GH_PATHS = { start: "/github/start", created: "/github/created", installed: "/github/installed" } as const;

/** The only permissions the app may hold. */
export const GH_PERMISSIONS: Readonly<Record<string, string>> = { secrets: "write", metadata: "read" };

const REPO = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const INSTALLATION_ID = /^[0-9]{1,20}$/;

/** The value-free record of a GitHub approval. Safe to write to disk and print. */
export interface GithubConnection {
  readonly appId: string;
  readonly slug: string;
  readonly installationId: string;
  readonly repo: string;
  readonly approvedAt: string;
  readonly approvedUntil: string;
}

export interface GithubConnectDeps {
  /** `owner/name` — the one repository the app is installed on. */
  readonly repo: string;
  readonly lifetimeHours: number;
  readonly vault: BootstrapVault;
  /** An app registered by an earlier run (its key still in the vault): skip creation, only install. */
  readonly existing?: { readonly appId: string; readonly slug: string };
  /** Called as soon as the app exists (before the install click), so the caller can record it. */
  readonly onAppCreated?: (app: { readonly appId: string; readonly slug: string }) => void;
  readonly http?: ConnectHttp;
  readonly open?: BrowserOpener;
  readonly loopback?: LoopbackFactory;
  readonly now?: () => number;
  readonly random?: (n: number) => Buffer;
  readonly timeoutMs?: number;
  readonly say?: (line: string) => void;
}

/** The manifest secretsminter submits. Pure, so a test pins exactly what GitHub is asked for. */
export function githubAppManifest(name: string, origin: string): Record<string, unknown> {
  return {
    name,
    url: "https://github.com/scorellis/secretsminter",
    description: "secretsminter: writes Actions secrets it mints, value-blind. Installed on one repository.",
    public: false,
    redirect_url: `${origin}${GH_PATHS.created}`,
    setup_url: `${origin}${GH_PATHS.installed}`,
    setup_on_update: true,
    request_oauth_on_install: false,
    default_permissions: { ...GH_PERMISSIONS },
    default_events: [],
  };
}

interface Conversion {
  id?: unknown;
  slug?: unknown;
  pem?: unknown;
  owner?: { login?: unknown };
}

export async function connectGithub(d: GithubConnectDeps): Promise<GithubConnection> {
  const m = REPO.exec(d.repo);
  if (m === null) throw new ConnectError("--repo must be owner/name");
  const owner = m[1] as string;
  const http = d.http ?? defaultConnectHttp;
  const open = d.open ?? defaultBrowserOpener;
  const now = d.now ?? (() => Date.now());
  const say = d.say ?? (() => {});
  const state = randomToken(24, d.random);
  const timeoutMs = d.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const created = waiter<{ appId: string; slug: string }>(timeoutMs, "Create click on GitHub");
  const installed = waiter<string>(timeoutMs, "Install click on GitHub");
  let app: { appId: string; slug: string } | undefined = d.existing;
  if (app !== undefined) created.resolve(app);
  const fail = (e: ConnectError): void => {
    created.reject(e);
    installed.reject(e);
  };
  const installUrl = (slug: string): string => `https://github.com/apps/${slug}/installations/new?state=${encodeURIComponent(state)}`;

  const server = await (d.loopback ?? defaultLoopback)(async (req) => {
    if (!hostMatches(server.origin, req.host)) {
      fail(new ConnectError("a callback arrived addressed to another host; refused and stopped"));
      return { status: 400, html: page("Refused", "<p>Refused: wrong host.</p>") };
    }
    if (req.path === GH_PATHS.start && app === undefined && !created.settled) {
      const action = `${GH_CREATE_APP_URL}?state=${encodeURIComponent(state)}`;
      checkBrowserUrl(action, server.origin);
      const manifest = JSON.stringify(githubAppManifest(`secretsminter-${randomToken(6, d.random).toLowerCase().replace(/[^a-z0-9]/g, "0")}`, server.origin));
      return {
        status: 200,
        html: page(
          "secretsminter → GitHub",
          `<p>This page sends secretsminter's app request to <b>github.com</b>. Nothing else.</p>` +
            `<form id="f" method="post" action="${escapeHtml(action)}"><input type="hidden" name="manifest" value="${escapeHtml(manifest)}">` +
            `<button type="submit">Continue to GitHub</button></form>` +
            `<script>document.getElementById("f").submit()</script>`,
        ),
      };
    }
    if (req.path === GH_PATHS.created && !created.settled) {
      if (!stateMatches(state, req.query.get("state"))) {
        fail(new ConnectError("the GitHub redirect's state did not match this run; refused and stopped"));
        return { status: 400, html: page("Refused", "<p>Refused: this page was not started by secretsminter.</p>") };
      }
      const code = req.query.get("code");
      if (code === null || !/^[A-Za-z0-9_-]{1,128}$/.test(code)) {
        // GitHub's own error code and description, when it sent them, say why (sanitized).
        const why = vendorText([req.query.get("error"), req.query.get("error_description")], [state]);
        fail(new ConnectError(`GitHub did not return an app code${saidSuffix("GitHub", why)}; nothing was stored`));
        return { status: 400, html: page("Not created", "<p>No app was created. Nothing was stored.</p>") };
      }
      try {
        const made = await convert(http, code, owner, d.vault);
        app = made;
        d.onAppCreated?.(made);
        created.resolve(made);
        return { status: 302, location: installUrl(made.slug) };
      } catch (err) {
        fail(err instanceof ConnectError ? err : new ConnectError("GitHub app conversion failed"));
        return { status: 400, html: page("Failed", "<p>secretsminter could not finish creating the app. See the terminal.</p>") };
      }
    }
    if (req.path === GH_PATHS.installed && created.settled && !installed.settled) {
      const st = req.query.get("state");
      if (st !== null && !stateMatches(state, st)) {
        fail(new ConnectError("the GitHub install redirect's state did not match this run; refused and stopped"));
        return { status: 400, html: page("Refused", "<p>Refused.</p>") };
      }
      const id = req.query.get("installation_id");
      if (id === null || !INSTALLATION_ID.test(id)) {
        // `setup_action=request`: the signed-in user may only REQUEST an install; an owner must approve it.
        const requested = req.query.get("setup_action") === "request" ? " (the install was only requested; an owner of the account must approve it, then run connect github again)" : "";
        const why = vendorText([req.query.get("error"), req.query.get("error_description")], [state]);
        fail(new ConnectError(`GitHub did not return an installation id${requested}${saidSuffix("GitHub", why)}`));
        return { status: 400, html: page("Not installed", "<p>Not installed.</p>") };
      }
      installed.resolve(id);
      return { status: 200, html: page("Installed", "<p>Installed. secretsminter is checking the installation; see the terminal. You can close this tab.</p>") };
    }
    return { status: 404, html: page("Not found", "") };
  });

  try {
    if (app === undefined) {
      say(`Opening GitHub (${GH_CREATE_APP_URL}) through a local page. Click "Create GitHub App" only on the page this command opened.`);
      await openChecked(open, `${server.origin}${GH_PATHS.start}`, server.origin);
      const made = await created.promise;
      say(`App ${made.slug} created. On the next page choose "Only select repositories" → ${d.repo}, then click Install.`);
    } else {
      say(`Opening GitHub's install page for ${app.slug}. Choose "Only select repositories" → ${d.repo}, then click Install.`);
      await openChecked(open, installUrl(app.slug), server.origin);
    }
    const installationId = await installed.promise;
    const a = app as { appId: string; slug: string };
    await verifyInstallation(http, d.vault, a.appId, installationId, d.repo, now);
    const t = now();
    return {
      appId: a.appId,
      slug: a.slug,
      installationId,
      repo: d.repo,
      approvedAt: new Date(t).toISOString(),
      approvedUntil: new Date(t + d.lifetimeHours * 3_600_000).toISOString(),
    };
  } finally {
    await server.close();
  }
}

/** Exchange the manifest code inside this process; key → vault; return only the id and slug. */
async function convert(http: ConnectHttp, code: string, owner: string, vault: BootstrapVault): Promise<{ appId: string; slug: string }> {
  const res = await http(`${GH_API}/app-manifests/${code}/conversions`, { method: "POST", headers: GH_HEADERS });
  if (res.status >= 400) {
    const why = await errorBodyText(res, [code]);
    throw new ConnectError(`GitHub app conversion failed (HTTP ${res.status})${saidSuffix("GitHub", why)}; nothing was stored`);
  }
  const c = (await jsonOrNull(res)) as Conversion | null;
  const id = typeof c?.id === "number" || typeof c?.id === "string" ? String(c.id) : "";
  const slug = typeof c?.slug === "string" ? c.slug : "";
  const pem = typeof c?.pem === "string" ? c.pem : "";
  if (!/^[0-9]{1,20}$/.test(id) || !SLUG.test(slug) || !pem.startsWith("-----BEGIN")) {
    throw new ConnectError("GitHub app conversion returned an unexpected shape; nothing was stored");
  }
  const login = typeof c?.owner?.login === "string" ? c.owner.login : "";
  if (login.toLowerCase() !== owner.toLowerCase()) {
    throw new ConnectError(
      `the app was created on ${login || "another account"}, not ${owner}; delete it at https://github.com/settings/apps/${slug}/advanced and run again signed in as ${owner}`,
    );
  }
  // Stored base64, because the keychain's stdin route carries no newlines.
  await vault.put(VAULT.ghKey, new SecretValue(Buffer.from(pem, "utf8").toString("base64")));
  return { appId: id, slug };
}

async function appJwt(vault: BootstrapVault, appId: string, now: () => number): Promise<string> {
  const stored = await vault.get(VAULT.ghKey);
  if (stored === null) throw new ConnectError("the GitHub App key is not in the keychain; run `secretsminter connect github`");
  return makeAppJwt(appId, Buffer.from(stored.expose(), "base64").toString("utf8"), Math.floor(now() / 1000));
}

async function verifyInstallation(
  http: ConnectHttp,
  vault: BootstrapVault,
  appId: string,
  installationId: string,
  repo: string,
  now: () => number,
): Promise<void> {
  const owner = repo.split("/")[0] as string;
  const jwt = await appJwt(vault, appId, now);
  const auth = { ...GH_HEADERS, Authorization: `Bearer ${jwt}` };
  const problem = await (async (): Promise<string | null> => {
    const res = await http(`${GH_API}/app/installations/${installationId}`, { method: "GET", headers: auth });
    if (res.status >= 400) return `the installation could not be read (HTTP ${res.status})${saidSuffix("GitHub", await errorBodyText(res, [jwt]))}`;
    const inst = (await jsonOrNull(res)) as {
      app_id?: unknown;
      account?: { login?: unknown };
      repository_selection?: unknown;
      permissions?: Record<string, unknown>;
    } | null;
    if (String(inst?.app_id) !== appId) return "the installation belongs to another app";
    if (typeof inst?.account?.login !== "string" || inst.account.login.toLowerCase() !== owner.toLowerCase()) {
      return `the app was installed on another account, not ${owner}`;
    }
    if (inst.repository_selection !== "selected") return "the app was installed on all repositories, not only the one";
    const perms = inst.permissions ?? {};
    for (const [k, v] of Object.entries(perms)) {
      if (GH_PERMISSIONS[k] !== v) return `the installation holds a permission it should not (${k}: ${String(v)})`;
    }
    const tokRes = await http(`${GH_API}/app/installations/${installationId}/access_tokens`, { method: "POST", headers: auth });
    if (tokRes.status >= 400) return `an installation token could not be minted (HTTP ${tokRes.status})${saidSuffix("GitHub", await errorBodyText(tokRes, [jwt]))}`;
    const tok = (await jsonOrNull(tokRes)) as { token?: unknown } | null;
    if (typeof tok?.token !== "string") return "an installation token could not be minted";
    const reposRes = await http(`${GH_API}/installation/repositories?per_page=100`, {
      method: "GET",
      headers: { ...GH_HEADERS, Authorization: `Bearer ${new SecretValue(tok.token).expose()}` },
    });
    if (reposRes.status >= 400) {
      return `the installation's repositories could not be listed (HTTP ${reposRes.status})${saidSuffix("GitHub", await errorBodyText(reposRes, [jwt, tok.token]))}`;
    }
    const list = (await jsonOrNull(reposRes)) as { repositories?: { full_name?: unknown }[] } | null;
    const names = (list?.repositories ?? []).map((r) => String(r.full_name).toLowerCase());
    if (names.length !== 1 || names[0] !== repo.toLowerCase()) {
      return `the app reaches ${names.length} repositories; it must reach exactly ${repo}`;
    }
    return null;
  })();
  if (problem !== null) {
    // Undo: uninstall (best effort). The key stays, so a rerun installs the same app again.
    await http(`${GH_API}/app/installations/${installationId}`, { method: "DELETE", headers: auth }).catch(() => undefined);
    throw new ConnectError(`${problem}; the installation was removed. Run \`secretsminter connect github\` again`);
  }
}

/**
 * A function the GitHub provider calls for its App private key. It refuses once the approval has
 * expired; otherwise it reads the key from the keychain.
 */
export function githubKeySource(d: {
  readonly connection: GithubConnection;
  readonly vault: BootstrapVault;
  readonly now?: () => number;
}): () => Promise<string> {
  const now = d.now ?? (() => Date.now());
  return async () => {
    assertNotExpired(d.connection.approvedUntil, now(), "GitHub", "secretsminter connect github");
    const stored = await d.vault.get(VAULT.ghKey);
    if (stored === null) throw new ConnectError("the GitHub App key is not in the keychain; run `secretsminter connect github`");
    return Buffer.from(stored.expose(), "base64").toString("utf8");
  };
}

export interface GithubDisconnectResult {
  readonly vendorRevoked: boolean;
  readonly localRemoved: boolean;
  /** GitHub has no API to delete an App registration; this page does it in one click. */
  readonly deleteAppUrl: string;
}

/** Uninstall the app (removing all its repository access), then delete the key from the keychain. */
export async function disconnectGithub(d: {
  readonly connection: Pick<GithubConnection, "appId" | "slug" | "installationId">;
  readonly vault: BootstrapVault;
  readonly http?: ConnectHttp;
  readonly now?: () => number;
}): Promise<GithubDisconnectResult> {
  const http = d.http ?? defaultConnectHttp;
  let vendorRevoked = false;
  try {
    const jwt = await appJwt(d.vault, d.connection.appId, d.now ?? (() => Date.now()));
    const res = await http(`${GH_API}/app/installations/${d.connection.installationId}`, {
      method: "DELETE",
      headers: { ...GH_HEADERS, Authorization: `Bearer ${jwt}` },
    });
    vendorRevoked = res.status < 400 || res.status === 404;
  } catch {
    vendorRevoked = false;
  }
  const localRemoved = await d.vault.remove(VAULT.ghKey);
  return { vendorRevoked, localRemoved, deleteAppUrl: `https://github.com/settings/apps/${d.connection.slug}/advanced` };
}
