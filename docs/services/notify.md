# Notifications (`notify`)

Status: **planned** (`docs/notify-capability-plan.md`, Tunnus PR 41).

- Resource server: pinotify, the parish-wide sender. It owns contacts, consent, provider secrets and the log, and applies a per-client policy (default deny) and limits keyed by `client_id`.
- Scopes: `notify:send`, `notify:read` (own log entries). No `notify:admin` for services: contacts and providers are edited by a signed-in person in the `notify-admin` group (suggested name, final name in deploy config).
- LCYT's own `lcyt-notify` does not take Tunnus tokens; it moves to `notify-core` later. If LCYT raises a church-level alert it is an ordinary client of pinotify.

| Client id                                                             | Grant                            | Scope         | Resource          | Status   |
| --------------------------------------------------------------------- | -------------------------------- | ------------- | ----------------- | -------- |
| one per consumer app (see the plan's section 7 for the suggested set) | client_credentials               | `notify:send` | pinotify base URL | proposed |
| pinotify discovery client                                             | self-registration, type `notify` | none          | n/a               | planned  |

Tunnus changes: `notify:*` scopes, `SERVICE_TYPES.NOTIFY`, scope registry refactor, tests, version 0.14.0, and a deploy handoff (`docs/notify-deploy-handoff.md`).
