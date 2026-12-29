# Agent accounts: design and build phases

Status: built in Tunnus 0.16.0 (all six phases, with the optional email address and continue-as). Checked against oidc-provider 9.13.3.

## Goal

A person can create accounts for their software agents. An agent signs in as itself, with rights its owner chose, and never with the owner's own identity.

## Rules

1. An agent is a row in `users` with its own id (`sub`) and exactly one owner, who is a person. Agents cannot own agents.
2. An agent has no sign-in code, TOTP, phone or admin token, and `is_admin` is always false. It may have an email address (see "Optional email address"), but never signs in with it.
3. The owner picks its groups one by one. None are picked by default, and default groups are not added.
4. Effective groups = picked groups that the owner still has and that agents may hold. This is worked out every time claims are issued.
5. An agent works only while its owner's account is active. Deleting the owner deletes the agents.
6. An agent can sign in only to clients that allow agents (`allow_agents`, default false).
7. Tokens say that the account is an agent and who owns it.
8. The whole feature is off until `AGENTS_ENABLED=true`.

## Data model (migration 019)

`users`:

- `account_type text NOT NULL DEFAULT 'person' CHECK (account_type IN ('person','agent'))`
- `owner_user_id uuid REFERENCES users(id) ON DELETE CASCADE`, indexed
- check: owner is set exactly when the type is `agent`
- check: an agent is never `is_admin`

`agent_groups (agent_id, group_id, granted_at)`, primary key on the pair, both cascading. Picks are kept out of `user_groups`, so the staff directory and group member lists do not start listing agents.

`groups.agents_allowed boolean NULL`. True or false is an admin's explicit choice. A group created through the admin API (`POST /groups`) or the web stores `false` when the creator gives no flag, so agents are not allowed until someone says so; the same holds for a group created by a commit-list entry. An explicit `null` stores NULL, and the name rule decides: a group is refused when one of its name parts (split on `/ . _ @ -`) is `admin`, `admins`, `superuser` or `owner`. Existing groups were not changed by this default (no migration). The group named exactly `admin` is refused even when the column says true, because the account pages treat it as Tunnus admin.

`agent_logins`: approval requests. Interaction uid, HMAC of the code, client id, created and expiry times, `approved_agent_id`, `approved_by`, `consumed_at`.

`users.email` is `NOT NULL UNIQUE`, and the admin API orders and pages by it. Agents therefore store the internal placeholder `agent-<id>@agents.invalid`. The placeholder is never sent in a claim, never mailed, and never accepted at sign-in. A confirmed address replaces it.

## Groups: no expansion through group rules

Group rules can make one group imply others. The owner's list on the page is their effective groups, implied ones included. The agent gets exactly the ticked groups and nothing implied by them. Otherwise ticking a harmless group could bring an admin group with it.

## Claims

| Claim                     | Value for an agent                                              | When                                               |
| ------------------------- | --------------------------------------------------------------- | -------------------------------------------------- |
| `sub`                     | the agent's own id                                              | always                                             |
| `account_type`            | `"agent"` (absent for people)                                   | always, in ID token, userinfo and JWT access token |
| `agent_owner`             | `{ "sub": "<owner id>" }`, plus `name` with the `profile` scope | always                                             |
| `name`                    | `<agent name> (agent)`                                          | `profile` scope                                    |
| `groups`                  | effective groups as above                                       | as for people                                      |
| `email`, `email_verified` | absent, or the agent's own confirmed address and `true`         | `email` scope                                      |
| `phone_number`            | absent                                                          |                                                    |

- The suffix in `name` is deliberate: an application that knows nothing about agents still shows that the user is one.
- Never put the owner's email in an agent's token. Applications that link accounts by email would sign the agent in as the owner.
- `act` (RFC 8693) is not used. It describes someone acting inside another person's identity; here the agent is the subject.

## Optional email address

Some applications refuse a sign-in without an email. The owner can therefore give an agent its own address, for example a plus-address of a mailbox they can read.

