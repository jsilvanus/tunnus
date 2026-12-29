# Deployment

This guide is for running Tunnus in production. For the settings themselves see
[`.env.example`](../.env.example); for the design see [`plan.md`](plan.md) and
[`production.md`](production.md).

## Image and tags

The image is published to the GitHub Container Registry as
`ghcr.io/<owner>/<repo>` by the `publish-image` workflow.

- A push to `main` publishes `main` and `sha-<short commit>`; it never moves `latest`.
- A manual run publishes `sha-<short commit>`, plus the extra tag and `latest`
  when the inputs ask for them.
- Pushing a git tag `v*` publishes the image too. Tag `v1.2.3` publishes
  `1.2.3`, `1.2` and `sha-<short commit>`, and moves `latest` only for tags
  without a pre-release suffix. `v1.2.3-rc.1` publishes `1.2.3-rc.1` and
  `sha-<short commit>` only.

Pin a version tag in production (`1.2.3`), not `latest`. The image runs as the
unprivileged `node` user, listens on `PORT` (default 3000) and has a container
health check that calls `/health`.

## Deployment workflow

The `publish-image` workflow (`.github/workflows/publish-image.yml`) runs on:

- a push to `main`: builds and pushes `main` and `sha-<short commit>`. It never
  moves `latest`.
- a push of a version tag `v*`: publishes the tags listed above, then calls the
  deploy webhook.
- a manual run (`workflow_dispatch`): publishes `sha-<short commit>` plus the
  optional inputs. It does not call the deploy webhook.

Every build records provenance and an SBOM attestation, and uses the GitHub
Actions build cache. Runs for one ref are serialised; a newer push to `main`
cancels a build still in progress for an older commit, while tag builds are
never cancelled.

The `deploy` job runs after a successful publish, only for pushes to `main` and
version tags. It does nothing unless two repository secrets are set:

| Secret                 | Notes                                                                                               |
| ---------------------- | --------------------------------------------------------------------------------------------------- |
| `DEPLOY_WEBHOOK_URL`   | The URL to POST to. Empty or missing means no deploy step runs; the job is skipped without failing. |
| `DEPLOY_WEBHOOK_TOKEN` | Optional. When set, it is sent as `Authorization: Bearer <token>`. Never printed to the log.        |

The job POSTs a JSON body with `curl --fail --max-time 30`, so a non-2xx answer
fails the run:

```json
{
  "image": "ghcr.io/<owner>/<repo>",
  "tag": "sha-1a2b3c4",
  "sha": "1a2b3c4d5e6f...",
  "ref": "refs/heads/main"
}
```

For a version tag, `tag` is the tag name (`v1.2.3`) and `ref` is `refs/tags/v1.2.3`.
The receiver decides what to deploy; nothing in this repository names a target.

## Clients

Clients are stored in PostgreSQL (`oidc_clients`), and `CLIENTS_FILE` acts as an optional startup seed (`source = file`). When `CLIENTS_FILE` is set, entries are synced on start: new entries are inserted, `file` entries are updated from the file, `api` entries win over the file with a warning, and `file` entries removed from the file are disabled (not deleted).

Clients can be created, updated, adopted (`file` -> `api`), rotated, and deleted without restarting Tunnus through:

- The admin API (`PUT/PATCH/DELETE /clients/{id}`, `POST /clients/{id}/secret`, `POST /clients/{id}/adopt`), `tunnus` CLI, and MCP server.
- Local provisioning without an API token via `tunnus-admin clients`:

```bash
docker compose exec -T -e CLIENT_SECRET app node bin/tunnus-admin.js clients put my-app --metadata-file - --secret-env CLIENT_SECRET
docker compose exec -T -e CLIENT_SECRET app node bin/tunnus-admin.js clients rotate-secret my-app --secret-env CLIENT_SECRET
docker compose exec -T app node bin/tunnus-admin.js clients adopt my-app
docker compose exec -T app node bin/tunnus-admin.js clients list
docker compose exec -T app node bin/tunnus-admin.js clients delete my-app
```

Each entry supports the allowlisted OpenID Connect metadata fields plus Tunnus fields:

- `first_party`: the client skips the consent screen. A scope the client asks for
  later is added to its existing grant, so it does not show consent either.
  A first-party client reaches Tunnus's own MCP address (`MCP_RESOURCE_URL`, by default
  `<issuer>/mcp`, the admin MCP) only when its `allowed_resources` lists that exact address.
  Sharing the origin of the issuer or of a redirect URI is not enough, and the request gets
  `invalid_target`. Other clients (and the extra MCP addresses in `MCP_RESOURCE_URLS`) are not
  affected by this rule.
  A refused address, for any client, is answered with `invalid_target`: a redirect to the client's own redirect URI at `/auth`, a 400 at the token endpoint.
- `always_include_groups`: the `groups` claim is returned without the client asking
  for the `groups` scope. It works on `GET /auth`, the only authorization method
  served. Pushed requests and request objects are not enabled; a client that uses
  them must request `groups` itself.
- `allow_agents`: the client may sign in agent accounts (see "Agent accounts" below). The
  default is `false`, so a client refuses agents: a code, a refresh token, a userinfo call or a
  `prompt=none` request for an agent fails with `access_denied` or `invalid_grant`, and the
  sign-in page says the application does not accept agent accounts. A metadata-document client
  (an https `client_id`) cannot set it; it accepts agents only for the resources listed in
  `AGENT_RESOURCE_URLS`, and only when every resource it asks for is listed. Service clients
  (`client_credentials`) cannot set it. Set it with `tunnus-admin clients put --metadata-file`
  or the admin API; flipping it off stops the existing refresh tokens of agents at that client.

