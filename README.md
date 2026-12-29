# Tunnus

A small, self-hosted OpenID Connect provider. Users sign in with a one-time
code or link sent to their email address (or optionally with TOTP or a passkey);
there are no passwords. Tunnus gives each user a stable `sub`, a verified `email`
(omitted for agent accounts without a confirmed address), a display `name`, and
a `groups` claim.

Version: `0.16.0` (Node 24). See [`docs/plan.md`](docs/plan.md) for the design
and [`docs/TODO.md`](docs/TODO.md) for the roadmap.

## Quick start

```bash
nvm use                 # Node 24
npm install
docker compose up -d    # PostgreSQL 16
cp .env.example .env
npm test
```

Additional checks run in CI (`.github/workflows/ci.yml`): `npm run format`,
`npm run lint`, `npm run typecheck`, `npm run test:integration` (requires
PostgreSQL via `DATABASE_URL`), `npm audit --omit=dev --audit-level=high`, and
`docker build .`.

Container images are built from the multi-stage `Dockerfile` (`node:24-slim`,
non-root `node` user, port `3000`, `HEALTHCHECK` via `bin/healthcheck.js`) and
published to GHCR by `.github/workflows/publish-image.yml`, which can also notify
a deployment webhook (`DEPLOY_WEBHOOK_URL` / `DEPLOY_WEBHOOK_TOKEN`).

## Configuration

Every setting is an environment variable; see [`.env.example`](.env.example).
Nothing deployment-specific (domains, groups, clients, branding, controller
details) is built into the code.

OIDC clients are stored in PostgreSQL (`oidc_clients`), with `CLIENTS_FILE`
acting as an optional startup seed (`source = file`), and can be managed live
without restarting via the admin API, `tunnus` CLI, `tunnus-mcp`, or
`tunnus-admin clients`. A client that wants refresh tokens needs
`"grant_types": ["authorization_code", "refresh_token"]`; its requests need
`offline_access` and `prompt=consent`. Service clients use
`grant_types: ["client_credentials"]` with a secret or `private_key_jwt` key
pair (`jwks`) and registered service scopes (`SERVICE_SCOPES`; see
[`docs/services/README.md`](docs/services/README.md)). See the clients section
of [`docs/deployment.md`](docs/deployment.md).

Passkey sign-in is off by default (`PASSKEYS_ENABLED=true`, `PASSKEY_RP_ID`,
`PASSKEY_ORIGINS`, `PASSKEY_EMAIL_REVERIFY_DAYS`); see
[`docs/passkeys-plan.md`](docs/passkeys-plan.md).

Security notes and the threat model are in [`docs/security.md`](docs/security.md).

Running Tunnus in production (image, database, reverse proxy, keys, cleanup,
backups) is described in [`docs/deployment.md`](docs/deployment.md).

Endpoints under the issuer path:

- `GET <issuer>/health`: database and signing-key status plus `version`, no
  authentication.
- `GET <issuer>/metrics`: Prometheus metrics (`tunnus_*`, including `tunnus_users`
  for people and `tunnus_agents` for agent accounts), only when
  `METRICS_BEARER_TOKEN` is set; requires `Authorization: Bearer <token>`.
- `GET <issuer>/privacy`: the privacy notice, built from the controller and
  processor settings (or a redirect to `PRIVACY_NOTICE_URL`).
- `GET <issuer>/api/v1/discovery` (and `/discovery`,
  `/api/v1/discovery/:type`, `/api/v1/discovery/services/:serviceId`): public
  service discovery catalog (supports `type`, `venue`, `capability`,
  `environment`, and `fresh` filters, CORS via `DISCOVERY_CORS_ORIGINS`, and
  upstream federation via `DISCOVERY_UPSTREAMS`), plus `PUT`/`DELETE`/
  `POST .../heartbeat` for OIDC client self-registration; see
  [`docs/discovery-api.md`](docs/discovery-api.md) and
  [`docs/discovery-api-contract.yaml`](docs/discovery-api-contract.yaml).
