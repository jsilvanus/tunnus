# Services that use Tunnus

One file per integration: what it is, which Tunnus clients it has or needs, grant, scopes, groups, and whether it is live. This is the index; the plans linked from each file hold the reasoning.

Status words: **live** (deployed and used), **built** (code merged, off by default or not deployed), **planned** (a plan PR exists, nothing built), **proposed** (named in a plan, not yet agreed).

Rules that apply to every row: hostnames, IPs, secrets and real group names are not in this repository (deploy secrets and the private deploy repos hold them); service scopes never reach a person's token; a service client has `grant_types` exactly `["client_credentials"]`, secret auth, a `scope` list and a non-empty `allowed_resources`; tokens live 10 minutes, so disabling a client is the revocation.

| Integration                       | Who                                             | Grant                                        | Status                                                              | File                                             |
| --------------------------------- | ----------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------- | ------------------------------------------------ |
| Transcription (`stt`)             | Saarnavideo, Sissi call the relay               | client credentials                           | built (Tunnus 0.13.0, relay merged, client records are deploy work) | [stt.md](stt.md)                                 |
| fffleet orchestrator and workers  | relay, worker hosts, orchestrator, Prometheus   | client credentials                           | planned                                                             | [fffleet.md](fffleet.md)                         |
| Sissi (signage)                   | people sign in; Sissi calls the fleet and print | code flow, client credentials                | sign-in built, flash check planned                                  | [sissi.md](sissi.md)                             |
| SiPSi (print service)             | admins sign in; apps print                      | code flow, client credentials                | admin sign-in built, service tokens planned                         | [sipsi.md](sipsi.md)                             |
| Notifications (`notify`)          | pinotify as resource; apps as senders           | client credentials                           | planned                                                             | [notify.md](notify.md)                           |
| Pi to VPS relays                  | pigateway, relay, piprogram callers             | client credentials                           | planned                                                             | [pi-vps-relays.md](pi-vps-relays.md)             |
| Subject lookup and `user.deleted` | services keeping records per user `sub`         | client credentials (lookup); signed webhook  | built, 0.15.0, off by default                                       | [subjects.md](subjects.md)                       |
| Canva app                         | people sign in (Canva listener on pigateway)    | code flow                                    | built                                                               | [canva.md](canva.md)                             |
| picontrol and pigateway listeners | people                                          | PIN today; Tunnus on the Canva listener only | live (PIN), no service tokens yet                                   | [picontrol-pigateway.md](picontrol-pigateway.md) |

## Service scopes registry (built, 0.14.0)

`src/oidc/serviceScopes.js` is a registry of families with built-in actions for every row below; a deployment adds instances (printer ids, feeds, streams) or new families with `SERVICE_SCOPES` (see `docs/deployment.md`, "Service scopes"). Families marked with instances also have `<family>:<action>:<instance>` and `<family>:<action>:*` scopes: `media`, `print`, `relay`, `publish`; any family can be given instances in the config. Never grant an `admin`-style service scope that is not listed here (`print:admin` stays reserved and is not registered).

| Capability                                | Scopes                                                                                    | Resource (`aud`)                                  | Plan                                          |
| ----------------------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------- | --------------------------------------------- |
| `stt`                                     | `stt:use`, `stt:read`, `stt:admin`                                                        | the relay's stt base URL                          | built                                         |
| `media` (relay-fronted, consumer facing)  | `media:flash`, `media:probe`, `media:read`, `media:admin`, `media:jobs`                   | the relay's fleet base URL                        | Sissi flash plan (simple-smart-signage PR 31) |
| fffleet itself (orchestrator and workers) | `fleet:submit`, `fleet:work`, `fleet:dispatch`, `fleet:admin`, `fleet:metrics`            | orchestrator and worker resources (two audiences) | fffleet PR 42                                 |
| `print`                                   | `print:submit`, `print:generate`, `print:read` (`print:admin` reserved)                   | SiPSi base URL                                    | simple-print-service PR 16                    |
| `notify`                                  | `notify:send`, `notify:read`                                                              | pinotify base URL                                 | Tunnus PR 41                                  |
| `mail`                                    | `mail:read`                                                                               | the mail service's MCP URL                        | built                                         |
| Pi to VPS                                 | `relay:lifecycle`, `relay:captions:write`, `events:read`, `publish:read`, `publish:write` | relay, pigateway, piprogram                       | piecosystem PR 36                             |
| `subject` (lookup)                        | `subject:lookup`                                                                          | Tunnus lookup endpoint (`/api/v1/subjects`)       | built, 0.15.0, see [subjects.md](subjects.md) |
| `subject` (names)                         | `subject:name`                                                                            | Tunnus names endpoint (`/api/v1/subjects/names`)  | built, see [subjects.md](subjects.md)         |

Decided: `fleet:*` is for fffleet's own roles; the relay-facing scopes use the `media:` prefix (`media:flash`, `media:probe`, `media:read`, `media:admin`, `media:jobs`; service type `fleet`, path `/api/v1/fleet`).

Not scopes, never to be added for services: `canva:*` rights, picontrol operate and setup routes, anything for sound or the PA. Those are people's rights or stay on the LAN behind Juha's confirmation rule.
