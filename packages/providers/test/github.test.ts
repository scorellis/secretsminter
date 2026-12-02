import { generateKeyPairSync, verify as cryptoVerify } from "node:crypto";
import type { MintInput, PlaceTarget, SecretDescriptor } from "@secretsminter/core";
import { describe, expect, it } from "vitest";
import {
  GithubActionsStore,
  GithubProvider,
  makeAppJwt,
  type HttpFn,
  type SealFn,
} from "../src/github.js";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: "pkcs1", format: "pem" }).toString();

const input: MintInput = {
  name: "DEPLOY_TOKEN",
  secretClass: "ephemeral-cred",
  target: { store: "github-actions", repo: "acme/app", name: "DEPLOY_TOKEN" },
  scopes: [],
};

describe("makeAppJwt", () => {
  it("produces a verifiable RS256 JWT with the App claims", () => {
    const jwt = makeAppJwt("appid-123", PRIVATE_PEM, 1_000_000);
    const [h, p, s] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    const payload = JSON.parse(Buffer.from(p!, "base64url").toString());
    expect(payload).toMatchObject({ iss: "appid-123", iat: 999_940, exp: 1_000_540 });
    const ok = cryptoVerify("RSA-SHA256", Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s!, "base64url"));
    expect(ok).toBe(true);
  });
});

describe("GithubProvider (installation tokens)", () => {
  function provider(http: HttpFn): GithubProvider {
    return new GithubProvider({
      appId: "a",
      installationId: "42",
      privateKeyPem: PRIVATE_PEM,
      http,
      now: () => 1_000_000_000,
    });
  }

  it("mints an installation token, authenticating the exchange with an App JWT", async () => {
    let seenAuth = "";
    const http: HttpFn = async (url, init) => {
      seenAuth = init.headers["Authorization"] ?? "";
      expect(url).toContain("/app/installations/42/access_tokens");
      return { status: 201, text: async () => JSON.stringify({ token: "ghs_live_TOKEN", expires_at: "2026-07-31T17:00:00Z" }) };
    };
    const minted = await provider(http).mint(input);
    expect(seenAuth.startsWith("Bearer ")).toBe(true); // an App JWT
    expect(minted.material.expose()).toBe("ghs_live_TOKEN");
    expect(minted.expiresAt).toBe("2026-07-31T17:00:00Z");
    expect(JSON.stringify(minted)).not.toContain("ghs_live_TOKEN"); // value-blind
  });

  it("throws (status only) on a failed exchange, without leaking the body", async () => {
    const http: HttpFn = async () => ({ status: 403, text: async () => "SECRET-IN-BODY" });
    await expect(provider(http).mint(input)).rejects.toThrow(/HTTP 403/);
    await provider(http).mint(input).catch((e: unknown) => {
      expect((e as Error).message).not.toContain("SECRET-IN-BODY");
    });
  });

  it("verify: true on <400, false otherwise", async () => {
    const minted = await provider(async () => ({ status: 201, text: async () => JSON.stringify({ token: "t" }) })).mint(input);
    expect(await provider(async () => ({ status: 200, text: async () => "" })).verify(minted.descriptor, minted)).toBe(true);
    expect(await provider(async () => ({ status: 401, text: async () => "" })).verify(minted.descriptor, minted)).toBe(false);
  });

  it("rotate re-mints; revoke is a no-op; describe supports ephemeral", async () => {
    const p = provider(async () => ({ status: 201, text: async () => JSON.stringify({ token: "t2" }) }));
    const desc: SecretDescriptor = { id: "d", name: "X", provider: "github", secretClass: "ephemeral-cred", target: input.target, scopes: [] };
    expect((await p.rotate(desc)).material.expose()).toBe("t2");
    await expect(p.revoke(desc)).resolves.toBeUndefined();
    expect(p.describe().supportsEphemeral).toBe(true);
  });

  it("throws on a non-JSON or token-less response", async () => {
    await expect(provider(async () => ({ status: 201, text: async () => "not json" })).mint(input)).rejects.toThrow(/not valid JSON/);
    await expect(provider(async () => ({ status: 201, text: async () => "{}" })).mint(input)).rejects.toThrow(/no token/);
  });
});