`grant_types` is the list of grant types the client may use. The default is
`authorization_code` only. A refresh token needs `refresh_token` in that list:
without it, a client that asks for `offline_access` gets no refresh token, and
the scope is not even granted. `clients.example.json` lists both types
(`["authorization_code", "refresh_token"]`) for that reason. JSON has no comments,
so the explanation is here.

### Service scopes

Service scopes come from a registry of families: `<family>:<action>`, and for families with instances
`<family>:<action>:<instance>` and `<family>:<action>:*` (every instance), for example
`print:submit:hall` (one printer) or `print:submit:*`. Built-in families: `stt`, `media`, `fleet`,
`print`, `notify`, `mail`, `relay`, `events`, `publish` (`docs/services/README.md` lists the actions). A
deployment adds instances or new families with `SERVICE_SCOPES`, a JSON string, without a release:

```
SERVICE_SCOPES={"families":{"print":{"instances":["hall","office"]},"signage":{"actions":["push"],"instances":["lobby"]}}}
```

- For a built-in family `actions` are added and `instances` replace the built-in list; a new family
  needs `actions`. Names are lowercase (`a-z`, digits, `-`, max 32), instances too. The restart
  picks the change up; a client record that names a scope the registry does not know is refused.
- Reserved, never a service family: `openid`, `offline_access`, `email`, `profile`, `groups`, `mcp`,
  `canva`, `sissi`, `picontrol`, `sound`, `pa`.
- Service scopes never reach a person: any scope starting with a registered family name is removed
  from `GET /auth`, and a resource server is offered them only on `client_credentials`.
