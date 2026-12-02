/**
 * Story 0028 — the keychain store, against an injectable fake `security` runner (no real keychain is
 * touched). The fake parses the stdin command the way `security -i` does, so the tests prove both the
 * behaviour and that no value ever reaches an argument vector.
 */

import { SecretValue, type MintedSecret, type PlaceTarget } from "@secretsminter/core";
import { describe, expect, it } from "vitest";
import { KeychainStore, type KeychainRunner } from "../src/keychain.js";

const SECRET = "bdd31cbc4dec990953e39163fbbb194c93313ca9f0a6e420346af9d326b1d2a5";
const CLIENT_ID = "88bf3b6d86161464f6509f7219099e57.access";

class FakeSecurity {
  items = new Map<string, string>();
  argvs: string[][] = [];
  failWritesTo = new Set<string>();
  corruptReadOf = new Set<string>();
  locked = false;
  runner: KeychainRunner = async (args, stdin) => {
    this.argvs.push([...args]);
    const out = (s = "") => ({ code: 0, stdout: new SecretValue(s) });
    if (this.locked) return { code: 51, stdout: new SecretValue("") };
    if (args[0] === "-i") {
      const m = /^add-generic-password -U -s "([^"]+)" -a "([^"]+)" -w "([^"]+)"\n$/.exec(stdin!.expose());
      if (!m) return { code: 1, stdout: new SecretValue("") };
      const key = `${m[1]}/${m[2]}`;
      if (this.failWritesTo.has(key)) {
        this.failWritesTo.delete(key); // one transient failure, so the restore can be observed
        return { code: 2, stdout: new SecretValue("") };
      }
      this.items.set(key, m[3]!);
      return out();
    }
    const svc = args[args.indexOf("-s") + 1]!;
    const acct = args[args.indexOf("-a") + 1]!;
    const key = `${svc}/${acct}`;
    if (args[0] === "find-generic-password") {
      const v = this.items.get(key);
      if (v === undefined) return { code: 44, stdout: new SecretValue("") };
      return out(this.corruptReadOf.has(key) ? "garbage\n" : `${v}\n`);
    }
    if (args[0] === "delete-generic-password") {
      return this.items.delete(key) ? out() : { code: 44, stdout: new SecretValue("") };
    }
    return { code: 1, stdout: new SecretValue("") };
  };
}

const pairTarget: PlaceTarget = { store: "keychain", service: "pasado-updater-cf-access", name: "client-secret", companionName: "client-id" };
const pair = (secret = SECRET, id = CLIENT_ID): MintedSecret => ({
  descriptor: { id: "d", name: "pasadodocs-updater", provider: "cloudflare-access", secretClass: "api-token", target: pairTarget, scopes: [] },
  material: new SecretValue(secret),
  companion: new SecretValue(id),
});

function assertNoValueIn(sec: FakeSecurity, ...extra: unknown[]): void {
  const argvText = JSON.stringify(sec.argvs);
  for (const v of [SECRET, CLIENT_ID, "a".repeat(64), "b".repeat(32)]) expect(argvText).not.toContain(v);
  const extraText = JSON.stringify(extra) + extra.map(String).join("");
  for (const v of [SECRET, CLIENT_ID]) expect(extraText).not.toContain(v);
}

const store = (sec: FakeSecurity) => new KeychainStore({ runner: sec.runner, platform: "darwin" });

