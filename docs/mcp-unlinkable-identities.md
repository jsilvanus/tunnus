# Restricted MCP identity modes: as little linking as possible

**Status:** plan and reference. Applies to `pseudo_ref` ("Pseudonym + refs") and `ref_only` ("Refs only"). `open` is unchanged.
Replaces, for these two modes, the rules in [the first plan](mcp-pseudonymisation-plan.md) on `getMe`, preferred aliases, reused references and audit projection.

## Goal

An assistant can act on "Operator 1" but cannot build up a picture over time of who that is. Three name spaces that no answer joins:

| Form             | Meaning                                            | Lifetime                            |
| ---------------- | -------------------------------------------------- | ----------------------------------- |
| `self`           | The signed-in user                                 | Always                              |
| `pseudo:<label>` | A role label the owner gave (only in `pseudo_ref`) | Until the owner moves or deletes it |
| `ref:<handle>`   | A person in a listing                              | One session, at most 24 hours       |

## Rules

1. **A person is shown in the form the caller used, or as a reference.** Within one tool call: the owner is `self`; a person the call named keeps the exact form it was named with; anyone else is a reference of this session. Listings (`listUsers`, `listGroupMembers`) always give references (or `self`). The forms of one tool call are never carried to another call, not even in one JSON-RPC batch. If one call names one person in two forms, that person is `redacted`.
2. **Only exact values are accepted.** `self`, `pseudo:` plus the label character for character, or a live reference of this session. A pseudonym or reference that points at the owner is unknown (the owner is only `self`).
3. **`listPseudonyms`** (`GET /pseudonyms`) gives `{ items: [{ label, value, spoken_forms }] }`, sorted by label (`localeCompare`, numeric), without the owner's own subject. Empty in `ref_only`. It is not an MCP tool in `open`. Two labels of one person are two unrelated items.
4. **Restricted records are built from an allow list**, never by deleting fields:
   - user in a listing: `id`, `is_self` (only when true), `account_type`, `status`, `is_admin`, `has_signed_in`. No groups: a group combination is a fingerprint.
   - one user, by reference or `self`: the same plus `groups`.
   - one user, by pseudonym: `id`, `status`, `groups`.
   - membership: `user_id`, `is_self` (only when true), `group_id`, `group_name`. No `granted_at` (the same instant would join two answers) and no `granted_by`.
   - `getMe`: `{ user: { id: 'self', is_self: true, account_type, status, is_admin, groups }, identity_mode }`. No token.
   - audit event: `id`, `at`, `action`, `target_type`, `target_id` (only for `group`, `group_rule`, `client`, `service`, `signing_key`), `by_self`, and `details` with only `status` and `error`. Events are otherwise a perfect join: a stable id and time beside a reference that changes per session, and a pseudonym lookup beside its target.
   - backstop: an e-mail address left in any string of a restricted answer becomes `redacted` (not in a pseudonym value or label).
5. **Not available in restricted modes** (`x-tunnus-restricted: false`; hidden from tools, `403 forbidden` in the API): `listAdminTokens` (token ids and names given by people), `createAdminToken` (could make an open token), `enableUserTotp`.
   Hidden parameters (`x-tunnus-restricted-hidden: true`, and every `x-tunnus-sensitive-user-search`; `400` when sent to the API): in `listUsers` `owner`, `account_type`, `activates_after/before`, `disables_after/before` (a date can be found by halving the range, and is then a stable mark); in `listAuditEvents` `actor_user_id`, `target_id`.
6. **Invitations** are a listing of references (`inv:<handle>`), kept in `mcp_invitation_refs` apart from people. Each session gets its own references, valid as long as the session. A restricted answer gives no id, inviter, purpose or date: only `reference`, `groups`, `uses_left`, `expires_in_days` (whole days), `state` and `by_self`. Order differs per session. A staged revoke stores the real id and shows the reference only in the session that staged it. A raw invitation id is refused in the restricted modes, in the MCP and in the API.
   Known limit: groups, uses left, days and state can still make an invitation recognisable in two sessions; this never leads to a person.
7. **Random order per listing.** The first page draws a random seed; rows are ordered by `sha256(seed || user id)`. The sealed cursor carries the seed, the last hash and the session, and is refused in another session: the same page read in two sessions would join them by position.

## Sessions

- The hosted endpoint answers `initialize` with a random `Mcp-Session-Id`. The client sends it back; it is a grouping key, not a credential.
- The scope of a reference is owner + credential + session key. `mcp_identity_sessions` stores the SHA-256 of the key. The row is made when the first reference is needed. After 24 hours the next use of the same key starts a new generation: the old row and its references go, new ones are made. An unknown key simply starts a generation, so a restart or a client that keeps an old id never gets stuck, and no request is refused because of its session.
- Without the header, tools that need no reference work; one that would show or take a reference answers that the client keeps no session.
- The admin API takes the key in `Tunnus-Identity-Session`. `tunnus-mcp` over stdio makes one key per process; `tunnus-mcp --http` passes the client's `Mcp-Session-Id` on, or a random key per request. Direct API and CLI calls without the header share one key per credential, renewed every 24 hours (documented: use the header to separate sessions).
- Within a session one person keeps one reference, so that rows can be acted on.
- A reference the owner makes by hand on the pseudonyms page belongs to no session until its first use, which binds it to that session.