- The address is stored in `users.email` in place of the placeholder. The existing unique constraint then guarantees that no person and no other agent has the same address, also when two requests race. Addresses are compared after trimming and lowercasing, as everywhere else.
- It must be confirmed first. The owner asks for it on the agent's page, a code goes to the address, and the owner types the code on the same page. Until then the agent keeps its old address, or none. Changing it works the same way. Removing it takes effect at once.
- A pending address is kept in `agent_email_requests` (migration 021): one per agent, an HMAC of the code, 10 minutes, a limited number of attempts. The normal limits on sent codes apply, per address and per sender, so the form cannot be used to flood a mailbox.
- The page does not tell whether an address is already in use, because that would reveal who has an account. The answer is always the same: the notice "Confirm the address below.", and the pending block "If the address can be used, a code was sent to it. Type the code here.". No code is sent for a taken address. A code that is confirmed after the address was taken gives the same general error as a wrong code.
- An agent can never sign in with it. Sign-in, sign-up, resending and TOTP treat the address as unavailable: no code is sent and no account is created, and the page looks the same as for any other address that may not sign in.
- Administrators cannot set or change an agent's address, because that would skip the confirmation.
- `AGENT_EMAIL_DOMAINS` (default empty, any domain) limits which domains a new address may use. It matches the domain exactly.
- Deleting the agent removes the address, and it becomes free.

## Which clients accept agents

New client metadata `allow_agents`, default false, handled like `allow_anonymous`. Many applications give every signed-in user some access, so "no groups" alone is not protection.

Enforce it in two places:

- `createFindAccount`: return undefined for an agent when `ctx.oidc.client` does not allow agents. This covers codes, refresh tokens and userinfo.
- A check in the login prompt policy with error `access_denied`. Without it a `prompt=none` request skips the "continue as" page.

Clients identified by a metadata document (CIMD) describe themselves, so their own word does not count. For them an agent is allowed only when the requested resource is listed in `AGENT_RESOURCE_URLS` (default empty).

## Sign-in 1: the agent's own browser

The code goes from the agent's screen to the owner, not the other way:

1. The agent opens an application and reaches the Tunnus sign-in page (the email page). If the client allows agents, there is a "Sign in as an agent" button there. The "Continue as" page has no such button; an agent in its own browser has no owner session, so it gets in only from this page.
2. The page shows an 8-character code and the address of the approval page. The code lives 10 minutes. The page refreshes itself (meta refresh, no script) and also has a "Continue" button.
3. The agent tells its owner the code. The owner opens `/account/agents/approve` in their own signed-in browser and types it.
4. The owner sees the application's name and the time, picks the agent and approves.
5. The agent's page continues through the normal `finishLogin`.

Why this direction: nothing secret passes through a chat, and many agents are not allowed to type sign-in codes. The approval works only in the browser that showed the code, because it is tied to that browser's interaction cookie, and only once.

The remaining risk is someone tricking the owner into approving a stranger's code. The page therefore says to approve only a code you were expecting. An approval can only ever give the agent's rights, never the owner's.

After this the browser has an ordinary Tunnus session (`SESSION_TTL_DAYS`, sliding), so other allowed applications open without a new code.

## Sign-in 2: APIs and MCP

- If the agent uses its own browser for the OAuth step, sign-in 1 already covers it.
- If the owner connects the MCP client in their own browser, the sign-in offers their agents. The tokens are then issued to the agent.

**Sign-in 2 (identity step).** After a fresh sign-in (emailed code, mailed link, passkey, new account) and after "Continue as", a new interaction prompt `identity` (`requestable: false`, between `login` and `consent`) asks whose rights the application gets: the person (`POST /interaction/:uid/self`, which merges with the login result so the sign-in goes on to consent instead of looping) or one of the owner's usable agents (`POST /interaction/:uid/as-agent`). The step appears only when the request qualifies (below), the owner is a usable person, and the owner has an active agent, or the request has `mcp` and the owner may create one. It does not appear for `prompt=none`, for an agent's own session, or for a client that does not accept agents. The "Continue as" page neither lists agents nor offers "Sign in as an agent"; "Sign in with another account" from it opens the sign-in page, which keeps the agent button. A `max_age` or `prompt=login` request does not get the step. The identity page lists each agent's groups (at most four, then "and N more"). An agent's answer never carries the owner's `login` result. The step is shown with `offline_access` or `mcp` or neither: an ordinary request can end with an agent. The identity page shows the person's name and "All my own rights" first, then each agent with its rights (group descriptions when set, else group names), one per line.

"Create a new agent" on the identity step (only when the owner may create agents) opens `GET /interaction/:uid/create-agent`. That route remembers the sign-in in a sealed cookie for 10 minutes (`src/web/agentReturn.js`, path under `/account`) and opens the agent form on the account page. After the agent is created, the account page sends the person back to the same identity step, where the new agent is listed. Only an interaction id is stored, and the way back is always built from it, so no free URL can be a target. A sign-in that has expired gets the usual "start again" page.

`AGENT_BLOCKED_RESOURCE_URLS` (empty by default) lists resources that never get an agent, whatever the client says. It is enforced in `clientAcceptsAgents`, so sign-in, refresh and userinfo all follow it, and it wins over `AGENT_RESOURCE_URLS`.

