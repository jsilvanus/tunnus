# Invitations: design and build phases

Status: built (phases 1 to 5). Needs passkeys ([`passkeys-plan.md`](passkeys-plan.md)). For the owner: [`invitations.md`](invitations.md).

## Goal

A team leader makes an invitation that gives chosen groups. A person who is not staff opens the link on their phone, writes a name, confirms their age, creates a passkey and has an account. An email address is optional.

## Rules

1. The feature is off until `INVITES_ENABLED=true`. Turning it off stops new invitations, joining and recovery links. Accounts made earlier keep working, and their retention rules still apply.
2. Members of `INVITE_GROUPS` (effective groups) may invite. Being an administrator is not enough.
3. An inviter can give only groups they hold themselves (effective), that an administrator has marked `invitable`, and that are safe (see "Which groups"). This is checked when the invitation is made, when someone joins, and when a join is approved.
4. An invited account gets exactly the invitation's groups. `DEFAULT_GROUPS` are not added.
5. A link for one person needs no approval. When a link is for several people, each join waits until it is approved by name.
6. An address becomes the account's own only after an emailed code. An unconfirmed address is never stored in `users.email` and never appears in a claim.
7. An account without an address signs in with a passkey only. Its last passkey cannot be removed by the person.
8. Links are bearer secrets: 32 random bytes, stored only as an HMAC, shown once, never logged or audited.
9. Wrong, used, expired and revoked links give the same page.
10. No date of birth is asked or stored. The person confirms that they are at least `INVITE_MIN_AGE`.

## Settings

| Setting                        | Default | Meaning                                                                                 |
| ------------------------------ | ------- | --------------------------------------------------------------------------------------- |
| `INVITES_ENABLED`              | `false` | The feature. Start-up fails when it is on without `PASSKEYS_ENABLED` or `INVITE_GROUPS` |
| `INVITE_GROUPS`                | empty   | Groups whose members may invite                                                         |
| `INVITE_MIN_AGE`               | `15`    | Age the person confirms. `0` removes the question. At most 120                          |
| `INVITE_DEFAULT_DAYS`          | `7`     | Default life of a link. At least 1 and at most `INVITE_MAX_DAYS`                        |
| `INVITE_MAX_DAYS`              | `30`    | Longest life of a link                                                                  |
| `INVITE_MAX_USES`              | `100`   | Most people one link can take                                                           |
| `INVITE_ACCOUNT_INACTIVE_DAYS` | `365`   | An invited account is disabled after this many days without a sign-in. `0`: never       |
| `INVITE_ACCOUNT_DELETE_DAYS`   | `30`    | Days from that disabling to deletion. At least 1                                        |
| `INVITE_PENDING_DAYS`          | `14`    | A join nobody approved is removed after this many days. At least 1                      |

## Which groups

`groups.invitable boolean NOT NULL DEFAULT false`, set by an administrator. A group can be given only when it is `invitable` and no group in its closure (itself and everything it implies, transitively)

- has a privileged name part (`admin`, `admins`, `superuser`, `owner`, split on `/ . _ @ -`; the same list as for agents), or
- is one of `INVITE_GROUPS`, so an invited person cannot invite others.

The admin API refuses `invitable: true` for a group with a privileged name part (409 `group_not_invitable`). Later renames and implications are covered because every use checks the closure again.

## Data model

Migration 030, accounts without an address:

- `users.email` becomes nullable. Agents keep their placeholder.
- `users.joined_by_invite boolean NOT NULL DEFAULT false`, `users.invited_by uuid REFERENCES users(id) ON DELETE SET NULL`.
- check: `email IS NOT NULL OR (joined_by_invite AND account_type = 'person' AND NOT is_admin)`.
- `user_email_requests (user_id PK, email, code_hash, expires_at, attempts, created_at)`: a pending address, like `agent_email_requests`. Purpose `user_email` in `email_codes`.

Migration 031, invitations:

- `groups.invitable`.
- `invitations (id uuid, token_hash UNIQUE, purpose, inviter_id REFERENCES users ON DELETE CASCADE, max_uses, use_count, expires_at, revoked_at, created_at)`, with `0 <= use_count <= max_uses`.
- `invitation_groups (invitation_id, group_id)`, both cascading.

Migration 032, joining:

- `users.pending_approval boolean NOT NULL DEFAULT false`; check: a pending account is `disabled`.
- `invitation_joins (id uuid, invitation_id, user_id, state 'pending' | 'approved', created_at, decided_by, decided_at)`, unique on (invitation, user), cascading.
- `passkey_challenges.purpose` also allows `invite` and `recover`.

Migration 033, recovery: `recovery_links (id uuid, token_hash UNIQUE, user_id, created_by, expires_at, used_at, created_at)`, cascading, and `users.sessions_valid_from timestamptz` (see the phase 4 decisions).

Migration 034, retention: `users.inactive_disabled_at timestamptz`, `users.retention_from timestamptz`. Check: `inactive_disabled_at` is set only on a `disabled` account.

