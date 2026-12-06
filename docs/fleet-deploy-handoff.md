# Handoff: deploying fffleet with Tunnus service tokens

For the project that deploys Tunnus and the Pi ("Seurakunnan appit" and the Pi deploy thread). Code only was done in the media project; nothing was deployed from there. Everything is opt-in: with no `FFFLEET_OIDC_*` set, fffleet behaves as before. Design: `docs/plans/external-tokens.md` in the fffleet repository; the overview here is [services/fffleet.md](services/fffleet.md).

## 0. Versions

- fffleet **2.10.0** or later (orchestrator, worker and the `fffleet` client). Check that the new images exist in ghcr before pulling.
- Tunnus with the service scope registry (PR 43, `fleet:*` scopes built in). No migration.

## 1. Pick the two resource identifiers

Any absolute URI, but each must be the **same string** in the client records and in the matching fffleet setting. Suggestion: `https://<host>/fffleet/orchestrator` and `https://<host>/fffleet/workers` (they do not have to be reachable). The orchestrator checks the first, every worker the second; a token for one is useless on the other.

## 2. Create the Tunnus clients

All `grant_types: ["client_credentials"]`, `token_endpoint_auth_method: "client_secret_basic"`, one scope and one resource each. Secrets in the deploy side's secret store (sops), never in a repository.

| Client id                                                                  | Scope            | `allowed_resources`       | Used by                                             |
| -------------------------------------------------------------------------- | ---------------- | ------------------------- | --------------------------------------------------- |
| `fffleet-orchestrator`                                                     | `fleet:dispatch` | the workers resource      | the orchestrator, to call workers                   |
| one per static worker host, e.g. `worker-operator-pc`                      | `fleet:work`     | the orchestrator resource | that host's worker(s)                               |
| `relay`                                                                    | `fleet:submit`   | the orchestrator resource | web-radio-relay (media facade, future stt provider) |
| each app that submits directly, using the **same id as its fffleet login** | `fleet:submit`   | the orchestrator resource | e.g. Saarnavideo                                    |
| `prometheus`                                                               | `fleet:metrics`  | the orchestrator resource | the scraper                                         |

Example:

```json
{
  "client_id": "worker-operator-pc",
  "client_secret": "${WORKER_OPERATOR_PC_CLIENT_SECRET}",
  "token_endpoint_auth_method": "client_secret_basic",
  "grant_types": ["client_credentials"],
  "scope": "fleet:work",
  "allowed_resources": ["https://<host>/fffleet/orchestrator"]
}
```

No client gets `fleet:admin`: operators keep the static `FFFLEET_TOKEN`. Autoscaled Hetzner workers get **no** client; they keep their per-worker join secrets.

## 3. Orchestrator (Pi)

Add to its environment (the existing variables stay):

```
FFFLEET_OIDC_ISSUER=<issuer>
FFFLEET_OIDC_JWKS_URL=<issuer>/jwks
FFFLEET_OIDC_AUDIENCE=<orchestrator resource>
FFFLEET_OIDC_TOKEN_URL=<issuer>/token
FFFLEET_OIDC_DISPATCH_CLIENT_ID=fffleet-orchestrator
FFFLEET_OIDC_DISPATCH_CLIENT_SECRET=<secret>
FFFLEET_OIDC_DISPATCH_RESOURCE=<workers resource>
```

- With autoscaling pools (Hetzner), set `autoscale.joinSecret` in the config file; the orchestrator refuses to start without it once `FFFLEET_OIDC_ISSUER` is set.
- With an issuer set and **no** `FFFLEET_WORKER_TOKEN`, anonymous workers can no longer register. While static workers still use the shared token, keep `FFFLEET_WORKER_TOKEN` set until step 5.
- `FFFLEET_OIDC_WORKER_ID_PREFIX` lets one worker client register several worker ids that start with the prefix; otherwise the worker id must equal the client id.

## 4. Workers

Per worker (the operator PC's Docker workers first):

```
FFFLEET_WORKER_ID=worker-operator-pc            # must equal the client id (or start with the orchestrator's prefix)
FFFLEET_WORKER_CLIENT_ID=worker-operator-pc
FFFLEET_WORKER_CLIENT_SECRET=<secret>
FFFLEET_OIDC_TOKEN_URL=<issuer>/token
FFFLEET_OIDC_REGISTER_RESOURCE=<orchestrator resource>
FFFLEET_OIDC_ISSUER=<issuer>
FFFLEET_OIDC_JWKS_URL=<issuer>/jwks
FFFLEET_OIDC_AUDIENCE=<workers resource>        # the orchestrator's dispatch token is checked against this
```

A worker keeps accepting the static token as well, so migrate one worker at a time.

## 5. Rollout order and rollback

1. Deploy the new images, set the orchestrator's variables, restart it. Nothing else changes (check `GET /v1/health`, a test job on a legacy worker).
2. Migrate one worker (step 4). Check `GET /v1/workers` lists it and a job runs there. The orchestrator logs `worker ... joined`.
3. Migrate the other static workers, then apps (see below).
4. When no worker uses the shared token any more, remove `FFFLEET_WORKER_TOKEN` from the orchestrator. Rollback at any step: unset the `FFFLEET_OIDC_*` variables of that process; the old credentials were never removed.

## 6. Check

```bash
curl -s -u worker-operator-pc:$SECRET -d grant_type=client_credentials \
  -d scope=fleet:work -d resource=<orchestrator resource> <issuer>/token
```

Expect an access token with `aud` = the orchestrator resource. A wrong resource must answer `invalid_target`, an unlisted scope `invalid_scope`. Tokens live 10 minutes and there is no refresh; removing a client stops it within that time.

## 7. Apps that submit jobs

An app that today logs in to the orchestrator itself (`clientId`/`clientSecret`) moves by passing `tokenUrl` (`<issuer>/token`) and `tokenResource` (the orchestrator resource) to `createFleet`, with the issuer client of the **same id**, so its existing jobs stay visible. **Not done yet:** Saarnavideo reads only `FFFLEET_CLIENT_ID`, `FFFLEET_CLIENT_SECRET` and `FFFLEET_TOKEN`; wiring `FFFLEET_TOKEN_URL` and `FFFLEET_TOKEN_RESOURCE` into its fleet client is a small code change in that repository. The relay's `fleet`/`stt` fffleet provider is not built either.
