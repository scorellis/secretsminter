/**
 * Shared pieces of the approval-click bootstrap (story 0029): the browser opener and its host
 * allow-list, the loopback listener that receives the vendor's redirect, and the vault that holds the
 * resulting credentials in the macOS keychain.
 *
 * The rules this file enforces for both vendors:
 *   - secretsminter opens a URL only if it is `https://` on an allow-listed vendor host
 *     (`dash.cloudflare.com`, `github.com`), or its own loopback origin (the GitHub manifest form must
 *     be POSTed by the browser, so the browser first loads a one-button page from the listener).
 *   - The listener binds to 127.0.0.1 only and refuses a request whose Host header is not its own
 *     origin (a DNS-rebinding or look-alike page cannot drive it).
 *   - Every callback must carry the unguessable `state` this run generated; a mismatch aborts.
 *   - Credentials go into the vault (keychain) and nowhere else. Errors carry an HTTP status at most.
 */

import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { SecretValue } from "@secretsminter/core";
import { BOOTSTRAP_KEYCHAIN_SERVICE, type KeychainStore } from "./keychain.js";

/** Hosts the bootstrap flow may open in a browser, over https only. */
export const BROWSER_HOSTS: ReadonlySet<string> = new Set(["dash.cloudflare.com", "github.com"]);

/** The loopback listener's fixed address. Fixed, because the Cloudflare OAuth client registers its
 *  redirect URI exactly. 8977, not wrangler's 8976, so a concurrent `wrangler login` cannot collide. */
export const LOOPBACK_ORIGIN = "http://127.0.0.1:8977";

/** How long a flow waits for the operator's click before giving up. */
export const DEFAULT_CONNECT_TIMEOUT_MS = 10 * 60_000;

export class ConnectError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "ConnectError";
  }
}

/**
 * Throw unless `url` is one the flow may open: https on an allow-listed vendor host with no
 * credentials or port in it, or a path on the flow's own loopback origin.
 */
export function checkBrowserUrl(url: string, loopbackOrigin: string = LOOPBACK_ORIGIN): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ConnectError("refused to open a malformed URL");
  }
  if (u.origin === loopbackOrigin && u.username === "" && u.password === "") return;
  if (u.protocol !== "https:" || !BROWSER_HOSTS.has(u.hostname) || u.port !== "" || u.username !== "" || u.password !== "") {
    throw new ConnectError(`refused to open ${u.protocol}//${u.host}: not an allow-listed vendor page`);
  }
}

/** Opens a URL in the operator's browser. */
export type BrowserOpener = (url: string) => Promise<void>;

/** macOS `open`. The URL carries a `state` and a PKCE challenge, never a credential. */
export const defaultBrowserOpener: BrowserOpener = (url) =>
  new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/open", [url], { stdio: "ignore" });
    child.on("error", () => reject(new ConnectError("could not start /usr/bin/open")));
    child.on("close", (code) => (code === 0 ? resolve() : reject(new ConnectError(`open exited ${code ?? "?"}`))));
  });

/** Check the URL against the allow-list, then open it. The only way the flows open anything. */
export async function openChecked(open: BrowserOpener, url: string, origin: string): Promise<void> {
  checkBrowserUrl(url, origin);
  await open(url);
}

export interface LoopbackRequest {
  readonly path: string;
  readonly query: URLSearchParams;
  /** The request's Host header, as sent. */
  readonly host: string;
}

export interface LoopbackReply {
  readonly status: number;
  readonly html?: string;
  /** For a 302. The listener checks it against the browser allow-list before sending it. */
  readonly location?: string;
}

export type LoopbackHandler = (req: LoopbackRequest) => Promise<LoopbackReply>;

export interface Loopback {
  readonly origin: string;
  close(): Promise<void>;
}

/** Starts a listener that sends every GET to `handler`. Injectable: tests drive the handler directly. */
export type LoopbackFactory = (handler: LoopbackHandler) => Promise<Loopback>;

