# Changelog

All notable changes to secretsminter are recorded here. Format follows
[Keep a Changelog](https://keepachangelog.com/); this project adheres to semantic versioning once it
publishes packages.

## [Unreleased]

### Fixed — first live mint (2026-12-02, story 0029)

- **GitHub placement could not encrypt.** libsodium-wrappers 0.7.16's ES-module entry imports
  `./libsodium.mjs`, which ships in the separate `libsodium` package, so the GitHub store's sealed box
  failed with `ERR_MODULE_NOT_FOUND` under plain Node. The first live mint created a Cloudflare Access
  token, failed to place it, revoked it 1.1 s later, and returned only `reason: "error"`. The store now
  loads the package's CommonJS build. Every earlier test injected a fake seal; a new test runs the real one.
- **Failures name their cause.** A failed mint, rotate or revoke reports a value-free reason code instead
  of a bare `error`: `cloudflare-access-create-http-403`, `github-public-key-http-404`,
  `github-put-secret-http-403`, `github-seal-failed`, `verify-failed`, `connect-required`, or a Node
  runtime code such as `runtime-err-module-not-found`. Codes are checked against a strict slug pattern;
  messages never reach the reason.

### Added — approval-click bootstrap (2026-12-02, story 0029, PARTIAL)

secretsminter's own Cloudflare and GitHub permissions now arrive through the operator's approvals in
the browser, never pasted values. Built and tested against fakes; **no live run yet**.

- **`secretsminter connect cloudflare`** — OAuth authorization code + PKCE (S256) on a loopback
  listener, scope `access-service-token.write` only; a wider grant is refused and revoked. The access
  token goes to the macOS keychain (service `secretsminter-bootstrap`). The first live run found that
  Cloudflare refuses `offline_access` to a dashboard-registered client, so there is no refresh token and
  an approval lasts one access-token lifetime: re-run `connect cloudflare` when it expires (`connect` and
  `connect status` say so). The same run also led to: the vendor's error reason in every connect error
  (sanitized, capped at 300 characters, run values redacted), `--account-id` trusted when `GET /accounts`
  lists nothing, and the record's directory created (0700) before it is written.
- **`secretsminter connect github --repo owner/name`** — the GitHub App Manifest flow (Secrets write,
  Metadata read, private, no events); the code is converted in-process, the key goes to the keychain,
  and the installation is verified through the API to reach exactly one repository.
- **`connect status`, `disconnect [cloudflare|github]`** — value-free status; one command revokes at
  both vendors and deletes the keychain items. CLI only, not MCP tools.
- Approvals expire after `bootstrapApprovalHours` (new optional signed-manifest field, default 168).
  The daemon wires the `cloudflare-access` provider and the GitHub provider + Actions store from the
  value-free `connections.json` record plus the keychain when `.env` does not configure them.
- The `keychain` store refuses any placement into the reserved `secretsminter-bootstrap` service.

### Added — Cloudflare Access service tokens + macOS Keychain store (2026-12-02, stories 0026 + 0028, PARTIAL)

Built and unit-tested against fakes; **no live mint yet** — the first live run is the operator's
(`docs/USING.md` section 8). Both stories stay PARTIAL until it succeeds.

- **`cloudflare-access` provider** (`packages/providers/src/cloudflare-access.ts`) — mints an Access
  service token (client id + client secret, both held as `SecretValue`s), verifies it with a 2xx from a
  gated URL, revokes by token id. Rotation creates a new token; Cloudflare's revoke-first `rotate`
  endpoint is deliberately not used. Endpoints and the `Access: Service Tokens Write` permission were
  checked against Cloudflare's API spec (recorded in story 0026).
- **Two-value credentials** (ADR 0015) — `MintedSecret.companion` + `PlaceTarget.companionName`; the
  allow-list checks both names on their own; a pair/target shape mismatch is refused before any write.
- **GitHub Actions pair placement** — both values sealed before either is written; one retry each; a
  pair that cannot be completed is deleted (`PairPlacementError`), never left mismatched.
- **`keychain` store** (`packages/providers/src/keychain.ts`, macOS only) — writes through
  `security -i` on standard input, so no value is ever in an argument vector; values outside a safe
  character set are refused (the spike found `security -i` echoes malformed input to stderr, which is
  never captured); overwrite-in-place, read-back compare, previous pair restored on failure. Manifest
  entries and `secretsminter allow` gain `--service`.
- **Rotation write-back** in the broker for credentials with a vendor-side id: new → verify → place →
  verify → revoke old. A failure before the revoke deletes the NEW credential; a failed revoke is kept
  in `pendingRevoke` and retried. A failed `mint_and_place` revokes the orphan it minted. Re-minting
  over a managed vendor credential is refused (`already-managed`). Rotation re-asserts the allow-list.
- **One provider-id registry** — `PROVIDER_IDS` in core; the MCP schema, the result whitelist and the
  daemon's `PROVIDER_FACTORIES` derive from it, and a test asserts they agree.

### Added — P0: charter, scaffold, and the security core (2026-07-29)

- **Planning bundle** — charter/README, `SECURITY.md` (threat model), `AI_REVIEW.md` (open invitation
  to human and AI reviewers), `docs/USING.md` (the intended operator experience — run-it-yourself
  model, marked forthcoming), `ROADMAP.md`, `CONTRIBUTING.md`, 13 ADRs, 3 capability spikes, and 9
  stories.
- **Monorepo scaffold** — `@secretsminter/core`, `@secretsminter/providers`, `@secretsminter/mcp` (npm
  workspaces, strict TypeScript, vitest).
- **The pure-logic security core** (`@secretsminter/core`), unit-tested:
  - value-blind serialization + secret-scrubber (`value-blind.ts`)
  - destination allow-list matcher, strict default-deny (`allowlist.ts`)
  - `NEVER_ROTATE` by name and class (`never-rotate.ts`)
  - self-lockout dependency guard (`guard.ts`)
  - the rotation state machine with structural verify-before-revoke (`rotation.ts`)
  - the R2 S3-secret derivation + keyed audit fingerprint (`crypto.ts`)
- **Provider + MCP scaffolds** — Cloudflare/GitHub/Supabase plugins and the MCP tool catalog, with all
  live network paths honestly stubbed (`NotWiredError`) pending their stories.

### Hardened — combative review pass (2026-07-29)

- **`SecretValue` self-redacting wrapper** (`secret-value.ts`) — live material can no longer leak via
  an accidental `JSON.stringify`, `console.log`, or template interpolation; the raw value is reachable
  only through `.expose()`. `MintedSecret.material` and `extra` now use it.
- **Action-enum whitelisting** — `whitelistSerialize` validates the `action` field against a closed
  set; an unrecognized action falls back to read-only `status` instead of passing through verbatim.
- **Cause-chain scrubbing** — `scrubError` now follows an error's `cause` chain (where a wrapped
  provider client error can hide a token) and the scrubber accepts `SecretValue` inputs directly.
