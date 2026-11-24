---
Story: 0026
Status: active — NOT BUILT
---

# 0026 — Cloudflare Zero Trust Access service tokens: mint, place two values at GitHub, store in a macOS keychain, rotate

**Story**: 0026
**Type**: feature · **Status**: active — NOT BUILT
**Raised by**: the maintainer, 2026-11-23, so that a desktop application's updater can pass an Access login gate without anyone handling the secret by hand.
**Cross-refs**: `packages/core/src/provider.ts` and [ADR 0002](../adrs/0002-provider-plugin-architecture.md) (provider pattern) · [0018](0018-wire-rotation-place-revoke-and-drift.md) (rotation place and revoke) · [0015](0015-provider-scope-enforcement.md) (scope enforcement) · [0003](0003-cloudflare-provider-live.md) · the three provider enum sites: `packages/core/src/types.ts:8`, `packages/mcp/src/server.ts:36`, `packages/daemon/src/build.ts:89-95`

**As a** developer who ships a desktop application whose updater must pass a Cloudflare Access login gate,
**So that** I can mint the updater's service token, place it where the build reads it, and rotate it, without the secret ever appearing on a screen, in a clipboard, in a shell history, or in a process list,
**Value**: today the only route is the Cloudflare dashboard, which shows the secret once and leaves the operator to copy it somewhere. Every hand-copied secret is a leak waiting to happen, and an unrotated one is a leak that never closes.
**Risk**: a service token is two values, and a half-written pair fails confusingly (new id, stale secret). A keychain store that passes the secret as a command-line argument would expose it to every other process on the machine. A rotation that revokes the old token before the new pair is placed and verified would lock the consumer out.
**Assumptions**:
- Cloudflare's API can create, rotate and delete Access service tokens with a bootstrap token scoped to that permission alone. Unverified.
- The secret is returned exactly once at creation, so the mint path must place it before it returns. Believed from Cloudflare's documented behaviour; unverified here.
- The `security` tool or the Security framework can write a keychain item from standard input or an API call without the value on the command line. Unverified.
- Story 0018 lands first or alongside, because the two-value rotation builds on it.

**NOT BUILT.** secretsminter can mint a single-value credential. A Cloudflare Access service token is a machine credential made of two values, a client id and a client secret, which a non-browser client sends as request headers to pass an Access login gate. The broker cannot mint one, cannot place two related values together, has no store for a developer's own machine that keeps a secret out of the process list, and cannot write a rotated value back to GitHub.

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

## Open questions

- Does the service-token API expose an expiry the scheduler can read, so rotation fires before the token lapses, or must the broker track it?
- One extension of the existing Cloudflare provider with a new secret class, or a new provider id that touches the three enum sites?

## Tasks

- [ ] Write the failing tests first. Provider: the serialised mint result and every error string carry no secret (adversarial); rotation keeps the old token valid until the new pair is placed and verified.
- [ ] `packages/core/src/types.ts` (`ProviderId`, `StoreId`), `packages/mcp/src/server.ts` and `packages/daemon/src/build.ts`: register the new provider id and the `keychain` store id, ideally from one registry. Proof: a test that every id in the registry appears in all three surfaces.
- [ ] New provider module following `provider.ts`: mint, rotate, revoke, verify for Access service tokens, scoped to the one permission it needs (story 0015).
- [ ] Two-value placement in the GitHub Actions store: both names checked against the manifest, both written, failure of the second handled and reported. Test: force the second write to fail and assert the stated outcome.
- [ ] Keychain store: write via standard input or an API call. Test: assert no argument vector the store builds contains the secret, and that a missing entry reads as absent, not as an empty string.
- [ ] Rotation write-back: place, verify, then revoke, on top of story 0018. Test: a failed placement leaves the old token valid.
- [ ] Docs: update README and USING only when the story is DONE; until then no line may describe the capability.
