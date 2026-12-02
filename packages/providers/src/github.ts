/**
 * GitHub provider + Actions store (story 0004).
 *
 * - **Provider**: mints short-lived **App installation tokens** (~1h) from the App private key. It
 *   builds an RS256 App JWT, exchanges it for an installation token, and hands that out as an ephemeral
 *   credential. Rotation = re-mint; revoke = no-op (they self-expire), matching the ephemeral-first line.
 * - **Store**: places a secret into a repo's **Actions secrets**, value-blind, via a libsodium
 *   **sealed box** — GET the repo public key, encrypt, PUT the ciphertext. The plaintext never leaves
 *   the process; only ciphertext is transmitted.
 *
 * The JWT signing is pure/testable; HTTP and the sealed-box encryption are injectable seams, so every
 * branch is unit-tested without network or a real key. Value-blindness: material lives only in a
 * `SecretValue`; errors carry an HTTP status only, never a body.
 */

import { createSign } from "node:crypto";
import { createRequire } from "node:module";
import {
  SafeReasonError,
  SecretValue,
  type MintInput,
  type MintedSecret,
  type PlaceTarget,
  type Provider,
  type ProviderInfo,
  type SecretDescriptor,
  type Store,
} from "@secretsminter/core";

const GH_API = "https://api.github.com";
const GH_HEADERS = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };

export interface HttpResponse {
  readonly status: number;
  text(): Promise<string>;
}
export type HttpFn = (
  url: string,
  init: { method?: string; headers: Record<string, string>; body?: string },
) => Promise<HttpResponse>;

/** Seal `plaintext` for the repo's Actions public key (base64), returning base64 ciphertext. */
export type SealFn = (plaintext: string, publicKeyBase64: string) => Promise<string>;

const defaultHttp: HttpFn = async (url, init) => {
  const r = await fetch(url, init);
  return { status: r.status, text: () => r.text() };
};

interface SodiumLike {
  ready: Promise<void>;
  base64_variants: { ORIGINAL: number };
  from_base64(s: string, v: number): Uint8Array;
  from_string(s: string): Uint8Array;
  crypto_box_seal(m: Uint8Array, pk: Uint8Array): Uint8Array;
  to_base64(b: Uint8Array, v: number): string;
}

/**
 * GitHub's sealed box (libsodium `crypto_box_seal`). Loaded through `require`, not `import`:
 * libsodium-wrappers 0.7.16's ES-module entry imports `./libsodium.mjs`, a file that ships in the
 * separate `libsodium` package, so `import("libsodium-wrappers")` fails with ERR_MODULE_NOT_FOUND
 * under plain Node. Its CommonJS build resolves correctly. This broke the first live mint.
 */
export const sealForGithubActions: SealFn = async (plaintext, publicKeyBase64) => {
  const sodium = createRequire(import.meta.url)("libsodium-wrappers") as SodiumLike;
  await sodium.ready;
  const key = sodium.from_base64(publicKeyBase64, sodium.base64_variants.ORIGINAL);
  const sealed = sodium.crypto_box_seal(sodium.from_string(plaintext), key);
  return sodium.to_base64(sealed, sodium.base64_variants.ORIGINAL);
};

function b64url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

/** Build a signed GitHub App JWT (RS256). Pure — the piece of the flow that needs no network. */
export function makeAppJwt(appId: string, privateKeyPem: string, nowSeconds: number): string {
  const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = b64url(JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: appId }));
  const signingInput = `${header}.${payload}`;
  const signature = createSign("RSA-SHA256").update(signingInput).sign(privateKeyPem);
  return `${signingInput}.${b64url(signature)}`;
}

export interface GithubConfig {
  readonly appId: string;
  readonly installationId: string;
  /** The App private key PEM (the `.env` route), or a function that yields it from the keychain
   *  (story 0029's `connect github` route; it enforces the approval's expiry). */
  readonly privateKeyPem: string | (() => Promise<string>);
  readonly http?: HttpFn;
  /** ms-since-epoch clock, for the JWT's iat/exp. Injectable for tests. */
  readonly now?: () => number;
}

interface InstallationToken {
  token: string;
  expires_at?: string;
}

export class GithubProvider implements Provider {
  readonly id = "github" as const;
  readonly #appId: string;
  readonly #installationId: string;
  readonly #privateKeyPem: string | (() => Promise<string>);
  readonly #http: HttpFn;
  readonly #now: () => number;

