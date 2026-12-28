# Security notes and threat model

This note records what Tunnus protects, against whom, and what it deliberately
does not do. It goes with the code review of 2026-11-17 (see
[`reviews/2026-11-17-code-review.md`](reviews/2026-11-17-code-review.md)) and
the follow-up list in [`TODO.md`](TODO.md). Operational settings are in
[`deployment.md`](deployment.md).

## Who can do what

| Actor                            | Can                                                                                   | Limited by                                                                                                                                                                                                                              |
| -------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anyone on the internet           | Ask for sign-in codes for any address; try codes and links; call the public endpoints | Per-address and per-IP limits, daily cap, failed-attempt lockout                                                                                                                                                                        |
| A person who owns an address     | Sign in as the account for that address                                               | Their mailbox; the code and link expire after 10 minutes                                                                                                                                                                                |
| A relying party (client)         | Receive the claims of users who sign in to it; refresh and revoke its own tokens      | Client registration in `oidc_clients` (or `CLIENTS_FILE`); `first_party`, `always_include_groups` and `allow_agents` flags (`allow_agents` is off by default: an agent account gets no token from a client that does not accept agents) |
| An admin (`is_admin` user)       | Use the admin API: users, groups, memberships, keys, clients, audit, admin tokens     | Admin token authentication; audit log                                                                                                                                                                                                   |
| An operator with database access | Read everything in the database, including hashed tokens and encrypted codes          | Out of scope for the application; protect the database                                                                                                                                                                                  |
| An operator with the secrets     | Decrypt stored codes, derive any key                                                  | Out of scope; keep `KEY_ENCRYPTION_SECRET` and `COOKIE_SECRETS` safe                                                                                                                                                                    |

A first-party client gets no token for Tunnus's own admin MCP address unless its `allowed_resources` lists that exact address (see `docs/deployment.md`).

## Email verification and `email_verified` (L1)

- An address becomes a verified account only when its owner types the code or
  opens the link. Both are single use and expire after 10 minutes.
- Every ID token and userinfo response says `email_verified: true`, because
  every account exists only through that proof. There is no unverified account
  state to report.
- An account can have **no address** (`users.email` NULL) only when it joined by
  invitation (`joined_by_invite`), is a person, and is not an admin. A database
  check (`users_email_required_check`) enforces this, so no other kind of account
  can lack an address. Such an account has no `email` and no `email_verified`
  claim in ID tokens or userinfo; the claim is absent, not `null`.
- A person without an address confirms one of their own from `/account/email`.
  The address gets an emailed code (purpose `user_email`), which is single use,
  expires after 10 minutes, and is limited to five wrong attempts. Requesting a
  code needs a fresh proof (a recent passkey or email sign-in), and the request is
  refused for admins and other staff (members of the `admin` group). A taken
  address gets a random stored code and no mail, so the form does not reveal
  which addresses are registered. Confirming writes the address only while it is
  still NULL, and the claim becomes `true` at that point.
- An account without an address cannot request a verification or resend code,
  cannot be made an admin (`409 email_required`), cannot have TOTP enabled by an
  admin (`409 email_required`), and cannot have its last passkey removed. Its
  passkey shows the display name to the authenticator, not an address.
- An admin can change a user's address through the admin API. The new address
  is **not** verified again: the claim stays `true` and the account is not asked
  to prove the new address. Admins must treat an address change as trusting the
  new address. Use a change only for an address the admin has checked by other
  means. Self-service change with verification is on the list for later
  (see [`TODO.md`](TODO.md), "Later").

## Admin tokens (L6)

- An admin token acts with the full power of its user's admin role. There are
  no read-only or scoped tokens.
- Any admin can mint a token for another admin: `POST /admin-tokens` takes an
  optional `user_id`. The created token is audited with the creating admin as
  the actor. This is deliberate for now, and it means a compromised admin
  account can grant itself persistence through another admin's identity.
- Tokens are hashed at rest. Their values are never listed or logged, and the
  MCP server does not expose token creation or revocation.