describe("KeychainStore (story 0028)", () => {
  it("writes both items of a pair via stdin — no argument vector ever holds a value", async () => {
    const sec = new FakeSecurity();
    await store(sec).place(pairTarget, pair());
    expect(sec.items.get("pasado-updater-cf-access/client-secret")).toBe(SECRET);
    expect(sec.items.get("pasado-updater-cf-access/client-id")).toBe(CLIENT_ID);
    expect(sec.argvs.filter((a) => a[0] === "-i")).toEqual([["-i"], ["-i"]]);
    assertNoValueIn(sec);
  });

  it("a second place to the same service and account overwrites, never duplicates", async () => {
    const sec = new FakeSecurity();
    await store(sec).place(pairTarget, pair());
    await store(sec).place(pairTarget, pair("a".repeat(64), "b".repeat(32) + ".access"));
    expect(sec.items.size).toBe(2);
    expect(sec.items.get("pasado-updater-cf-access/client-secret")).toBe("a".repeat(64));
    expect(sec.argvs.some((a) => a[0] === "delete-generic-password")).toBe(false); // overwrite, not delete-first
    assertNoValueIn(sec);
  });

  it("a missing entry reads as absent (null), not as an empty string", async () => {
    const sec = new FakeSecurity();
    expect(await store(sec).read("pasado-updater-cf-access", "client-id")).toBeNull();
    await store(sec).place(pairTarget, pair());
    expect((await store(sec).read("pasado-updater-cf-access", "client-id"))?.expose()).toBe(CLIENT_ID);
  });

  it("a failed second write restores the previous pair — both or neither — and the error is value-free", async () => {
    const sec = new FakeSecurity();
    await store(sec).place(pairTarget, pair("OLD-secret-value", "OLD-client-id"));
    sec.failWritesTo.add("pasado-updater-cf-access/client-secret");
    const err = await store(sec).place(pairTarget, pair()).catch((e: unknown) => e as Error);
    expect(err.message).toMatch(/previous values restored/);
    expect(sec.items.get("pasado-updater-cf-access/client-id")).toBe("OLD-client-id");
    expect(sec.items.get("pasado-updater-cf-access/client-secret")).toBe("OLD-secret-value");
    assertNoValueIn(sec, err.message, err.stack);
  });

  it("a failed write with no earlier items removes what it wrote (neither value left behind)", async () => {
    const sec = new FakeSecurity();
    sec.failWritesTo.add("pasado-updater-cf-access/client-secret");
    await expect(store(sec).place(pairTarget, pair())).rejects.toThrow(/restored/);
    expect(sec.items.size).toBe(0);
  });

  it("a read-back mismatch is a failure and rolls back", async () => {
    const sec = new FakeSecurity();
    sec.corruptReadOf.add("pasado-updater-cf-access/client-id");
    await expect(store(sec).place(pairTarget, pair())).rejects.toThrow(/read-back/);
    expect(sec.items.size).toBe(0);
  });

  it("a restore that also fails says so loudly", async () => {
    const sec = new FakeSecurity();
    await store(sec).place(pairTarget, pair("OLD-secret-value", "OLD-client-id"));
    sec.failWritesTo.add("pasado-updater-cf-access/client-secret");
    const original = sec.runner;
    let writes = 0;
    sec.runner = async (args, stdin) => (args[0] === "-i" && ++writes > 2 ? { code: 2, stdout: new SecretValue("") } : original(args, stdin));
    await expect(store(sec).place(pairTarget, pair())).rejects.toThrow(/RESTORE FAILED/);
  });

  it("a locked keychain is a loud, value-free refusal", async () => {
    const sec = new FakeSecurity();
    sec.locked = true;
    const err = await store(sec).place(pairTarget, pair()).catch((e: unknown) => e as Error);
    expect(err.message).toMatch(/unlocked/);
    assertNoValueIn(sec, err.message);
  });

  it("refuses a value the stdin tokeniser cannot carry (quote, space, newline) — and never echoes it", async () => {
    const sec = new FakeSecurity();
    for (const bad of ['abc"def123', "abc def123", "abc\ndelete-generic-password"]) {
      const err = await store(sec)
        .place({ store: "keychain", service: "svc", name: "acct" }, { descriptor: pair().descriptor, material: new SecretValue(bad) })
        .catch((e: unknown) => e as Error);
      expect(err.message).toMatch(/cannot carry safely|restored/);
      expect(err.message).not.toContain(bad);
    }
    expect(sec.argvs.some((a) => a[0] === "-i")).toBe(false);
  });

  it("refuses unsafe service/account names, a missing service, and a pair/target shape mismatch", async () => {
    const sec = new FakeSecurity();
    const s = store(sec);
    await expect(s.place({ store: "keychain", name: "acct" }, pair())).rejects.toThrow(/service is required/);
    await expect(s.place({ ...pairTarget, service: 'x" -w "y' }, pair())).rejects.toThrow(/names must match/);
    await expect(s.place({ store: "keychain", service: "svc", name: "client-secret" }, pair())).rejects.toThrow(/shape/);
    await expect(s.place({ ...pairTarget, companionName: "client-secret" }, pair())).rejects.toThrow(/equals/);
    expect(sec.items.size).toBe(0);
  });

  it("exists only on macOS", () => {
    expect(() => new KeychainStore({ platform: "linux" })).toThrow(/only on macOS/);
  });
});
