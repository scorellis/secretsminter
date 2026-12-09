/**
 * The Broker — the internal, key-holding tier (docs/adrs/0009).
 *
 * This is where every security invariant is enforced, once, on the path an agent's request actually
 * takes. The agent-facing MCP server (@secretsminter/mcp) calls these methods; it never bypasses them.
 * Every method returns a **value-blind** `ToolResult` (or value-free inventory); a live secret value
 * never appears in a return value, and failures collapse to a safe reason CODE (never a raw message,
 * which could inline a token).
 *
 * The provider/store maps are injected, so the pipeline is fully testable with fakes and the same code
 * runs against live providers once they are wired (stories 0003–0005).
 */

import { createHash } from "node:crypto";
import { NullAlertSink, type AlertLevel, type AlertSink } from "./alert.js";
import { assertAllowed, allowlistMatch, type Manifest } from "./allowlist.js";
import { actionHash, ApprovalDeniedError, type ActionRequest, type ApprovalGate } from "./approval.js";
import type { AuditEntry, AuditSink } from "./audit.js";
import { assertNotSelfLockout } from "./guard.js";
import { KillSwitchEngagedError, NeverEngagedKillSwitch, type KillSwitch } from "./kill-switch.js";
import { brokerDependencySet, effectiveNeverRotateNames } from "./manifest.js";
import { assertRotatable, NeverRotateError } from "./never-rotate.js";
import { NotWiredError, type MintedSecret, type Provider, type Store } from "./provider.js";
import { InMemoryStateStore, type StateStore } from "./state-store.js";
import type {
  PlaceTarget,
  ProviderId,
  SecretAction,
  SecretClass,
  SecretDescriptor,
  StoreId,
  ToolResult,
} from "./types.js";
import { scrub, whitelistSerialize } from "./value-blind.js";

export interface MintAndPlaceRequest {
  readonly provider: ProviderId;
  readonly name: string;
  readonly secretClass: SecretClass;
  readonly target: PlaceTarget;
  readonly scopes?: readonly string[];
  readonly ephemeralTtlSeconds?: number;
  /** If set, the broker records a recurring rotation cadence for this secret so the scheduler keeps
   *  it fresh hands-free (the self-maintaining loop). Ephemeral creds self-expire and don't need it. */
  readonly rotateEveryMs?: number;
}

export interface PlanResult {
  readonly action: SecretAction;
  readonly provider: ProviderId;
  readonly destination: string;
  readonly allowed: boolean;
  readonly reason: string;
}

export interface SecretSummary {
  readonly id: string;
  readonly name: string;
  readonly provider: ProviderId;
  readonly secretClass: SecretClass;
  readonly destination: string;
}

export interface BrokerResult {
  readonly toolResult: ToolResult;
  /** A safe, non-secret reason CODE for a failure (e.g. "destination-not-allow-listed"). Never a raw
   *  provider message. */
  readonly reason?: string;
}

export interface BrokerConfig {
  readonly manifest: Manifest;
  readonly providers: ReadonlyMap<ProviderId, Provider>;
  readonly stores: ReadonlyMap<StoreId, Store>;
  readonly approvals: ApprovalGate;
  /** The fail-closed halt for all mutating ops. Defaults to never-engaged; production must set one. */
  readonly killSwitch?: KillSwitch;
  /** The full value-free audit trail (hash-chained in production). */
  readonly audit?: AuditSink;
  /** Attention-worthy events (mint placed, rotation failed, drift). Defaults to discard. */
  readonly alerts?: AlertSink;
  /** Durable, value-free persistence of the managed-secret registry + schedule. Lets the broker
   *  survive a restart and keep the self-maintaining loop running. Defaults to non-durable in-memory. */
  readonly stateStore?: StateStore;
  /** Injected clock (ms since epoch). Defaults to Date.now. Injectable for deterministic tests. */
  readonly now?: () => number;
}

function describeTarget(t: PlaceTarget): string {
  const names = t.companionName !== undefined ? `${t.name}+${t.companionName}` : t.name;
  return `${t.store}:${t.repo ?? t.project ?? t.service ?? "-"}/${names}`;
}