/** The real listener: node:http on 127.0.0.1:8977, GET only, nothing logged. */
export const defaultLoopback: LoopbackFactory = (handler) =>
  new Promise((resolve, reject) => {
    const origin = LOOPBACK_ORIGIN;
    const { hostname, port } = new URL(origin);
    const server = createServer((req, res) => {
      if (req.method !== "GET") {
        res.writeHead(405).end();
        return;
      }
      const u = new URL(req.url ?? "/", origin);
      handler({ path: u.pathname, query: u.searchParams, host: req.headers.host ?? "" })
        .then((reply) => {
          if (reply.location !== undefined) {
            checkBrowserUrl(reply.location, origin);
            res.writeHead(302, { Location: reply.location, "Cache-Control": "no-store" }).end();
          } else {
            res
              .writeHead(reply.status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" })
              .end(reply.html ?? "");
          }
        })
        .catch(() => res.writeHead(500).end());
    });
    server.on("error", () => reject(new ConnectError(`could not listen on ${origin} (is another connect running?)`)));
    server.listen(Number(port), hostname, () =>
      resolve({ origin, close: () => new Promise<void>((r) => server.close(() => r())) }),
    );
  });

/** base64url of `n` CSPRNG bytes. */
export function randomToken(n: number, random: (n: number) => Buffer = randomBytes): string {
  return random(n).toString("base64url");
}

/** Constant-time comparison of a received `state` against the expected one. */
export function stateMatches(expected: string, received: string | null): boolean {
  if (received === null) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** True when the request came addressed to the listener's own origin. */
export function hostMatches(origin: string, host: string): boolean {
  return new URL(origin).host === host;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function page(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body style="font-family:-apple-system,system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1rem">${body}</body></html>`;
}

/**
 * A one-shot wait: `resolve`/`reject` settle it once; `promise` rejects on timeout. The flows settle it
 * from inside the loopback handler.
 */
export interface Waiter<T> {
  readonly promise: Promise<T>;
  resolve(v: T): void;
  reject(e: Error): void;
  readonly settled: boolean;
}

export function waiter<T>(timeoutMs: number, what: string): Waiter<T> {
  let res!: (v: T) => void;
  let rej!: (e: Error) => void;
  let settled = false;
  const promise = new Promise<T>((a, b) => {
    res = a;
    rej = b;
  });
  // A flow that fails early never awaits its later waiters; their rejection must not go unhandled.
  promise.catch(() => undefined);
  const timer = setTimeout(() => w.reject(new ConnectError(`no ${what} within ${Math.round(timeoutMs / 60_000)} minutes; nothing was stored`)), timeoutMs);
  timer.unref?.();
  const w: Waiter<T> = {
    promise,
    resolve(v) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      res(v);
    },
    reject(e) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rej(e);
    },
    get settled() {
      return settled;
    },
  };
  return w;
}

/** Where the bootstrap credentials live. One item per account name under one reserved service. */
export interface BootstrapVault {
  get(account: string): Promise<SecretValue | null>;
  put(account: string, value: SecretValue): Promise<void>;
  /** Delete; true when the item is gone afterwards. */
  remove(account: string): Promise<boolean>;
}

/** The keychain-backed vault (story 0028's store, service `secretsminter-bootstrap`). */
export function keychainVault(store: KeychainStore): BootstrapVault {
  return {
    get: (account) => store.read(BOOTSTRAP_KEYCHAIN_SERVICE, account),
    put: (account, value) => store.write(BOOTSTRAP_KEYCHAIN_SERVICE, account, value),
    remove: (account) => store.remove(BOOTSTRAP_KEYCHAIN_SERVICE, account),
  };
}

/** Vault account names. */
export const VAULT = {
  cfAccess: "cloudflare-access-token",
  cfRefresh: "cloudflare-refresh-token",
  ghKey: "github-app-private-key",
} as const;

/** Minimal HTTP seam (same shape the providers use). */
export interface ConnectHttpResponse {
  readonly status: number;
  text(): Promise<string>;
}
export type ConnectHttp = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<ConnectHttpResponse>;

export const defaultConnectHttp: ConnectHttp = async (url, init) => {
  const r = await fetch(url, { ...init, redirect: "manual" });
  return { status: r.status, text: () => r.text() };
};

/** Parse a JSON body, or return null. Never echoes the body. */
export async function jsonOrNull(res: ConnectHttpResponse): Promise<unknown> {
  try {
    return JSON.parse(await res.text()) as unknown;
  } catch {
    return null;
  }
}

/**
 * A vendor's own error text, made safe to print: printable ASCII only, each part at most 300
 * characters, and any value this run holds (a code, a verifier, a token) replaced by `[redacted]`.
 * OAuth error codes and descriptions are the vendor's public wording, never a secret, but a
 * description that echoed a request parameter must not carry it into the terminal.
 */
export function vendorText(parts: readonly unknown[], redact: readonly string[] = []): string {
  return parts
    .filter((s): s is string => typeof s === "string" && s.length > 0)
    .map((s) => {
      let t = s;
      for (const r of redact) if (r.length > 0) t = t.split(r).join("[redacted]");
      return t.replace(/[^\x20-\x7e]/g, "").slice(0, 300);
    })
    .filter((s) => s.length > 0)
    .join(": ");
}

/** ` — <vendor> said: <text>` when there is text, else empty. */
export function saidSuffix(vendor: string, text: string): string {
  return text.length > 0 ? ` — ${vendor} said: ${text}` : "";
}

/**
 * The vendor's explanation from a failed response body: OAuth's `error` / `error_description`
 * (RFC 6749 §5.2) or GitHub's `message`. Only those named fields are read, never the rest of the body.
 */
export async function errorBodyText(res: ConnectHttpResponse, redact: readonly string[] = []): Promise<string> {
  const b = (await jsonOrNull(res)) as Record<string, unknown> | null;
  if (b === null || typeof b !== "object") return "";
  return vendorText([b["error"], b["error_description"], b["message"]], redact);
}

/** Refuse to proceed past an approval that has expired. */
export function assertNotExpired(approvedUntil: string, now: number, vendor: string, command: string): void {
  const until = Date.parse(approvedUntil);
  if (!Number.isFinite(until) || now >= until) {
    throw new ConnectError(`${vendor} approval expired at ${approvedUntil}; run \`${command}\` and approve again`);
  }
}
