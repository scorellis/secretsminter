---
Story: 0029
Status: active — NOT BUILT
---

# 0029 — secretsminter gets its own starting permissions through approval clicks, never pasted values

**Story**: 0029
**Type**: feature · **Status**: active — NOT BUILT
**Tracking issue**: [scorellis/secretsminter#5](https://github.com/scorellis/secretsminter/issues/5). The issue number (5) already names an older story, so the story number is the next free one, 0029; the issue is the link between the two.
**Raised by**: the maintainer (owner), 2026-12-02. He is opposed to humans handling tokens at all.
**Cross-refs**: [0026](0026-cloudflare-access-service-token.md) (the provider that needs the Cloudflare credential) · [0027](0027-cloudflare-api-token-provider.md) · [0028](0028-macos-keychain-store.md) (where the credentials will live) · [`USING.md`](../USING.md) section 8.1 steps 2 and 3 (what this replaces) · secretsminter PRs #3 and #4 (the stack this builds on) · PasadoDocs #2509 (the updater that consumes the minted token) and PasadoDocs #2167 (the updater access token)

**As** the owner of secretsminter,
**So that** the tool's own starting permissions arrive by my approving two browser pages, and no token or key is ever shown, copied or pasted by me or by an AI,
**Value**: today `USING.md` 8.1 steps 2 and 3 have the operator create a Cloudflare API token and a GitHub App, then paste the token, the app id, the installation id and the private key into `./.secretsminter/.env`. That is exactly the hand-handling of secrets this project exists to remove, and it leaves a plaintext private key in a file on disk.
**Risk**: a flow that opens browser pages can be spoofed by a look-alike page; a stored OAuth credential is a standing power, so it must expire and be revocable; and a scope wider than needed turns a bootstrap into a master key.
**Assumptions**:
- Cloudflare's OAuth can grant the Access service-tokens permission. **Unverified; this is the first task** (section below).
- GitHub's App Manifest flow returns the app id and private key to a local redirect URL that the daemon controls, and the app can be limited to one repository at install time. Believed from GitHub's documentation; verify in the build.
- The operator's own click, on a page secretsminter opened, is a sufficient proof of approval for each login.
- The macOS keychain store (story 0028) is available to hold the results.

## What changes

The operator's role shrinks to two **Approve** clicks. His approval of each login is the authority; nothing else is.

1. **Cloudflare — OAuth authorization, like `wrangler login`.** The operator clicks Approve on Cloudflare's consent page. The resulting credential goes straight to secretsminter, scoped to **Access: Service Tokens → Edit** on the PasadoDocs account only.
2. **GitHub — the GitHub App Manifest flow.** The operator clicks Create on GitHub's page. GitHub hands the app id and private key straight to secretsminter. Permission is **Secrets: Read and write**, installed only on `scorellis/PasadoDocs`.

## FIRST TASK — open question: can Cloudflare's OAuth grant the Access service-tokens permission?

**Status: UNVERIFIED. Research 2026-12-02 found it plausible but not confirmed.**

What was found (Cloudflare developer documentation):

- Cloudflare launched **self-managed OAuth clients** on 2026-06-03: an account creates its own OAuth client under Manage account → OAuth clients, picks scopes, and sends the user to a consent page. Private clients can be authorized only by members of the account that owns them, which fits a single-operator tool. Source: <https://developers.cloudflare.com/changelog/post/2026-06-03-public-oauth-clients/>
- "OAuth scope names correspond to Cloudflare API token permission names", and `GET /client/v4/oauth/scopes` is "the source of truth for supported scopes". Source: <https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/>. Since the service-token permission is named `Access: Service Tokens Write` as an API-token permission (story 0026), a matching scope is likely.
- Consent supports required and optional scopes, so the least-privilege list is shown to the operator. Source: the same page and the Aug 2026 changelog.
- Cloudflare's own docs and `wrangler login` documentation do **not** list the scope names, and no source found names a service-tokens scope or rules one out. `wrangler login --scopes-list` and the scopes endpoint are the authoritative lists; the endpoint needs an authenticated call that this research did not make.

**Task 1 (before any code):** call `GET /client/v4/oauth/scopes` (or run `wrangler login --scopes-list`) and record whether a scope for Access service tokens (write) exists, with its id. Then record the answer here with the source.

- **If it exists:** register a private OAuth client in the PasadoDocs account requesting only that scope; build the flow below.
- **If it does not exist (fallback, named now):** Cloudflare's OAuth cannot grant the permission, so the flow cannot be pure clicks. The fallback is a **narrowly scoped API token created in the dashboard that the operator never sees**: secretsminter opens the real Cloudflare API-token page with the permission pre-filled (Access: Service Tokens → Edit, PasadoDocs account only) through Cloudflare's token-creation deep link, and the credential still has to be captured without a human copying it. If Cloudflare offers no way to hand a created token to a local program, this story says so and stays open, and the remaining manual step is recorded as the one known exception rather than hidden. No wider OAuth scope is substituted to make the flow work.

## Acceptance criteria

- The consent screen shows only least-privilege scopes: Access service tokens (edit) for Cloudflare; Secrets read and write for GitHub, on `scorellis/PasadoDocs` only. A test or recorded screenshot of each screen is attached to the story.
- Credentials are stored in the **macOS keychain** (story 0028's store), never in `.env`, a log, an error string, an `argv` or a tool result. After this story, `USING.md` 8.1 contains no instruction to paste a value.
- Approvals **expire** (the lifetime is set in the manifest and defaults to short) and **one command revokes them** (`secretsminter revoke-bootstrap`, name provisional): it deletes the keychain items and calls each vendor's revoke endpoint.
- The flow opens only the real `cloudflare.com` and `github.com` URLs, itself, from an allow-list of hosts. It tells the operator to approve **only a page it opened**, and refuses to continue if the redirect lands on any other host.
- It is **value-blind** like the rest of secretsminter: the OAuth code exchange and the manifest-conversion call happen inside the daemon, and no value reaches the terminal, the tool result or an AI's context.
- Each login still needs the operator's approval; no run completes silently.

## Tasks

- [ ] **Task 1: settle the Cloudflare scope question** (above). Record the answer and source in this file.
- [ ] Failing tests first, with the browser, the vendor endpoints and the keychain all behind injectable fakes: a spoofed redirect host is refused; no stored or logged string contains a credential; an expired approval is refused; revoke removes every item.
- [ ] Cloudflare OAuth flow (authorization code with PKCE, loopback redirect), credential into the keychain.
- [ ] GitHub App Manifest flow (manifest with only Secrets read/write, conversion code exchanged inside the daemon), app id and private key into the keychain, install-scope check for `scorellis/PasadoDocs` only.
- [ ] Teach the Cloudflare Access provider (0026) and the GitHub store to read these credentials from the keychain instead of the `.env` variables.
- [ ] The revoke command and expiry.
- [ ] Rewrite `USING.md` 8.1 steps 2 and 3 as the two-click flow. Remove the paste-into-`.env` steps.
- [ ] **Live:** one real run, both Approve clicks, then one live mint (0026) using only keychain-held credentials. Then flip to DONE.
