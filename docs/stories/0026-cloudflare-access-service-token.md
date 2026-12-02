---
Story: 0026
Status: PARTIAL — BUILT 2026-12-02, unit-tested; live mint pending the operator
---

# 0026 — Cloudflare Zero Trust Access service tokens: mint, place two values at GitHub, store in a macOS keychain, rotate

**Story**: 0026
**Type**: feature · **Status**: PARTIAL — built and unit-tested against fakes; no live mint yet
**Raised by**: the maintainer, 2026-11-23, so that a desktop application's updater can pass an Access login gate without anyone handling the secret by hand.
**Cross-refs**: `packages/core/src/provider.ts` and [ADR 0002](../adrs/0002-provider-plugin-architecture.md) (provider pattern) · [0018](0018-wire-rotation-place-revoke-and-drift.md) (rotation place and revoke) · [0015](0015-provider-scope-enforcement.md) (scope enforcement) · [0003](0003-cloudflare-provider-live.md) · the three provider enum sites: `packages/core/src/types.ts:8`, `packages/mcp/src/server.ts:36`, `packages/daemon/src/build.ts:89-95`

**As a** developer who ships a desktop application whose updater must pass a Cloudflare Access login gate,
**So that** I can mint the updater's service token, place it where the build reads it, and rotate it, without the secret ever appearing on a screen, in a clipboard, in a shell history, or in a process list,
**Value**: today the only route is the Cloudflare dashboard, which shows the secret once and leaves the operator to copy it somewhere. Every hand-copied secret is a leak waiting to happen, and an unrotated one is a leak that never closes.
**Risk**: a service token is two values, and a half-written pair fails confusingly (new id, stale secret). A keychain store that passes the secret as a command-line argument would expose it to every other process on the machine. A rotation that revokes the old token before the new pair is placed and verified would lock the consumer out.
**Assumptions** (checked 2026-12-02 — see *Verified against Cloudflare's API* below):
- Cloudflare's API can create, rotate and delete Access service tokens with a bootstrap token scoped to that permission alone. **Verified** from the API spec: one permission, `Access: Service Tokens Write`.
- The secret is returned exactly once at creation, so the mint path must place it before it returns. **Verified**: Cloudflare's docs say so in those words.
- The `security` tool or the Security framework can write a keychain item from standard input or an API call without the value on the command line. **Verified** by the story 0028 spike (`security -i`, command on stdin).
- Story 0018 lands first or alongside, because the two-value rotation builds on it. **Resolved**: the write-back for credentials with a vendor-side identity is built here (ADR 0015); 0018 still owns the general case.

**PARTIAL — what is built (2026-12-02).** Everything below runs against provider and store fakes in the unit suite. No real token has been minted: that is the operator's act, and the story flips to DONE only after one live `mint_and_place` and one live `rotate` succeed (steps in [`USING.md`](../USING.md) section 8).

- `packages/providers/src/cloudflare-access.ts` — `CloudflareAccessProvider` (provider id `cloudflare-access`): mint, rotate (a NEW token), revoke (DELETE that token's id), verify (a 2xx from a gated URL with both headers, retried while Access propagates). Refuses scopes rather than ignoring them.
- Two-value credentials in the core: `MintedSecret.companion`, `PlaceTarget.companionName`, `SecretDescriptor.vendorRef` / `pendingRevoke`. The allow-list checks both names on their own; the broker refuses a pair/target shape mismatch before any store is touched.
- `GithubActionsStore` places a pair: seals both values first, writes the client id then the secret, one retry each, and on a lasting failure deletes both names (`PairPlacementError`, `rolled-back` or `rollback-failed`).
- `keychain` store — story [0028](0028-macos-keychain-store.md).
- Rotation write-back in the broker (ADR [0015](../adrs/0015-two-value-credentials.md)): new token → verify → place → verify after activation → revoke old. A failure before the revoke revokes the NEW token; a failed revoke is recorded in `pendingRevoke` and retried.
- One registry: `PROVIDER_IDS` in `types.ts`; the MCP schema, the result whitelist and the daemon's `PROVIDER_FACTORIES` (a total `Record<ProviderId, …>`) derive from it. A test asserts every surface agrees.

## Verified against Cloudflare's API (2026-12-02)

Source: the Cloudflare OpenAPI spec (via the Cloudflare API MCP server) and developers.cloudflare.com/cloudflare-one/identity/service-tokens/.

| What | Finding |
| --- | --- |
| Create | `POST /accounts/{account_id}/access/service_tokens`, body `{ name, duration }` (only `name` required; `duration` defaults to `8760h`). HTTP 201; `result` has `id`, `client_id`, `client_secret`, `name`, `duration`, `created_at`. |
| Secret returned once | Spec: "This is the only time you can get the Client Secret." Docs: "This is the only time Cloudflare Access will display the Client Secret." |
| Delete | `DELETE /accounts/{account_id}/access/service_tokens/{service_token_id}`. |
| Rotate (Cloudflare's) | `POST .../{service_token_id}/rotate` "generates a new Client Secret ... and revokes the old one"; `previous_client_secret_expires_at` defaults to now. **Not used**: it schedules the old secret's death before the new one is placed and verified. |
| Expiry | `GET .../{service_token_id}` returns `expires_at`. `POST .../refresh` resets expiry to now + duration without changing either value. |
| Permission | Create, update, delete, refresh: `Access: Service Tokens Write` (dashboard: Access: Service Tokens → Edit). List/get also accept `Access: Service Tokens Read`. |
| Headers | `CF-Access-Client-Id` and `CF-Access-Client-Secret`. |
| Policy | The Access application must have a **Service Auth** policy that admits the token; otherwise Access sends the request to an identity-provider login. |

**Consequence for rotation.** A rotation mints a token with a NEW id. If the Access policy names one specific token, the new token is refused until the policy is edited, and verify fails safely (the old token stays live). The policy must therefore admit the new token without an edit — an *Any Access Service Token* include, or a policy the operator updates before rotating. Editing policies would need `Access: Apps and Policies Write`, which this provider deliberately does not hold.

## PasadoDocs updater — the agreed names

The PasadoDocs side (its PR #2509) reads exactly these:

| Where | Name |
| --- | --- |
| Cloudflare service token name | `pasadodocs-updater` |
| GitHub Actions secrets on `scorellis/PasadoDocs` | `PASADO_UPDATER_CF_ACCESS_CLIENT_ID` (`companionName`), `PASADO_UPDATER_CF_ACCESS_CLIENT_SECRET` (`name`) |
| macOS keychain | service `pasado-updater-cf-access`, accounts `client-id` (`companionName`) and `client-secret` (`name`) |

One `mint_and_place` places to one destination, so the GitHub pair and the keychain pair are two tokens, both named `pasadodocs-updater`. Each is revocable on its own, and the Access policy must admit both.

## History

**NOT BUILT (2026-11-23 to 2026-12-01).** secretsminter could mint a single-value credential. A Cloudflare Access service token is a machine credential made of two values, a client id and a client secret, which a non-browser client sends as request headers to pass an Access login gate. The broker cannot mint one, cannot place two related values together, has no store for a developer's own machine that keeps a secret out of the process list, and cannot write a rotated value back to GitHub.

## What to build

### 1. A Cloudflare Access service-token provider
Mint, rotate, revoke and verify a service token, value-blind like every other provider. Mint creates the token with a name and duration and holds the id and secret inside the provider, returning them only as sealed values. Verify makes an authenticated request to a destination the token is meant to reach and reports only pass or fail.

Follow `provider.ts` and ADR 0002. The provider id appears in three hard-coded places that must change together: `ProviderId` in `types.ts`, the `z.enum` in `server.ts`, and the `tryProvider` registrations in `build.ts`. Consider deriving all three from one registry rather than adding a fourth literal.

### 2. A placement that writes two values at once
The GitHub Actions store places one value under one name. Add a place operation taking a client-id name and a client-secret name and writing both, sealed-box encrypted as today. Both values or neither: if the second write fails, say so and apply the stated compensating action. The signed manifest names both destinations, and neither is an implied wildcard.

### 3. A macOS keychain store
A `keychain` store id beside `github-actions`, `cloudflare-pages` and `file`, for credentials used by local signed builds on one machine. It never passes the secret as a command-line argument, because process arguments are visible to other processes. The value goes over standard input or an API call.

### 4. Rotation write-back to GitHub
Rotation ends with the new pair in GitHub Actions secrets and the old token revoked, in that order: place the new pair, verify it, then revoke the old token. This is the wiring story 0018 describes for the single-value case; this story adds the two-value case on top of it.

## Open questions — answered 2026-12-02

- *Does the API expose an expiry?* Yes: `expires_at` on GET. The provider also sets `expiresAt` on the minted secret from `duration`. The broker does not read it yet; a rotation cadence (`rotateEveryMs`) shorter than the duration is how a token is kept fresh.
- *Extend the Cloudflare provider, or a new provider id?* A new id, `cloudflare-access`: it needs a different bootstrap token and a different verify, and the three enum sites now derive from one registry.
- *Open:* rotation needs the Access policy to admit a new token id without an edit (see above). Cloudflare's own `rotate` with a future `previous_client_secret_expires_at` would keep the id, at the cost of a fixed deadline for the old secret. Revisit if the policy constraint proves awkward.

## Tasks

- [x] Write the failing tests first. Provider: the serialised mint result and every error string carry no secret (adversarial); rotation keeps the old token valid until the new pair is placed and verified.
- [x] `packages/core/src/types.ts` (`ProviderId`, `StoreId`), `packages/mcp/src/server.ts` and `packages/daemon/src/build.ts`: register the new provider id and the `keychain` store id, ideally from one registry. Proof: a test that every id in the registry appears in all three surfaces.
- [x] New provider module following `provider.ts`: mint, rotate, revoke, verify for Access service tokens, scoped to the one permission it needs (story 0015).
- [x] Two-value placement in the GitHub Actions store: both names checked against the manifest, both written, failure of the second handled and reported. Test: force the second write to fail and assert the stated outcome.
- [x] Keychain store (story 0028): write via standard input or an API call. Test: assert no argument vector the store builds contains the secret, and that a missing entry reads as absent, not as an empty string.
- [x] Rotation write-back: place, verify, then revoke, on top of story 0018. Test: a failed placement leaves the old token valid.
- [x] Docs: USING section 8 gives the first-run steps and labels the capability built-not-live. README is untouched until DONE.
- [ ] **Live:** one real `mint_and_place` to `scorellis/PasadoDocs` and one real `rotate`, run by the operator; record the result here, then flip to DONE.

**Tests** (all against fakes; no live Cloudflare or GitHub call): `packages/providers/test/cloudflare-access.test.ts`, `packages/providers/test/github.test.ts` (two-value placement), `packages/core/test/pair-rotation.test.ts`, `packages/daemon/test/registry.test.ts`, `packages/mcp/test/server.test.ts` (the documented approval hash).
