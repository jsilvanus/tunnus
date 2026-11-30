# Handoff: deploying the stt capability (Tunnus side)

For the project that deploys Tunnus ("Seurakunnan appit", riksunsrk infra procedure). Code only was done in the media project; nothing was deployed from there.

## 1. Deploy Tunnus 0.13.0

- No database migration. New client metadata key `scope` is stored in the existing `oidc_clients.metadata` JSON.
- Backwards compatible: existing clients and tokens behave as before. New: `client_credentials` grant (only for service clients), service scopes, `GET /api/v1/discovery?fresh=`.
- After deploy check: `GET <issuer>/.well-known/openid-configuration` lists `client_credentials` in `grant_types_supported`, and the existing sign-in still works.

## 2. Create the service clients

One client per consumer, least privilege (one scope, one resource). With the admin API or CLI (`tunnus clients put <id> ...`) or, if clients come from `CLIENTS_FILE`, an entry like the one in `clients.example.json`:

```json
{
  "client_id": "saarnavideo",
  "client_secret": "${SAARNAVIDEO_TUNNUS_CLIENT_SECRET}",
  "token_endpoint_auth_method": "client_secret_basic",
  "grant_types": ["client_credentials"],
  "scope": "stt:use",
  "allowed_resources": ["https://<relay host>/api/v1/stt"]
}
```

Suggested clients: `saarnavideo` and `sissi` with `stt:use`. The resource URI is exactly the relay's public or internal stt base URL as the relay is configured (`STT_RESOURCE_URI`, see the relay docs); the consumer and the relay must use the same string. The secrets go into the deploy side's sops files and each app's environment (`TUNNUS_URL`, `TUNNUS_CLIENT_ID`, `TUNNUS_CLIENT_SECRET`); nothing in a repository.

The relay itself needs no new client for tokens: it verifies tokens against `<issuer>/jwks`. It keeps its existing discovery-registration client (the one used for `media-relay`).

## 3. Check

```bash
curl -s -u saarnavideo:$SECRET -d grant_type=client_credentials -d scope=stt:use \
  -d resource=https://<relay host>/api/v1/stt <issuer>/token
```

Expect `{"access_token":"<jwt>","expires_in":600,"scope":"stt:use","token_type":"Bearer"}`. A different `resource` or `scope` must answer 400 (`invalid_target` / `invalid_scope`). Rotate a consumer's secret by replacing it in the client record; tokens expire within 10 minutes.
