/**
 * Provider and store failures carry a safe reason code (HTTP status at most), so a failed live mint
 * says which call failed instead of a bare "error". See core/test/failure-reason.test.ts.
 */
import type { MintedSecret, PlaceTarget, SecretDescriptor } from "@secretsminter/core";
import { SecretValue } from "@secretsminter/core";
import { describe, expect, it } from "vitest";
import { CloudflareAccessProvider } from "../src/cloudflare-access.js";
import { GithubActionsStore, GithubProvider, type HttpFn } from "../src/github.js";

const VALUE = "PLAINTEXT-reason-do-not-leak";
const reasonOf = async (p: Promise<unknown>): Promise<string | undefined> => {
  try {
    await p;
  } catch (e) {
    expect(String((e as Error).message)).not.toContain(VALUE);
    return (e as { reasonCode?: string }).reasonCode;
  }
  return "did-not-throw";
};
const status = (s: number): HttpFn => async () => ({ status: s, text: async () => "" });

describe("provider failure reason codes", () => {
  it("cloudflare-access: create and delete name the call and the HTTP status", async () => {
    const p = new CloudflareAccessProvider({ accountId: "a", apiToken: "t", verifyUrl: "https://x.test/", http: status(403) });
    const target: PlaceTarget = { store: "github-actions", repo: "o/r", name: "S" };
    expect(await reasonOf(p.mint({ name: "n", secretClass: "api-token", target, scopes: [] }))).toBe("cloudflare-access-create-http-403");
    const d = { vendorRef: "f174e90a-fafe-4643-bbbc-4a0ed4fc8415" } as SecretDescriptor;
    expect(await reasonOf(p.revoke(d))).toBe("cloudflare-access-delete-http-403");
  });

  it("github: installation token names its HTTP status", async () => {
    const { generateKeyPairSync } = await import("node:crypto");
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const p = new GithubProvider({ appId: "1", installationId: "2", privateKeyPem: pem, http: status(401) });
    expect(await reasonOf(p.installationToken())).toBe("github-installation-token-http-401");
  });

  const secret: MintedSecret = { descriptor: {} as SecretDescriptor, material: new SecretValue(VALUE) };
  const target: PlaceTarget = { store: "github-actions", repo: "o/r", name: "S" };
  const store = (http: HttpFn, seal?: () => Promise<string>) =>
    new GithubActionsStore({ getInstallationToken: async () => "ghs", http, seal: seal ?? (async () => "CIPHER") });

  it("github store: public key, put and seal each name their cause", async () => {
    expect(await reasonOf(store(status(404)).place(target, secret))).toBe("github-public-key-http-404");
    const putFails: HttpFn = async (url) =>
      url.endsWith("/public-key") ? { status: 200, text: async () => JSON.stringify({ key: "K", key_id: "k" }) } : { status: 403, text: async () => "" };
    expect(await reasonOf(store(putFails).place(target, secret))).toBe("github-put-secret-http-403");
    const sealThrows = async () => {
      throw Object.assign(new Error(`cannot load ${VALUE}`), { code: "ERR_MODULE_NOT_FOUND" });
    };
    const okKey: HttpFn = async (url) =>
      url.endsWith("/public-key") ? { status: 200, text: async () => JSON.stringify({ key: "K", key_id: "k" }) } : { status: 201, text: async () => "" };
    expect(await reasonOf(store(okKey, sealThrows).place(target, secret))).toBe("github-seal-failed");
  });
});
