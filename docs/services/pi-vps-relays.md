# Pi to VPS relays

Status: **planned** (`docs/plans/service-tokens-pi-vps-plan.md` in piecosystem, PR 36). Today these calls use shared keys or trust the tunnel.

Principles: verify at the edge that owns the resource, never in the tunnel; one client per caller; rights from `scope` for service tokens and from `groups` for people; no scope exists for sound or the PA.

| Client (proposed)               | Runs on | Scopes                                    | Resource   | Receiver                                              |
| ------------------------------- | ------- | ----------------------------------------- | ---------- | ----------------------------------------------------- |
| `pigateway`                     | Pi      | `relay:lifecycle`, `relay:captions:write` | the relay  | relay, with a per-client stream allow-list            |
| `web-radio-relay`               | VPS     | `events:read`                             | pigateway  | pigateway main API (fixed read-only event set)        |
| `web-radio-relay` / `pigateway` |         | `publish:read`, `publish:write`           | piprogram  | piprogram verifies itself, per-client feed allow-list |
| `picontrol-mcp` (later)         | Pi      | `publish:read` first                      | piprogram  | piprogram                                             |
| `pitimer` (later)               | Pi      | as needed, least privilege                | per target | per target                                            |

Migration is staged: shadow (verify but do not enforce), switch, enforce; every Pi app keeps working without pigateway, and the keys stay as the LAN fallback until enforcement. Tunnus changes: the scopes above, deploy 0.13+ and the client records (deploy project work).
