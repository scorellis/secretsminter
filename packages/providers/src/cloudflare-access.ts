/**
 * Cloudflare Zero Trust Access service-token provider (story 0026).
 *
 * An Access service token is a machine credential made of TWO values — a client id and a client
 * secret — that a non-browser client sends as the `CF-Access-Client-Id` / `CF-Access-Client-Secret`
 * request headers to pass an Access login gate. This provider mints, rotates, revokes and verifies
 * them, value-blind: both values live only in `SecretValue`s (`material` = client secret,
 * `companion` = client id) and every error carries an HTTP status at most, never a body.
 *
 * Confirmed API (Cloudflare OpenAPI spec + developers.cloudflare.com, checked 2026-12-02):
 *   - Create: `POST /accounts/{account_id}/access/service_tokens`, body `{ name, duration }` →
 *     HTTP 201, `result: { id, client_id, client_secret, name, duration, ... }`. The docs: "This is the
 *     only time you can get the Client Secret." So mint must hand the secret to a store before it
 *     returns; nothing can fetch it again.
 *   - Delete: `DELETE /accounts/{account_id}/access/service_tokens/{service_token_id}`.
 *   - Get:    `GET .../{service_token_id}` exposes `expires_at` (never the secret).
 *   - Permission for create/update/delete/refresh: "Access: Service Tokens Write" (the dashboard
 *     shows it as Access: Service Tokens → Edit).
 *   - Cloudflare's own `POST .../{id}/rotate` is deliberately NOT used: it "generates a new Client
 *     Secret ... and revokes the old one", immediately by default — revoke-before-place, the exact
 *     ordering ADR 0010 forbids. Rotation here creates a NEW token; the broker places and verifies
 *     it, and only then calls `revoke` on the old token's id.
 *
 * `duration` defaults to 8760h (one year), matching Cloudflare's default.
 */

import {
  SafeReasonError,
  SecretValue,
  type MintInput,
  type MintedSecret,
  type Provider,
  type ProviderInfo,
  type SecretDescriptor,
} from "@secretsminter/core";

const CF_API = "https://api.cloudflare.com/client/v4";

export interface HttpResponse {
  readonly status: number;
  text(): Promise<string>;
}

export type HttpFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; redirect?: "manual" },
) => Promise<HttpResponse>;

export interface CloudflareAccessConfig {
  readonly accountId: string;
  /** Bootstrap credential, scoped to "Access: Service Tokens Write" on this account only: either an
   *  API token VALUE (the `.env` route), or a function that yields a current OAuth access token from
   *  the keychain (story 0029's `connect cloudflare` route; it refreshes and enforces expiry). */
  readonly apiToken: string | (() => Promise<string>);
  /** An https URL behind the Access gate that returns 2xx to a valid service token. */
  readonly verifyUrl: string;
  /** Token lifetime in Cloudflare's format (`8760h`, `720h`, ...). Default 8760h. */
  readonly duration?: string;
  readonly http?: HttpFn;
  /** Access takes a moment to accept a new token; verify retries this many times. Default 6. */
  readonly verifyAttempts?: number;
  readonly verifyDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

const defaultHttp: HttpFn = async (url, init) => {
  const r = await fetch(url, init);
  return { status: r.status, text: () => r.text() };
};

const defaultSleep = (ms: number): Promise<void> => new Promise((res) => setTimeout(res, ms));

/** Cloudflare ids are uuids (dashes optional); anything else is refused before it reaches a URL path. */
const TOKEN_ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
const DURATION = /^(\d+)h$/;

interface CreateResponse {
  success?: boolean;
  result?: { id?: string; client_id?: string; client_secret?: string };
}

export class CloudflareAccessProvider implements Provider {
  readonly id = "cloudflare-access" as const;
  readonly #accountId: string;
  readonly #apiToken: string | (() => Promise<string>);
  readonly #verifyUrl: string;
  readonly #duration: string;
  readonly #http: HttpFn;
  readonly #verifyAttempts: number;
  readonly #verifyDelayMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #now: () => number;

  constructor(cfg: CloudflareAccessConfig) {
    if (!cfg.verifyUrl.startsWith("https://")) {
      throw new Error("CloudflareAccessProvider: verifyUrl must be an https URL");
    }
    const duration = cfg.duration ?? "8760h";
    if (duration !== "forever" && !/^\d+(ns|us|µs|ms|s|m|h)$/.test(duration)) {
      throw new Error("CloudflareAccessProvider: duration must look like '8760h'");
    }
    this.#accountId = encodeURIComponent(cfg.accountId);
    this.#apiToken = cfg.apiToken;
    this.#verifyUrl = cfg.verifyUrl;
    this.#duration = duration;
    this.#http = cfg.http ?? defaultHttp;
    this.#verifyAttempts = Math.max(1, cfg.verifyAttempts ?? 6);
    this.#verifyDelayMs = cfg.verifyDelayMs ?? 5000;
    this.#sleep = cfg.sleep ?? defaultSleep;
    this.#now = cfg.now ?? (() => Date.now());
  }

