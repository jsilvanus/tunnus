# picontrol and pigateway listeners

Status: **PIN live; Tunnus sign-in only on the Canva listener; no service tokens yet.**

| Listener                             | People                                                        | Machines                                                                   |
| ------------------------------------ | ------------------------------------------------------------- | -------------------------------------------------------------------------- |
| picontrol UI (LAN and the VPS relay) | PIN, 24 h sliding; the operator PC is exempt on the LAN       | none                                                                       |
| pigateway main API                   | LAN trust                                                     | Pi to VPS service tokens planned, see [pi-vps-relays.md](pi-vps-relays.md) |
| pigateway Canva listener             | Tunnus sign-in ([canva.md](canva.md)); shared key as fallback | none                                                                       |
| picontrol relay on the VPS           | PIN                                                           | relay scopes planned                                                       |

Rules that stay: content adding works off the LAN, destructive and setup routes are LAN only; nothing reachable by a service token touches sound, the PA, mixer levels, mutes or routing.