- Test suite grew from 24 to 33, including adversarial serialization tests.

### Added — P1 (no-creds slice): live MCP server + signed manifest + broker pipeline (2026-07-30)

- **Signed-manifest loader** (`manifest.ts`, story 0006) — verifies a detached **Ed25519** signature
  over the raw manifest bytes; refuses a tampered, unsigned, or wrong-key manifest. Manifest now
  carries the allow-list plus `neverRotate` and `brokerDependencies`.
- **The `Broker` pipeline** (`broker.ts`) — the internal tier that enforces, on the real request path:
  destination allow-list (default-deny, checked first), the approval gate, `NEVER_ROTATE`
  (name+class, incl. manifest additions), and the self-lockout guard — returning only value-blind
  results, with failures collapsed to safe reason codes (never a raw message).
- **Approval gate** (`approval.ts`, story 0007 partial) — the `ApprovalGate` interface, a deterministic
  action-hash binding, and a `DenyAllGate` default; enforced by the broker.
- **The live MCP server** (`@secretsminter/mcp`, story 0002) — `createServer(broker)` over
  `@modelcontextprotocol/sdk` with all six tools; `secretsminter-mcp` serves on stdio. In-memory-transport
  integration test proves serving, value-blind success, and safe refusals.
- Test suite grew to **62**.

