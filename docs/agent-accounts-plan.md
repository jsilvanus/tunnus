# Agent accounts: design and build phases

Status: approved, being built in phases. Checked against Tunnus 0.15.0 and oidc-provider 9.13.3.

## Goal

A person can create accounts for their software agents. An agent signs in as itself, with rights its owner chose, and never with the owner's own identity.

## Rules

1. An agent is a row in `users` with its own id (`sub`) and exactly one owner, who is a person. Agents cannot own agents.
2. An agent has no mailbox, sign-in code, TOTP, phone or admin token, and `is_admin` is always false.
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

`groups.agents_allowed boolean NULL`. True or false is an admin's explicit choice. NULL means the name rule decides: a group is refused when one of its name parts (split on `/ . _ @ -`) is `admin`, `admins`, `superuser` or `owner`. The group named exactly `admin` is refused even when the column says true, because the account pages treat it as Tunnus admin.

`agent_logins`: approval requests. Interaction uid, HMAC of the code, client id, created and expiry times, `approved_agent_id`, `approved_by`, `consumed_at`.

`users.email` is `NOT NULL UNIQUE`, and the admin API orders and pages by it. Agents therefore store the internal placeholder `agent-<id>@agents.invalid`. It is never sent in a claim, never mailed, and never accepted at sign-in.

## Groups: no expansion through group rules

Group rules can make one group imply others. The owner's list on the page is their effective groups, implied ones included. The agent gets exactly the ticked groups and nothing implied by them. Otherwise ticking a harmless group could bring an admin group with it.

## Claims

| Claim                                     | Value for an agent                                              | When                                               |
| ----------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------- |
| `sub`                                     | the agent's own id                                              | always                                             |
| `account_type`                            | `"agent"` (absent for people)                                   | always, in ID token, userinfo and JWT access token |
| `agent_owner`                             | `{ "sub": "<owner id>" }`, plus `name` with the `profile` scope | always                                             |
| `name`                                    | `<agent name> (agent)`                                          | `profile` scope                                    |
| `groups`                                  | effective groups as above                                       | as for people                                      |
| `email`, `email_verified`, `phone_number` | absent                                                          |                                                    |

- The suffix in `name` is deliberate: an application that knows nothing about agents still shows that the user is one.
- Never put the owner's email in an agent's token. Applications that link accounts by email would sign the agent in as the owner.
- `act` (RFC 8693) is not used. It describes someone acting inside another person's identity; here the agent is the subject.

## Which clients accept agents

New client metadata `allow_agents`, default false, handled like `allow_anonymous`. Many applications give every signed-in user some access, so "no groups" alone is not protection.

Enforce it in two places:

- `createFindAccount`: return undefined for an agent when `ctx.oidc.client` does not allow agents. This covers codes, refresh tokens and userinfo.
- A check in the login prompt policy with error `access_denied`. Without it a `prompt=none` request skips the "continue as" page.

Clients identified by a metadata document (CIMD) describe themselves, so their own word does not count. For them an agent is allowed only when the requested resource is listed in `AGENT_RESOURCE_URLS` (default empty).

## Sign-in 1: the agent's own browser

The code goes from the agent's screen to the owner, not the other way:

1. The agent opens an application and reaches the Tunnus sign-in page. If the client allows agents, there is a "Sign in as an agent" button.
2. The page shows an 8-character code and the address of the approval page. The code lives 10 minutes. The page refreshes itself (meta refresh, no script) and also has a "Continue" button.
3. The agent tells its owner the code. The owner opens `/account/agents/approve` in their own signed-in browser and types it.
4. The owner sees the application's name and the time, picks the agent and approves.
5. The agent's page continues through the normal `finishLogin`.

Why this direction: nothing secret passes through a chat, and many agents are not allowed to type sign-in codes. The approval works only in the browser that showed the code, because it is tied to that browser's interaction cookie, and only once.

The remaining risk is someone tricking the owner into approving a stranger's code. The page therefore says to approve only a code you were expecting. An approval can only ever give the agent's rights, never the owner's.

After this the browser has an ordinary Tunnus session (`SESSION_TTL_DAYS`, sliding), so other allowed applications open without a new code.

## Sign-in 2: APIs and MCP

- If the agent uses its own browser for the OAuth step, sign-in 1 already covers it.
- If the owner connects the MCP client in their own browser, the "Continue as" page also offers their agents. The tokens are then issued to the agent.

The second case needs care. In oidc-provider, finishing a login with a different account than the session's posts the end-session form, which would sign the owner out. Use the technique that anonymous sign-in already uses: a separate result key (`agent`) and a throwaway session for that one authorization. Offer the choice only when the request has `offline_access` or `mcp`, because other tokens are tied to a session that will not exist.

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

| Variable              | Default | Meaning                                         |
| --------------------- | ------- | ----------------------------------------------- |
| `AGENTS_ENABLED`      | `false` | Turns the feature on                            |
| `AGENT_OWNER_GROUPS`  | empty   | Who may create agents; empty = every person     |
| `AGENT_MAX_PER_OWNER` | `10`    |                                                 |
| `AGENT_DEFAULT_DAYS`  | `90`    | Expiry for a new or renewed agent               |
| `AGENT_RESOURCE_URLS` | empty   | Resources agents may reach through CIMD clients |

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

### Phase 5: connect as an agent from the owner's browser

- First prove the throwaway session with a test: a non-first-party client that shows the consent screen, then code, token and refresh. Stop and ask for a review if the owner's session changes at all.
- Then the choice on the "Continue as" page.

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
