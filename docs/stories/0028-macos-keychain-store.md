---
Story: 0028
Status: PARTIAL — BUILT 2026-12-02, unit-tested + a live keychain check with a dummy value; first real placement pending the operator
---

# 0028 — macOS Keychain store: place a minted secret into the login keychain

**Story**: 0028
**Type**: feature · **Status**: PARTIAL — built; one live check on a Mac with a throwaway item; no real minted secret placed yet
**Raised by**: the maintainer, 2026-11-29. The motivating consumer is a local helper script (`Init_initializer`) that reads a Cloudflare API token from the environment variable `CLOUDFLARE_API_TOKEN`, then falls back to the keychain item with service name `cloudflare-api-token`.
**Cross-refs**: [0026](0026-cloudflare-access-service-token.md) section 3 (names a `keychain` store as part of the Access service-token story; this story is the standalone, more detailed version and 0026 should depend on it rather than build its own) · [0027](0027-cloudflare-api-token-provider.md) (a provider whose output this store receives) · [0018](0018-wire-rotation-place-revoke-and-drift.md) (rotation place and revoke) · `packages/core/src/provider.ts` (`Store`) · `StoreId` in `packages/core/src/manifest.ts`

**As an** operator who runs local tools that read a credential from the macOS login keychain,
**So that** a minted or rotated secret lands in the keychain without being shown, copied, or typed, and the next run of the tool picks up the new value,
**Value**: the keychain is where a local tool already looks. Without this store the operator copies the value by hand, which is the leak this project exists to remove.
**Risk**: the obvious command, `security add-generic-password -w <value>`, puts the secret in the process's argument list, readable by other processes on the machine while it runs. That breaks the repo's rule that no secret appears in an `argv`. A write that fails halfway, or one that replaces a working item with a broken one, strands the consumer.
**Assumptions**:
- `security add-generic-password -U` updates an existing item (same service and account) instead of failing on a duplicate. Believed from the manual page; verify.
- The value can reach the `security` tool without appearing in `argv`. `-w` with no value prompts on the terminal, which a daemon does not have, so the likely route is `security -i` (interactive mode, commands read from standard input) or a direct call into the Security framework through a small native helper. Unverified; this is the first thing to settle and decides the design.
- The daemon runs as the logged-in user with the login keychain unlocked. A locked keychain or a headless session is a refusal, not a silent skip.

**PARTIAL — what is built (2026-12-02).** `packages/providers/src/keychain.ts` — `KeychainStore`, store id `keychain`, registered by the daemon only when it runs on macOS. The place target names `service` and `name` (the account), plus `companionName` for a two-value credential. The manifest entry gains `service`; `secretsminter allow --store keychain --service <s> --name <account>` writes it.