### Added — every no-creds security control (2026-07-31)

- **Out-of-band approval + fail-closed kill switch** (story 0007) — `FileApprovalGate` (operator-written,
  action-hash-bound, expiring, default-deny) and `FileKillSwitch` (fail-closed: unreadable ⇒ halt),
  enforced by the broker as the outermost gate.
- **Audit + alert sinks + drift** (story 0008) — hash-chained tamper-evident `AuditSink`
  (`verifyAuditChain`), pluggable `AlertSink` (`FileAlertSink` → `secretsminter.log` JSONL / Console /
  Multi), value-free broker alerts, and pure drift `reconcile()`. `AGENTS.md` onboarding documents the
  log-cleanup convention.
- **Self-maintaining rotation loop + scheduler** (story 0009) — per-secret rotation cadence,
  `dueForRotation()` / `runScheduledRotations()` (rotation through the full gate + reschedule), and
  `InProcessScheduler`.
- Test suite grew to **86**.

### Hardened — adversarial suite + coverage gate (2026-07-31)

- **18-test adversarial suite** (`adversarial.test.ts`) that actively tries to defeat each invariant and
  asserts it can't: value exfiltration (odd keys, nesting, `SecretValue` introspection, a provider
  error that *inlines the token*), allow-list bypass (case, trailing space, newline, wrong store —
  all fail closed), kill-switch defeat (halts rotate + revoke), approval replay (action-hash
  distinctness), audit tamper (reorder + forged append), self-lockout through the broker, and a failing
  scheduled rotation (doesn't throw, doesn't advance the schedule, alerts an error). No gap surfaced —
  every invariant held.
- **Coverage gate** — `@vitest/coverage-v8` with thresholds (90% statements/lines, 85% branch, 88%
  functions) on the real logic (barrels, type-only, the stdio bootstrap, and `NotWired` provider stubs
  excluded), wired into CI. Current: **98% statements, 92% branch. 109 tests.**

### Added — Cloudflare provider + manual-steps ledger + CB4A alignment (2026-07-31)

- **Cloudflare provider, live code** (story 0003) — `CloudflareProvider` mints **R2 Temporary
  Credentials** (ephemeral-first), verifies with a signed **S3 HEAD** (`aws4fetch`), rotates by
  re-minting, and revokes as a no-op (self-expiry). HTTP + S3 are injectable seams → network-free unit
  tests; `fromEnv` reads the bootstrap; `scripts/live-cloudflare.mjs` proves it end to end once a
  throwaway token is in `.env`. **Not yet run against real Cloudflare.**
- **Manual-steps ledger** (`docs/MANUAL-STEPS.md`) + an **executable** version
  (`no-manual-steps.test.ts`): every human-touch point classified `ELIMINATED` (each backed by a named
  test proving the automation), `IRREDUCIBLE BOOTSTRAP` (secret zero, minimized/out-of-band), or
  `DELIBERATE CONTROL` (approval, kill switch). A regression that reintroduces manual toil fails CI.
- **ADR-0014** — align with the CB4A IETF draft (`draft-hartman-credential-broker-4-agents`): aligned
  in architecture/spirit (broker/agent separation), not wire-protocol conformant.
- Coverage gate now includes `cloudflare.ts`. **127 tests**, 96.6% statements.

### Not yet built (see `docs/stories/`)

The **GitHub** (0004) and **Supabase** (0005) provider paths, and a real live run of Cloudflare (0003).
Until a provider has a real live run, treat its guarantees as exercised only against fakes. **Do not
deploy against real credentials, and get an independent security review first.**