  /** Bootstrap seam: SECRETSMINTER_CF_ACCOUNT_ID, SECRETSMINTER_CF_ACCESS_API_TOKEN,
   *  SECRETSMINTER_CF_ACCESS_VERIFY_URL, optional SECRETSMINTER_CF_ACCESS_DURATION. */
  static fromEnv(env: Record<string, string | undefined> = process.env): CloudflareAccessProvider {
    const accountId = env["SECRETSMINTER_CF_ACCOUNT_ID"];
    const apiToken = env["SECRETSMINTER_CF_ACCESS_API_TOKEN"];
    const verifyUrl = env["SECRETSMINTER_CF_ACCESS_VERIFY_URL"];
    const missing = Object.entries({ accountId, apiToken, verifyUrl })
      .filter(([, v]) => !v)
      .map(([k]) => k);
    if (missing.length > 0) {
      throw new Error(`CloudflareAccessProvider.fromEnv: missing SECRETSMINTER_CF_* for ${missing.join(", ")}`);
    }
    const duration = env["SECRETSMINTER_CF_ACCESS_DURATION"];
    return new CloudflareAccessProvider({
      accountId: accountId!,
      apiToken: apiToken!,
      verifyUrl: verifyUrl!,
      ...(duration ? { duration } : {}),
    });
  }

  async #auth(): Promise<Record<string, string>> {
    const token = typeof this.#apiToken === "string" ? this.#apiToken : await this.#apiToken();
    return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
  }

  async mint(input: MintInput): Promise<MintedSecret> {
    // A service token carries no scopes: its reach is whatever the Access policy admits. Refuse a
    // request that asks for scopes rather than silently ignoring them (story 0015).
    if (input.scopes.length > 0) {
      throw new Error("cloudflare-access: service tokens take no scopes; the Access policy sets their reach");
    }
    // The token's Cloudflare name is the request name verbatim (e.g. "pasadodocs-updater"). Names need
    // not be unique, so during a rotation the old and new token briefly share it; the id tells them apart.
    const res = await this.#http(`${CF_API}/accounts/${this.#accountId}/access/service_tokens`, {
      method: "POST",
      headers: await this.#auth(),
      body: JSON.stringify({ name: input.name, duration: this.#duration }),
    });
    // Never surface the body — on success it holds the client secret.
    if (res.status >= 400) throw new SafeReasonError(`cloudflare-access-create-http-${res.status}`, `cloudflare-access create failed (HTTP ${res.status})`);
    let parsed: CreateResponse;
    try {
      parsed = JSON.parse(await res.text()) as CreateResponse;
    } catch {
      throw new SafeReasonError("cloudflare-access-create-bad-response", "cloudflare-access create: response was not valid JSON");
    }
    const r = parsed.result;
    if (parsed.success !== true || !r?.id || !r.client_id || !r.client_secret || !TOKEN_ID.test(r.id)) {
      throw new SafeReasonError("cloudflare-access-create-bad-response", "cloudflare-access create: no service token in response");
    }
    const hours = DURATION.exec(this.#duration)?.[1];
    return {
      descriptor: {
        id: `cf-access:${r.id}`,
        name: input.name,
        provider: "cloudflare-access",
        secretClass: input.secretClass,
        target: input.target,
        scopes: input.scopes,
        vendorRef: r.id,
      },
      material: new SecretValue(r.client_secret),
      companion: new SecretValue(r.client_id),
      ...(hours !== undefined
        ? { expiresAt: new Date(this.#now() + Number(hours) * 3_600_000).toISOString() }
        : {}),
    };
  }

  /** Rotation creates a NEW token. The old one stays valid until the broker revokes it, which it does
   *  only after the new pair is placed and verified (never Cloudflare's revoke-first rotate endpoint). */
  async rotate(descriptor: SecretDescriptor): Promise<MintedSecret> {
    return this.mint({
      name: descriptor.name,
      secretClass: descriptor.secretClass,
      target: descriptor.target,
      scopes: descriptor.scopes,
    });
  }

  /** Delete the exact token `descriptor.vendorRef` names. Already gone (404) counts as revoked. */
  async revoke(descriptor: SecretDescriptor): Promise<void> {
    const ref = descriptor.vendorRef;
    if (ref === undefined || !TOKEN_ID.test(ref)) {
      throw new Error("cloudflare-access revoke: descriptor has no valid service-token id");
    }
    const res = await this.#http(
      `${CF_API}/accounts/${this.#accountId}/access/service_tokens/${ref}`,
      { method: "DELETE", headers: await this.#auth() },
    );
    if (res.status >= 400 && res.status !== 404) {
      throw new SafeReasonError(`cloudflare-access-delete-http-${res.status}`, `cloudflare-access delete failed (HTTP ${res.status})`);
    }
  }

  /**
   * Functional probe: request the gated URL WITH the new pair and require a 2xx. A redirect (Access
   * sending us to a login page) or a 401/403 is a fail. Retries cover the seconds Access takes to
   * accept a just-created token. Reports only pass/fail; a network error is a fail, not a throw.
   */
  async verify(_descriptor: SecretDescriptor, secret: MintedSecret): Promise<boolean> {
    if (secret.companion === undefined) return false;
    for (let attempt = 0; attempt < this.#verifyAttempts; attempt++) {
      if (attempt > 0) await this.#sleep(this.#verifyDelayMs);
      try {
        const res = await this.#http(this.#verifyUrl, {
          method: "GET",
          redirect: "manual",
          headers: {
            "CF-Access-Client-Id": secret.companion.expose(),
            "CF-Access-Client-Secret": secret.material.expose(),
          },
        });
        if (res.status >= 200 && res.status < 300) return true;
      } catch {
        /* network error: try again, then report fail */
      }
    }
    return false;
  }

  describe(): ProviderInfo {
    return {
      id: this.id,
      supportsEphemeral: false,
      notes: "Cloudflare Access service tokens (client id + client secret); rotate = new token, place, verify, revoke old.",
    };
  }
}
