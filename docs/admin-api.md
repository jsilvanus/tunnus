# Admin API: design and implementation notes

Phase 3 of [`TODO.md`](TODO.md). The contract is [`../openapi.yaml`](../openapi.yaml);
this document records the decisions behind it and the internal structure
the code follows. Where they differ, `openapi.yaml` wins for the wire
format and this document wins for behaviour the spec cannot express.

## Decisions

| Topic                  | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Why                                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Mount point            | `<issuer>/admin/api/v1`, mounted in the issuer router before `provider.callback()`                                                                                                                                                                                                                                                                                                                                                                                                                            | Same path-prefix rule as the rest of Tunnus                                                       |
| Spec                   | OpenAPI 3.1 (`openapi.yaml` at the repo root), JSON Schema 2020-12                                                                                                                                                                                                                                                                                                                                                                                                                                            | Phase 4 generates the CLI and MCP server from it                                                  |
| Routing                | Routes are registered **from the spec**: one route per `operationId`, mapped to a handler of the same name. Startup fails if an operation has no handler or a handler has no operation                                                                                                                                                                                                                                                                                                                        | The API cannot drift from the spec                                                                |
| Validation             | Ajv 8 (`ajv/dist/2020.js`) + `ajv-formats`; spec parsed with `yaml`. Path and query parameters are coerced to their schema types; unknown query parameters and unknown body properties are rejected; defaults from the spec are applied                                                                                                                                                                                                                                                                       | Small, well-known, no framework lock-in                                                           |
| Response validation    | On when the app is built with `validateResponses: true` (tests always) or `ADMIN_VALIDATE_RESPONSES=true`. A mismatch is logged and returned as `500 internal`                                                                                                                                                                                                                                                                                                                                                | Catches spec drift in CI without costing production                                               |
| Errors                 | `{ "error": { "code", "message", "details"? } }`; codes listed in the `Error` schema. Validation errors list `{ path, message }` details                                                                                                                                                                                                                                                                                                                                                                      | One shape for CLI and MCP to render                                                               |
| Paging                 | `limit` (1–200, default 50) and an opaque `cursor`; responses carry `next_cursor` (null on the last page). Cursor is the last row's sort key, sealed with AES-256-GCM under a key derived from the key-encryption secret and base64url-encoded (opaque to clients; a plain or altered cursor gets 400)                                                                                                                                                                                                        | Stable under inserts, no `OFFSET` scans                                                           |
| Sort orders            | users and members by email with no-address accounts last (`ORDER BY email NULLS LAST, id`; cursors from before sealing are refused with 400), groups by name, audit events by id descending, keys newest first                                                                                                                                                                                                                                                                                                | Predictable CLI output                                                                            |
| Ids                    | Users and tokens by UUID, groups by integer id. Group names contain `/`, so they are not used in paths; `GET /groups?name=` finds one by name                                                                                                                                                                                                                                                                                                                                                                 | Avoids encoded slashes in paths                                                                   |
| Admin tokens           | `tun_` + 32 random bytes base64url (43 chars). Stored as SHA-256 hex in `admin_tokens.token_hash` (unique). Default lifetime 90 days, maximum 365                                                                                                                                                                                                                                                                                                                                                             | A recognisable prefix helps secret scanners; the token is high-entropy, so a plain hash is enough |
| Token validity         | Not revoked, not expired, user `active` and `is_admin`. Checked on every request; `last_used_at` updated at most once a minute                                                                                                                                                                                                                                                                                                                                                                                | Disabling or demoting a user cuts off their tokens immediately                                    |
| Failed auth            | `401 unauthorized` with `WWW-Authenticate: Bearer`; audited as `admin.auth_failed` with a reason (`missing`, `malformed`, `unknown`, `expired`, `revoked`, `not_admin`, `disabled`). More than 20 failures from one IP in 10 minutes gives `429 rate_limited` for requests without a valid token (in memory, not audited); a valid token is always accepted                                                                                                                                                   | Visible brute-force attempts without unbounded audit growth                                       |
| Auditing               | Every authenticated call is audited, reads included: action `admin.<operationId>`, actor = the token's user, `details.status` = HTTP status, plus handler details. Written before the response is sent. Exception: an internal read (a GET the MCP server makes in process only, to check or describe staged entries; set on the in-process request, never by a header) is not audited                                                                                                                        | The plan requires every admin call to be audited; admin traffic is low                            |
| Personal data in audit | Never email addresses or display names in `details`; for user changes record the changed field **names** (`details.fields`) and status/admin flags. Group names and key ids are fine                                                                                                                                                                                                                                                                                                                          | Plan: audit rows keep only the `sub`                                                              |
| Session revocation     | `revokeUserSessions(pool, userId)`: `DELETE FROM oidc_payloads WHERE payload->>'accountId' = $1`. This removes sessions, grants, authorization codes, access and refresh tokens. Indexed by an expression index                                                                                                                                                                                                                                                                                               | Every oidc-provider model tied to a user carries `accountId` at the top level                     |
| Disable                | `status: disabled` → revoke sessions, set `revoked_at` on the user's admin tokens. `findAccount` already refuses disabled users                                                                                                                                                                                                                                                                                                                                                                               | Plan: disabling ends sessions and revokes refresh tokens                                          |
| Delete                 | Back-channel logout to the user's clients (and each agent's), then revoke, then delete the user (memberships and admin tokens cascade). Audit rows keep the user id                                                                                                                                                                                                                                                                                                                                           |
| Address required       | A user with no address (`email` null, `joined_by_invite` true) cannot be made an admin (`PATCH` `is_admin: true`) or have TOTP enabled (`POST` `…/totp`): `409 email_required`. `email` is `null` in responses for such a user, and `joined_by_invite` is always present (required)                                                                                                                                                                                                                           | Admins need an address to recover the account; `email_required` is listed in the `Error` schema   |
| Last admin             | Any change that would leave zero active admins (disable, demote, delete) fails with `409 last_admin`                                                                                                                                                                                                                                                                                                                                                                                                          | Prevents lock-out; `tunnus-admin bootstrap` is the recovery path                                  |
| Default groups         | `DEFAULT_GROUPS` are created at start (`ensureDefaultGroups`). `is_default` is derived from configuration, not stored. They cannot be deleted or renamed (`409 default_group`); members can be removed                                                                                                                                                                                                                                                                                                        | Renaming would silently break the next start                                                      |
| Group changes          | Take effect in the `groups` claim at the next token refresh, userinfo call or sign-in; no session revocation                                                                                                                                                                                                                                                                                                                                                                                                  | Same as any claim change                                                                          |
| Invitable groups       | `invitable` (boolean, default false) on a group says leaders may give it through an invitation. `invitable: true` on a name with a privileged part (`admin`, `admins`, `superuser`, `owner`) is `409 group_not_invitable`, also when a rename would make such a name. Closure checks happen when an invitation is made (docs/invitations-plan.md)                                                                                                                                                             | Privileged groups never reach a leader's invitation                                               |
| Invitations            | `GET /invitations` lists every leader's invitations, newest first, paged on (created_at, id); `DELETE /invitations/{id}` revokes (final, idempotent, `204`). Never the link token, only its HMAC is stored. Both are left out of the MCP server (`x-tunnus-mcp: false`); the revoke is `x-tunnus-destructive`                                                                                                                                                                                                 | Links are bearer secrets                                                                          |
| Keys                   | One `active`, one `next`, and `retired` keys published until `published_until`. Grace `KEY_RETIRED_GRACE_DAYS`, default 7                                                                                                                                                                                                                                                                                                                                                                                     | ID and access tokens live 10 minutes; 7 days covers long JWKS caches                              |
| Rotation               | In one transaction under `pg_advisory_xact_lock`: active → retired (`retired_at = now()`, `published_until = now() + grace`), next → active, create a new next. With no next key, create and promote one and warn `next_key_missing`                                                                                                                                                                                                                                                                          | Matches the plan's one-active-one-next model                                                      |
| Retire                 | `retired` key: `published_until = now()`. `next` key: retire unpublished and create a new next. `active`: `409 key_active`                                                                                                                                                                                                                                                                                                                                                                                    | Retire is the "remove from JWKS now" lever, for example after a leak                              |
| Applying key changes   | oidc-provider reads its keystore at construction, so the app keeps the provider in a holder and rebuilds it when the published key set changes: immediately after rotate or retire, and by polling every `KEY_RELOAD_INTERVAL_SECONDS` (default 60, `0` disables) so other replicas and grace expiry are picked up                                                                                                                                                                                            | Keeps a single process correct at once and several replicas correct within a minute               |
| Signing key choice     | JWKS order is active, next, retired; oidc-provider signs with the first matching key, so the active key signs                                                                                                                                                                                                                                                                                                                                                                                                 |                                                                                                   |
| Clients                | Clients live in `oidc_clients` (`CLIENTS_FILE` seeds them on start as `source: file`). `GET /clients` and `GET /clients/{id}` return metadata without secrets; `PUT /clients/{id}`, `PATCH /clients/{id}`, `POST /clients/{id}/secret`, `POST /clients/{id}/adopt`, and `DELETE /clients/{id}` manage them live. Writes bump `oidc_client_state.version` and emit `NOTIFY tunnus_clients`, so `providerHolder` rebuilds immediately without restart (polling `KEY_RELOAD_INTERVAL_SECONDS` stays as fallback) | Live client management without restarts or separate deployment secrets                            |
| Spec served            | `GET <issuer>/admin/api/v1/openapi.yaml` returns the spec without auth (outside the spec's operations)                                                                                                                                                                                                                                                                                                                                                                                                        | The phase 4 CLI can fetch it from the server it talks to                                          |
| Bootstrap              | `tunnus-admin bootstrap --email <addr> [--name] [--label] [--expires-days]` runs inside the container with `DATABASE_URL`. It runs migrations, creates the user or promotes an existing one (re-activating a disabled one), creates a token and prints it once on stdout. Allowed even when admins exist (it is the recovery path; anyone who can run it already has database access). Audited as `admin.bootstrap` with no actor                                                                             | Plan: first admin created from inside the container                                               |

## Data model changes (migration `003_admin.sql`)

```sql
CREATE TABLE IF NOT EXISTS admin_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  label text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS admin_tokens_user_idx ON admin_tokens (user_id);
ALTER TABLE signing_keys ADD COLUMN IF NOT EXISTS published_until timestamptz;
CREATE INDEX IF NOT EXISTS oidc_payloads_account_idx ON oidc_payloads ((payload->>'accountId'));
CREATE INDEX IF NOT EXISTS audit_events_actor_idx ON audit_events (actor_user_id, id);
CREATE INDEX IF NOT EXISTS audit_events_target_idx ON audit_events (target_type, target_id, id);
```

## New configuration

| Variable                      | Default | Purpose                                                         |
| ----------------------------- | ------- | --------------------------------------------------------------- |
| `KEY_RETIRED_GRACE_DAYS`      | `7`     | How long a retired key stays in JWKS                            |
| `KEY_RELOAD_INTERVAL_SECONDS` | `60`    | How often to check for key changes made elsewhere; `0` disables |
| `ADMIN_VALIDATE_RESPONSES`    | `false` | Validate admin API responses against the spec                   |

## Code layout

```
openapi.yaml                 the contract
bin/tunnus-admin.js          bootstrap command
src/adminTokens.js           generateToken, hashToken, createAdminToken, findTokenByValue
src/admin/spec.js            load + parse openapi.yaml, list operations
src/admin/validate.js        Ajv setup, per-operation request/response validators
src/admin/router.js          createAdminRouter: auth, validation, handler, audit, errors
src/admin/auth.js            bearer-token middleware + failed-auth limiter
src/admin/errors.js          AdminError
src/admin/paging.js          encodeCursor, decodeCursor, clampLimit
src/admin/handlers/index.js  merges the handler modules below
src/admin/handlers/me.js       getMe, listAdminTokens, createAdminToken, revokeAdminToken
src/admin/handlers/users.js    users + revokeUserSessions
src/admin/handlers/groups.js   groups + memberships
src/admin/handlers/keys.js     listKeys, rotateKeys, retireKey
src/admin/handlers/audit.js    listAuditEvents
src/clients/validate.js      Client metadata allowlist, URL checks, oidc-provider validation
src/clients/store.js         oidc_clients CRUD, AES-256-GCM secret encryption, CLIENTS_FILE seed sync, NOTIFY
src/clients/adminCli.js      tunnus-admin clients subcommands
src/admin/handlers/clients.js listClients, getClient, putClient, updateClient, rotateClientSecret, adoptClient, deleteClient
src/oidc/providerHolder.js   holds the current Provider, rebuilds it on key or client changes (LISTEN + poll)
```

### Handler contract

```js
/** @typedef {{
 *   req: import('express').Request,
 *   pool: import('pg').Pool,
 *   config: import('../config.js').Config,
 *   clients: Record<string, any>[],
 *   getClients?: () => Record<string, any>[],
 *   actor: { userId: string, tokenId: string },
 *   ip: string | null,
 *   params: Record<string, any>,   // validated and coerced
 *   query: Record<string, any>,    // validated, coerced, defaults applied
 *   body: any,                     // validated, defaults applied
 *   reloadKeys: () => Promise<void>,
 *   getProvider?: () => any,
 * }} HandlerContext */

/** @typedef {{
 *   status?: number,               // default 200; 204 sends no body
 *   body?: unknown,
 *   audit?: { targetType?: string, targetId?: string, details?: Record<string, unknown> },
 * }} HandlerResult */

// A handler: async (ctx) => HandlerResult. Throw new AdminError(status, code, message) for errors.
```

Timestamps are returned as ISO 8601 strings (`Date#toISOString()`); bigint ids as strings.

## Agent accounts (phase 6)

Agents are `users` rows with `account_type: "agent"` and an `owner`. The rules are in
[`security.md`](security.md#agent-accounts) and [`agent-accounts-plan.md`](agent-accounts-plan.md).

| Topic                     | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| User schema               | `account_type` (`person` or `agent`) and `owner` (`{ id, name }` or `null`). For an agent, `email` is its confirmed address or `null`; the placeholder is never returned. `email` can now be `null`; clients that read it must allow that.                                                                                                                                                                                                                                                           |
| Listing                   | `account_type` is `person`, `agent` or `all`. When it is not given, the list is people, or agents when `owner` is given (the handler applies this default; the spec carries none). `owner` keeps one owner's agents; with `account_type=person` it matches nothing. Paging and the total follow the filters. Search (`q`, `email`) never matches the placeholder domain. In a restricted MCP identity mode only people are listed: any other `account_type`, and `owner`, get `400 invalid_request`. |
| Audit in restricted modes | In a restricted MCP identity mode, `GET /audit-events` leaves out every event that involves an agent (as actor or target, or by naming it in `details`). Person ids in the listing are represented, as elsewhere. An agent id that is not in a restricted response is shown as `redacted`.                                                                                                                                                                                                           |
| Creating                  | `POST /users` with `account_type: "agent"` gets `409 agent_account`. Agents are made by their owners.                                                                                                                                                                                                                                                                                                                                                                                                |
| Administration            | Get, update (disable, enable, admin lock), and delete work for agents. Disabling an agent sets `admin_locked`.                                                                                                                                                                                                                                                                                                                                                                                       |
| Refusals                  | `409 agent_account` for: adding an agent to a group (`PUT` members, `POST /groups` with members, the account page), admin tokens for an agent, making an agent an admin, a TOTP for an agent, and setting an agent's address. The database trigger in migration 023 is the last check.                                                                                                                                                                                                               |
| Group `agents_allowed`    | `POST /groups` (optional; without it the new group stores `false`, agents not allowed) and `PATCH /groups/{groupId}` take `true`, `false` or `null` (name rule). Existing groups are not changed. `admin` never accepts agents (`400`). Agents that lose a group get back-channel logout.                                                                                                                                                                                                            |
| Logout order              | Disable, delete and group changes send back-channel logout before the sessions are revoked, then revoke again.                                                                                                                                                                                                                                                                                                                                                                                       |

Errors use the usual shape, for example:

```json
{
  "error": {
    "code": "agent_account",
    "message": "An agent account cannot be given this right. Agents never hold groups or admin tokens."
  }
}
```

## Restricted MCP identity modes (0.19.0)

The admin API answers the MCP credentials of a restricted mode (`pseudo_ref`, `ref_only`) with restricted records; the rules are in [unlinkable identities](mcp-unlinkable-identities.md). For a caller in such a mode:

- **Default (0.20.0).** An OAuth client without a chosen mode is `ref_only` on this API too. An admin token without a chosen mode is `open` for direct calls, and `ref_only` for a call with the request header `Tunnus-Client: mcp` (the local program and the hosted endpoint send it; the header can only make a token stricter). `POST /admin-tokens` without `identity_mode` stores no mode; with `identity_mode` (`open` included) the mode is chosen. A token without a chosen mode answers `identity_mode: open`: that is the mode for direct API use.

- **Session.** The header `Tunnus-Identity-Session` (up to 200 characters) is the session of the references: the same key gives the same references, another key gives others. Without it, the credential's default session is used, renewed every 24 hours. Use it to separate clients.
- **Answers.** A user in a listing is `{ id, is_self (only when true), account_type, status, is_admin, has_signed_in }`; one user adds `groups`; a user named by pseudonym is `{ id, status, groups }`. Memberships have no `granted_at`/`granted_by`. `getMe` is `{ user: { id: 'self', is_self: true, account_type, status, is_admin, groups }, identity_mode }` with no token. Audit events show `by_self` in place of the actor, and only `status`/`error` in `details`; `target_id` only for groups, group rules, clients, services and signing keys.
- **Random order.** The first page of a listing draws a seed; a cursor carries it and is refused in another session.
- **Refused in these modes (403 `forbidden`):** `listAdminTokens`, `createAdminToken`, `enableUserTotp`.
- **`listInvitations` in the restricted modes** returns references of the session (`inv:…`) with `groups`, `uses_left`, `expires_in_days` (whole days), `state` and `by_self`; no id, inviter, purpose or dates. `revokeInvitation` takes such a reference; a raw id gets an error, never 204; unknown and foreign references get the same text.
- **Hidden parameters (400 `invalid_request` when sent):** `listUsers` `owner`, `account_type`, `activates_after/before`, `disables_after/before`; `listAuditEvents` `actor_user_id`, `target_id`.
- **Pseudonym lookups** (a read that names a person by a `pseudo:` value) write an audit event `mcp.pseudonym_lookup` (actor, target user, `operation`, `pseudonym_id`). If it cannot be written, the read fails.
- **`GET /pseudonyms`** (`listPseudonyms`, restricted only) gives `{ items: [{ label, value, spoken_forms }] }` sorted by label, without the owner's own subject. It is empty in `ref_only`.
- **Email in strings.** An e-mail address left in any string of a restricted answer becomes `redacted`.

## Staged-only operations

`createInvitation` (`POST /invitations`) is marked `x-tunnus-staged-only: true` in `openapi.yaml`. It has **no REST route** and no CLI command, so an admin token cannot create an invitation directly. The MCP stages the request (group ids, uses, days, purpose), and it runs only on the changes page, as the signed-in leader, under the invitations rules and the fresh sign-in check. The link is shown only on that page. A window direct call, `executeCommitList` and `tunnus mcp commit` leave these entries on the list and say so, and the entries after them still run.
