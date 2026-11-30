# SiPSi (simple print service)

Status: **admin sign-in built; service tokens planned** (simple-print-service PR 16).

| Client id                                                                      | Grant                           | Scopes                                                                | Resource       | Status   |
| ------------------------------------------------------------------------------ | ------------------------------- | --------------------------------------------------------------------- | -------------- | -------- |
| `sipsi`                                                                        | authorization_code              | admin group claim (`SIPSI_ADMIN_GROUP`, name in deploy config)        | SiPSi          | built    |
| SiPSi discovery client                                                         | self-registration, type `print` | none                                                                  | n/a            | planned  |
| `sissi`, `pitimer`, `piprogram`, `saarnavideo` (one client each, never shared) | client_credentials              | `print:submit`; `print:generate` only for church-year or event sheets | SiPSi base URL | proposed |

Resource server: SiPSi verifies tokens (`createTokenVerifier`), maps callers to `service:<client_id>`, and applies its own limits, per-leaflet allow-list, idempotency keys and audit log. Phone sessions and device tokens are separate and never mix with bearer tokens.

Tunnus changes: `print:*` scopes are built in (0.14.0) with per-printer instance scopes (`print:submit:hall`, `print:submit:*`), configured with `SERVICE_SCOPES`; the SiPSi resource server checks them with `scopeAllows`. `SERVICE_TYPES.PRINT` (`print`) is the discovery type.