- `POST <issuer>/api/mail` (also `/admin/api/v1/mail`): transactional mail relay
  for relying parties, only when `MAIL_RELAY_TOKEN` is set; requires
  `Authorization: Bearer <token>`.
- `<issuer>/api/push/*` (and `POST <issuer>/admin/api/v1/push/send`): Web Push
  VAPID key (`GET /api/push/key`), device subscriptions, and bearer-authenticated
  push relay (`VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` and `MAIL_RELAY_TOKEN`).
- `POST <issuer>/api/events` (and `/api/v1/events`, `/admin/api/v1/events`) and
  `<issuer>/api/v1/notifications/*`: domain event ingestion and webhook hook /
  delivery management (`MAIL_RELAY_TOKEN`).
- `POST <issuer>/api/v1/subjects/lookup`: batch subject status lookup for
  service clients (`subject:lookup` scope, `SUBJECT_LOOKUP_RESOURCE`,
  `SUBJECT_LOOKUP_RATE_PER_MINUTE`); outbound subject webhooks run when
  `SUBJECT_EVENTS_ENABLED=true`.
- `<issuer>/api/v1/directory/*`: staff profile cards and group member lookup for
  OIDC clients with the `directory:read` scope and `directory_groups` metadata.
- `<issuer>/api/v1/integrations/*`: connected-integrations metadata API for
  authenticated OIDC clients with a verified user JWT.
- `POST <issuer>/mcp` (plus `/.well-known/oauth-protected-resource/mcp` and
  `/.well-known/oauth-authorization-server`): built-in remote MCP endpoint and
  OAuth metadata when `MCP_ENABLED=true` / `MCP_OAUTH_ENABLED=true`.
- `<issuer>/account` (including `/account/passkeys`, `/account/agents`, and
  `/account/agents/approve`): end-user self-service account portal.

## Administration

Database-side administration runs inside the container via `bin/tunnus-admin.js`
and `bin/tunnus-subjects.js`:

- `bootstrap` runs migrations, creates the user (or promotes an existing one),
  and prints an admin token once on stdout (store it at once; it is not shown
  again):

```bash
docker compose exec app node bin/tunnus-admin.js bootstrap --email admin@example.org
```

- `cleanup` runs retention and inactive-user cleanup tasks once (for external
  cron when `CLEANUP_DISABLED=true`).
- `clients` (`put`, `rotate-secret`, `adopt`, `delete`, `list`) manages OIDC
  clients in PostgreSQL without an API token.
- `node bin/tunnus-subjects.js` (`subscribe`, `list`, `enable`, `disable`,
  `rotate-secret`) manages outbound subject event webhook subscriptions.

The admin API is at `<issuer>/admin/api/v1`. Its contract is
[`openapi.yaml`](openapi.yaml), also served at `<issuer>/admin/api/v1/openapi.yaml`.
Every call needs an admin token (or an OAuth token when `MCP_OAUTH_ENABLED=true`):

```bash
curl -H "Authorization: Bearer tun_..." https://id.example.org/admin/api/v1/me
```

### The `tunnus` command

`tunnus` is a command-line client for the admin API. It reads the contract at
run time, so every operation in `openapi.yaml` is a command (`tunnus --help`
lists them; `tunnus users create --help` shows the flags). The URL and token
come from `TUNNUS_URL` and `TUNNUS_ADMIN_TOKEN`, from `--url` and
`--token-file`, or from a config file, `~/.config/tunnus/config.json`
(or `$XDG_CONFIG_HOME/tunnus/config.json`, or the file named by `--config` or
`TUNNUS_CONFIG`):

```json
{ "url": "https://id.example.org", "token": "tun_..." }
```

Keep that file readable only by you (`chmod 600`); `tunnus` warns when it is not.

```bash
tunnus whoami
tunnus users list --q ada --json
tunnus users create --email ada@example.org --display-name "Ada"
tunnus groups grant 3 6f1b1d0e-3c1e-4c7a-9a52-2f0f5a3c9b11
tunnus users delete 6f1b1d0e-3c1e-4c7a-9a52-2f0f5a3c9b11 --yes
```

Lists print a table by default and `--json` prints the response. `--all`
follows the pages. Destructive commands ask you to type `yes`; without a
terminal they need `--yes`.

