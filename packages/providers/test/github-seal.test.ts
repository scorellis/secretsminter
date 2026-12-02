/**
 * The REAL sealed-box encryption the GitHub Actions store uses, with no injected fake.
 *
 * Every other GithubActionsStore test injects `seal`, so the shipped encryption had never run. On the
 * first live mint (2026-12-02) it could not even load: libsodium-wrappers 0.7.16's ES-module entry
 * imports a file that is not in its package (ERR_MODULE_NOT_FOUND), the placement threw, and the
 * broker reported only "error". This test seals a value with the real function and opens it with the
 * matching private key, so a broken encryption dependency fails here instead of in a live mint.
 */
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import { sealForGithubActions } from "../src/github.js";

interface SodiumOpen {
  ready: Promise<void>;
  crypto_box_keypair(): { publicKey: Uint8Array; privateKey: Uint8Array };
  crypto_box_seal_open(c: Uint8Array, pk: Uint8Array, sk: Uint8Array): Uint8Array;
  from_base64(s: string, v: number): Uint8Array;
  to_base64(b: Uint8Array, v: number): string;
  to_string(b: Uint8Array): string;
  base64_variants: { ORIGINAL: number };
}

describe("sealForGithubActions (real libsodium, no fake)", () => {
  it("seals a value that only the repository's private key can open", async () => {
    const sodium = createRequire(import.meta.url)("libsodium-wrappers") as SodiumOpen;
    await sodium.ready;
    const kp = sodium.crypto_box_keypair();
    const publicKeyB64 = sodium.to_base64(kp.publicKey, sodium.base64_variants.ORIGINAL);

    const ciphertext = await sealForGithubActions("not-a-real-secret-value", publicKeyB64);

    expect(ciphertext).not.toContain("not-a-real-secret-value");
    const opened = sodium.crypto_box_seal_open(
      sodium.from_base64(ciphertext, sodium.base64_variants.ORIGINAL),
      kp.publicKey,
      kp.privateKey,
    );
    expect(sodium.to_string(opened)).toBe("not-a-real-secret-value");
  });
});