## Commit list

- `params` and `body` of a staged entry hold resolved ids, so an entry can run days later, whatever happened to the session. A reference to a person without an account (`createUser`) is stored as `subject:<id>`, which only the in-process web run accepts.
- `identity: { session, params, body, labels }` holds the session hash, the arguments as the client wrote them, and the subject id behind each label. `getCommitList` and the staged sentence in restricted modes are built only from this: `self` stays; a reference shows only in the session that staged it; a label shows only in `pseudo_ref` and while it still points at the same subject; everything else is `redacted`, also entries staged in `open`. `stagedBy` is always `MCP client`. `identity` is never shown in `open` answers.
- **Checks do not join.** An earlier entry that names the same person in another form (or from another session) is treated as naming somebody else, with entry numbers unchanged. Otherwise "already a member" or "deleted by #1" would answer the question. The Changes page checks the real people and shows the conflict to the human.
- **A moved label.** If a label no longer points at the subject it was staged with, the entry does not run (`check_label_moved`); it has to be staged again.
- The Changes page still shows the human who is affected.

## Audit

Every read that names a person by pseudonym writes `mcp.pseudonym_lookup` (actor, target user, `operation`, `pseudonym_id`). If it cannot be written, the lookup fails. Internal reads for checks are not lookups.

## Labels are roles

- A label can be moved to another person on the pseudonyms page. Only the label and its spoken forms move; notes, references and the other labels of the old person stay behind. The label gets a new id on the new person's subject (made if the person has none), and the old row is deleted in the same transaction. The audit event `mcp.pseudonym_moved` holds the actor, the new person and the new label id, never the label text or the old person. A move waits for a run in progress (the owner's `mcp_state` row) and answers busy when the run does not finish in time. A move refuses the owner, an agent, an inactive account, the person who already has the label, and a label of another owner.
- An entry staged with the label before the move does not run (`check_label_moved`); it has to be staged again.
- Spoken forms are edited as one comma-separated text. Each is cleaned like a label; duplicates are ignored, case-insensitively; at most 10.
- The owner's own subject takes no label, reference or move: the page shows it as "You (self)".
- Labels and spoken forms may not contain an e-mail address or control characters. The page asks for no real names in labels, spoken forms and notes; the reminder is shown at the top of the directory and on the account page.
- Deleting a user deletes the owner-directory subject with its notes, labels and references. The label is then free.
- There is no preferred alias any more. `mcp_pseudonyms.is_preferred` stays in the table, unused, so that the previous release can still run.

## What an MCP client must do

- Keep the `Mcp-Session-Id` the server answers `initialize` with, and send it back on every request. Without it, tools that need a reference answer that the client keeps no session. A new id means new references: list again.
- Use `self` for the signed-in user. It never needs a lookup.
- Use a pseudonym only as an exact value from `listPseudonyms` (`value`), or from the name the user said when it matches a label or spoken form. Never guess, change case or add to it.
- Get references only from listings (`listUsers`, `listGroupMembers`) of the same session. A listing gives references, never labels or ids. Two rows are two people.
- Do not try to join answers: a reference, a label, a date and a group do not identify a person to the client, and must not be matched across calls.
- Tools and fields that are gone in a restricted mode are not offered: `listAdminTokens`, `createAdminToken`, `enableUserTotp`, the hidden filters of `listUsers` and `listAuditEvents`. An operation that is refused answers with a generic text; it does not say why.
- A reference from before the upgrade (or from another session) is refused: `Unknown or expired user reference`. Use `self`, a label or a new listing.

## Which clients the page lists

The MCP identities page and the MCP part of the account page list an OAuth client only when one of its grants gives the `mcp` scope for Tunnus's own admin MCP address (`config.mcp.resourceUrl`, by default `<issuer>/mcp`). The scope word alone is not enough: other apps have their own MCP servers and use the same scope for their own addresses. A grant counts when its `resources` map has the admin address as a key and the scope value holds the word `mcp` (`src/mcp/adminGrants.js`).

- A client with a grant for another address is still listed as a connected app on the account page, and can still be revoked there. It gets no identity mode, no notice, no references and no label on these pages. Saving a mode or creating references for it answers "MCP credential not found." or "Unknown client".
- A client that lists the admin address in `allowed_resources` gets its grant for it (see `docs/deployment.md`, `first_party`).
- Other apps with a grant (first-party ones too) are in the same list on the account page, under "Apps you are signed in to", without a names setting. See `docs/security.md`, "Apps you are signed in to".

## Upgrading