The second case needs care. In oidc-provider, finishing a login with a different account than the session's posts the end-session form, which would sign the owner out. Use the technique that anonymous sign-in already uses: a separate result key (`agent`) and a throwaway session for that one authorization. The throwaway session is not stored, so a code bound to it would be refused: `expiresWithSession` returns false for an agent's result, which stops the code being bound to a session. It does not keep the session out of storage. Other tokens need no session, so a request without `offline_access` or `mcp` may end with an agent too.

How it works:

- The choice posts to `/interaction/:uid/as-agent`. The result it stores is `{ agent: { accountId, consented: true }, consent: {} }`. A first-party client finishes at once. Any other client first shows a consent page that names the agent, not the owner's account.
- The request must qualify: the owner's session is a usable person, the client accepts agents, `prompt` does not include `login`, and `response_type` is `code`. oidc-provider keeps `offline_access` only with `prompt=consent`, so a plain request that asks for it is not offered the choice. `mcp` needs no prompt. `id_token_hint`, `claims`, `authorization_details`, and a `max_age` that the owner's login is past are refused too, because each would make oidc-provider ask again.
- The resume checks everything again, from the database: the owner's session and account, the agent's owner and state, the client, and the rule above. A failed check replaces the interaction's result with `access_denied`. The session the resume then uses has no account, so the owner's session is never a fallback.
- A continuation never creates a new prompt. If one were about to be created, the request ends with `access_denied` instead (`refuseNewInteraction` in `src/oidc/provider.js`).
- The choice leaves the owner's session as it is. The authorization request that shows the continue page already writes the client's entry into the owner's session `authorizations` (oidc-provider's own bookkeeping, the same for any sign-in), so that write is the baseline, not the choice.
- Choices are limited per IP by `RATE_LIMIT_CONTINUE_AS_PER_IP_PER_MINUTE` (default 20). Every refusal gets the same answer, so a forged form cannot tell another person's agent from an unknown one.
- The audit trail names the owner as the actor of `user.agent_login_approved` (with `via: continue_as`), and the agent's last login is updated. The owner's last login is not.

Access tokens live 1 hour, as today, and refresh tokens 30 days. Each refresh works out the groups and the owner's status again.

What "worked out again" does not cover: an application with its own session keeps the groups it read at sign-in until that session ends. This is already so for people. For agents, Tunnus sends a back-channel logout when the owner pauses the agent or removes a group.

## Lifecycle

- **Expiry:** an agent gets `disables_at` 90 days ahead by default (`AGENT_DEFAULT_DAYS`). The owner can renew it with one click. The existing auto-disable job handles the rest.
- **Pause and delete:** the owner can do both at any time. Both revoke sessions and tokens and send back-channel logouts.
- **Admin disable locks the agent:** when an administrator sets an agent's status to `disabled` (also when it was already paused), `admin_locked` is set. The owner cannot resume or renew a locked agent (403 `admin_locked`), and the scheduled reactivation skips it. Only an administrator setting it to `active` clears the lock. The owner may still rename, change its groups or delete it. People never have the lock.
- **Owner disabled** by an admin, on a schedule, or by date: revoke the agents' sessions as well. Their own status is left alone, so they return with the owner.
- **Owner deleted:** `deleteUserAccount` deletes the agents first, one by one, so that a `user.deleted` event goes out for each. A plain database cascade would skip the events.
- **Inactivity:** agents get no warning mail. An agent's activity does not count as its owner's.
- **Subject lookup:** an agent whose owner is disabled is reported as `disabled`.

## Settings

| Variable                      | Default | Meaning                                                                                      |
| ----------------------------- | ------- | -------------------------------------------------------------------------------------------- |
| `AGENTS_ENABLED`              | `false` | Turns the feature on                                                                         |
| `AGENT_OWNER_GROUPS`          | empty   | Who may create agents; empty = every person                                                  |
| `AGENT_MAX_PER_OWNER`         | `10`    |                                                                                              |
| `AGENT_DEFAULT_DAYS`          | `90`    | Expiry for a new or renewed agent                                                            |
| `AGENT_RESOURCE_URLS`         | empty   | Resources agents may reach through CIMD clients                                              |
| `AGENT_EMAIL_DOMAINS`         | empty   | Domains allowed for agent addresses; empty = any                                             |
| `AGENT_BLOCKED_RESOURCE_URLS` | empty   | Resources that never get an agent, whatever the client says; wins over `AGENT_RESOURCE_URLS` |

## Build phases

One pull request per phase, in order, because they touch the same files. Every phase keeps lint, typecheck and all tests green, and changes nothing visible while `AGENTS_ENABLED` is false.

### Phase 1: accounts and claims

