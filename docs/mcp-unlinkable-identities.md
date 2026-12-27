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
5. **Not available in restricted modes** (`x-tunnus-restricted: false`; hidden from tools, `403 forbidden` in the API): `listAdminTokens` (token ids and names given by people), `createAdminToken` (could make an open token), `listInvitations`, `enableUserTotp`.
   Hidden parameters (`x-tunnus-restricted-hidden: true`, and every `x-tunnus-sensitive-user-search`; `400` when sent to the API): in `listUsers` `owner`, `account_type`, `activates_after/before`, `disables_after/before` (a date can be found by halving the range, and is then a stable mark); in `listAuditEvents` `actor_user_id`, `target_id`.
6. **Random order per listing.** The first page draws a random seed; rows are ordered by `sha256(seed || user id)`. The sealed cursor carries the seed, the last hash and the session, and is refused in another session: the same page read in two sessions would join them by position.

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
- Tools and fields that are gone in a restricted mode are not offered: `listAdminTokens`, `createAdminToken`, `listInvitations`, `enableUserTotp`, the hidden filters of `listUsers` and `listAuditEvents`. An operation that is refused answers with a generic text; it does not say why.
- A reference from before the upgrade (or from another session) is refused: `Unknown or expired user reference`. Use `self`, a label or a new listing.

## Upgrading

- Migration `035` deletes the temporary references made under the old rules (shared per credential, preferred aliases). Take a database backup before the upgrade.
- Subjects with no account and no label are removed (leftovers). Entries staged earlier with a reference to a person without an account (`subject:<id>`) do not run any more: stage them again.
- A deleted user takes its owner-directory subject, labels, spoken forms and references with it (`ON DELETE CASCADE`). The label is then free.
- `mcp_pseudonyms.is_preferred` stays in the table, unused. The previous release (0.18.0) can still run on the new schema: its inserts and selects use only columns that still exist, and the new columns have defaults. It does not check sessions, so with it a reference made by the new code works in any session, and a manual reference works too. Roll back only the code, not the schema.

## Links that cannot be closed

- **Groups.** Looking up a pseudonym shows its groups, and group listings show references. A rare combination of groups, or a group with one member, joins them. Bulk joining is made slower (no groups in `listUsers`) and visible (each lookup is audited), not impossible.
- **Effect of a change.** Add a pseudonym to a group, let a person run it, and list the group before and after in one session: the new reference is that person.
- **State checks.** Staging "add X to G" says when X already is a member. It tells the same as the group lookup.
- **Role and flags.** `is_admin`, `status` and group combinations can be similar enough between sessions to guess a rare person.
- **Free text.** Group names and descriptions, and client and service records, are shown as written, apart from e-mail addresses.
- **What people write.** Labels and anything the user tells the assistant stay in the chat history.
- **Another client in `open` mode** of the same owner sees everything.
- **Local program, staging.** `tunnus-mcp` (stdio and `--http`) and the CLI keep the commit list locally. A label is resolved when the entry runs, not when it is staged, so the moved-label protection (`check_label_moved`) does not exist there: a label that was moved before a run runs against its new person. The run is the API's, with the session the entry was staged in. Use the hosted endpoint or the Changes page where this matters. (The local program refuses a reference the API does not resolve at staging.)