/**
 * Thrown when a minted credential's shape and its destination disagree: a two-value credential with
 * no `companionName` to receive the second value, or a `companionName` for a single-value credential.
 * Placing either would leave half a pair behind, so the broker refuses before any store is touched.
 */
export class PairShapeError extends Error {
  constructor() {
    super("credential shape does not match the destination (companion value vs companionName)");
    this.name = "PairShapeError";
  }
}

function assertPairShape(target: PlaceTarget, secret: MintedSecret): void {
  if ((secret.companion !== undefined) !== (target.companionName !== undefined)) throw new PairShapeError();
}

/** A freshly minted credential that is a DIFFERENT vendor-side object from `old` (safe to revoke
 *  without touching the old one). Ephemeral providers carry no vendorRef and never qualify. */
function distinctVendorRef(fresh: MintedSecret, old: SecretDescriptor | null): string | undefined {
  const ref = fresh.descriptor.vendorRef;
  if (ref === undefined) return undefined;
  if (old !== null && (ref === old.vendorRef || (old.pendingRevoke ?? []).includes(ref))) return undefined;
  return ref;
}

/** A reason code is a short lowercase slug: letters, digits and dashes. Nothing else can carry a value. */
const REASON_CODE = /^[a-z][a-z0-9-]{1,79}$/;
/** A Node runtime error code (`ERR_MODULE_NOT_FOUND`, `ECONNREFUSED`, ...) — a constant, never data. */
const RUNTIME_CODE = /^(ERR_[A-Z0-9_]{1,60}|E[A-Z]{2,20})$/;

/**
 * An error that names its own cause as a safe reason code (e.g. `github-put-secret-http-403`), so a
 * failed mint says what failed instead of a bare "error". The code is checked against a strict slug
 * pattern when constructed and again when classified; the message is free text and is never reported.
 */
export class SafeReasonError extends Error {
  readonly reasonCode: string;
  constructor(reasonCode: string, message: string) {
    super(message);
    if (!REASON_CODE.test(reasonCode)) throw new Error("SafeReasonError: reason code must be a lowercase slug");
    this.name = "SafeReasonError";
    this.reasonCode = reasonCode;
  }
}

/** Map any thrown error to a safe, non-secret reason code — never the raw message. */
function classifyError(err: unknown): string {
  if (err instanceof KillSwitchEngagedError) return "kill-switch-engaged";
  if (err instanceof ApprovalDeniedError) return "approval-required";
  if (err instanceof NeverRotateError) return "never-rotate";
  if (err instanceof NotWiredError) return "provider-not-wired";
  const name = err instanceof Error ? err.name : "";
  if (name === "DestinationDeniedError") return "destination-not-allow-listed";
  if (name === "SelfLockoutError") return "broker-dependency";
  if (name === "SecretNotFoundError") return "secret-not-found";
  if (name === "AlreadyManagedError") return "already-managed";
  if (name === "OldCredentialNotRevokedError") return "old-credential-not-revoked";
  if (name === "PairShapeError") return "pair-shape-mismatch";
  if (name === "PairPlacementError") return "pair-placement-failed";
  if (name === "ConnectError") return "connect-required";
  if (name === "SafeReasonError") {
    const code = (err as { reasonCode?: unknown }).reasonCode;
    if (typeof code === "string" && REASON_CODE.test(code)) return code;
  }
  const runtime = err instanceof Error ? (err as { code?: unknown }).code : undefined;
  if (typeof runtime === "string" && RUNTIME_CODE.test(runtime)) {
    return `runtime-${runtime.toLowerCase().replace(/_/g, "-")}`;
  }
  return "error";
}

class AlreadyManagedError extends Error {
  constructor() {
    super("a credential is already managed for this name and destination; rotate it instead");
    this.name = "AlreadyManagedError";
  }
}

class OldCredentialNotRevokedError extends Error {
  constructor() {
    super("new credential placed and verified, but the superseded credential could not be revoked");
    this.name = "OldCredentialNotRevokedError";
  }
}

class SecretNotFoundError extends Error {
  constructor(id: string) {
    super(`no managed secret with id ${id}`);
    this.name = "SecretNotFoundError";
  }
}