- Migration 019, settings, and `src/agents.js`: create, rename, set groups, renew, pause, delete, list by owner, effective groups.
- `loadUser` returns `account_type`, the owner, and computed groups for agents. `createFindAccount` and the JWT customizer in `src/oidc/provider.js` add the claims. `account_type` and `agent_owner` go under the `openid` scope in the claims configuration.
- `findUserByEmail` ignores agents.
- Owner disable, auto-disable and delete reach the agents. `src/jobs/cleanup.js` never warns agents. `lookupSubjects` checks the owner.

Tests: a picked group disappears when the owner loses it; an implied admin group never appears; a disabled owner stops a refresh; deleting an owner queues one event per account; no token ever contains the placeholder address.

### Phase 2: which clients accept agents

- `allow_agents` in `src/clients/validate.js`, `src/clients/store.js`, `openapi.yaml` and the client CLI.
- The two enforcement points above, and a page saying "This application does not accept agent accounts".

Tests: refused by default for code, refresh and `prompt=none`; CIMD follows `AGENT_RESOURCE_URLS` only.

### Phase 3: the owner's pages

- `/account/agents`: list, create, edit groups, renew, pause, delete, with CSRF as on the other account forms. Texts in fi, sv and en.
- `resolveAccount` must refuse agents. It accepts any Tunnus session today, so an agent's browser could otherwise open the account pages. Show a short "managed by its owner" page.

Tests: a person cannot see or change another person's agents; a forged group id is refused; an agent session gets none of the `/account` actions.

### Phase 4: browser approval

- `agent_logins`, the code page, the approval page, cleanup of expired rows, and a limit on wrong codes per owner.

Tests: full flow with two cookie jars; wrong, expired and reused codes; approval used from another browser; approval of someone else's agent.

### Phase 4b: optional email address

- Everything under "Optional email address", with migration 021.

Tests: the claim appears only after confirming; a taken address (person or agent, other letter case) is refused without saying so; sign-in, sign-up, resend and TOTP with an agent's address send nothing and create nothing; a race between two confirmations of one address; the old address stays until the new one is confirmed; the domain limit; deleting the agent frees the address.

### Phase 5: connect as an agent from the owner's browser

- The proof test comes first: a non-first-party client with the choice, consent, code, token, refresh and userinfo. It checks that the tokens are the agent's and that the owner's session row and cookie stay the same from the continue page to the end. It also checks that the owner is still signed in at another client and on `/account`.
- The choice on the "Continue as" page, with its consent step, the checks at the resume, and the refusals listed under "Sign-in 2".

### Phase 6: administration, documents, release

- Admin API and CLI: filter users by `account_type`, show the owner, set `agents_allowed` on groups. User lists show people only unless asked. Refuse adding an agent to `user_groups`, making it admin, or giving it an admin token.
- Audit events: agent created, groups changed, approved, paused, deleted, with the owner as the actor.
- Metrics count people and agents separately. Update the security notes and the privacy notice template.
- Release 0.16.0.

### Later, only if needed

Device authorization (RFC 8628) for scripts with no browser at all. The library supports it, and the same approval page can serve it.

## Not included

- Agents acting inside the owner's own identity.
- Shared agents with several owners. A service that belongs to nobody is a service client, as today.
- Long-lived API keys for agents.

## How to use (for owners)

1. Sign in to Tunnus and open your account page. The "Your agents" section lists your
   agents. It appears only when the service has turned agents on and you may own them.
2. Choose "Create agent", give it a name, and tick the groups it needs. You can pick only
   groups you hold that agents may hold. A new agent has no groups until you pick them, so
   pick as few as you can.
3. To sign in an agent from its own browser, the agent shows an 8-character code. Open
   `/account/agents/approve` in your signed-in browser, type the code and approve it. Approve
   only a code you were expecting from your own agent. The approval gives the agent its own
   groups, never yours.
4. To give the agent an address of its own, ask for it on the agent's page. A code is mailed
   to that address. Type the code on the same page. Removing the address takes effect at once.
5. To connect an app or an MCP client as one of your agents from your own browser, start its
   sign-in in that browser while you are signed in. Choose "Continue" on the "Continue as" page;
   the identity step then lists your agents: pick the agent, then confirm on the consent page. The app then uses the agent's
   account, not yours, with the agent's groups.
6. Pause stops an agent at once, and resume starts it again. Renew extends the expiry by the
   default number of days. An agent past its expiry must be renewed before it can be resumed.
7. Delete removes the agent and ends its sessions. Deleting your own account deletes all your
   agents.

If an administrator locks an agent, you cannot resume or renew it. Ask an administrator.
