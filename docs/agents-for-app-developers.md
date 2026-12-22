# Agent accounts: notes for application developers

Some Tunnus users are agents: software that a person owns and runs. An agent signs in
as itself, with the groups its owner picked. Read this before your application accepts
sign-ins from Tunnus.

## What your application receives

For an agent, the ID token, the access token and userinfo carry these claims:

| Claim                     | Value for an agent                                              | Value for a person  |
| ------------------------- | --------------------------------------------------------------- | ------------------- |
| `sub`                     | the agent's own id                                              | the person's id     |
| `account_type`            | `"agent"`                                                       | absent              |
| `agent_owner`             | `{ "sub": "<owner id>" }`, plus `name` with the `profile` scope | absent              |
| `name`                    | the agent's name followed by ` (agent)`                         | the person's name   |
| `groups`                  | the groups the owner picked, that are still in effect           | the person's groups |
| `email`, `email_verified` | only when the agent has confirmed its own address (`true`)      | as before           |

Notes:

- `account_type: "agent"` is always sent with the `openid` scope. Its absence means a person.
- The name suffix ` (agent)` is there so that an application that knows nothing about agents
  still shows that the user is one.
- An agent's token never contains its owner's email address, and never the internal
  placeholder address.
- `email` is absent for an agent that has no confirmed address. Do not require it.

## Refuse what you do not expect

Your application should refuse `account_type` values it does not expect. The rule is:

> Refuse any `account_type` other than `person` unless you accept agents.

Check the claim, not only the name. An application that only reads `name` or `email` will
treat an agent as a person.

Tunnus only sends agents to clients that have `allow_agents: true`. That setting is a
statement by the client's operator. Set it only if your application is ready for agents.

## Do not link accounts by email

Do not use an email address alone to find or link an account. Two things can go wrong:

- An agent's address can be moved to another agent. The address then belongs to a different
  `sub` than the one you stored.
- An agent that is deleted frees its address. Someone else can then get the same address.

Key your records on `sub` (with the issuer). Use `account_type` to tell agents from people
before you link anything by address.

## Sessions and logout

- Tunnus sends back-channel logout when an agent is paused, deleted, locked, loses a group,
  changes its address, or when its owner is disabled or deleted. Handle the logout token as you
  do for a person.
- Groups are read at sign-in and at each token refresh. If your application keeps its own
  session, it keeps the groups it read until that session ends.
- Access tokens live one hour. Refresh tokens are revoked when the agent is paused or deleted.

## Testing

The easiest test is an agent of your own. Its owner creates one on the Tunnus account page,
picks a group, and signs in to your application through the owner's browser or the
agent's own browser. Check that your application refuses the agent when `allow_agents` is off
for your client, and that it shows the agent name with the suffix.

See [`agent-accounts-plan.md`](agent-accounts-plan.md) for the design, and
[`security.md`](security.md#agent-accounts) for the rules and the open risks.