export class Broker {
  readonly #manifest: Manifest;
  readonly #providers: ReadonlyMap<ProviderId, Provider>;
  readonly #stores: ReadonlyMap<StoreId, Store>;
  readonly #approvals: ApprovalGate;
  readonly #killSwitch: KillSwitch;
  readonly #audit: AuditSink | undefined;
  readonly #alerts: AlertSink;
  readonly #stateStore: StateStore;
  readonly #now: () => number;
  readonly #secrets = new Map<string, SecretDescriptor>();
  /** Per-secret rotation cadence for the self-maintaining loop (story 0009). */
  readonly #schedule = new Map<string, { cadenceMs: number; nextAt: number }>();

  constructor(cfg: BrokerConfig) {
    this.#manifest = cfg.manifest;
    this.#providers = cfg.providers;
    this.#stores = cfg.stores;
    this.#approvals = cfg.approvals;
    this.#killSwitch = cfg.killSwitch ?? new NeverEngagedKillSwitch();
    this.#audit = cfg.audit;
    this.#alerts = cfg.alerts ?? new NullAlertSink();
    this.#stateStore = cfg.stateStore ?? new InMemoryStateStore();
    this.#now = cfg.now ?? (() => Date.now());
    this.#restore();
  }

  /** Rehydrate the managed-secret registry + schedule from durable state (survives a restart). */
  #restore(): void {
    const state = this.#stateStore.load();
    if (state === null) return;
    for (const d of state.secrets) this.#secrets.set(d.id, d);
    for (const s of state.schedule) this.#schedule.set(s.id, { cadenceMs: s.cadenceMs, nextAt: s.nextAt });
  }

  /** Persist the value-free state after any change to the registry or schedule. */
  #persist(): void {
    this.#stateStore.save({
      secrets: [...this.#secrets.values()],
      schedule: [...this.#schedule.entries()].map(([id, s]) => ({ id, cadenceMs: s.cadenceMs, nextAt: s.nextAt })),
    });
  }

  // ---- read-only tools -----------------------------------------------------

  listSecrets(): readonly SecretSummary[] {
    return [...this.#secrets.values()].map((d) => ({
      id: d.id,
      name: d.name,
      provider: d.provider,
      secretClass: d.secretClass,
      destination: describeTarget(d.target),
    }));
  }

  status(): { readonly count: number; readonly secrets: readonly SecretSummary[] } {
    return { count: this.#secrets.size, secrets: this.listSecrets() };
  }

  /** Ids of managed secrets whose scheduled rotation is due at the current time. */
  dueForRotation(): readonly string[] {
    const now = this.#now();
    const due: string[] = [];
    for (const [id, s] of this.#schedule) {
      if (s.nextAt <= now) due.push(id);
    }
    return due;
  }

  /**
   * Rotate every secret currently due — the self-maintaining loop's per-tick work (story 0009). Each
   * rotation goes through the full gate (kill switch, approval, NEVER_ROTATE, self-lockout) and, on
   * success, reschedules itself. This is what a {@link Scheduler} calls on each tick.
   */
  async runScheduledRotations(): Promise<readonly BrokerResult[]> {
    const results: BrokerResult[] = [];
    for (const id of this.dueForRotation()) {
      results.push(await this.rotate(id));
    }
    return results;
  }

  /** Dry-run: report what a mint+place WOULD do, checked against the allow-list. No mutation. */
  plan(req: MintAndPlaceRequest): PlanResult {
    const allowed = allowlistMatch(req.target, this.#manifest);
    return {
      action: "plan",
      provider: req.provider,
      destination: describeTarget(req.target),
      allowed,
      reason: allowed ? "would-mint-and-place" : "destination-not-allow-listed",
    };
  }

  // ---- mutating tools ------------------------------------------------------

  async mintAndPlace(req: MintAndPlaceRequest): Promise<BrokerResult> {
    const ar: ActionRequest = {
      action: "mint",
      provider: req.provider,
      target: req.target,
      ...(req.scopes ? { scopes: req.scopes } : {}),
    };
    const dest = describeTarget(req.target);
    try {
      // Order is principled: the kill switch (outermost hard halt) first, then the trust root (the
      // destination allow-list), then the human approval gate, then capability (provider/store
      // wiring). A disallowed destination is refused before we even consult whether a provider exists.
      this.#assertLive(); // fail-closed kill switch
      assertAllowed(req.target, this.#manifest); // destination allow-list (default-deny)
      this.#requireApproval(ar);
      const provider = this.#requireProvider(req.provider);
      const store = this.#requireStore(req.target.store);

      const baseDescriptor = this.#makeDescriptor(req);
      if (this.#secrets.get(baseDescriptor.id)?.vendorRef !== undefined) {
        // Re-minting over a managed vendor credential would orphan the live one. Rotate it instead.
        throw new AlreadyManagedError();
      }
      const secret = await provider.mint({
        name: req.name,
        secretClass: req.secretClass,
        target: req.target,
        scopes: req.scopes ?? [],
        ...(req.ephemeralTtlSeconds !== undefined
          ? { ephemeralTtlSeconds: req.ephemeralTtlSeconds }
          : {}),
      });
      const vendorRef = secret.descriptor.vendorRef;
      const descriptor: SecretDescriptor =
        vendorRef !== undefined ? { ...baseDescriptor, vendorRef } : baseDescriptor;
      try {
        assertPairShape(req.target, secret);
        await store.place(req.target, secret);
        // ADR 0004: some destinations aren't effective until an out-of-band step (Cloudflare Pages needs
        // a redeploy). If the store declares `activate`, run it (trigger + await) BEFORE verify, so
        // verify probes the consumer-visible state — never a false-fresh secret while the old deploy
        // still serves.
        if (store.activate) await store.activate(req.target);
        const verified = await provider.verify(descriptor, secret);
        if (!verified) throw new SafeReasonError("verify-failed", "verify probe failed");
      } catch (err) {
        // Compensate: a vendor-side credential minted for a placement that did not complete is an
        // orphan nobody holds. Revoke it (story 0026) so a failure leaves neither value live anywhere.
        await this.#revokeOrphan(provider, secret, null);
        throw err;
      }

      this.#secrets.set(descriptor.id, descriptor);
      if (req.rotateEveryMs !== undefined) {
        this.#schedule.set(descriptor.id, {
          cadenceMs: req.rotateEveryMs,
          nextAt: this.#now() + req.rotateEveryMs,
        });
      }
      this.#persist();
      this.#record("mint", req.provider, descriptor.id, dest, "ok");
      this.#alert("info", "mint-placed", req.provider, descriptor.id, dest);
      return {
        toolResult: whitelistSerialize({
          ok: true,
          provider: req.provider,
          action: "mint",
          secret_id: descriptor.id,
          placed_at: new Date(this.#now()).toISOString(),
        }),
      };
    } catch (err) {
      const reason = this.#scrubReason(err);
      const outcome = this.#deniedOrError(reason);
      this.#record("mint", req.provider, "", dest, outcome);
      this.#alert(outcome === "denied" ? "warn" : "error", "mint-failed", req.provider, "", dest, reason);
      return {
        toolResult: whitelistSerialize({ ok: false, provider: req.provider, action: "mint", secret_id: "" }),
        reason,
      };
    }
  }

  async rotate(secretId: string): Promise<BrokerResult> {
    return this.#rotateOrRevoke("rotate", secretId);
  }

  async revoke(secretId: string): Promise<BrokerResult> {
    return this.#rotateOrRevoke("revoke", secretId);
  }

  async #rotateOrRevoke(
    action: "rotate" | "revoke",
    secretId: string,
  ): Promise<BrokerResult> {
    let provider: ProviderId | null = null;
    let dest = "-";
    try {
      this.#assertLive(); // fail-closed kill switch, before anything
      const descriptor = this.#secrets.get(secretId);
      if (descriptor === undefined) throw new SecretNotFoundError(secretId);
      provider = descriptor.provider;
      dest = describeTarget(descriptor.target);

      const ar: ActionRequest = { action, provider: descriptor.provider, secretId };
      this.#requireApproval(ar);
      this.#assertMayRotate(descriptor); // NEVER_ROTATE (name+class, incl. manifest) + self-lockout

      const p = this.#requireProvider(descriptor.provider);
      if (action === "rotate") {
        if (descriptor.vendorRef !== undefined) {
          // A rotation that mints a NEW vendor-side credential (story 0026) must write it back to the
          // destination before the old one dies. Re-assert the CURRENT allow-list first: de-listing a
          // destination stops its next rotation (story 0018).
          assertAllowed(descriptor.target, this.#manifest);
          const store = this.#requireStore(descriptor.target.store);
          const updated = await this.#rotateWithWriteBack(p, store, descriptor);
          this.#secrets.set(secretId, updated);
        } else {
          const secret = await p.rotate(descriptor);
          const verified = await p.verify(descriptor, secret);
          if (!verified) throw new SafeReasonError("verify-failed", "verify probe failed");
        }
        // Self-maintaining loop: advance this secret's next rotation from now.
        const sched = this.#schedule.get(secretId);
        if (sched !== undefined) sched.nextAt = this.#now() + sched.cadenceMs;
      } else {
        await p.revoke(descriptor);
        for (const ref of descriptor.pendingRevoke ?? []) {
          await p.revoke({ ...descriptor, vendorRef: ref, pendingRevoke: [] });
        }
        this.#secrets.delete(secretId);
        this.#schedule.delete(secretId);
      }
      this.#persist();
      this.#record(action, descriptor.provider, secretId, dest, "ok");
      this.#alert("info", `${action}-ok`, descriptor.provider, secretId, dest);
      return {
        toolResult: whitelistSerialize({
          ok: true,
          provider: descriptor.provider,
          action,
          secret_id: secretId,
          placed_at: new Date(this.#now()).toISOString(),
        }),
      };
    } catch (err) {
      const reason = this.#scrubReason(err);
      const outcome = this.#deniedOrError(reason);
      this.#record(action, provider, secretId, dest, outcome);
      // A rotation/revoke that fails for a non-policy reason is operationally important — error alert.
      this.#alert(outcome === "denied" ? "warn" : "error", `${action}-failed`, provider, secretId, dest, reason);
      return {
        toolResult: whitelistSerialize({ ok: false, provider, action, secret_id: secretId }),
        reason,
      };
    }
  }

  // ---- internals -----------------------------------------------------------

  /**
   * Rotation for a credential with a vendor-side identity (story 0026). The order is the safety
   * property — the old credential stays valid until the new one is proven and in place:
   *
   *   1. mint a NEW credential (the old one is untouched)
   *   2. verify the new credential works (before anything is written)
   *   3. place it — the store writes both values of a pair, or neither
   *   4. activate (if the store needs it) and verify again, against the placed state
   *   5. only now revoke the OLD credential
   *
   * A failure at 1–4 revokes the NEW credential and leaves the old one valid. A failure at 5 leaves
   * the new credential placed and working, records the old handle in `pendingRevoke` (retried on the
   * next rotation), and reports `old-credential-not-revoked`.
   */
  async #rotateWithWriteBack(p: Provider, store: Store, old: SecretDescriptor): Promise<SecretDescriptor> {
    const fresh = await p.rotate(old);
    const freshRef = distinctVendorRef(fresh, old);
    if (freshRef === undefined) {
      // The provider re-used the old handle: revoking "the old one" would kill the new one. Refuse.
      throw new Error("rotation did not produce a distinct credential");
    }
    const next: SecretDescriptor = { ...old, vendorRef: freshRef };
    try {
      assertPairShape(old.target, fresh);
      if (!(await p.verify(next, fresh))) throw new SafeReasonError("verify-failed", "verify probe failed");
      await store.place(old.target, fresh);
      if (store.activate) {
        await store.activate(old.target);
        if (!(await p.verify(next, fresh))) throw new SafeReasonError("verify-failed", "verify probe failed");
      }
    } catch (err) {
      await this.#revokeOrphan(p, fresh, old);
      throw err;
    }
    // The new credential is placed and verified. Revoke the superseded ones — never before this line.
    const stale = [old.vendorRef, ...(old.pendingRevoke ?? [])].filter((r): r is string => r !== undefined);
    const stillPending: string[] = [];
    for (const ref of stale) {
      try {
        await p.revoke({ ...old, vendorRef: ref, pendingRevoke: [] });
      } catch {
        stillPending.push(ref);
      }
    }
    const { pendingRevoke: _drop, ...rest } = next;
    const updated: SecretDescriptor = stillPending.length > 0 ? { ...rest, pendingRevoke: stillPending } : rest;
    if (stillPending.length > 0) {
      // Persist what IS true (the new pair is live) before reporting the failure to revoke, and advance
      // the schedule so a stuck revoke does not mint a fresh credential on every tick.
      this.#secrets.set(old.id, updated);
      const sched = this.#schedule.get(old.id);
      if (sched !== undefined) sched.nextAt = this.#now() + sched.cadenceMs;
      this.#persist();
      throw new OldCredentialNotRevokedError();
    }
    return updated;
  }

  /** Best-effort revoke of a freshly minted credential that never became live. Never touches `old`. */
  async #revokeOrphan(p: Provider, fresh: MintedSecret, old: SecretDescriptor | null): Promise<void> {
    const ref = distinctVendorRef(fresh, old);
    if (ref === undefined) return;
    try {
      await p.revoke(fresh.descriptor);
    } catch {
      this.#alert("error", "orphan-revoke-failed", p.id, old?.id ?? "", old ? describeTarget(old.target) : "-");
    }
  }

  #requireProvider(id: ProviderId): Provider {
    const p = this.#providers.get(id);
    if (p === undefined) throw new NotWiredError(`provider '${id}'`);
    return p;
  }

  #requireStore(id: StoreId): Store {
    const s = this.#stores.get(id);
    if (s === undefined) throw new NotWiredError(`store '${id}'`);
    return s;
  }

  #assertLive(): void {
    if (this.#killSwitch.engaged()) throw new KillSwitchEngagedError();
  }

  #requireApproval(ar: ActionRequest): void {
    const hash = actionHash(ar);
    if (!this.#approvals.check(hash, this.#now())) throw new ApprovalDeniedError(hash);
  }

  #assertMayRotate(d: SecretDescriptor): void {
    // Name check against the EFFECTIVE set (committed constant ∪ manifest additions)...
    if (effectiveNeverRotateNames(this.#manifest).has(d.name.toLowerCase())) {
      throw new NeverRotateError(d.id, `name '${d.name}' is in NEVER_ROTATE`);
    }
    // ...plus the class-based rule, and the self-lockout guard from the manifest's dependency set.
    assertRotatable(d);
    assertNotSelfLockout(d.id, brokerDependencySet(this.#manifest));
  }

  #makeDescriptor(req: MintAndPlaceRequest): SecretDescriptor {
    const key = `${req.provider}|${req.name}|${describeTarget(req.target)}`;
    const id = "sec_" + createHash("sha256").update(key, "utf8").digest("hex").slice(0, 16);
    return {
      id,
      name: req.name,
      provider: req.provider,
      secretClass: req.secretClass,
      target: req.target,
      scopes: req.scopes ?? [],
    };
  }

  /** A safe reason code, additionally scrubbed of any managed-secret names as belt-and-suspenders. */
  #scrubReason(err: unknown): string {
    return scrub(classifyError(err), []);
  }

  #record(
    action: SecretAction,
    provider: ProviderId | null,
    secretId: string,
    destination: string,
    outcome: AuditEntry["outcome"],
  ): void {
    this.#audit?.record({ action, provider, secretId, destination, outcome, at: this.#now() });
  }

  #alert(
    level: AlertLevel,
    kind: string,
    provider: ProviderId | null,
    secretId: string,
    destination: string,
    reason?: string,
  ): void {
    this.#alerts.emit({
      level,
      kind,
      at: this.#now(),
      provider,
      secretId,
      destination,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  /** A safe reason code maps to an audit outcome: policy refusals are "denied", the rest are "error". */
  #deniedOrError(reason: string): "denied" | "error" {
    const denied =
      reason === "approval-required" ||
      reason === "destination-not-allow-listed" ||
      reason === "kill-switch-engaged" ||
      reason === "never-rotate" ||
      reason === "broker-dependency";
    return denied ? "denied" : "error";
  }
}