- Ask for the scopes in the token request (`scope=`): the token carries only the scopes asked for
  (within the client's list). `createServiceTokenSource` does this from the catalog entry.
- A resource server decides per instance with `scopeAllows(scopes, 'print:submit', 'hall')`
  (`src/client/scopeAllows.js`, also exported from the client entry): granted for the instance scope,
  the wildcard, or the plain action scope (as "all instances"; pass `{ bareMeansAll: false }` to
  refuse that). `scopeInstances` lists the instances a token names.

### Service clients (client credentials)

A service (an app on the VPS, a worker) that has no user gets tokens with the client credentials
grant. It is a separate kind of client, with strict rules (enforced when the client is created,
updated or loaded from the file):

- `grant_types` is exactly `["client_credentials"]`. It cannot be combined with sign-in grants.
- `token_endpoint_auth_method` is `client_secret_basic`, `client_secret_post` (a secret) or
  `private_key_jwt` (a key pair, recommended for new apps; see "Key pair" below). Never `none`.
- `scope` lists the service scopes it may ask for (see "Service scopes" below). Nothing else is
  accepted (no `openid`, `groups`, `mcp`).
- `allowed_resources` lists the resource URIs it may get tokens for. A token request for another
  resource is refused (`invalid_target`); without a `resource` parameter the first listed one is used.
- No `redirect_uris` are needed.

The access token is a short-lived (10 minutes) RS256 JWT: `aud` = the resource, `scope`, `client_id`,
`sub` = the client id, no user claims. There is no refresh token; ask again when it is close to
expiry (`createServiceTokenSource` in `src/client/serviceToken.js` caches and renews). Revocation is
the short lifetime plus disabling or rotating the client. Service scopes are never put into a
person's token: they are stripped from `GET /auth`, and the resource server only offers them to a
`client_credentials` request.

#### Secret or key pair

A service client authenticates with a client secret (`client_secret_basic` or `client_secret_post`)
or with a key pair (`private_key_jwt`). **A key pair is recommended for new apps.** The secret
keeps working for existing clients, and no migration or new environment setting is needed.

With a key pair the app keeps the private key, and Tunnus stores only the public key in the client
record (`jwks`). To get a token the app signs a short JWT assertion (RFC 7523) with the private key
and sends it to `/token`. Tunnus checks the signature and issues the same token as before, so
receivers need no change. Only `createServiceTokenSource` does this for you (`privateKey` option);
any other client can build the assertion itself as described in RFC 7523.

Rules for a key-pair client:

- Only for service clients: `grant_types` is exactly `["client_credentials"]`.
- `jwks` is `{ "keys": [...] }` with 1 to 4 public keys. Key types: EC P-256 (`ES256`), OKP
  Ed25519 (`EdDSA`), and RSA of at least 2048 bits (`RS256` or `PS256`). Each key has a unique
  `kid` (up to 100 characters, no spaces or control characters). Optional `use` must be `sig`, and
  optional `alg` must fit the key. A key with any private member (`d`, `p`, `q`, `dp`, `dq`,
  `qi`, `oth`, `k`) is refused, and the error never repeats key values. Only the public members
  are stored.
- `jwks_uri` is refused. Tunnus never fetches a key set from an address the client gives.
- No `client_secret` is stored, generated or accepted. `rotate-secret` is refused for such a client.
  Switching a client to a key deletes its stored secret. Switching back needs a `PUT` with a
  `client_secret` (a `PATCH` is refused).
- An assertion must expire within 5 minutes (plus 15 seconds of clock tolerance), carry a unique
  `jti` (it works once), `iss` and `sub` equal to the client id, and `aud` equal to the issuer.
  `createServiceTokenSource` signs a new one per request, valid for 60 seconds.

**Create a key pair** (writes the private key to a new file with mode 0600 and prints the public
`jwks`; run it where the app's environment is set up, and keep the file out of git):

```bash
node -e "const c=require('node:crypto'),fs=require('node:fs');const{privateKey:p,publicKey:u}=c.generateKeyPairSync('ec',{namedCurve:'P-256'});const kid=c.randomUUID();fs.writeFileSync('service-key.jwk',JSON.stringify({...p.export({format:'jwk'}),kid,alg:'ES256',use:'sig'})+'\n',{mode:0o600,flag:'wx'});console.log(JSON.stringify({keys:[{...u.export({format:'jwk'}),kid,alg:'ES256',use:'sig'}]},null,2))"
```

The app reads `service-key.jwk` (or the same JSON from a variable) as its private key and passes it
to `createServiceTokenSource({ tunnusUrl, clientId, privateKey })`. In code, `generateServiceKeyPair()`
(exported by the client helpers in `src/client/serviceToken.js`) makes the same pair: `privateKey` for
the app, `publicJwks` for the client record.

**Register the client** with the public `jwks` (the `put` takes no secret option):

```json
{
  "token_endpoint_auth_method": "private_key_jwt",
  "grant_types": ["client_credentials"],
  "scope": "stt:use",
  "allowed_resources": ["https://relay.example.org/api/v1/stt"],
  "jwks": {
    "keys": [
      {
        "kty": "EC",
        "crv": "P-256",
        "x": "...",
        "y": "...",
        "kid": "2026-12-22-a",
        "alg": "ES256",
        "use": "sig"
      }
    ]
  }
}
```

```bash
tunnus-admin clients put example-service --metadata-file example-service.json
```

**Rotate without a break** (two keys are listed for a short time):

1. Create a new key pair in the app's environment.
2. `PATCH` the client's `jwks` to the old key and the new key together.
3. Switch the app to the new private key.
4. `PATCH` `jwks` to only the new public key. A removed key stops working within about a second.
   Tokens issued with it last at most 10 minutes.

**If a private key leaks**, create a new pair, then `PATCH` `jwks` to only the new public key
straight away. The leaked key stops working within about a second. Then switch the app to the new
private key; until that switch the app cannot get new tokens. If no new pair is ready, disable the
client first (`PATCH` with `"disabled": true`) and enable it again once the new key is in place.
Tokens already issued last at most 10 minutes. Deleting the client also revokes its grants and tokens.

**Limits.** Self-registration in the discovery catalogue (`PUT /api/v1/discovery/services/...`)
authenticates with the client secret, so a key-only client cannot register there yet. The private
key is still a secret file or variable in the app's environment. What is gained is that the key
never travels to Tunnus and Tunnus holds nothing it could use to sign in as the client.

A resource server verifies the token with `createTokenVerifier` (`src/client/verifyToken.js`: JWKS from
`<issuer>/jwks`, issuer, audience, expiry with skew, required scope). `clients.example.json` has an
example service client.

`offline_access` is also dropped unless the request has `prompt=consent`. This
is how oidc-provider follows the specification; a client that wants refresh
tokens must send `prompt=consent` in the authorization request.

## Sign-in limits

Code issuance is limited per address per hour (`RATE_LIMIT_EMAIL_PER_HOUR`), per
IP per hour (`RATE_LIMIT_IP_PER_HOUR`) and per day (`MAIL_DAILY_CAP`). Sign-up
codes stop at the daily cap; login codes for existing users continue to 1.5 times
the cap, so a flood of sign-up requests cannot stop existing users from signing
in. An address is also locked for an hour after 10 failed code attempts in the
last hour, across all its sign-in pages. The checks and inserts run under
advisory locks, so concurrent requests cannot exceed a limit. See
[`security.md`](security.md) for the threat model.

Two limits are per IP per minute, not per hour: `RATE_LIMIT_ANON_PER_IP_PER_MINUTE`
(default 30) for anonymous sign-ins, and `RATE_LIMIT_CONTINUE_AS_PER_IP_PER_MINUTE`
(default 20) for choices of an agent to continue as in the owner's browser. Both
forget an IP after `RATE_LIMIT_ANON_IP_RETENTION_SECONDS` (default 60).

## Agent accounts

A person can create accounts for their software agents. An agent signs in as itself, with
the groups its owner picked, and never with the owner's identity. The feature is off until
`AGENTS_ENABLED=true`. `AGENT_OWNER_GROUPS` limits who may create agents (empty: every person),
`AGENT_MAX_PER_OWNER` (default 10) caps the number per owner, `AGENT_DEFAULT_DAYS` (default 90)
sets the expiry of a new or renewed agent, and `AGENT_RESOURCE_URLS` lists the https resources
that agents may reach through metadata-document clients. A client accepts agents only when its
metadata says `allow_agents: true` (see the client fields above). Agents have no sign-in code, and
an agent never signs in with its address. `AGENT_EMAIL_DOMAINS` (comma-separated, exact match, empty
for any domain) limits the domains an agent's own address may use; a leading `@` is ignored, and
addresses in the internal `agents.invalid` domain are always refused. The owner gives an agent an
address on its page; it counts only after the owner types the code mailed to it, and it is then
shared in the ID token and userinfo under the `email` scope (`email_verified` is `true`). Agent
confirmation mails always use the built-in text, so no mail-provider template is needed. Their tokens
never carry the owner's address. The owner's pages are at `/account/agents`, the
browser approval is at `/account/agents/approve`. The sign-in page offers "Sign in as an agent" for an
agent in its own browser. For an app or MCP client that the owner runs in their own browser, the
identity step after sign-in lists the owner's agents, so the owner can pick one. See
[`agent-accounts-plan.md`](agent-accounts-plan.md).

### Agent settings

| Variable                                   | Default | Meaning                                                                                            |
| ------------------------------------------ | ------- | -------------------------------------------------------------------------------------------------- |
| `AGENTS_ENABLED`                           | `false` | Turns the feature on. Off: no agent pages, no agent sign-in                                        |
| `AGENT_OWNER_GROUPS`                       | empty   | Groups a person needs to own agents (comma-separated). Empty: every active person                  |
| `AGENT_MAX_PER_OWNER`                      | `10`    | Most agents one owner may have                                                                     |
| `AGENT_DEFAULT_DAYS`                       | `90`    | Days until a new or renewed agent expires (at least 1)                                             |
| `AGENT_RESOURCE_URLS`                      | empty   | https resources that agents may reach through metadata-document clients                            |
| `AGENT_BLOCKED_RESOURCE_URLS`              | empty   | https resources that never get an agent, whatever the client says; wins over `AGENT_RESOURCE_URLS` |
| `AGENT_EMAIL_DOMAINS`                      | empty   | Domains allowed for an agent's own address (exact match, leading `@` ignored). Empty: any domain   |
| `RATE_LIMIT_CONTINUE_AS_PER_IP_PER_MINUTE` | `20`    | Choices of an agent to continue as, per IP and minute                                              |

To let an application accept agents, set `allow_agents: true` on its client (in
`CLIENTS_FILE`, or through the admin API with `PUT /clients/{clientId}` or
`PATCH /clients/{clientId}`). It is off by default. Turning it off ends the
refresh tokens of agents at that client. Nothing else is needed: agents use the
groups their owners picked, subject to each group's `agents_allowed` (see
[`admin-api.md`](admin-api.md#agent-accounts-phase-6)).

Migration 023 adds the guard triggers. It runs with the other migrations at start.

## Passkeys

Passkeys are off until `PASSKEYS_ENABLED=true`. The design is in
[`passkeys-plan.md`](passkeys-plan.md); the security notes are in
[`security.md`](security.md#passkeys).

| Variable                      | Default            | Meaning                                                                          |
| ----------------------------- | ------------------ | -------------------------------------------------------------------------------- |
| `PASSKEYS_ENABLED`            | `false`            | Turns the feature on                                                             |
| `PASSKEY_RP_ID`               | host of `ISSUER`   | Domain the passkeys belong to. The issuer's host or a parent domain of it        |
| `PASSKEY_ORIGINS`             | origin of `ISSUER` | Exact origins accepted in a passkey answer, comma-separated                      |
| `PASSKEY_EMAIL_REVERIFY_DAYS` | `90`               | Days after which a passkey sign-in asks for one emailed code; `0` turns that off |

**Choose `PASSKEY_RP_ID` before turning the feature on.** Changing it later makes
every existing passkey unusable, and people must register new ones. Use a parent
domain of the issuer's host, so that passkeys survive a later move to another
subdomain.

At start-up, with the feature on, Tunnus refuses to start when:

- the RP ID is an IP address, has a scheme, port or path, is a single label other
  than `localhost`, or is not the issuer's host or a parent of it;
- an origin has a path, is not https (http is allowed for `localhost`), or is not
  at the RP ID or below it;
- `PASSKEY_ORIGINS` does not include the issuer's origin.

Browsers refuse public suffixes such as `co.uk` as RP IDs.

Examples:

- Tunnus at `https://id.example.org`: `PASSKEY_RP_ID=example.org`. The origin
  is `https://id.example.org`, the default.
- Tunnus at `https://example.org/id`: `PASSKEY_RP_ID=example.org`. An origin has
  no path, so the origin is `https://example.org`, the default. Every application
  on that host shares this origin; read the notes in [`security.md`](security.md#passkeys)
  before turning the feature on.

```
PASSKEYS_ENABLED=true
PASSKEY_RP_ID=example.org
```

No proxy changes are needed: the passkey requests go to the same Tunnus paths as
the rest of the sign-in, and no extra headers are required.

Turning the feature off keeps stored passkeys in the database but refuses them.
Turning it on again makes them work, as long as `PASSKEY_RP_ID` has not changed.

## Invitations

Invitations are off until `INVITES_ENABLED=true`. The design is in
[`invitations-plan.md`](invitations-plan.md). They need passkeys: turning them on
without `PASSKEYS_ENABLED=true` stops start-up, and so does turning them on
without `INVITE_GROUPS`.

| Variable                       | Default | Meaning                                                                          |
| ------------------------------ | ------- | -------------------------------------------------------------------------------- |
| `INVITES_ENABLED`              | `false` | Turns the feature on. Off stops new invitations, joining and recovery links      |
| `INVITE_GROUPS`                | empty   | Members of these groups (effective groups count) may invite. Comma-separated     |
| `INVITE_MIN_AGE`               | `15`    | Age the invited person confirms. `0` removes the question. At most `120`         |
| `INVITE_DEFAULT_DAYS`          | `7`     | Default life of a link. At least 1 and at most `INVITE_MAX_DAYS`                 |
| `INVITE_MAX_DAYS`              | `30`    | Longest life of a link, in days                                                  |
| `INVITE_MAX_USES`              | `100`   | Highest number of people a leader may choose for one link                        |
| `INVITE_ACCOUNT_INACTIVE_DAYS` | `365`   | An invited account is disabled after this many days without a sign-in. `0` never |
| `INVITE_ACCOUNT_DELETE_DAYS`   | `30`    | Days from that disabling to deletion. At least 1                                 |
| `INVITE_PENDING_DAYS`          | `14`    | A join nobody approved is removed after this many days. At least 1               |

A group can be given through an invitation only when an administrator marks it
`invitable` (in the admin API, or `tunnus-admin groups update --invitable`), and when no
group it implies has a privileged name (`admin`, `admins`, `superuser`, `owner`, split on
`/ . _ @ -`) or is one of `INVITE_GROUPS`.

When the feature is off, a malformed number still stops start-up, but a value out of
range does not, so a disabled instance keeps its old settings. Read the other
requirements again before turning it on.

Invited accounts follow their own inactivity rules, which run whether or not the feature is on:

- An invited account with no sign-in for `INVITE_ACCOUNT_INACTIVE_DAYS` is disabled (`0` never).
  An account with an address is warned `INACTIVE_USER_WARN_DAYS` before that, once.
- An account disabled this way is deleted `INVITE_ACCOUNT_DELETE_DAYS` after the disabling. A
  An administrator's disabling is never deleted by this rule.
- A reactivated account gets a full new period from the reactivation.
- The global rules (`INACTIVE_USER_DELETE_DAYS`, `INACTIVE_USER_WARN_DAYS`) skip invited accounts.

People can delete their own invited account on `/account/delete`. Owners: see
[`invitations.md`](invitations.md).

```
PASSKEYS_ENABLED=true
INVITES_ENABLED=true
INVITE_GROUPS=leaders
```

## Required settings and secrets

| Setting                                                                    | Notes                                                                                                                                                                                      |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ISSUER`                                                                   | Public URL of the provider, for example `https://id.example.org` or `https://example.org/id`. No trailing slash. Every route lives under its path.                                         |
| `DATABASE_URL`                                                             | PostgreSQL 16 connection string.                                                                                                                                                           |
| `KEY_ENCRYPTION_SECRET`                                                    | Encrypts the signing keys at rest. Keep it stable. Changing it makes the stored keys unreadable. Store it in a secret manager. At least 32 characters; the example placeholder is refused. |
| `COOKIE_SECRETS`                                                           | Comma-separated cookie signing keys, newest first. Each item at least 16 characters; items starting with `change-me` are refused.                                                          |
| `CLIENTS_FILE`                                                             | Optional JSON seed file for OIDC clients (`source = file`). `${NAME}` values are read from the environment, so client secrets stay out of the file.                                        |
| `MAIL_PROVIDER`, `MAIL_FROM`, `SMTP_URL` or `BREVO_API_KEY`                | Sign-in codes are sent by mail. `console` is for development only: it logs the codes. With an https `ISSUER` it is refused unless `ALLOW_CONSOLE_MAIL=true`.                               |
| `ALLOW_CONSOLE_MAIL`                                                       | Set to `true` only to allow `MAIL_PROVIDER=console` (or unset) with an https `ISSUER`, for a non-production test instance.                                                                 |
| `DB_POOL_MAX`                                                              | Maximum database connections per process (default `10`). Idle connection errors are logged, not fatal.                                                                                     |
| `TRUST_PROXY`                                                              | Set it to the number of proxies in front of Tunnus (for example `1`), so client IP addresses are right for rate limits and audit.                                                          |
| `CONTROLLER_NAME`, `CONTROLLER_CONTACT`, `PROCESSORS` or `PROCESSORS_FILE` | Shown in the privacy notice and mail footers. See [Privacy notice](#privacy-notice).                                                                                                       |

### Rotating cookie secrets

Add the new secret at the front of `COOKIE_SECRETS` and keep the old one after
it. Restart, and once sessions signed with the old secret have expired (after
`SESSION_TTL_DAYS`, 14 by default), remove it.

### Branding and theming

All pages (login, code prompt, TOTP setup, account portal, errors, and privacy) and emails support local branding and customization via environment variables:

| Variable                | Notes                                                                                                                                                                                                                                                                                           |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BRAND_NAME`            | Service display name in titles, headings, and emails (default `Tunnus`). When `MAIL_FROM` is unset, default sender name uses `BRAND_NAME`.                                                                                                                                                      |
| `BRAND_TAGLINE`         | Optional subtitle or description shown under the brand heading.                                                                                                                                                                                                                                 |
| `BRAND_COPYRIGHT`       | Copyright notice shown in the page footer and transactional email footers (e.g. `© 2026 Example Organisation`). `BRAND_COPYRIGHT_NOTICE` is also accepted.                                                                                                                                      |
| `BRAND_COLOR`           | Primary brand colour (hex code): buttons, links, focus rings and the browser `theme-color` meta tag (default `#7e003e`). Every accent colour on the built-in pages is derived from the primary, secondary, success, warning, danger and info colours; invalid values fall back to the defaults. |
| `BRAND_SECONDARY_COLOR` | Secondary colour (hex): secondary buttons and profile avatars (default `#475569`).                                                                                                                                                                                                              |
| `BRAND_SUCCESS_COLOR`   | Success colour (hex): confirmations and active states (default `#15803d`).                                                                                                                                                                                                                      |
| `BRAND_WARNING_COLOR`   | Warning colour (hex): caution notices and paused states (default `#b45309`).                                                                                                                                                                                                                    |
| `BRAND_DANGER_COLOR`    | Danger colour (hex): errors and destructive actions (default `#b00020`).                                                                                                                                                                                                                        |
| `BRAND_INFO_COLOR`      | Info colour (hex): informational badges and tags (default `#0369a1`).                                                                                                                                                                                                                           |
| `BRAND_LOGO_FILE`       | Path to a local logo file (`.png`, `.svg`, `.jpg`, `.webp`). If unset, checks `./logo.png`, `./logo.svg`, and `/app/logo.png`. Automatically served at `<issuer>/logo<ext>`.                                                                                                                    |
| `BRAND_LOGO_URL`        | Public URL for the logo. If unset and a local logo file exists, automatically points to `<issuer>/logo<ext>`.                                                                                                                                                                                   |
| `BRAND_FAVICON_URL`     | Optional URL for browser favicon. If unset and local `favicon.ico` or logo exists, automatically linked.                                                                                                                                                                                        |
| `BRAND_TERMS_URL`       | Optional URL for Terms of Service link in the page footer.                                                                                                                                                                                                                                      |
| `BRAND_SUPPORT_URL`     | Optional URL for Support / Contact link in the page footer.                                                                                                                                                                                                                                     |
| `PRIVACY_NOTICE_URL`    | Custom external privacy notice URL; if unset, links to the built-in `<issuer>/privacy`.                                                                                                                                                                                                         |

### Brevo templates

With `MAIL_PROVIDER=brevo`, the sign-in code mail and the inactivity warning can be
sent from Brevo templates instead of the built-in text. Without a template id the
plain text is sent, as before.

| Variable                                      | Notes                                                             |
| --------------------------------------------- | ----------------------------------------------------------------- |
| `BREVO_TEMPLATE_SIGNIN_ID`                    | Template id for the sign-in code mail. Default for every locale.  |
| `BREVO_TEMPLATE_SIGNIN_ID_FI`, `_SV`, `_EN`   | Optional override for one locale.                                 |
| `BREVO_TEMPLATE_INACTIVE_ID`                  | Template id for the inactivity warning. Default for every locale. |
| `BREVO_TEMPLATE_INACTIVE_ID_FI`, `_SV`, `_EN` | Optional override for one locale.                                 |

Ids are positive integers; anything else stops start-up. The variables are ignored
unless `MAIL_PROVIDER=brevo`. For a send, the locale's id is used, else the default,
else plain text.

Every template receives these parameters, all strings:

- Sign-in code (`BREVO_TEMPLATE_SIGNIN_ID*`): `code`, `link`, `brand_name`,
  `privacy_url`, `controller_name`, `controller_contact`, `locale`.
- Inactivity warning (`BREVO_TEMPLATE_INACTIVE_ID*`): `date` (the deletion date,
  `YYYY-MM-DD`, UTC), `brand_name`, `privacy_url`, `controller_name`,
  `controller_contact`, `locale`.

`controller_name` and `controller_contact` are empty strings when `CONTROLLER_NAME`
and `CONTROLLER_CONTACT` are unset. `privacy_url` is `PRIVACY_NOTICE_URL`, or the
built-in privacy page.

A sign-in template could look like this in Brevo (the subject is set in the template):

```html
<p>Your sign-in code is <strong>{{ params.code }}</strong>.</p>
<p>Or open this link on the same device: <a href="{{ params.link }}">sign in</a></p>
<p>
  Data controller: {{ params.controller_name }} ({{ params.controller_contact }})<br />
  <a href="{{ params.privacy_url }}">Privacy notice</a>
</p>
```

Fallback rules:

- No template id for the mail kind and locale: plain text is sent.
- Brevo answers with a 4xx to a template send (the template is missing, inactive or
  rejected): the same mail is sent once more as plain text, so sign-in is not blocked.
  A warning is logged with the error name and status only, never the address or the code.
- A 5xx, a timeout or a network error is not retried as text; the send fails as any
  other mail error would.

### Mail relay for relying parties

Relying parties can offload transactional email delivery to Tunnus's configured
mail transport (`brevo`, `smtp` or `console`) by posting to `POST <issuer>/api/mail`
(also served at `POST <issuer>/admin/api/v1/mail`). The endpoint is off (`404`)
while `MAIL_RELAY_TOKEN` is empty.

When `MAIL_RELAY_TOKEN` is set, requests must carry `Authorization: Bearer <MAIL_RELAY_TOKEN>`
and a JSON body:

```json
{
  "from": "app@example.org",
  "to": ["recipient@example.org"],
  "subject": "Notification",
  "text": "Plain-text fallback body",
  "html": "<p>Optional HTML body</p>",
  "templateId": 42,
  "params": {
    "title": "Notification",
    "url": "https://app.example.org"
  }
}
```

- `from` (required): sender email address (or `Name <addr@host>`).
- `to` (required): non-empty array of recipient email addresses (up to 100).
- `subject` and `text` (required): plain-text subject and body (used directly for
  SMTP/console, or as the fallback when no `templateId` is set or when Brevo
  rejects the template with a 4xx).
- `html` (optional): HTML body (`htmlContent` in Brevo when sending without a
  template or falling back from a rejected template).
- `templateId` and `params` (optional): positive integer Brevo template id and
  template parameter object, passed to Brevo `/v3/smtp/email`.
- Responses: `200` (`{ "ok": true }`) when sent, `400` on validation failure,
  `401` on a missing or wrong bearer token, `429` after repeated failed auth
  attempts from an IP, `502` when the upstream mail provider fails.
- Every send is audited as `mail_relay.sent` with the recipient count and
  optional `templateId` only (never addresses or message content).

## Database

Tunnus needs one PostgreSQL 16 database. It can have its own database or use
its own schema in a shared server. Give it its own role that owns the schema.

- Migrations run when Tunnus starts. They are forward-only and idempotent.
- Back up the database with `pg_dump` on a schedule. Tunnus keeps no other
  state.
- Test a restore regularly: restore a dump into a scratch database and start
  Tunnus against it.

## Reverse proxy

Tunnus is served through a reverse proxy with TLS. A path prefix in `ISSUER` is
passed through unchanged: the proxy must not strip it. A minimal nginx location
for `ISSUER=https://example.org/id`:

```nginx
location /id/ {
    proxy_pass http://127.0.0.1:3000;   # no URI part: the path is passed unchanged
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
}
```

Tunnus sends `Strict-Transport-Security` itself when `ISSUER` is `https`, so
the proxy does not need to add it. Set `TRUST_PROXY` as described above, or the
rate limits see the proxy's address instead of the user's.

Do not expose `/admin/api/v1` and `/metrics` more widely than needed. The
admin API needs an admin token; `/metrics` needs its bearer token.

## First admin

Create the first administrator inside the container. The command runs
migrations, creates the user (or promotes an existing one) and prints an admin
token once on stdout. Store the token at once; it is not shown again.

```bash
docker compose exec app node bin/tunnus-admin.js bootstrap --email admin@example.org
```

## Logs

The service writes JSON lines to stdout with Pino. `LOG_LEVEL` sets the level
(default `info`). Each response logs one `request` line: method, path, status,
duration and `reqId`. The path has no query string, and `/link/<token>` segments
are logged as `/link/:token`, so link tokens and addresses in queries stay out of
the log. The request id is the client's `X-Request-Id` when it is short and
plain, otherwise a random UUID; it is returned in the `X-Request-Id` response
header, so a reverse proxy can pass its own id through. An unexpected error logs
`request failed` with the error name, code and stack frames, not the message,
and the user sees the branded error page (JSON under `/admin/api`). A failure
outside a request (`uncaughtException`, `unhandledRejection`) is logged as
`fatal error, exiting` and the process exits with status 1.

## Health and metrics

### Health

`GET <issuer>/health` needs no authentication and is never cached.

```json
{ "status": "ok", "version": "0.1.0", "checks": { "database": "ok", "signing_key": "ok" } }
```

- `status` is `ok` or `fail`. `checks.database` is `ok` or `fail` (a `SELECT 1`
  with a 2 s timeout). `checks.signing_key` is `ok` when an active key exists,
  `missing` when none does, and `fail` when the query fails.
- The response is `200` when both checks pass and `503` otherwise.
- The body carries no error messages, hostnames or counts.

### Metrics

`GET <issuer>/metrics` is off (404) while `METRICS_BEARER_TOKEN` is empty. When it
is set, requests need `Authorization: Bearer <token>`; anything else gets `401`.

Metrics are in a private registry, prefixed `tunnus_`:

| Metric                                          | Meaning                                                                 |
| ----------------------------------------------- | ----------------------------------------------------------------------- |
| `tunnus_sign_ins_total`                         | Sign-ins                                                                |
| `tunnus_sign_ups_total`                         | Accounts created by self-registration                                   |
| `tunnus_code_failures_total`                    | Wrong or expired sign-in codes                                          |
| `tunnus_mail_errors_total`                      | Failed mail sends                                                       |
| `tunnus_rate_limit_hits_total{reason}`          | Rate-limit hits; `reason` is `email`, `ip`, `daily` or `other`          |
| `tunnus_admin_auth_failures_total`              | Failed admin API authentications                                        |
| `tunnus_admin_requests_total`                   | Other admin API requests                                                |
| `tunnus_users_deleted_inactive_total`           | Accounts deleted for inactivity                                         |
| `tunnus_inactive_warnings_sent_total`           | Inactivity warnings sent                                                |
| `tunnus_mail_relayed_total`                     | Mails sent through the mail relay endpoint                              |
| `tunnus_mail_relay_auth_failures_total`         | Failed mail relay authentications                                       |
| `tunnus_users{status}`                          | Users by status (gauge)                                                 |
| `tunnus_clients{source,disabled}`               | Registered OIDC clients by source and disabled state (gauge)            |
| `tunnus_client_reloads_total`                   | OIDC provider client reloads                                            |
| `tunnus_client_invalid_total`                   | OIDC client rows skipped as invalid during reload                       |
| `tunnus_signing_key_age_seconds`                | Age of the active signing key (gauge)                                   |
| `tunnus_cleanup_last_success_timestamp_seconds` | Time of the last complete cleanup run; `0` before the first run (gauge) |

Counters are per process. With several replicas, Prometheus sums them.

Scrape configuration, with the same token as `METRICS_BEARER_TOKEN`:

```yaml
scrape_configs:
  - job_name: tunnus
    metrics_path: /id/metrics # <issuer path>/metrics
    authorization:
      type: Bearer
      credentials: <METRICS_BEARER_TOKEN>
    static_configs:
      - targets: ['tunnus:3000']
```

Suggested alerts:

- `/health` returns anything but `200` for several minutes.
- `tunnus_signing_key_age_seconds` is older than the rotation schedule (for
  example 90 days plus a margin).
- The cleanup job is stale: `time() - tunnus_cleanup_last_success_timestamp_seconds`
  exceeds two intervals. Do not alert on this when cleanup is disabled
  (`CLEANUP_DISABLED=true`), because the gauge then stays at `0`.
- A rise in `tunnus_mail_errors_total` or `tunnus_admin_auth_failures_total`.

## Cleanup

Cleanup removes data that is no longer needed. It runs in one of two ways.

- **In-process (default).** The first run starts `CLEANUP_START_DELAY_SECONDS`
  after start (default 60), plus up to 60 s of random jitter. Runs repeat every
  `CLEANUP_INTERVAL_HOURS` (default 24, minimum 1).
- **External.** Set `CLEANUP_DISABLED=true` and run `tunnus-admin cleanup` from
  cron, for example daily:

  ```bash
  docker compose exec app node bin/tunnus-admin.js cleanup
  ```

  It runs migrations first, runs all tasks once and prints the counts as JSON on
  stdout. It exits `1` when a task failed (the JSON is still printed), `0` otherwise,
  including when another run holds the lock (`{ "skipped": true }`).

With several replicas, only one run proceeds at a time: each run takes a
PostgreSQL advisory lock, and a run that cannot get it is skipped.

Tasks run in this order. Each is independent: a failing task is logged and the
others still run. Deletes and updates run in batches of 1 000 rows.

1. Delete expired sign-in payloads.
2. Delete sign-in codes that expired more than a day ago.
3. Remove IP addresses from audit rows older than `AUDIT_IP_RETENTION_DAYS`
   (default 30).
4. Delete audit rows older than `AUDIT_RETENTION_DAYS` (default 365).
5. Send inactivity warnings.
6. Delete inactive accounts.

Inactivity is measured from the last sign-in, or from creation for accounts that
never signed in. Administrators are never warned or deleted automatically. A
warning is sent `INACTIVE_USER_WARN_DAYS` (default 30) before deletion, and
signing in cancels it. Deletion happens after `INACTIVE_USER_DELETE_DAYS`
(default 365) without a sign-in.

Warnings are capped at `MAIL_DAILY_CAP` per run. They are not counted against the
sign-in code limit, which counts only sign-in codes. Each warning is sent in the
default locale, with the deletion date in UTC (`YYYY-MM-DD`).

Setting `INACTIVE_USER_DELETE_DAYS=0` turns off warnings and deletion. Setting
`AUDIT_RETENTION_DAYS=0` or `AUDIT_IP_RETENTION_DAYS=0` turns off that audit
task. Zero never means "delete everything".

Each run is audited as `cleanup.run` with the counts. A run in which no task failed
updates `tunnus_cleanup_last_success_timestamp_seconds`. A mail that fails to send is
retried by the next run and does not count as a failed task.

## Privacy notice

`<issuer>/privacy` serves the privacy notice, built from the settings: controller,
data protection officer, what is stored, why, retention and processors. The
language follows `?lang=fi|sv|en`, then `Accept-Language`, then `DEFAULT_LOCALE`.

- Set `PRIVACY_NOTICE_URL` to point the footer and `/privacy` at a notice you host
  elsewhere. `/privacy` then redirects there with `302`.
- `PROCESSORS` is a JSON list of `{ "name", "purpose", "location" }` objects. Put
  the same list in a file and set `PROCESSORS_FILE` to its path instead. Set one
  of them, not both. Invalid JSON or a wrong shape stops Tunnus at startup, and
  the error names the variable.
- If you do not use the built-in page, adapt
  [`privacy-notice-template.md`](privacy-notice-template.md).

## Upgrades

1. Back up the database.
2. Pull the new image tag and restart. Migrations run at start.
3. Check `/health`.

Migrations are forward-only, so a rollback to an older image may not start
against a migrated database. Restore the backup if you need to go back.

## Key rotation

Signing keys should be rotated on a schedule, for example every 90 days, with
the `tunnus` admin CLI (it needs `TUNNUS_URL` and `TUNNUS_ADMIN_TOKEN`, see the
[README](../README.md)):

```bash
tunnus keys rotate
```

Rotation promotes the `next` key to `active`, creates a new `next` key, and keeps
the old key published in JWKS for `KEY_RETIRED_GRACE_DAYS` (default 7). Clients
that cache JWKS keep accepting tokens signed with it during that time.

If a key may have leaked, retire it with `tunnus keys retire <kid>`. A retired
key stays published until its grace period ends, so shorten
`KEY_RETIRED_GRACE_DAYS` while you respond to the incident, and rotate so that
the active key is a new one.

## Outage

While Tunnus is down, no one can sign in to the clients that use it. Clients
should keep a local break-glass login for their own administrators, so they can
still get in to fix things.

## Related

- [`plan.md`](plan.md): design and architecture.
- [`production.md`](production.md): decisions behind this guide.
- [`conformance.md`](conformance.md): running the OpenID conformance suite.