### The `tunnus-mcp` server

`tunnus-mcp` exposes the same operations as tools for AI agents. Over stdio
(the default) it uses the token from the same configuration as `tunnus`:

```bash
tunnus-mcp
```

With `--http` it serves Streamable HTTP at `POST /mcp` on `MCP_HOST`
(default `127.0.0.1`) and `MCP_PORT` (default `8090`). It stores no token:
every request carries its own `Authorization: Bearer tun_...`, which goes
straight to the admin API. Put it behind TLS if it is reachable from elsewhere.

```bash
tunnus-mcp --http
```

Mutative operations in MCP are guarded: by default they are disabled until the
CLI allows them into a reviewable commit list (`tunnus mcp allow commit-list`) or
for a 15-minute window (`tunnus mcp allow 15m`). Staged actions in the commit
list can be executed from the CLI (`tunnus mcp commit`) or by MCP via
`executeCommitList` while the 15-minute window is active. Admin token management
remains CLI-only so sensitive tokens never enter an AI context.

When `MCP_ENABLED=true`, Tunnus also mounts Streamable HTTP directly at
`POST <issuer>/mcp` with RFC 9728 / RFC 8414 OAuth metadata (`MCP_OAUTH_ENABLED`,
`MCP_RESOURCE_URL`, `MCP_RESOURCE_URLS`), supporting OAuth access tokens and
restricted MCP identity modes (`open`, `pseudo_ref`, `ref_only`). A new MCP client starts in `ref_only`; `open` (real names) is a choice that asks for confirmation first.

## Agent accounts

A person can own agents: software accounts with their own id (`sub`) and the
groups the owner picked. The feature is off by default (`AGENTS_ENABLED=true`),
with optional limits via `AGENT_OWNER_GROUPS`, `AGENT_MAX_PER_OWNER`,
`AGENT_DEFAULT_DAYS`, `AGENT_RESOURCE_URLS`, `AGENT_BLOCKED_RESOURCE_URLS`, `AGENT_EMAIL_DOMAINS`, and
`RATE_LIMIT_CONTINUE_AS_PER_IP_PER_MINUTE`. Clients must opt in with
`allow_agents: true` (or `AGENT_RESOURCE_URLS` for CIMD clients). Owners manage
agents at `<issuer>/account/agents`, approve browser sign-ins at
`<issuer>/account/agents/approve`, can confirm an optional email address, or
choose one of their agents on the identity step after sign-in, in their own browser. Application developers should
read [`docs/agents-for-app-developers.md`](docs/agents-for-app-developers.md), and
owners should read the "How to use" section of
[`docs/agent-accounts-plan.md`](docs/agent-accounts-plan.md).

Administrators manage agents through the Admin API, `tunnus` CLI, and MCP
(see [`docs/admin-api.md`](docs/admin-api.md)):

- `tunnus users list` defaults to people; pass `--account-type agent` (or
  `all`) and optionally `--owner <userId>` to list agents. Restricted MCP
  identity modes only list people and omit agent-related audit events.
- Admins can inspect (`users get`), disable/enable (`users update`), and delete
  (`users delete`) agents. Disabling an agent sets `admin_locked`, preventing
  its owner from resuming or renewing it until an administrator sets it back to
  `active`.
- Group eligibility is controlled per group via `groups update` (`agents_allowed`:
  `true`, `false`, or `null` for the name rule; `admin` never accepts agents).
- Agents cannot receive `user_groups` memberships, admin rights, admin tokens,
  TOTP, or passkeys (`409 agent_account`, also enforced by database triggers in
  `migrations/023_agent_guard.sql`).

## Invitations

A team leader can invite people who are not on staff: the person opens a link, writes a name, creates
a passkey and has an account, with no email address needed. Off by default (`INVITES_ENABLED`).
Leaders, groups, approval, lost phones and the controller's duties are in
[`docs/invitations.md`](docs/invitations.md); the design is in
[`docs/invitations-plan.md`](docs/invitations-plan.md).

## Licence

[EUPL-1.2](LICENSE).