- Before tokens are handed to automation that should not be able to change
  everything, add scopes (for example read-only) and restrict who may mint
  tokens for whom.

## Sign-in codes: storage and lifetime (L14)

- A code is six digits from a CSPRNG. The database holds an HMAC of it with a
  subkey derived from `KEY_ENCRYPTION_SECRET` (purpose `email-code-hmac`), so a
  database copy alone does not reveal a code.
- The same row also holds an encrypted copy of the code (subkey
  `email-code-encrypt`). It is kept only to show the code on the link page, when
  the link is opened in another browser than the one that started sign-in.
  Anyone with the database and the secret can decrypt it.
- A six-digit space is small: with the secret, every possible code can be
  checked against the HMAC in about a million operations. This is acceptable
  because a code lives 10 minutes and is refused after 5 wrong tries.
- The link token is 32 random bytes; only its HMAC is stored.

## Client secrets: storage and provisioning

- Confidential OIDC client secrets are encrypted at rest with AES-256-GCM using
  a 32-byte HKDF subkey derived from `KEY_ENCRYPTION_SECRET` (purpose
  `client-secret`), rather than hashed, because `oidc-provider` requires the
  plaintext secret to authenticate clients (`client_secret_basic` /
  `client_secret_post`).
- Secrets are never returned after creation or rotation, never exposed by
  `GET /clients` or `tunnus-admin clients list`, and never written to logs or
  `audit_events`.
- When provisioning locally via `tunnus-admin clients put` or `rotate-secret`,
  supplied secrets are read from `--secret-env <VAR>` (never argv) and never
  printed to stdout or stderr. Generated secrets (32 random bytes, base64url)
  are printed once on stdout.

## Client key pairs (private_key_jwt, service clients)

A service client may authenticate with a key pair instead of a secret. Tunnus stores only the
public keys (`jwks`), so a database leak yields nothing that can sign in as the client. A signed
assertion must expire within 5 minutes and work once; `alg none` and HS256 are refused. The private
key still has to be kept safely in the app's environment (see `docs/deployment.md`, "Key pair").

## Limits and lockouts

| Limit                               | Setting                         | Scope                                                           |
| ----------------------------------- | ------------------------------- | --------------------------------------------------------------- |
| Codes per address per hour          | `RATE_LIMIT_EMAIL_PER_HOUR` (5) | Address                                                         |
| Codes per IP per hour               | `RATE_LIMIT_IP_PER_HOUR` (20)   | IP (needs `TRUST_PROXY` set correctly)                          |
| Codes per day                       | `MAIL_DAILY_CAP` (500)          | All; sign-up codes stop at the cap, login codes at 1.5 times    |
| Failed code or link attempts        | 5 per code                      | Code                                                            |
| Failed attempts across interactions | 10 in one hour                  | Address (lockout for the hour, L13)                             |
| Failed admin authentication         | 20 in 10 minutes                | IP, in memory per process; valid tokens are never refused by it |
| Failed mail relay authentication    | 20 in 10 minutes                | IP, in memory per process; valid tokens are never refused by it |

The code limits (per address, per IP, daily and the lockout) are counted in the
database and checked in one transaction under advisory locks, so concurrent
requests and several replicas cannot exceed them. The admin failure limit is
the exception: it is counted in memory, so each process counts on its own.

An attacker who knows an address can use up its codes and lock the owner out
for an hour. Sign-up floods can use up the daily cap, but login codes keep
working up to 1.5 times the cap. There is no challenge (CAPTCHA) step; add one
at the reverse proxy if the lockout is abused.

## Passkeys

The design and build phases are in [`passkeys-plan.md`](passkeys-plan.md).

- A passkey is a complete sign-in. Tunnus always requires user verification
  (fingerprint, face or PIN), so no TOTP code is asked after a passkey, also for
  people who have TOTP on.
- A passkey sign-in asks for one emailed code when the address was last confirmed
  more than `PASSKEY_EMAIL_REVERIFY_DAYS` days ago (default 90), so a closed
  mailbox still ends access. `0` turns that check off.
