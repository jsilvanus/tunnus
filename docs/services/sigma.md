# Sigma — Graveyard Mapper

**Status**: Built in Sigma (simple-graveyard-mapper), self-registers via discovery client.

## Service Overview

Sigma is a web-based graveyard mapper that lets staff trace graveyard plans into SVG maps and publish versioned maps. The public can then search and find grave locations.

**Service Type**: `signage` (or `utility` depending on the classification preference)

**Discovery Registration**:
- Registers itself with Tunnus discovery as `sigma`
- Provides public search API for grave locations
- Supports S3 storage for graveyard map assets

## 1. Environment Configuration

Sigma uses the discovery client from `@tunnus/discovery` (exported via tunnus-packages) to self-register with Tunnus.

Add these environment variables to Sigma's deployment:

```env
# Tunnus discovery self-registration
TUNNUS_URL=https://tunnus.riihimaenseurakunta.fi
OIDC_CLIENT_ID=sigma
OIDC_CLIENT_SECRET=<generated-secret>

# Optional: environment label (e.g. 'staging', 'production')
DISCOVERY_ENVIRONMENT=staging

# Base URL for the service (used as endpoint_url in discovery)
BASE_URL=https://kehitys.riihimaenseurakunta.fi/sigma  # staging
BASE_URL=https://sigma.riihimaenseurakunta.fi           # production

# MCP configuration (optional, if Sigma provides MCP tools)
SIGMA_MCP_ENABLED=true
SIGMA_MCP_PORT=6501
```

## 2. Self-Registration Code

In Sigma's server startup (`src/server/index.js` or during app initialization), add:

```javascript
import { startServiceDiscovery } from '@tunnus/discovery';

// After creating the app and before the server listen() call:
const discovery = await startServiceDiscovery({
  tunnusUrl: config.tunnus.url || 'https://tunnus.riihimaenseurakunta.fi',
  clientId: config.oidc.clientId,     // sigma
  clientSecret: config.oidc.clientSecret,
  service: {
    id: 'sigma',
    name: 'Sigma — Graveyard Mapper',
    type: 'signage',
    venue: 'parish-wide',
    endpoint_url: config.baseUrl,  // https://sigma.riihimaenseurakunta.fi
    ui_url: config.baseUrl,        // same as endpoint_url for now
    mcp_url: config.sigmaEnabled
      ? `${config.baseUrl}/mcp`
      : null,
    openapi_url: `${config.baseUrl}/api/openapi.json`,
    auth: {
      type: 'oidc',
      client_id: config.oidc.clientId,  // sigma
    },
    capabilities: ['search', 'export_target'],
    metadata: {
      description: 'Trace graveyard plans and publish searchable grave locations',
      pipeline: 'primary',
    },
  },
  environment: process.env.DISCOVERY_ENVIRONMENT || 'unspecified',
  heartbeatIntervalSec: 60,
  autoDeregisterOnShutdown: true,
});

// Optional: on graceful shutdown, the discovery client deregisters automatically
// if autoDeregisterOnShutdown is true (default).
```

## 3. Tunnus Admin Setup

Register Sigma as an OIDC client in Tunnus with discovery permissions:

```bash
# On the Tunnus deployment host, or via tunnus-admin CLI:
tunnus-admin clients put sigma \
  --metadata-file - <<EOF
{
  "grant_types": ["client_credentials"],
  "token_endpoint_auth_method": "client_secret_basic",
  "scope": "openid profile",
  "allowed_resources": ["https://tunnus.riihimaenseurakunta.fi/api/v1/discovery"],
  "allow_discovery_registration": true
}
EOF

# Generate a secret and add it to Sigma's GitHub Environment:
gh secret set OIDC_CLIENT_SECRET --app sigma < /dev/null
# (or paste the secret interactively after the command)
```

## 4. Discovery Query Examples

**List all services of type "signage":**

```bash
curl https://tunnus.riihimaenseurakunta.fi/api/v1/discovery/signage
```

**Inspect Sigma's registration:**

```bash
curl https://tunnus.riihimaenseurakunta.fi/api/v1/discovery/services/sigma
```

Expected response:

```json
{
  "id": "sigma",
  "name": "Sigma — Graveyard Mapper",
  "type": "signage",
  "venue": "parish-wide",
  "endpoint_url": "https://sigma.riihimaenseurakunta.fi",
  "ui_url": "https://sigma.riihimaenseurakunta.fi",
  "mcp_url": "https://sigma.riihimaenseurakunta.fi/mcp",
  "openapi_url": "https://sigma.riihimaenseurakunta.fi/api/openapi.json",
  "auth": {
    "type": "oidc",
    "client_id": "sigma"
  },
  "capabilities": ["search", "export_target"],
  "metadata": {
    "description": "Trace graveyard plans and publish searchable grave locations",
    "pipeline": "primary"
  },
  "disabled": false,
  "owner_client_id": "sigma",
  "environment": "staging",
  "created_at": "2026-12-17T10:00:00Z",
  "updated_at": "2026-12-17T10:15:00Z"
}
```

## 5. Heartbeat & Liveness

Sigma's discovery client automatically sends a heartbeat every 60 seconds to `PUT /api/v1/discovery/services/sigma/heartbeat` using its client credentials. This keeps the registration fresh.

If Sigma shuts down gracefully, it deregisters itself with `DELETE /api/v1/discovery/services/sigma`.

## 6. MCP Endpoint

If Sigma exposes an MCP server on port 6501 or via HTTP, the `mcp_url` in the discovery registration tells other tools how to reach it:

```
https://sigma.riihimaenseurakunta.fi/mcp
```

Clients can introspect the MCP interface and tools using the standard MCP protocols.

## See Also

- **Tunnus Discovery API**: [`docs/discovery-api.md`](../discovery-api.md)
- **Sigma Repository**: [`dev/simple-graveyard-mapper`](../../dev/simple-graveyard-mapper)
- **Sigma Deploy**: [`deploy/sigma`](../../deploy/sigma)
