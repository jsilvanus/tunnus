# Sissi (signage)

Status: **sign-in built (off by default), flash check planned.**

- **People:** Sissi's admin sign-in uses the Tunnus code flow with client `sissi`; Sissi shows view ids and keys only, rights live in Tunnus (keys like `sissi:write@view`). The Canva app's own client is described in [canva.md](canva.md). Sissi registers itself in discovery (type `signage`) with the same client.
- **Flash check on the fleet (planned, simple-smart-signage PR 31):** a separate service client so rotating it does not touch the sign-in client.

| Client id                                          | Grant                          | Scopes                      | Resource                   | Status                                    |
| -------------------------------------------------- | ------------------------------ | --------------------------- | -------------------------- | ----------------------------------------- |
| `sissi`                                            | authorization_code (+ refresh) | people's scopes and groups  | Sissi                      | built                                     |
| `sissi-flash`                                      | client_credentials             | `fleet:flash`, `fleet:read` | the relay's fleet base URL | planned                                   |
| `sissi` stt use                                    | client_credentials             | `stt:use`                   | the relay's stt base URL   | proposed (could be a separate client too) |
| `sissi` print (if Sissi ever prints automatically) | client_credentials             | `print:submit`              | SiPSi                      | proposed, waits for Juha's decision       |

The relay, not the fleet, checks `fleet:flash`: it allows only job type `flash-analysis`, one `https:` input from allowed hosts and an inline output, then submits as its own fleet client. Any fleet problem is `unavailable` and Sissi uses its local ffmpeg check. The flash client is separate because the sign-in client's secret is shared with Sissi's admin sign-in and discovery registration, so reusing it would tie their rotation together.