- The page's origin is compared exactly with `PASSKEY_ORIGINS`. The RP ID only
  says which domain a passkey belongs to. Answers made inside a frame are refused.
- An origin has no path. Any application on the same host under another path
  shares Tunnus's origin. Script there can act in the signed-in person's Tunnus
  pages and could ask for a passkey, so such an application must be as trusted
  as Tunnus. A host name of its own for Tunnus is the real fix. Never add an
  application's origin to `PASSKEY_ORIGINS`.
- With a parent-domain RP ID, a hostile subdomain cannot sign in. It could,
  however, ask the browser to overwrite a person's passkey if it learns that
  person's random passkey user id. The result is a passkey that stops working,
  not access to the account.
- Adding, naming and removing a passkey needs an emailed code, or a passkey used
  in the same browser in the last 10 minutes. When the person adds or removes a
  passkey, a notice goes to the account's email. An admin's removal (see below)
  does not send one.
- Removing a passkey does not sign out devices. For a lost device, an admin
  removes the passkeys with `removeUserPasskeys` (CLI `users remove-passkeys`)
  and ends the sessions with `revokeUserSessions` (CLI `users revoke-sessions`).
- Agent accounts never have passkeys. The code refuses them, and a database
  trigger enforces it.
- A disabled person cannot sign in to any application, with a passkey or with an
  emailed code. As with an emailed code, they can still open their own account
  page.

## Agent accounts

Agents are accounts that a person owns (see [`agent-accounts-plan.md`](agent-accounts-plan.md)).
This section says who can do what, and what remains open.

### Who can do what

| Actor            | Can                                                                                                                                                                                                                           | Limited by                                                                                                                                                                                                          |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Owner (a person) | Create, rename, renew, pause, resume and delete their agents. Pick groups for an agent from the groups the owner holds. Ask for, confirm and remove an agent's address. Approve an agent's sign-in code in their own browser. | Owner must be active. `AGENT_OWNER_GROUPS` (if set) and `AGENT_MAX_PER_OWNER`. Pages show only the owner's own agents; another person's agent gives "not found".                                                    |
| Agent            | Sign in to clients that accept agents and get tokens with its effective groups.                                                                                                                                               | Owner active; client `allow_agents`; agent not paused, expired or locked by an administrator. An agent cannot open the account pages, hold a group of a person, hold an admin token, or have sign-in codes or TOTP. |
| Administrator    | List and filter agents, disable, enable, delete, and set `agents_allowed` on groups.                                                                                                                                          | Admin API audit (`admin.<operation>`). An administrator cannot make an agent an administrator, add it to a group, set its address, or create one through the API (`409 agent_account`).                             |
| Relying party    | Receives the agent claims (`account_type`, `agent_owner`, name suffix).                                                                                                                                                       | Client flag `allow_agents` (default off). A metadata-document client gets agents only for `AGENT_RESOURCE_URLS`.                                                                                                    |

### Owner responsibility

The owner answers for what the agent does with its groups and its address. The owner should
pick the fewest groups the agent needs, pause or delete agents that are no longer used, and
approve only a code they were expecting from their own agent. An approval gives the agent its
own rights, never the owner's.

### Group rules

- An agent holds only groups that agents may hold. A group is open to agents when
  `agents_allowed` is `true`. A group created through the admin API or the web is `false` (agents
  not allowed) unless its creator sets the flag; an existing group keeps what it has. When the flag
  is `null`, the name rule decides: a name part (split on `/ . _ @ -`) that is `admin`, `admins`,
  `superuser` or `owner` closes the group.
  The group `admin` is never open to agents, whatever the flag says.
- Picks are not expanded through group rules. An agent gets exactly the groups picked, and only
  while the owner still holds them.
- Effective groups are worked out again every time claims are issued, so a lost group goes at
  the next refresh.
- When a group stops being open to agents, or is deleted, the sessions of the agents that held
  it end with back-channel logout.
- No route adds an agent to a person's group: the admin API, the group create route, the account
  page, and the MCP tools all refuse it with `409 agent_account`. Migration 023 adds a database
  trigger that refuses `user_groups` and `admin_tokens` rows for an agent, as a last check.

