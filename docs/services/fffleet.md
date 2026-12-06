# fffleet orchestrator and workers

Status: **built, not deployed.** fffleet 2.10.0 accepts issuer tokens (opt-in `FFFLEET_OIDC_*`); the `fleet:*` scopes are in Tunnus (scope registry, PR 43). What is left is deploy work: [../fleet-deploy-handoff.md](../fleet-deploy-handoff.md). Plan: `docs/plans/external-tokens.md` in the fffleet repository. fffleet stays generic; this file holds the Tunnus-specific part.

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

Tunnus changes: none left (the `fleet:*` scopes exist; each client is bound to one audience through `allowed_resources`; no new discovery type is needed for the orchestrator itself). Client secrets go into the deploy side's secret store and each host's environment; the variable names are in the handoff.
