# fffleet orchestrator and workers

Status: **planned.** Plan: `docs/plans/external-tokens.md` in the fffleet repository (PR 42). fffleet stays generic; this file holds the Tunnus-specific part.

Decisions (2026-11-30): the orchestrator mints its own dispatch tokens (option A); autoscaled Hetzner workers keep per-worker join secrets and get no Tunnus client; a pull mode for workers behind NAT is planned separately; `owner = sub` with no prefix; a 10 minute token lifetime is accepted, admin stays on the static token.

Two audiences: the orchestrator's job API and registration (`aud` = the orchestrator resource) and the workers' job API (`aud` = the worker resource).

| Client id (proposed)                                             | Used by                          | Scope                                                                      | Audience     |
| ---------------------------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------- | ------------ |
| `relay` (fleet capability and the future stt `fffleet` provider) | web-radio-relay                  | `fleet:submit`                                                             | orchestrator |
| one per static worker host, e.g. the operator PC                 | fffleet workers                  | `fleet:work`                                                               | orchestrator |
| `fffleet-orchestrator`                                           | the orchestrator calling workers | `fleet:dispatch`                                                           | workers      |
| `prometheus`                                                     | metrics scraper                  | `fleet:metrics`                                                            | orchestrator |
| existing app logins (Saarnavideo and others)                     | apps that submit directly        | `fleet:submit`, same client id as their fffleet login so jobs stay visible | orchestrator |

No app gets `fleet:admin`; operators use the static token. Consumers of the relay (Sissi, Saarnavideo) never hold a fleet token: they hold `stt:use` or `media:flash` for the relay only.

Tunnus changes: add the `fleet:*` scopes to the service scope list and bind each client to one audience; no new discovery type is needed for the orchestrator itself. Client secrets go into the deploy side's secret store and each host's environment (`FFFLEET_CLIENT_ID`, `FFFLEET_CLIENT_SECRET`, `FFFLEET_TOKEN_URL`, `FFFLEET_TOKEN_RESOURCE`).
