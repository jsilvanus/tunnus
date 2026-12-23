# Invitations: notes for the owner

This is for the people who run a Tunnus instance and the team leaders who use it. The design and
its rules are in [`invitations-plan.md`](invitations-plan.md); the settings are in
[`deployment.md`](deployment.md#invitations). Threat notes are in [`security.md`](security.md#invited-accounts).

## What it does

A team leader makes an invitation that gives chosen groups. A person who is not on staff opens the
link on their phone, writes a name, confirms their age, creates a passkey, and has an account. An
email address is optional and is added later, only after a code is sent to it and entered.

The feature is off by default. Accounts made earlier keep working when it is turned off, and their
inactivity rules still apply.

## Turning it on

1. Passkeys must be on: `PASSKEYS_ENABLED=true`, with `PASSKEY_RP_ID` set.
2. Choose the groups whose members may invite: `INVITE_GROUPS=leaders` (comma-separated).
   Effective groups count, so a member of a group that implies one of them may invite too.
3. Set `INVITES_ENABLED=true` and restart. Start-up stops if either of the first two is missing.

Then mark the groups that leaders may give as invitable (below).

## Settings

The full table, with defaults, is in [`deployment.md`](deployment.md#invitations). In short:

| Setting                                  | What it changes for the owner                                                         |
| ---------------------------------------- | ------------------------------------------------------------------------------------- |
| `INVITE_MIN_AGE`                         | The age the person confirms. `0` removes the question. No date of birth is stored.    |
| `INVITE_DEFAULT_DAYS`, `INVITE_MAX_DAYS` | How long a link lives by default and at most.                                         |
| `INVITE_MAX_USES`                        | The most people one link can take.                                                    |
| `INVITE_ACCOUNT_INACTIVE_DAYS`           | After this many days without a sign-in, an invited account is disabled. `0` never.    |
| `INVITE_ACCOUNT_DELETE_DAYS`             | Days after that disabling until the account is deleted. At least 1.                   |
| `INVITE_PENDING_DAYS`                    | A join nobody approved is removed after this many days.                               |
| `INACTIVE_USER_WARN_DAYS`                | Also used for invited accounts: the warning goes this many days before the disabling. |

Accounts without a sign-in for the inactivity period are warned by email if they have an address,
and otherwise the leader sees the date on the people page. A sign-in at any time keeps the account
and clears the warning.

## Marking groups as invitable

A group can be given through an invitation only when an administrator marks it `invitable`:

- in the admin API, with `invitable: true` on the group (`openapi.yaml`, `docs/admin-api.md`); or
- on the command line: `tunnus-admin groups update --invitable`.

The server refuses `invitable: true` (409 `group_not_invitable`) for a group whose name has a
privileged part (`admin`, `admins`, `superuser`, `owner`, split on `/ . _ @ -`). A group is also
refused when a group it implies has such a name, or is one of `INVITE_GROUPS`, so that an invited
person cannot invite others. These checks run again each time a group is given, so a later rename or
a new implication cannot slip past them.

Pick invitable groups as narrowly as the work allows. Membership of a group can reveal special
category data (see below), so a group named after a religious or health-related activity deserves a
second look before it is made invitable.

## Choosing leaders

Leaders are the members of `INVITE_GROUPS`. Being an administrator is not enough to invite. A leader
can give only the groups they hold themselves, that are invitable, and that are not the kind that
would let the person invite others. The check is made again when the link is used and when a join
is approved.

Give the leader role to as few people as the work needs. A leader can also see the people they may
help (below), so the role is more than a way to make links.

## Links and approval

- A link for one person needs no approval: the person joins at once with the link's groups. The
  leader chooses how many people a link is for, up to `INVITE_MAX_USES`, which is only the highest
  number allowed.
- A link for several people makes each join wait. The leader approves or rejects each person **by
  name**, on the invitation page. Approval gives the groups of the link.
- A link is a secret. Anyone who has it can use it until it expires, is used up, or is revoked. Give
  it in person, or send it to a number you already know. The link is shown once and never logged.
- The QR code on the invitation page carries the same link. Treat a printed QR code like the link.
- A joined person without an address signs in with a passkey only. A person with an address also
  has an emailed code.

## Lost phones

If an invited person loses their phone, a leader who may give all of that person's groups can make
them a new sign-in link on the people page:

- the link works once and lasts 24 hours;
- when the person uses it, their old passkeys stop working and their sessions end;
- a new link replaces the earlier unused links for the same person.

Give the link only to that person, in person or to a number you already know. A leader cannot make
a link for an administrator, for a member of the group `admin`, or for someone the leader may not
give every group to. A person with no groups can be helped only by the person who invited them.

The same page shows an invited account that was disabled for inactivity. A leader with the rights
above can make it active again. A leader cannot reactivate an account an administrator disabled.

## What leaders see

- The names, groups, and join dates of the people they may help. Not their addresses and not their
  sign-in times.
- The date an account will be disabled ("ending soon") for a person without an address, within the
  warning period, and the date of deletion for a person already disabled for inactivity.
- The pending joins they may decide.

Administrators see more, including addresses.

## Deletion by the person

A person can delete their own account from the account page (`/account/delete`). It needs a fresh
proof in that browser: a passkey used just now, or an emailed code entered just now. It removes the
name, groups, passkeys, sign-in times and address, and the agent accounts the person owns. The
applications that use Tunnus are told: the person and their agents are signed out of them, and services
that subscribed to `user.deleted` are sent the event. It cannot be undone. Administrators cannot delete their
accounts this way.

## Your duties as controller

Tunnus stores personal data for invited people, and the controller decides how it is used. Before
turning the feature on, check these points. This is a checklist, not legal advice.

- **Special category data.** A group can reveal religious belief or health (GDPR article 9). Decide
  whether such groups are invitable at all, and who may see membership. Tunnus shows names and
  addresses only to administrators and to leaders who may give all of a person's groups.
- **A data protection impact assessment (DPIA).** Check whether one is needed, because the feature
  handles special category data at scale or about people who may be vulnerable. Record the answer.
- **Children and minimum age.** `INVITE_MIN_AGE` only sets the question the person answers. Tunnus
  does not check it. Decide whether children may be invited at all, and on what legal basis.
- **Guardians.** Tunnus does not notify a guardian or any other person. If guardians must be told
  about an account, the controller arranges that outside the system.
- **Privacy notice.** The notice (`/privacy`) has an invited section while the feature is on. Its
  retention sentences come from the settings above, so keep the settings and the notice in step.
  If you turn the feature off, the notice drops that section, even though accounts made earlier
  remain and keep their rules. Cover those accounts in your own notice in that case.
- **Retention.** The defaults are a year without a sign-in, then 30 days to deletion. Shorten them
  if the purpose needs less. A longer period needs a reason you can write down.
- **Processors.** Mail is sent by the provider you configured. The notice lists the processors you
  declare with `PROCESSORS` or `PROCESSORS_FILE`.