  constructor(cfg: GithubConfig) {
    this.#appId = cfg.appId;
    this.#installationId = cfg.installationId;
    this.#privateKeyPem = cfg.privateKeyPem;
    this.#http = cfg.http ?? defaultHttp;
    this.#now = cfg.now ?? (() => Date.now());
  }

  static fromEnv(env: Record<string, string | undefined> = process.env): GithubProvider {
    const appId = env["SECRETSMINTER_GH_APP_ID"];
    const installationId = env["SECRETSMINTER_GH_INSTALLATION_ID"];
    // PEM env vars usually carry literal "\n" — restore real newlines.
    const privateKeyPem = env["SECRETSMINTER_GH_PRIVATE_KEY"]?.replace(/\\n/g, "\n");
    const missing = Object.entries({ appId, installationId, privateKeyPem })
      .filter(([, v]) => !v)
      .map(([k]) => k);
    if (missing.length > 0) {
      throw new Error(`GithubProvider.fromEnv: missing SECRETSMINTER_GH_* for ${missing.join(", ")}`);
    }
    return new GithubProvider({ appId: appId!, installationId: installationId!, privateKeyPem: privateKeyPem! });
  }

  /** Mint a fresh installation token (~1h). Public so a Store can use it for its own auth. */
  async installationToken(): Promise<{ token: string; expiresAt?: string }> {
    const pem = typeof this.#privateKeyPem === "string" ? this.#privateKeyPem : await this.#privateKeyPem();
    const jwt = makeAppJwt(this.#appId, pem, Math.floor(this.#now() / 1000));
    const res = await this.#http(
      `${GH_API}/app/installations/${this.#installationId}/access_tokens`,
      { method: "POST", headers: { ...GH_HEADERS, Authorization: `Bearer ${jwt}` } },
    );
    if (res.status >= 400) throw new SafeReasonError(`github-installation-token-http-${res.status}`, `github installation-token failed (HTTP ${res.status})`);
    let parsed: InstallationToken;
    try {
      parsed = JSON.parse(await res.text()) as InstallationToken;
    } catch {
      throw new SafeReasonError("github-installation-token-bad-response", "github installation-token: response was not valid JSON");
    }
    if (!parsed.token) throw new SafeReasonError("github-installation-token-bad-response", "github installation-token: no token in response");
    return parsed.expires_at !== undefined
      ? { token: parsed.token, expiresAt: parsed.expires_at }
      : { token: parsed.token };
  }

  async mint(input: MintInput): Promise<MintedSecret> {
    const { token, expiresAt } = await this.installationToken();
    return {
      descriptor: {
        id: `gh-installation:${this.#installationId}:${input.name}`,
        name: input.name,
        provider: "github",
        secretClass: input.secretClass,
        target: input.target,
        scopes: input.scopes,
      },
      material: new SecretValue(token),
      ...(expiresAt ? { expiresAt } : {}),
    };
  }

  async rotate(descriptor: SecretDescriptor): Promise<MintedSecret> {
    return this.mint({
      name: descriptor.name,
      secretClass: descriptor.secretClass,
      target: descriptor.target,
      scopes: descriptor.scopes,
    });
  }

  /** Installation tokens self-expire (~1h); nothing to revoke. */
  async revoke(_descriptor: SecretDescriptor): Promise<void> {
    /* no-op: ephemeral */
  }

  async verify(_descriptor: SecretDescriptor, secret: MintedSecret): Promise<boolean> {
    const res = await this.#http(`${GH_API}/installation/repositories?per_page=1`, {
      headers: { ...GH_HEADERS, Authorization: `Bearer ${secret.material.expose()}` },
    });
    return res.status < 400;
  }

  describe(): ProviderInfo {
    return { id: this.id, supportsEphemeral: true, notes: "App installation tokens (~1h)." };
  }
}

export interface GithubActionsStoreConfig {
  /** Supplies an installation token for the store's OWN auth (e.g. a GithubProvider bound to the repo). */
  readonly getInstallationToken: () => Promise<string>;
  readonly http?: HttpFn;
  readonly seal?: SealFn;
}

export class GithubActionsStore implements Store {
  readonly id = "github-actions" as const;
  readonly #getToken: () => Promise<string>;
  readonly #http: HttpFn;
  readonly #seal: SealFn;

  constructor(cfg: GithubActionsStoreConfig) {
    this.#getToken = cfg.getInstallationToken;
    this.#http = cfg.http ?? defaultHttp;
    this.#seal = cfg.seal ?? sealForGithubActions;
  }

