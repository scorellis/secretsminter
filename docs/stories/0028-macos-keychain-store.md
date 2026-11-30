---
Story: 0028
Status: active — NOT BUILT
---

# 0028 — macOS Keychain store: place a minted secret into the login keychain

**Story**: 0028
**Type**: feature · **Status**: active — NOT BUILT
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

**NOT BUILT.** There is no `keychain` store id. secretsminter can place into GitHub Actions secrets, Cloudflare Pages environment variables and a file, but not a macOS keychain.

## What to build

A `keychain` store id beside `github-actions`, `cloudflare-pages` and `file`. The place target names a service and an account; the store writes the secret as a generic password item in the login keychain.

- **Value never leaves the daemon.** The secret goes to the keychain through standard input or an API call inside the daemon process. It is never in an `argv`, an environment variable, a log line, an error string, or the tool result. If the only available route puts it in `argv`, the store does not ship; this story then stays open and says why.
- **Overwrite semantics.** An existing item with the same service and account is updated in place (`-U`), so rotation is an overwrite, not a delete followed by an add. The store never deletes first, so a failed write leaves the previous value intact.
- **Rotation order.** Fits 0018: place the new value, verify it (read back and compare inside the daemon, reporting only match or mismatch), then revoke the old credential at the provider.
- **Destination allow-list.** The signed manifest names each permitted service and account. An omitted account is not a wildcard. Default-deny, like every other store.
- **Failure is loud.** A locked keychain, a denied access prompt, or a non-zero exit from the tool is a refusal with a safe reason code and no value in the message. Output from the `security` tool is scrubbed before it is logged.

## Open questions

- Standard input via `security -i`, or a native helper calling the Security framework? The helper avoids parsing text output but adds a build artefact.
- Which access-control list does the item get? A tool that reads it later will trigger a keychain prompt unless it is on the item's list, and the store must choose between a narrow list (more prompts) and a broad one (weaker).
- Should the store also offer read-back for verify, or should verify be a separate hook so the store stays write-only?

## Tasks

- [ ] Write the failing tests first, with the `security` call behind an injectable runner so no real keychain is touched. Adversarial: assert that no argument vector the store builds contains the secret; assert the secret is absent from every error string and log line, including when the runner fails; assert a second place to the same service and account overwrites rather than duplicates; assert a failed write leaves the earlier fake value in place.
- [ ] Settle the stdin-or-native-helper question with a local spike and record the finding here before building the store.
- [ ] `StoreId` in `packages/core/src/manifest.ts`, the `init`/`allow` CLI, and `packages/daemon/src/build.ts`: register `keychain`, guarded so it is available only on macOS. Proof: a test that the id appears in every surface that lists store ids.
- [ ] Manifest entry shape for service plus account, with default-deny and a test that an unlisted account is refused.
- [ ] One live check on a Mac, against a throwaway service name, confirming the consumer helper reads the value back after a place and again after a rotation. Record the result here.
- [ ] Docs: update README and USING only when the story is DONE; until then no line may describe the capability.
