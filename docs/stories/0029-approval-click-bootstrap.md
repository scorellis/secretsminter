---
Story: 0029
Status: PARTIAL — BUILT 2026-12-02, unit-tested against fakes; live run pending the operator's clicks
---

# 0029 — secretsminter gets its own starting permissions through approval clicks, never pasted values

**Story**: 0029
**Type**: feature · **Status**: PARTIAL — built and tested against fakes; no live run yet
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

## FIRST TASK — answered: Cloudflare's OAuth can grant the Access service-tokens permission

**Answered 2026-12-02 (issue #5):** `GET /client/v4/oauth/scopes` (408 scopes) includes
`access-service-token.write` ("Access: Service Tokens Write") and `access-service-token.read`. No
fallback is needed. The endpoints were confirmed from
`https://dash.cloudflare.com/.well-known/openid-configuration` and
<https://developers.cloudflare.com/fundamentals/oauth/integrate-with-cloudflare/>: authorize
`https://dash.cloudflare.com/oauth2/auth`, token `.../oauth2/token`, revoke `.../oauth2/revoke`; S256
PKCE, token auth method `none`, and the `offline_access` scope are all listed as supported. (The
first live run showed the listing is not the whole story: a dashboard-registered client is refused
`offline_access`. See "Live findings" below.)

The research that preceded the answer is kept below.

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

- [x] **Task 1: settle the Cloudflare scope question** (above).
- [x] Tests against injectable fakes for the browser, the loopback listener, both vendors' endpoints and the keychain (`packages/providers/test/connect-cloudflare.test.ts`, `connect-github.test.ts`, `packages/daemon/test/connect.test.ts`): a callback addressed to another host, or carrying the wrong `state`, stops the flow; the browser opener refuses anything but https `dash.cloudflare.com` / `github.com` (and its own loopback page); no record, printed line, browser page or error contains a credential; an expired approval is refused at use; a wider grant is refused and revoked; a wider installation is refused and uninstalled; disconnect removes every item. (Written alongside the code, not strictly before it.)
- [x] Cloudflare OAuth flow — `packages/providers/src/connect-cloudflare.ts`: authorization code + PKCE S256, loopback `http://127.0.0.1:8977/cloudflare/callback`, scope `access-service-token.write` only (`offline_access` dropped after the live run refused it; refresh with rotation write-back stays for a client that is issued a refresh token).
- [x] GitHub App Manifest flow — `packages/providers/src/connect-github.ts`: manifest with `secrets: write`, `metadata: read`, private, no events; code converted in-process; client secret and webhook secret dropped unread; installation verified through the API (this app, the repo's owner, selected repositories, exactly one repository, no extra permission).
- [x] The Cloudflare Access provider and the GitHub provider + Actions store read these credentials from the keychain (`packages/daemon/src/connect.ts` `connectedProviders`, wired in `build.ts`); the `.env` route remains for hosts without a keychain and wins when both are set.
- [x] `secretsminter disconnect` (revoke at both vendors, delete keychain items, clear the record) and expiry (`bootstrapApprovalHours` in the signed manifest, default 168h). CLI only, deliberately not MCP tools (ADR 0005: an agent must not start, widen or sever the broker's own authority).
- [x] `USING.md` 8.1 steps 2 and 3 rewritten as the click flow.
- [x] Fixes from the first live Cloudflare run (2026-12-02), each with a test: the vendor's error reason is carried into the error, sanitized and capped; `offline_access` no longer requested; an empty `GET /accounts` list trusts `--account-id`; the record's directory is created (0700) before the write. The GitHub flow got the same error-reason handling (callback `error`, `setup_action=request`, API `message`).
- [ ] **Live:** one real run, both approvals, then one live mint (0026) using only keychain-held credentials. Then flip to DONE.

## Live findings (first Cloudflare run, 2026-12-02)

1. **The callback error was swallowed.** Cloudflare's `error` / `error_description` were dropped, so the
   operator saw only "did not grant access". The error now carries them (printable ASCII, at most 300
   characters each, this run's `state` redacted). The token-exchange and refresh failures now carry
   Cloudflare's `error` / `error_description` too (never the rest of the body; the code, verifier and
   refresh token are redacted).
2. **`offline_access` is refused** for a dashboard-registered client: "invalid_scope … The OAuth 2.0
   Client is not allowed to request scope 'offline_access'". secretsminter now asks for
   `access-service-token.write` alone, so **there is no refresh token and an approval lasts one
   access-token lifetime**; the operator re-runs `connect cloudflare` when it expires. `connect` says so
   and prints the lifetime; `connect status` says so. **The lifetime itself is not yet known:**
   Cloudflare does not document `expires_in` for these clients (the 15-minute default in its docs is for
   Access managed OAuth, a different server), and the live run stopped before printing it. The next
   successful `connect cloudflare` prints it. If a refresh token is ever returned (with or without
   `offline_access` in the grant, which is tolerated because it confers no permission), it is stored
   and used until `bootstrapApprovalHours`.
3. **`GET /accounts` returns an empty list** to a token holding only `access-service-token.write`. An
   empty list now means "cannot see accounts", and the operator's `--account-id` is trusted (a wrong id
   fails at the first mint). Without `--account-id` the command says to pass it, and the grant is revoked.
4. **The record write failed with ENOENT** when `.secretsminter/` did not exist. The writer now creates
   the directory (and any missing parents) with mode 0700 before writing the file 0600.

## What still needs a human beyond a click

- **Registering the Cloudflare OAuth client, once.** Cloudflare's API can create an OAuth client
  (`POST /accounts/{id}/oauth_clients`), but only with a token holding "OAuth Clients Write", which is
  exactly the hand-made token this story removes; no prefilled dashboard link for the form is known. So
  the operator fills one dashboard form (name, redirect URL, public/PKCE, one scope) and passes the
  client's id once with `--client-id`. That id is a public identifier for a client with no secret; it
  is not a credential.
- **GitHub's install page needs a repository choice** ("Only select repositories → scorellis/PasadoDocs")
  before the Install click; GitHub offers no way for the app to preselect it that this build relies on.
  A wrong choice is caught and undone, not trusted.
- **Deleting the GitHub App registration** after `disconnect` is one click on the page the command
  prints; GitHub has no API for it. Without its installation and key the registration reaches nothing.

## Untested live

The Cloudflare flow past the record write (the access token's `expires_in`, the first mint with the
keychain-held token); refresh-token rotation (no refresh token is issued to this client); the GitHub flow
end to end, including GitHub accepting `http://127.0.0.1` redirect and setup URLs
and returning `state` on the setup redirect (the build does not depend on it: the installation is
verified through the API); a 2048-bit key fitting the keychain's stdin route.