### Fail-closed clients

- A client refuses agents unless `allow_agents` is true. The check runs at code issue, refresh,
  userinfo and `prompt=none`, so a client that does not accept agents never sees one.
- A metadata-document client (an https `client_id`) describes itself, so its own word does not
  count. It gets agents only for the resources listed in `AGENT_RESOURCE_URLS`.
- Signing out with an agent's id_token: a web client that signed in with an agent passes that id_token as the hint, and oidc-provider then shows the owner "Do you want to sign out?" for the owner's own Tunnus session. Yes ends the owner's session, as it would for the owner. Tunnus does not change this: the agent's sign-in has no session of its own to end. Pausing the agent sends back-channel logout to the web clients it signed in to.
- `AGENT_BLOCKED_RESOURCE_URLS` refuses agents for a resource, whatever the client's flag says, and wins over `AGENT_RESOURCE_URLS`.
- The identity step after sign-in (see `docs/agent-accounts-plan.md`, "Sign-in 2") lets the person choose their own rights or an agent's. A choice of an agent is checked again at the resume, and a choice of "my own rights" is merged with the login, so it cannot pick up another account's result.

### Email address rules

- An agent's placeholder address (`agent-<id>@agents.invalid`) never appears in a token, a
  mail, an admin response or a sign-in. It is shown as `null`.
- An address counts only after the owner types the code mailed to it. A taken address gets the
  same answer as a new one, so the page does not reveal who has an account.
- An agent never signs in with its address.
- `AGENT_EMAIL_DOMAINS` limits which domains a new address may use.
- Administrators cannot set an agent's address. Deleting the agent frees the address.

### Continue-as session isolation

The owner's browser can connect an application as one of the owner's agents. The authorization
uses a separate result key and a throwaway session for that one request. The owner's session row
and cookie are not changed. The checks run again at resume, from the database. A failed check
gives `access_denied`, and a request that would open a new prompt is refused. Choices are limited
per IP by `RATE_LIMIT_CONTINUE_AS_PER_IP_PER_MINUTE`.

### Logout order

Back-channel logout goes out before the sessions are revoked. A disable, a delete, a pause, a
group removal and an address change all follow this order, and the revoke runs again
after the logout. Deleting a person sends a logout for the person and for each agent before the rows
go. Inactivity cleanup does the same.

### Audit events

All agent events are audited with the owner as actor (`actor_user_id`) and the agent as target.
No event holds an address or a code.

