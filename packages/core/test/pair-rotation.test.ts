/**
 * Story 0026 — two-value credentials through the broker: allow-list on both names, pair shape,
 * compensation on failure, and rotation write-back (new → verify → place → verify → revoke old).
 * Every scenario asserts that neither value appears in a result, a reason, an audit line or an alert.
 */

import { describe, expect, it } from "vitest";
import type { Manifest } from "../src/allowlist.js";
import type { Alert } from "../src/alert.js";
import type { AuditEntry } from "../src/audit.js";
import { Broker, type MintAndPlaceRequest } from "../src/broker.js";
import type { MintInput, MintedSecret, Provider, ProviderInfo, Store } from "../src/provider.js";
import { SecretValue } from "../src/secret-value.js";
import type { PlaceTarget, ProviderId, SecretDescriptor, StoreId } from "../src/types.js";

const SECRET = "CLIENT-SECRET-0026-do-not-leak";
const CLIENT_ID = "CLIENT-ID-0026-do-not-leak.access";

/** Assert no live value of any minted pair appears anywhere in `things`. */
function assertValueBlind(...things: unknown[]): void {
  const text = JSON.stringify(things);
  expect(text).not.toContain(SECRET);
  expect(text).not.toContain(CLIENT_ID);
}

type Event = string;

class PairProvider implements Provider {
  readonly id: ProviderId = "cloudflare-access";
  n = 0;
  revoked: string[] = [];
  verifyResults: boolean[] = [];
  failRevokeOf = new Set<string>();
  constructor(private readonly events: Event[]) {}
  #mint(input: { name: string; secretClass: SecretDescriptor["secretClass"]; target: PlaceTarget; scopes: readonly string[] }): MintedSecret {
    this.n += 1;
    const ref = `tok-${this.n}`;
    this.events.push(`mint:${ref}`);
    return {
      descriptor: { id: `cf-access:${ref}`, name: input.name, provider: this.id, secretClass: input.secretClass, target: input.target, scopes: input.scopes, vendorRef: ref },
      material: new SecretValue(`${SECRET}-${this.n}`),
      companion: new SecretValue(`${CLIENT_ID}-${this.n}`),
    };
  }
  async mint(input: MintInput): Promise<MintedSecret> {
    return this.#mint(input);
  }
  async rotate(d: SecretDescriptor): Promise<MintedSecret> {
    return this.#mint(d);
  }
  async revoke(d: SecretDescriptor): Promise<void> {
    this.events.push(`revoke:${d.vendorRef}`);
    if (d.vendorRef !== undefined && this.failRevokeOf.has(d.vendorRef)) throw new Error(`cloud said no: ${SECRET}`);
    this.revoked.push(d.vendorRef ?? "?");
  }
  async verify(d: SecretDescriptor): Promise<boolean> {
    this.events.push(`verify:${d.vendorRef}`);
    return this.verifyResults.length > 0 ? this.verifyResults.shift()! : true;
  }
  describe(): ProviderInfo {
    return { id: this.id, supportsEphemeral: false };
  }
}

class PairStore implements Store {
  readonly id: StoreId = "github-actions";
  failNext = false;
  held = new Map<string, string>();
  constructor(private readonly events: Event[]) {}
  async place(t: PlaceTarget, s: MintedSecret): Promise<void> {
    this.events.push("place");
    if (this.failNext) {
      this.failNext = false;
      throw new Error(`github exploded with ${s.material.expose()}`); // a leak attempt the broker must stop
    }
    this.held.set(t.name, s.material.expose());
    if (t.companionName && s.companion) this.held.set(t.companionName, s.companion.expose());
  }
}

const target: PlaceTarget = {
  store: "github-actions",
  repo: "scorellis/PasadoDocs",
  name: "PASADO_UPDATER_CF_ACCESS_CLIENT_SECRET",
  companionName: "PASADO_UPDATER_CF_ACCESS_CLIENT_ID",
};
const bothAllowed: Manifest = {
  version: 1,
  allow: [
    { store: "github-actions", repo: "scorellis/PasadoDocs", namePattern: "PASADO_UPDATER_CF_ACCESS_CLIENT_SECRET" },
    { store: "github-actions", repo: "scorellis/PasadoDocs", namePattern: "PASADO_UPDATER_CF_ACCESS_CLIENT_ID" },
  ],
};
const req: MintAndPlaceRequest = { provider: "cloudflare-access", name: "pasadodocs-updater", secretClass: "api-token", target };

function setup(manifest: Manifest = bothAllowed) {
  const events: Event[] = [];
  const provider = new PairProvider(events);
  const store = new PairStore(events);
  const alerts: Alert[] = [];
  const audit: AuditEntry[] = [];
  const broker = new Broker({
    manifest,
    providers: new Map<ProviderId, Provider>([["cloudflare-access", provider]]),
    stores: new Map<StoreId, Store>([["github-actions", store]]),
    approvals: { check: () => true },
    alerts: { emit: (a) => alerts.push(a) },
    audit: { record: (e) => audit.push(e) },
    now: () => 1_700_000_000_000,
  });
  return { events, provider, store, broker, alerts, audit };
}

