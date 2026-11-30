# Transcription (`stt`)

Status: **built.** Tunnus 0.13.0 has the grant, scopes and `stt` discovery type. The relay side is merged (`web-radio-relay`, `/api/v1/stt/*`). Client records and deployment belong to the Tunnus deploy project.

- Resource server: the relay, which verifies Tunnus tokens against `<issuer>/jwks`; audience = its `STT_RESOURCE_URI` (the exact same string in every client record).
- Providers behind the relay: the operator PC GPU host through a tunnel now; an fffleet worker or Hetzner burst machine later (see [fffleet.md](fffleet.md)). Consumers never see the provider.
- Grant: `client_credentials`. Scopes: `stt:use` (submit, read own jobs), `stt:read`, `stt:admin` (relay management, not for apps).

| Client id                         | Scopes                                        | Resource           | Status                          |
| --------------------------------- | --------------------------------------------- | ------------------ | ------------------------------- |
| `saarnavideo`                     | `stt:use`                                     | relay stt base URL | proposed                        |
| `sissi`                           | `stt:use`                                     | relay stt base URL | proposed                        |
| relay discovery client (existing) | none; registers the `stt-batch` catalog entry | n/a                | live pattern (as `media-relay`) |

Groups: none. People do not call this by hand yet (group-based use through the code flow is not built).

Check and rotation: see [../stt-deploy-handoff.md](../stt-deploy-handoff.md). Design: [../stt-capability-plan.md](../stt-capability-plan.md).
