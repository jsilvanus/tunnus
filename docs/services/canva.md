# Canva app

Status: **built.** Client record merged in the infra repository (riksunsrk/infra PR 18); pigateway verifier merged (pigateway PR 51), everything off by default.

| Client id | Grant                                                                                           | Resources                                                                                                                       | Status                                                 |
| --------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `canva`   | authorization_code + refresh_token, first party, `client_secret_basic`, `always_include_groups` | pigateway (audience equals `PIGATEWAY_OIDC_AUDIENCE`, default `pigateway`); Sissi's public URL (equals `SISSI_TUNNUS_AUDIENCE`) | record merged; secret and redirect URI are deploy work |

- Rights come from the person's groups, mapped by pigateway (`PIGATEWAY_OIDC_GROUP_RIGHTS`, presets `@viewer`, `@operator`, `@content`, `@admin`). Group names live in deploy config. `canva:write` covers pushing and playlist-only action lists; `canva:operate` covers setup, control and live steps. `*` never covers `canva` or `sissi`.
- Service tokens never get `canva:*` (people's rights).
- The shared tunnel key stays as a fallback until `PIGATEWAY_CANVA_TUNNEL_API_KEY_FALLBACK=false`.
- Open at deploy: the Canva developer portal redirect URI, the secret in sops, and the real Sissi host in `allowed_resources`.