| Action                         | Written when                               | Details                               |
| ------------------------------ | ------------------------------------------ | ------------------------------------- |
| `user.agent_created`           | the owner creates an agent                 | `groups` (names)                      |
| `user.agent_renamed`           | the owner renames an agent                 | none                                  |
| `user.agent_groups_changed`    | the owner changes the groups               | `added`, `removed` (names)            |
| `user.agent_renewed`           | the owner renews an agent                  | none                                  |
| `user.agent_paused`            | the owner pauses an agent                  | none                                  |
| `user.agent_resumed`           | the owner resumes an agent                 | none                                  |
| `user.agent_deleted`           | the owner deletes an agent                 | none                                  |
| `user.agent_email_requested`   | the owner asks for an address              | none                                  |
| `user.agent_email_confirmed`   | the owner confirms an address              | none                                  |
| `user.agent_email_removed`     | the owner removes an address               | none                                  |
| `user.agent_login_approved`    | the owner approves an agent's sign-in code | `client_id`                           |
| `user.agent_login_code_failed` | a wrong approval code is typed             | none (counts the owner's wrong codes) |

Administrator actions on agents are audited as ordinary admin calls (`admin.updateUser`,
`admin.updateGroup`, and so on).

### Residual risks

- **Phishing for approval.** Someone can trick an owner into approving a code they made. The
  page says to approve only expected codes. The attacker then gets the agent's groups only.
- **Apps with their own sessions.** An application that keeps its own session keeps the groups
  it read at sign-in until that session ends. Tunnus sends logout for paused, deleted, removed
  and locked agents, but an app that ignores back-channel logout keeps working until then.
- **Owner loses a group.** The agent keeps the group until its next token refresh. The access
  token lives 1 hour, so the window is short. No logout is sent for this case.
- **Apps that link accounts by email.** An app that links accounts by address can be fooled when
  an address moves. If an agent's address is moved to another agent, or a deleted agent's address
  is reused, the new holder can be linked to the old account in that app. Apps that link by email
  should check `account_type` and `sub` first.

## Apps you are signed in to

The account page lists every app that has an unexpired grant for the person (`oidc_payloads`, type `Grant`), first-party apps included. Several grants of one app make one row. The row shows the app name, its access in plain words (the scopes, and the addresses of MCP servers it may use, shown without links), and the date the access was given (the newest grant's issue time). Staff also get a link to choose how names are shown for an app that reaches the admin MCP.

Ending access (`POST /account/apps/revoke`, checked for the page's CSRF token) deletes the app's grants and the tokens that belong to them, for that person only, and sends back-channel logout to the app. The app can ask again at its next sign-in, and an app's own open session may last until that app checks again. The page shows no "last sign-in" per app: Tunnus keeps only the person's last sign-in, not one per app.

## Invited accounts

Invited people may have no address and no staff role (see [`invitations-plan.md`](invitations-plan.md)
and, for owners, [`invitations.md`](invitations.md)). This section says what the threats are and
what limits them.

- **A forwarded link.** A link is a bearer secret: whoever has it can join until it expires, is used
  up or is revoked. It is 32 random bytes, stored only as an HMAC, shown once and never logged. A link
  for one person is single-use and needs no approval, so a link forwarded before it is used gives the
  account to the forwarder, with the link's groups. Links for several people wait for approval by
  name, which is the check against a forwarded multi-use link. Keep links short-lived (`INVITE_DEFAULT_DAYS`,
  `INVITE_MAX_DAYS`).
- **A leader takes over an account.** A leader can make a sign-in link for a person they may help.
  The limits: the leader must hold every group the person holds; no administrator, no member of the
  group `admin`, and no account with an address (except a reactivation of an account disabled for
  inactivity) can be the target; the link lasts 24 hours and works once; the person's old passkeys
  are removed, their sessions and their agents' sessions end, and back-channel logouts are sent. The
  link and its use are audited with ids only. The residual risk is the trust placed in the leader
  role, so choose the leaders with that in mind, and review the audit trail.
- **A shared phone.** A passkey on a shared device signs that device in. An account cookie lasts up to
  an hour and cannot be revoked row by row. A recovery sets `sessions_valid_from`, so a cookie from
  before it is refused. Known gap, open: an administrator removing passkeys or revoking a person's
  sessions does not end an account cookie, which lasts until it expires. Tell people to sign out on
  shared devices.
- **Deleting your own account.** The page needs a fresh proof in the same browser (a passkey or an
  emailed code, within ten minutes), the CSRF token, the same-origin check and a ticked box. A
  stolen session without the fresh proof cannot delete the account. Administrators cannot use it. The
  deletion is audited as `user.deleted_self` with the id only. Subscribers receive `user.deleted` with
  reason `admin` (the contract documents only `admin` and `inactive`).
- **Accounts left behind.** Invited accounts with no sign-in for the period are disabled, then
  deleted (see [`deployment.md`](deployment.md#invitations)). Warnings go to an address only; a person
  without one is visible to the leaders who may help them as a date. A disabled account's marker can
  only be set by the inactivity rule, so an administrator's decision is never overridden by it.
- **What is logged.** Names, addresses, purposes, links and codes are never logged or audited. Audit
  rows and log lines carry ids and actions only.

## Other points

- Responses for known and unknown addresses are the same. Mail sending runs in
  the background, so the response does not reveal whether a mail was sent.
- Mail provider errors are audited with the error name only. Audit details
  hold no addresses.
- Pages are served with a strict Content-Security-Policy and no scripts.
- Refresh tokens rotate, and disabling or deleting a user ends its sessions and
  revokes its tokens.