- Migration `035` deletes the temporary references made under the old rules (shared per credential, preferred aliases). Take a database backup before the upgrade.
- Subjects with no account and no label are removed (leftovers). Entries staged earlier with a reference to a person without an account (`subject:<id>`) do not run any more: stage them again.
- A deleted user takes its owner-directory subject, labels, spoken forms and references with it (`ON DELETE CASCADE`). The label is then free.
- **Migration `036`** (release 0.20.0) makes new credentials start in `ref_only` (see "Default mode and choosing open"). It is additive. Existing OAuth grants that carry the `mcp` scope (the openid scope or a resource's scope) and live admin tokens get an `open` row with `chosen = false`: nothing changes for them, they show the notice "Open because no mode was ever chosen. Choose one." Expired or revoked credentials, and odd grant payloads, get no row. A mode chosen before the upgrade is kept and marked chosen. Rollback = code only: the previous release reads the same `identity_mode` values and ignores `chosen`.
- **Startup cleanup** (release 0.20.1). Migration 036 also marked clients that cannot reach the admin MCP. At each start, before the server listens, Tunnus deletes the rows with `auth_kind = 'oauth'`, `chosen = false` and no unexpired grant of that owner and client that reaches the admin MCP (one SQL statement, `removeUnreachableUnchosenOauthSettings`). A row chosen by the owner and any admin token row are never deleted. It does nothing when MCP OAuth is off. The log holds only the number of rows removed. No migration is needed; a failure is logged and does not stop the start. Running it again deletes nothing.
- `mcp_pseudonyms.is_preferred` stays in the table, unused. The previous release (0.18.0) can still run on the new schema: its inserts and selects use only columns that still exist, and the new columns have defaults. It does not check sessions, so with it a reference made by the new code works in any session, and a manual reference works too. Roll back only the code, not the schema.

## Default mode and choosing open

A credential with no row in `mcp_client_settings` has the default mode (`defaultMcpIdentityMode` in `src/mcp/identity.js`, the one place that decides it):

| Credential                                                                                                | Default    |
| --------------------------------------------------------------------------------------------------------- | ---------- |
| OAuth client (any call, on `/mcp` or the admin API)                                                       | `ref_only` |
| Admin token used through an MCP client (hosted `/mcp`, `tunnus-mcp`, or a call with `Tunnus-Client: mcp`) | `ref_only` |
| Admin token used directly (REST, the CLI, scripts)                                                        | `open`     |

- **The header.** The admin API reads the request header `Tunnus-Client: mcp` as "an MCP client". The local program sends it on every call, from the first one (`GET /me` included), and `tunnus mcp commit` sends it with each entry that has an `identity` record. The header can only make a credential without a chosen mode stricter; a chosen mode is never changed by it. The in-process web commit stays `open`.
- **Chosen modes.** Setting a mode (the account page, the MCP identities page, `identity_mode` in `POST /admin-tokens`) stores a row with `chosen = true`. An explicit `open` on a token is a chosen mode too.
- **Choosing open.** `open` shows real names and e-mail addresses to the client. On the account pages, saving `open` for a credential that is not already open by choice shows a confirmation page first ("Show real names to this client?", with the text of `src/mcp/realNamesWarning.js`). Nothing is saved until the page is posted again with `confirm=yes`; Cancel changes nothing. The same warning is printed by the CLI when a token is created with `identity_mode` open. A change of mode is audited as `mcp.identity_mode_set` with `auth_kind` and `identity_mode` only.
- **Revoking.** Revoking an app or an admin token deletes its settings row, so a client that connects again starts in `ref_only`.
- **Pages.** Only the OAuth clients that reach the admin MCP have a mode form (see "Which clients the page lists"). A credential that was never chosen (a row with `chosen = false`, see Upgrading) shows `open` with the note "Open because no mode was ever chosen. Choose one." For an OAuth client that is all. For an admin token the note reads "Open because no mode was ever chosen. A restricted mode also applies to scripts and the CLI that use this token." A credential with no row shows `Refs only`; an unset OAuth client shows no note. For an unset admin token the page says: "Refs only for MCP clients, open for scripts and the CLI. A mode you save applies to all of them." A restricted mode you save therefore also applies to scripts and the CLI that use that token.

## Links that cannot be closed

- **Groups.** Looking up a pseudonym shows its groups, and group listings show references. A rare combination of groups, or a group with one member, joins them. Bulk joining is made slower (no groups in `listUsers`) and visible (each lookup is audited), not impossible.
- **Effect of a change.** Add a pseudonym to a group, let a person run it, and list the group before and after in one session: the new reference is that person.
- **State checks.** Staging "add X to G" says when X already is a member. It tells the same as the group lookup.
- **Role and flags.** `is_admin`, `status` and group combinations can be similar enough between sessions to guess a rare person.
- **Free text.** Group names and descriptions, and client and service records, are shown as written, apart from e-mail addresses.
- **What people write.** Labels and anything the user tells the assistant stay in the chat history.
- **Another client in `open` mode** of the same owner sees everything.
- **Local program, staging.** `tunnus-mcp` (stdio and `--http`) and the CLI keep the commit list locally. A label is resolved when the entry runs, not when it is staged, so the moved-label protection (`check_label_moved`) does not exist there: a label that was moved before a run runs against its new person. The run is the API's, with the session the entry was staged in. Use the hosted endpoint or the Changes page where this matters. (The local program refuses a reference the API does not resolve at staging.)