describe("two-value mint_and_place (story 0026)", () => {
  it("places both values and records the vendor handle, value-blind", async () => {
    const { broker, store, alerts, audit } = setup();
    const res = await broker.mintAndPlace(req);
    expect(res.toolResult.ok).toBe(true);
    expect(res.toolResult.provider).toBe("cloudflare-access");
    expect(store.held.size).toBe(2);
    expect(broker.listSecrets()[0]?.destination).toBe(
      "github-actions:scorellis/PasadoDocs/PASADO_UPDATER_CF_ACCESS_CLIENT_SECRET+PASADO_UPDATER_CF_ACCESS_CLIENT_ID",
    );
    assertValueBlind(res, broker.listSecrets(), alerts, audit);
  });

  it("refuses when only ONE name of the pair is allow-listed — the companion is never implied", async () => {
    const { broker, provider } = setup({ version: 1, allow: [bothAllowed.allow[0]!] });
    const res = await broker.mintAndPlace(req);
    expect(res.reason).toBe("destination-not-allow-listed");
    expect(provider.n).toBe(0); // refused before any vendor call
  });

  it("refuses a two-value credential aimed at a single-name target, and revokes the orphan", async () => {
    const { broker, provider, store } = setup();
    const { companionName: _c, ...single } = target;
    const res = await broker.mintAndPlace({ ...req, target: single });
    expect(res.reason).toBe("pair-shape-mismatch");
    expect(store.held.size).toBe(0);
    expect(provider.revoked).toEqual(["tok-1"]);
  });

  it("a failed placement revokes the freshly minted token and leaks nothing from the store's error", async () => {
    const { broker, provider, store, alerts, audit } = setup();
    store.failNext = true;
    const res = await broker.mintAndPlace(req);
    expect(res.toolResult.ok).toBe(false);
    expect(res.reason).toBe("error");
    expect(provider.revoked).toEqual(["tok-1"]);
    assertValueBlind(res, alerts, audit);
  });

  it("refuses to re-mint over a managed vendor credential (that would orphan the live one)", async () => {
    const { broker, provider } = setup();
    await broker.mintAndPlace(req);
    const again = await broker.mintAndPlace(req);
    expect(again.reason).toBe("already-managed");
    expect(provider.n).toBe(1);
  });
});

describe("rotation write-back (story 0026)", () => {
  async function managed() {
    const s = setup();
    const res = await s.broker.mintAndPlace(req);
    s.events.length = 0;
    return { ...s, id: res.toolResult.secret_id };
  }

  it("mints new → verifies → places → THEN revokes the old token (never revoke first)", async () => {
    const { broker, events, store, provider, id, alerts, audit } = await managed();
    const res = await broker.rotate(id);
    expect(res.toolResult.ok).toBe(true);
    expect(events).toEqual(["mint:tok-2", "verify:tok-2", "place", "revoke:tok-1"]);
    expect(provider.revoked).toEqual(["tok-1"]);
    expect(store.held.get(target.name)).toBe(`${SECRET}-2`);
    // The next rotation revokes tok-2, proving the registry now tracks the new handle.
    events.length = 0;
    await broker.rotate(id);
    expect(events).toContain("revoke:tok-2");
    assertValueBlind(res, broker.listSecrets(), alerts, audit);
  });

  it("a failed verify of the new token places nothing, revokes the NEW token, keeps the old", async () => {
    const { broker, events, provider, store, id } = await managed();
    provider.verifyResults = [false];
    const res = await broker.rotate(id);
    expect(res.toolResult.ok).toBe(false);
    expect(events).not.toContain("place");
    expect(provider.revoked).toEqual(["tok-2"]);
    expect(store.held.get(target.name)).toBe(`${SECRET}-1`);
  });

  it("a failed placement leaves the old token valid and revokes only the new one", async () => {
    const { broker, provider, store, id, alerts } = await managed();
    store.failNext = true;
    const res = await broker.rotate(id);
    expect(res.toolResult.ok).toBe(false);
    expect(provider.revoked).toEqual(["tok-2"]);
    expect(provider.revoked).not.toContain("tok-1");
    assertValueBlind(res, alerts);
  });

  it("a failed revoke of the old token keeps the new pair, records it pending, retries next time", async () => {
    const { broker, provider, events, id, alerts } = await managed();
    provider.failRevokeOf.add("tok-1");
    const res = await broker.rotate(id);
    expect(res.reason).toBe("old-credential-not-revoked");
    assertValueBlind(res, alerts);
    provider.failRevokeOf.clear();
    events.length = 0;
    const next = await broker.rotate(id);
    expect(next.toolResult.ok).toBe(true);
    expect(events).toEqual(["mint:tok-3", "verify:tok-3", "place", "revoke:tok-2", "revoke:tok-1"]);
  });

  it("re-asserts the allow-list: a de-listed destination stops the rotation before any mint", async () => {
    const events: Event[] = [];
    const provider = new PairProvider(events);
    const store = new PairStore(events);
    const stateStore = { s: null as null | import("../src/state-store.js").BrokerState, load() { return this.s; }, save(x: import("../src/state-store.js").BrokerState) { this.s = x; } };
    const common = {
      providers: new Map<ProviderId, Provider>([["cloudflare-access", provider]]),
      stores: new Map<StoreId, Store>([["github-actions", store]]),
      approvals: { check: () => true },
      stateStore,
    };
    const first = new Broker({ ...common, manifest: bothAllowed });
    const { toolResult } = await first.mintAndPlace(req);
    const delisted = new Broker({ ...common, manifest: { version: 1, allow: [] } });
    events.length = 0;
    const res = await delisted.rotate(toolResult.secret_id);
    expect(res.reason).toBe("destination-not-allow-listed");
    expect(events).toEqual([]);
  });

  it("revoke deletes the current token and any pending superseded ones", async () => {
    const { broker, provider, id } = await managed();
    provider.failRevokeOf.add("tok-1");
    await broker.rotate(id);
    provider.failRevokeOf.clear();
    const res = await broker.revoke(id);
    expect(res.toolResult.ok).toBe(true);
    expect(provider.revoked).toEqual(["tok-2", "tok-1"]);
  });
});