describe("GithubProvider.fromEnv (bootstrap seam)", () => {
  const full = {
    SECRETSMINTER_GH_APP_ID: "a",
    SECRETSMINTER_GH_INSTALLATION_ID: "42",
    SECRETSMINTER_GH_PRIVATE_KEY: "-----BEGIN-----\\nline\\n-----END-----",
  };
  it("builds when all present", () => {
    expect(() => GithubProvider.fromEnv(full)).not.toThrow();
  });
  it("throws naming what's missing", () => {
    const { SECRETSMINTER_GH_PRIVATE_KEY: _omit, ...partial } = full;
    expect(() => GithubProvider.fromEnv(partial)).toThrow(/privateKeyPem/);
  });
});

describe("GithubActionsStore (sealed-box placement)", () => {
  const target: PlaceTarget = { store: "github-actions", repo: "acme/app", name: "R2_TOKEN" };
  const secret = {
    descriptor: {} as SecretDescriptor,
    material: { expose: () => "PLAINTEXT-SECRET" } as { expose: () => string },
  };

  function store(over?: { http?: HttpFn; seal?: SealFn }): GithubActionsStore {
    return new GithubActionsStore({
      getInstallationToken: async () => "ghs_store_auth",
      http:
        over?.http ??
        (async (url, init) => {
          if (url.endsWith("/public-key")) return { status: 200, text: async () => JSON.stringify({ key: "PUBKEYB64", key_id: "kid-1" }) };
          if (init.method === "PUT") return { status: 201, text: async () => "" };
          return { status: 404, text: async () => "" };
        }),
      seal: over?.seal ?? (async () => "SEALED-CIPHERTEXT"),
    });
  }

  it("GETs the public key, seals the plaintext, and PUTs only ciphertext (never the value)", async () => {
    let putBody = "";
    let sealedPlaintext = "";
    await store({
      http: async (url, init) => {
        if (url.endsWith("/public-key")) return { status: 200, text: async () => JSON.stringify({ key: "PUBKEYB64", key_id: "kid-1" }) };
        putBody = init.body ?? "";
        return { status: 201, text: async () => "" };
      },
      seal: async (plaintext) => {
        sealedPlaintext = plaintext;
        return "SEALED-CIPHERTEXT";
      },
    }).place(target, secret as never);
    expect(sealedPlaintext).toBe("PLAINTEXT-SECRET"); // the real secret only reaches the sealer
    const body = JSON.parse(putBody);
    expect(body).toEqual({ encrypted_value: "SEALED-CIPHERTEXT", key_id: "kid-1" });
    expect(putBody).not.toContain("PLAINTEXT-SECRET"); // only ciphertext on the wire
  });

  it("throws on a public-key or PUT failure (status only)", async () => {
    await expect(
      store({ http: async () => ({ status: 404, text: async () => "nope" }) }).place(target, secret as never),
    ).rejects.toThrow(/public-key failed \(HTTP 404\)/);
    await expect(
      store({
        http: async (url, init) => {
          if (url.endsWith("/public-key")) return { status: 200, text: async () => JSON.stringify({ key: "k", key_id: "i" }) };
          return { status: 403, text: async () => (init.method === "PUT" ? "LEAK" : "") };
        },
      }).place(target, secret as never),
    ).rejects.toThrow(/put-secret failed \(HTTP 403\)/);
  });

  it("requires target.repo", async () => {
    await expect(store().place({ store: "github-actions", name: "X" }, secret as never)).rejects.toThrow(/requires target.repo/);
  });
});