The story flips to DONE when the first real minted secret (the PasadoDocs updater's Access token, story [0026](0026-cloudflare-access-service-token.md)) is placed and the consumer helper reads it back, after a place and again after a rotation.

## Spike: how the value reaches the keychain (settled 2026-12-02)

Run on this Mac (Darwin 25.5) with throwaway service names and dummy values:

- `printf 'add-generic-password -U -s "svc" -a "acct" -w "value"\n' | security -i` creates the item. The process's argv is only `security -i`; the value travels on standard input. Exit 0.
- Repeating it with a new value **updates in place** (`-U`); no duplicate item.
- A failed command makes `security -i` exit non-zero (2 for a failed add), so failure is detectable.
- `security find-generic-password -s svc -a nosuch` exits **44** for an absent item.
- **Two hazards found.** `security -i` tokenises with double quotes, so a value containing a quote is split, and it **echoes the fragment to stderr** in its error message. The store therefore (a) accepts only values matching `[A-Za-z0-9._~+=/:-]` (an Access client id is hex plus `.access`, the secret is hex) and refuses anything else without echoing it, and (b) never captures `security`'s stderr at all.
- Values with `/`, `+`, `=`, `.`, `_`, `-`, `~`, `:` round-trip verbatim.

Decision: standard input through `security -i`, not a native helper. No build artefact, and the hazards are closed by the character set and by discarding stderr.

**Live check (2026-12-02).** The built `KeychainStore` (default runner, real `/usr/bin/security`) placed a dummy pair under the throwaway service `secretsminter-livecheck-0028`, placed a second dummy pair over it, and `security find-generic-password -s secretsminter-livecheck-0028 -a client-id -w` (the consumer's own command) returned the second value. An absent account read as `null`. The items were deleted afterwards.

**Access control.** An item created this way trusts `/usr/bin/security`, so a consumer that reads it with `security find-generic-password -w` gets it without a prompt; any other app gets the normal keychain prompt. The store never widens the list.

## History

**NOT BUILT (2026-11-29 to 2026-12-01).** There was no `keychain` store id.

## What to build

A `keychain` store id beside `github-actions`, `cloudflare-pages` and `file`. The place target names a service and an account; the store writes the secret as a generic password item in the login keychain.

- **Value never leaves the daemon.** The secret goes to the keychain through standard input or an API call inside the daemon process. It is never in an `argv`, an environment variable, a log line, an error string, or the tool result. If the only available route puts it in `argv`, the store does not ship; this story then stays open and says why.
- **Overwrite semantics.** An existing item with the same service and account is updated in place (`-U`), so rotation is an overwrite, not a delete followed by an add. The store never deletes first, so a failed write leaves the previous value intact.
- **Rotation order.** Fits 0018: place the new value, verify it (read back and compare inside the daemon, reporting only match or mismatch), then revoke the old credential at the provider.
- **Destination allow-list.** The signed manifest names each permitted service and account. An omitted account is not a wildcard. Default-deny, like every other store.
- **Failure is loud.** A locked keychain, a denied access prompt, or a non-zero exit from the tool is a refusal with a safe reason code and no value in the message. Output from the `security` tool is scrubbed before it is logged.

## Open questions — answered 2026-12-02

- *Standard input or a native helper?* Standard input via `security -i` (spike above).
- *Which access-control list?* The default: `/usr/bin/security` is trusted, nothing else is added. The PasadoDocs build helper reads through `security`, so it gets no prompt.
- *Read-back for verify?* Inside the store: every write is read back and compared in memory, reporting only match or mismatch. `read()` returns `null` for an absent item, never an empty string.

## Tasks

- [x] Write the failing tests first, with the `security` call behind an injectable runner so no real keychain is touched. Adversarial: assert that no argument vector the store builds contains the secret; assert the secret is absent from every error string and log line, including when the runner fails; assert a second place to the same service and account overwrites rather than duplicates; assert a failed write leaves the earlier fake value in place.
- [x] Settle the stdin-or-native-helper question with a local spike and record the finding here before building the store.
- [x] `StoreId` in `packages/core/src/manifest.ts`, the `init`/`allow` CLI, and `packages/daemon/src/build.ts`: register `keychain`, guarded so it is available only on macOS. Proof: a test that the id appears in every surface that lists store ids.
- [x] Manifest entry shape for service plus account, with default-deny and a test that an unlisted account is refused.
- [x] One live check on a Mac, against a throwaway service name (dummy values; recorded above).
- [ ] **Live:** the first real placement (story 0026's keychain pair), read back by the PasadoDocs build helper after a place and after a rotation. Then flip to DONE.
- [x] Docs: USING section 8 describes it as built-not-live; README untouched until DONE.

**Tests:** `packages/providers/test/keychain.test.ts` (a fake `security` that parses the stdin command; asserts no argv holds a value, overwrite-not-duplicate, absent reads as `null`, rollback restores the previous pair, a failed restore is loud, a locked keychain is a value-free refusal, unsafe values and names are refused without echo), `packages/daemon/test/registry.test.ts` (macOS-only registration, `--service`, default-deny on service and both accounts).