## Phase 4 decisions

Settled while building phase 4 (recovery, second passkey, reactivation):

- **Who may be recovered or reactivated** is one rule in `src/recovery.js`, checked when a link is made, when it is opened, and again when it is used. The target must have joined by invitation, have no address, not be an administrator or in the group `admin`, be active and not waiting for approval, and not be the leader. The leader must be allowed to invite and must hold every group the target holds. A target with no groups is recoverable only by the person who invited them.
- **Reactivation** additionally requires the account to be `disabled` with `inactive_disabled_at` set. Administrators' disabling and enabling clear that marker, so a leader can never undo an administrator's decision. Phase 5 writes the marker when it disables for inactivity; phase 4 tests set it directly.
- **Tokens** are 32 random bytes, stored only as an HMAC (subkey `recovery-token`). A link lasts 24 hours by the database clock and works once. Making a new link deletes earlier unused links for the same person.
- **Use is one transaction:** lock the person, then the link; re-check the rule; mark the link used; delete the person's passkeys; store the new one; end the person's browser sessions and agent sessions. Two people opening one link: exactly one succeeds. A failed passkey uses nothing.
- **Old account cookies.** The sealed `tunnus_account` cookie carries no server-side session row and used to stay valid for up to an hour after recovery. Recovery now sets `users.sessions_valid_from`, and `sessionAccount` refuses a cookie issued before it. The comparison is strict, at millisecond precision.
- **Logouts** for the person's OIDC clients are read before the revocation, then sent after commit, with reason `account_recovered`.
- **Last passkey** cannot be removed; the account page says so (`passkeys_err_last`).
- **Second passkey prompt:** shown on the welcome and account pages to a person without an address who has exactly one passkey.
- **Cleanup** deletes recovery links that were used, or expired more than a day ago. The count is logged, not added to the `cleanup` CLI result, so that output keeps its shape.
- **Audit** (ids only): `recovery_link_created`, `recovery_link_used`, `user_reactivated`.

## Phase 5 decisions

Settled while building phase 5 (retention, own deletion, privacy notice):

- **Activity** is `greatest(coalesce(last_login_at, created_at), retention_from)`. Every sign-in
  route writes `last_login_at`: the OIDC interaction, the account passkey and emailed-code sign-ins,
  the recovery link, and the join. A refresh-token grant counts too: `grant.success` already calls
  the same throttled write (at most one write per person per hour), so no extra write was needed.
- **Disabling and deletion** need `inactive_disabled_at`, which only the inactivity rule sets. An
  administrator's disabling never sets it, so it is never deleted by the inactivity rule.
- **Warnings** go to invited people with an address, `INVITE_ACCOUNT_INACTIVE_DAYS` minus
  `INACTIVE_USER_WARN_DAYS` after the last activity, once per period. Their own wording (the account
  is disabled, signing in keeps it), not the deletion template. People without an address see the
  date on the leader's people page instead: "ending soon" within `INACTIVE_USER_WARN_DAYS` of being
  disabled, and the deletion date for a disabled one.
- **Feature off:** the rules still run for the accounts already made. The notice's invited section
  is left out while invitations are off. The controller covers the remaining accounts in its own
  notice (see [`invitations.md`](invitations.md)).
- **`INVITE_ACCOUNT_DELETE_DAYS`** is checked at start-up only while the feature is on. The cleanup
  job still refuses to delete when the value is below 1.
- **Own deletion** is not gated by `INVITES_ENABLED`, so people who joined earlier can still delete
  themselves. It needs the browser's fresh proof (a passkey made in this browser, or an emailed code
  confirmed in it, within ten minutes). The shared `last_email_verified_at` does not count.
- **The subject event reason** for an own deletion is `admin`. The webhook contract documents only
  `admin` and `inactive`; a `self` value would be a contract change for receivers. The audit row is
  `user.deleted_self` (id only), so the two can be told apart inside the system.
- **Pending people** may open `/account/delete` and delete themselves, so they can withdraw.

Open, found while building phase 4 and not changed:

- An administrator removing passkeys, or revoking a person's sessions, does not end their account cookie. The cookie stays valid for up to an hour.
- `sessionAccount` does not re-check the account status for a cookie session.

## Phases

1. Accounts without an address, and confirming your own address on the account page.
2. Invitations: settings, `invitable`, the leader's pages, link and QR code.
3. Joining: the page, account and passkey in one transaction, approval, existing accounts.
4. Recovery link, second passkey prompt, reactivation (see the phase 4 decisions).
5. Retention, deleting your own account, privacy notice, security notes.

## Privacy

Stored about an invited person: name, groups, who invited them, sign-in times, passkeys, and an address only when they gave and confirmed one. Membership of a group can reveal special category data (GDPR article 9), so names and addresses are shown only to administrators and to leaders who may give all of the person's groups. Whether children may be invited, on what legal basis and how guardians are told is for the controller to decide; `INVITE_MIN_AGE` only sets the question.