describe("GithubActionsStore — two-value placement (story 0026)", () => {
  const SECRET = "CLIENT-SECRET-PLAINTEXT-0026";
  const CLIENT_ID = "CLIENT-ID-PLAINTEXT-0026.access";
  const pairTarget: PlaceTarget = {
    store: "github-actions",
    repo: "scorellis/PasadoDocs",
    name: "PASADO_UPDATER_CF_ACCESS_CLIENT_SECRET",
    companionName: "PASADO_UPDATER_CF_ACCESS_CLIENT_ID",
  };
  const pair = {
    descriptor: {} as SecretDescriptor,
    material: { expose: () => SECRET },
    companion: { expose: () => CLIENT_ID },
  };

  /** A fake GitHub that records every request and holds the secrets it was given (as ciphertext). */
  function fakeGithub(failPut: (name: string, attempt: number) => boolean = () => false, failDelete = false) {
    const held = new Map<string, string>();
    const wire: string[] = [];
    const attempts = new Map<string, number>();
    const http: HttpFn = async (url, init) => {
      wire.push(`${init.method ?? "GET"} ${url} ${init.body ?? ""}`);
      if (url.endsWith("/public-key")) return { status: 200, text: async () => JSON.stringify({ key: "PUBKEYB64", key_id: "kid-1" }) };
      const name = decodeURIComponent(url.split("/").pop()!);
      if (init.method === "PUT") {
        const n = (attempts.get(name) ?? 0) + 1;
        attempts.set(name, n);
        if (failPut(name, n)) return { status: 502, text: async () => `upstream echoed ${SECRET}` };
        held.set(name, JSON.parse(init.body!).encrypted_value);
        return { status: 201, text: async () => "" };
      }
      if (init.method === "DELETE") {
        if (failDelete) return { status: 500, text: async () => "" };
        return held.delete(name) ? { status: 204, text: async () => "" } : { status: 404, text: async () => "" };
      }
      return { status: 404, text: async () => "" };
    };
    const s = new GithubActionsStore({
      getInstallationToken: async () => "ghs_store_auth",
      http,
      seal: async (plaintext) => `SEALED(${plaintext.length})`,
    });
    return { s, held, wire };
  }

  function assertWireValueFree(wire: string[], err?: Error): void {
    const text = wire.join("\n") + (err ? err.message + String(err.stack) : "");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(CLIENT_ID);
  }

  it("seals and writes BOTH values, client id first; only ciphertext crosses the wire", async () => {
    const { s, held, wire } = fakeGithub();
    await s.place(pairTarget, pair as never);
    expect([...held.keys()]).toEqual(["PASADO_UPDATER_CF_ACCESS_CLIENT_ID", "PASADO_UPDATER_CF_ACCESS_CLIENT_SECRET"]);
    expect(wire.filter((w) => w.startsWith("GET"))).toHaveLength(1); // one public-key fetch for the pair
    assertWireValueFree(wire);
  });

  it("retries a transient failure once and still lands the pair", async () => {
    const { s, held } = fakeGithub((name, n) => name.endsWith("CLIENT_SECRET") && n === 1);
    await s.place(pairTarget, pair as never);
    expect(held.size).toBe(2);
  });

  it("if the second write keeps failing, deletes BOTH names — neither value is left behind", async () => {
    const { s, held, wire } = fakeGithub((name) => name.endsWith("CLIENT_SECRET"));
    held.set("PASADO_UPDATER_CF_ACCESS_CLIENT_SECRET", "OLD-CIPHERTEXT"); // the previous rotation's value
    const err = await s.place(pairTarget, pair as never).catch((e: unknown) => e as Error);
    expect(err.name).toBe("PairPlacementError");
    expect(err.message).toMatch(/rolled-back \(HTTP 502\)/);
    expect(held.size).toBe(0);
    assertWireValueFree(wire, err);
  });

  it("if the first write fails, nothing is left either; a failed rollback is reported as such", async () => {
    const first = fakeGithub((name) => name.endsWith("CLIENT_ID"));
    await expect(first.s.place(pairTarget, pair as never)).rejects.toThrow(/rolled-back/);
    expect(first.held.size).toBe(0);
    const stuck = fakeGithub((name) => name.endsWith("CLIENT_SECRET"), true);
    await expect(stuck.s.place(pairTarget, pair as never)).rejects.toThrow(/rollback-failed/);
  });

  it("refuses a half pair before any write (companion without name, name without companion, same name)", async () => {
    const { s, wire } = fakeGithub();
    const { companionName: _c, ...single } = pairTarget;
    await expect(s.place(single, pair as never)).rejects.toThrow(/pair-shape-mismatch/);
    await expect(s.place(pairTarget, { ...pair, companion: undefined } as never)).rejects.toThrow(/pair-shape-mismatch/);
    await expect(s.place({ ...pairTarget, companionName: pairTarget.name }, pair as never)).rejects.toThrow(/pair-shape-mismatch/);
    await expect(s.place({ ...pairTarget, companionName: "a/b" }, pair as never)).rejects.toThrow(/must not contain/);
    expect(wire).toHaveLength(0);
  });
});
