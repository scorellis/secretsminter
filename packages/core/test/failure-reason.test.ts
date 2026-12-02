/**
 * A failed mint/rotate/revoke reports its real cause as a safe, value-free code — never bare "error".
 *
 * The first live mint (2026-12-02) returned `reason: "error"` and nothing else: the GitHub store's
 * encryption library failed to load, and nobody could tell that from the result, the audit line or
 * the alert. A code is either declared by the code that threw it (`SafeReasonError`, checked against
 * a strict pattern) or taken from a Node runtime error code. Free text never reaches the reason.
 */
import { describe, expect, it } from "vitest";
import type { Alert } from "../src/alert.js";
import { Broker, SafeReasonError, type MintAndPlaceRequest } from "../src/broker.js";
import type { MintInput, MintedSecret, Provider, ProviderInfo, Store } from "../src/provider.js";
import { SecretValue } from "../src/secret-value.js";
import type { PlaceTarget, ProviderId, SecretDescriptor, StoreId } from "../src/types.js";

const SECRET = "CLIENT-SECRET-reason-do-not-leak";

const target: PlaceTarget = { store: "github-actions", repo: "o/r", name: "S", companionName: "I" };
const req: MintAndPlaceRequest = { provider: "cloudflare-access", name: "n", secretClass: "api-token", target };

class P implements Provider {
  readonly id: ProviderId = "cloudflare-access";
  verifyOk = true;
  async mint(input: MintInput): Promise<MintedSecret> {
    return {
      descriptor: { id: "cf-access:t1", name: input.name, provider: this.id, secretClass: input.secretClass, target: input.target, scopes: [], vendorRef: "t1" },
      material: new SecretValue(SECRET),
      companion: new SecretValue(`${SECRET}-id`),
    };
  }
  async rotate(d: SecretDescriptor): Promise<MintedSecret> {
    return this.mint(d);
  }
  async revoke(): Promise<void> {}
  async verify(): Promise<boolean> {
    return this.verifyOk;
  }
  describe(): ProviderInfo {
    return { id: this.id, supportsEphemeral: false };
  }
}

function run(placeError: unknown, verifyOk = true) {
  const provider = new P();
  provider.verifyOk = verifyOk;
  const store: Store = {
    id: "github-actions" as StoreId,
    async place() {
      if (placeError !== undefined) throw placeError;
    },
  };
  const alerts: Alert[] = [];
  const broker = new Broker({
    manifest: { version: 1, allow: [{ store: "github-actions", repo: "o/r", namePattern: "S" }, { store: "github-actions", repo: "o/r", namePattern: "I" }] },
    providers: new Map<ProviderId, Provider>([["cloudflare-access", provider]]),
    stores: new Map<StoreId, Store>([["github-actions", store]]),
    approvals: { check: () => true },
    alerts: { emit: (a) => alerts.push(a) },
    now: () => 1_700_000_000_000,
  });
  return broker.mintAndPlace(req).then((res) => {
    expect(JSON.stringify([res, alerts])).not.toContain(SECRET);
    return { res, alerts };
  });
}

describe("failure reasons are specific and value-blind", () => {
  it("a declared reason code reaches the result and the alert", async () => {
    const { res, alerts } = await run(new SafeReasonError("github-put-secret-http-403", `PUT failed ${SECRET}`));
    expect(res.reason).toBe("github-put-secret-http-403");
    expect(alerts.at(-1)?.reason).toBe("github-put-secret-http-403");
  });

  it("a Node runtime error code is reported, not its message (the 2026-12-02 failure)", async () => {
    const err = Object.assign(new Error(`Cannot find module libsodium.mjs ${SECRET}`), { code: "ERR_MODULE_NOT_FOUND" });
    const { res } = await run(err);
    expect(res.reason).toBe("runtime-err-module-not-found");
  });

  it("a verify probe that never passes says so", async () => {
    const { res } = await run(undefined, false);
    expect(res.reason).toBe("verify-failed");
  });

  it("a reason code that does not match the strict pattern falls back to 'error'", async () => {
    const forged = Object.assign(new Error("x"), { name: "SafeReasonError", reasonCode: SECRET });
    expect((await run(forged)).res.reason).toBe("error");
    const forgedRuntime = Object.assign(new Error("x"), { code: SECRET });
    expect((await run(forgedRuntime)).res.reason).toBe("error");
  });

  it("refuses to construct a SafeReasonError with a code outside the pattern", () => {
    expect(() => new SafeReasonError("Has Spaces", "m")).toThrow();
  });
});