  async place(target: PlaceTarget, secret: MintedSecret): Promise<void> {
    if (target.repo === undefined) throw new Error("github-actions store requires target.repo");
    // Defense in depth (the allow-list already matched this target): a secret name is a single path
    // segment — never a '/' — and every interpolated segment is percent-encoded so a crafted name/repo
    // can't traverse or reshape the URL path within the fixed api.github.com host.
    const names = target.companionName !== undefined ? [target.name, target.companionName] : [target.name];
    if (names.some((n) => n.includes("/"))) {
      throw new Error("github-actions store: secret name must not contain '/'");
    }
    if ((secret.companion !== undefined) !== (target.companionName !== undefined)) {
      throw new PairPlacementError("pair-shape-mismatch");
    }
    if (target.companionName !== undefined && target.companionName === target.name) {
      throw new PairPlacementError("pair-shape-mismatch");
    }
    const repoPath = target.repo.split("/").map(encodeURIComponent).join("/");
    const token = await this.#getToken();
    const auth = { ...GH_HEADERS, Authorization: `Bearer ${token}` };

    const keyRes = await this.#http(`${GH_API}/repos/${repoPath}/actions/secrets/public-key`, { headers: auth });
    if (keyRes.status >= 400) throw new SafeReasonError(`github-public-key-http-${keyRes.status}`, `github public-key failed (HTTP ${keyRes.status})`);
    const pk = JSON.parse(await keyRes.text()) as { key?: string; key_id?: string };
    if (!pk.key || !pk.key_id) throw new SafeReasonError("github-public-key-bad-response", "github public-key: malformed response");
    const keyId = pk.key_id;

    // Seal EVERY value before writing ANY, so an encryption failure writes nothing. Only ciphertext
    // leaves the process; plaintext exists here only as the argument to the sealed box.
    const writes: { name: string; ciphertext: string }[] = [];
    // A seal failure's own error may echo its input; report only that sealing failed.
    const seal = async (plaintext: string, key: string): Promise<string> => {
      try {
        return await this.#seal(plaintext, key);
      } catch {
        throw new SafeReasonError("github-seal-failed", "github-actions store: sealed-box encryption failed");
      }
    };
    if (secret.companion !== undefined && target.companionName !== undefined) {
      writes.push({ name: target.companionName, ciphertext: await seal(secret.companion.expose(), pk.key) });
    }
    writes.push({ name: target.name, ciphertext: await seal(secret.material.expose(), pk.key) });

    const put = async (name: string, ciphertext: string): Promise<number> =>
      (
        await this.#http(`${GH_API}/repos/${repoPath}/actions/secrets/${encodeURIComponent(name)}`, {
          method: "PUT",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify({ encrypted_value: ciphertext, key_id: keyId }),
        })
      ).status;

    if (writes.length === 1) {
      const status = await put(writes[0]!.name, writes[0]!.ciphertext);
      if (status >= 400) throw new SafeReasonError(`github-put-secret-http-${status}`, `github put-secret failed (HTTP ${status})`);
      return;
    }

    // A pair: both values or neither (story 0026). GitHub has no multi-secret transaction, and an
    // Actions secret cannot be read back, so a previous value can never be restored. Each write gets
    // one retry; if the pair still cannot be completed, BOTH names are deleted, so the destination
    // holds neither value rather than a mismatched pair (new id + stale secret) that fails confusingly.
    // The old credential is still valid at the vendor — the broker never revokes before a full place.
    for (const w of writes) {
      let status = await put(w.name, w.ciphertext);
      if (status >= 400) status = await put(w.name, w.ciphertext);
      if (status >= 400) {
        let rolledBack = true;
        for (const n of names) {
          const del = await this.#http(`${GH_API}/repos/${repoPath}/actions/secrets/${encodeURIComponent(n)}`, {
            method: "DELETE",
            headers: auth,
          });
          if (del.status >= 400 && del.status !== 404) rolledBack = false;
        }
        throw new PairPlacementError(rolledBack ? "rolled-back" : "rollback-failed", status);
      }
    }
  }
}

/**
 * A two-value placement that could not be completed. `outcome` says what the destination holds:
 * `rolled-back` (neither value), `rollback-failed` (unknown — needs attention) or
 * `pair-shape-mismatch` (refused before any write). Never carries a value or a response body.
 */
export class PairPlacementError extends Error {
  constructor(
    readonly outcome: "rolled-back" | "rollback-failed" | "pair-shape-mismatch",
    status?: number,
  ) {
    super(`pair placement failed: ${outcome}${status !== undefined ? ` (HTTP ${status})` : ""}`);
    this.name = "PairPlacementError";
  }
}
