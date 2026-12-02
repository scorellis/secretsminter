---
Status: Accepted
Date: 2026-12-02
---

# 0015 — Two-value credentials: both-or-neither placement, new-credential rotation

## Context

A Cloudflare Access service token is two values, a client id and a client secret, and a consumer needs
both to pass an Access login gate (story 0026). Every earlier credential was one value at one name. Two
values add a failure the single-value design cannot have: a destination holding one new value and one
stale value. That pair fails confusingly, and the operator cannot tell which half is wrong.

Cloudflare's own `rotate` endpoint for service tokens issues a new secret and revokes the old one
immediately unless a future expiry is given. Either way it schedules the old secret's death before the
new one is placed and verified, which ADR 0010 forbids.

## Decision

1. **A minted credential may carry a `companion` value**, placed at `target.companionName`. The broker
   refuses before any store is touched when the credential's shape and the target's shape disagree.
2. **The allow-list checks every name a target writes.** Permitting one half of a pair never implies
   the other. An omitted `service` (keychain) is not a wildcard, the same as every other field.
3. **A store writes both values or neither.** Where the previous values are readable (the macOS
   keychain), a failure restores them. Where they are not (GitHub Actions secrets are write-only), each
   write gets one retry, and a pair that still cannot be completed is deleted, so the destination holds
   neither value rather than a mismatched pair. A failed rollback is reported as such.
4. **Rotation of a credential with a vendor-side identity (`vendorRef`) mints a new credential**, then
   verifies it, places it, verifies again after any activation step, and only then revokes the old one.
   A failure before the revoke revokes the new credential and leaves the old one valid. A failure of the
   revoke itself leaves the new pair in place, records the old handle in `pendingRevoke`, and retries it
   on the next rotation.
5. **A freshly minted credential that never became live is revoked** (compensation), so a failed
   `mint_and_place` leaves no orphan token at the vendor.
6. **Re-minting over a managed vendor credential is refused** (`already-managed`); `rotate` is the path.

## Consequences

The order "new → verify → place → revoke old" is enforced in the broker for every provider that reports
a `vendorRef`, not left to each provider. Providers without a vendor-side identity (the ephemeral ones)
keep their earlier rotation behaviour; story 0018 remains the place to give them write-back too.

On GitHub, a failed rotation can leave the destination empty. The old credential is still valid at the
vendor, and the failure is loud (`pair-placement-failed`, an error alert), but the consumer cannot read
the pair until a rotation succeeds. That is chosen over a mismatched pair, which fails the same consumer
less legibly.
