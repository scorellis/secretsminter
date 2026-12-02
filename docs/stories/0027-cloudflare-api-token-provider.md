---
Story: 0027
Status: active — NOT BUILT
---

# 0027 — Cloudflare API-token provider: mint custom-scoped tokens, rotate, revoke

**Story**: 0027
**Type**: feature · **Status**: active — NOT BUILT
**Raised by**: the maintainer, 2026-11-29, so that a coding agent can obtain a narrowly scoped Cloudflare token without the operator creating one by hand in the dashboard and pasting it somewhere.
**Cross-refs**: `packages/core/src/provider.ts` and [ADR 0002](../adrs/0002-provider-plugin-architecture.md) (provider pattern) · [0015](0015-provider-scope-enforcement.md) (requested scopes are not yet enforced at providers) · [0018](0018-wire-rotation-place-revoke-and-drift.md) (rotation place and revoke) · [0003](0003-cloudflare-provider-live.md) · [0026](0026-cloudflare-access-service-token.md) (sibling Cloudflare provider; same registry question) · [0028](0028-macos-keychain-store.md) (a sink for the minted value)

**As an** operator who lets an AI agent run Cloudflare tasks (edit Access apps and policies, edit DNS in one zone, deploy a Pages project),
**So that** each task gets its own token holding only the permissions that task needs, and the token's value never appears in the agent's context, a log, or a chat,
**Value**: today the only route is the Cloudflare dashboard, which shows a token once and leaves the operator to copy it. A hand-copied token is a leak waiting to happen, and a token with broad scope that is never rotated is a leak that never closes.
**Risk**: this provider mints credentials that can mint more power. A bootstrap token holding "API Tokens Edit" can create a token as strong as itself, so a flaw in scope handling is a privilege-escalation path. A rotation that revokes the old token before the new one is placed and verified locks the consumer out.
**Assumptions**:
- Cloudflare's token-creation API (the user-level `POST /user/tokens` or the account-level equivalent; which one applies is an open question below) accepts a name, a list of policies (permission groups plus resources), an optional `expires_on`, and returns the token value exactly once in the create response. Believed from Cloudflare's documentation; unverified here.
- A token holding "API Tokens Edit" can create only tokens whose permissions it already holds or a subset. Unverified; this decides how narrow the bootstrap itself can be.
- Permission-group ids must be looked up (by name, from Cloudflare's permission-group listing) rather than hard-coded. Unverified.

**NOT BUILT.** secretsminter can mint a Cloudflare R2 credential and place Pages environment variables, but it cannot create a general Cloudflare API token with caller-chosen permissions, and it cannot rotate or revoke one.

## What to build

### 1. A provider that mints a custom-scoped API token
Mint creates a token from a bootstrap token that holds "API Tokens Edit". The request names the permissions it wants and the resource each applies to. Examples to support and test with fakes: Access Apps and Policies Edit (account), Zone DNS Edit scoped to one named zone, Cloudflare Pages Edit scoped to one account. The minted value is held in a `SecretValue` inside the provider and goes only to an allow-listed sink; it never enters the tool result, an error string, a log line, or an `argv`. Verify makes one authenticated call to Cloudflare's token-verify endpoint and reports only pass or fail.

### 2. Manifest, allow-list and approval
The signed manifest names the destination (the sink that receives the value) and, for this provider, the permitted permission set per destination, so an agent cannot ask for broader scope than the operator pre-approved. Default-deny: an omitted permission set is not a wildcard. Mint requires the out-of-band approval like any mutation (story 0007). Because this provider can escalate, the approval record shows the requested permission groups and resources, not only a destination label.

### 3. Rotation and revocation
Tokens carry an expiry (`expires_on`) set at mint, and the scheduler re-mints before it lapses. Rotation order is fixed: mint the new token, place it, verify it, then delete the old one. A failed placement or verify leaves the old token valid. Revocation deletes the token by id and is idempotent. Token ids are not secrets and may sit in durable state; token values may not.

### 4. Requested scopes are not yet enforced at providers
Story 0015 is NOT BUILT: today the request's `scopes` are recorded, not enforced, and the other providers hand out the bootstrap's own scope. This provider must not inherit that gap. It enforces the requested policies at creation (Cloudflare itself is the enforcement point: the token it issues is limited to what the policies say), and its tests prove that a token request is refused when it asks for anything outside the manifest's permitted set. Until 0015 lands, docs must not claim scope enforcement for the other providers.

## Open questions

- User-level `POST /user/tokens` or the account-owned token endpoint? Account-owned tokens outlive the person who created them; user tokens do not. Which does the bootstrap support, and can both be offered?
- Is the provider id new (touching the three enum sites named in 0026), or an extension of the existing Cloudflare provider with a new secret class? Decide together with 0026 and prefer one registry over a fourth literal.
- Which permission-group names does the manifest accept, and is the allow-list keyed by name or by Cloudflare's id?

## Tasks

- [ ] Write the failing tests first. Adversarial: the serialised mint result and every error string carry no token value; a request for permissions outside the manifest's permitted set is refused before any network call; rotation leaves the old token valid when placement or verify fails.
- [ ] New provider module following `provider.ts`: mint, rotate, revoke, verify, with permission-group lookup by name.
- [ ] Manifest schema and `assertAllowed` extension for the permitted permission set; approval record shows requested groups and resources.
- [ ] Register the provider id wherever 0026 settles (`types.ts`, `server.ts`, `build.ts`), ideally from one registry, with a test that every registry id appears in all three surfaces.
- [ ] Expiry set at mint; scheduler re-mint wired through 0018's rotation path.
- [ ] Live run against a throwaway Cloudflare account with a bootstrap holding only "API Tokens Edit"; record the result in this story.
- [ ] Docs: update README and USING only when the story is DONE; until then no line may describe the capability.
