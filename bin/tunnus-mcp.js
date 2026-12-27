#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadSpec, readSpecText } from '../src/admin/spec.js';
import { ConfigError, resolveConfig } from '../src/client/config.js';
import { createApiClient } from '../src/client/http.js';
import { createMcpHttpApp } from '../src/mcp/http.js';
import { createMcpJwtVerifier } from '../src/mcp/oauth.js';
import { createMcpServer } from '../src/mcp/server.js';
import { hashIdentitySession } from '../src/mcp/identity.js';
import {
  createRemoteModeOf,
  createRemoteTokenResolver,
  identityModeOfMe,
} from '../src/mcp/remote.js';
import { resolveMcpStatePath } from '../src/client/mcpState.js';
import { clientOperations } from '../src/client/operations.js';

const USAGE = `Usage:
  tunnus-mcp [--url <url>] [--config <file>] [--token-file <file>] [--spec <file>]
      MCP over stdio. The admin token comes from the same configuration as the tunnus CLI.
  tunnus-mcp --http [--url <url>] [--config <file>] [--spec <file>]
      MCP over Streamable HTTP at POST /mcp, listening on MCP_HOST (default 127.0.0.1)
      and MCP_PORT (default 8090). Each request carries its own "Authorization: Bearer tun_..."
      header; the server holds no token.

Destructive operations and admin token management are only available from the tunnus CLI.
Log output goes to stderr; stdout carries the protocol in stdio mode.
`;

/**
 * @param {string} message
 * @returns {number} exit code 2
 */
function usageError(message) {
  process.stderr.write(`${message}\n\n${USAGE}`);
  return 2;
}

/** @returns {Promise<number>} */
async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      http: { type: 'boolean' },
      url: { type: 'string' },
      config: { type: 'string' },
      'token-file': { type: 'string' },
      spec: { type: 'string' },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const env = process.env;
  const readFile = (/** @type {string} */ path) => readFileSync(path, 'utf8');
  const spec = loadSpec(values.spec ? readFile(values.spec) : readSpecText());
  let config;
  try {
    config = resolveConfig({
      flags: { url: values.url, config: values.config, tokenFile: values['token-file'] },
      env,
      home: homedir(),
      readFile,
      stat: (path) => statSync(path),
    });
  } catch (/** @type {any} */ err) {
    if (!(err instanceof ConfigError)) throw err;
    return usageError(err.message);
  }
  for (const warning of config.warnings) process.stderr.write(`warning: ${warning}\n`);
  if (!config.url) {
    return usageError(
      'No Tunnus URL. Set TUNNUS_URL, pass --url, or add "url" to the config file.',
    );
  }

  if (values.http) {
    const host = env.MCP_HOST ?? '127.0.0.1';
    const port = Number(env.MCP_PORT ?? 8090);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      return usageError('MCP_PORT must be a port number');
    }
    const publicUrl = (env.MCP_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
    const identityModeOfToken = createRemoteModeOf({ url: config.url });
    const oauth =
      env.MCP_OAUTH_ENABLED === 'true' || publicUrl
        ? (() => {
            const base = publicUrl || `http://${host}:${port}`;
            const resourceUrl =
              (env.MCP_RESOURCE_URL ?? '').trim().replace(/\/+$/, '') || `${base}/mcp`;
            const resourceMetadataUrl = `${base}/.well-known/oauth-protected-resource/mcp`;
            const jwksUrl = `${config.url}/jwks`;
            return {
              resourceUrl,
              authorizationServerUrl: config.url,
              resourceMetadataUrl,
              verifyToken: createMcpJwtVerifier({
                issuer: config.url,
                audience: resourceUrl,
                fetchJwks: async () => {
                  const res = await fetch(jwksUrl);
                  if (!res.ok) throw new Error(`JWKS fetch failed (${res.status})`);
                  return /** @type {Promise<{ keys: any[] }>} */ (res.json());
                },
              }),
              // This process has no database: the admin check is the remote admin API's own, asked
              // with the same token (GET /me answers 200 only for an active is_admin token).
              isActiveAdmin: async (/** @type {string} */ _userId, /** @type {string} */ token) => {
                const res = await fetch(`${config.url}/admin/api/v1/me`, {
                  headers: { authorization: `Bearer ${token}`, 'tunnus-client': 'mcp' },
                });
                return res.ok;
              },
              identityModeOf: identityModeOfToken,
            };
          })()
        : undefined;
    // This process has no database, so a tun_ token is verified remotely: GET /me answers 200 only
    // for an active admin token, and its body names the user and the token. Any other outcome
    // (refusal, missing fields, network error) refuses the request.
    const resolveTokenUser = createRemoteTokenResolver({ url: config.url });
    const app = createMcpHttpApp({
      spec,
      url: config.url,
      oauth,
      resolveTokenUser,
      remoteIdentity: true,
    });
    app.listen(port, host, () => {
      process.stderr.write(`tunnus-mcp listening on http://${host}:${port}/mcp\n`);
    });
    return 0;
  }

  if (!config.token) {
    return usageError(
      'No admin token. Set TUNNUS_ADMIN_TOKEN, pass --token-file, or add "token" to the config file.',
    );
  }
  // One session key per process. It is sent to the API only in a restricted identity mode, so that
  // an open-mode run makes the same calls as before. The API maps and projects; this process stages.
  const sessionKey = randomUUID();
  // Every call says it is an MCP client, from the first call (GET /me) on: a credential without a
  // chosen mode is then restricted. The header can only make the API stricter.
  /** @type {Record<string, string>} */
  const identityHeaders = { 'Tunnus-Client': 'mcp' };
  const client = createApiClient({
    url: config.url,
    token: config.token,
    headers: identityHeaders,
  });
  /** @type {import('../src/mcp/server.js').RemoteIdentity | null} */
  let remoteIdentity = null;
  try {
    const getMe = clientOperations(spec).find((op) => op.operationId === 'getMe');
    if (!getMe) throw new Error('the spec has no getMe operation');
    const me = await client.call(getMe, { params: {} });
    const mode = identityModeOfMe(me.body);
    if (mode !== 'open') {
      identityHeaders['Tunnus-Identity-Session'] = sessionKey;
      remoteIdentity = {
        mode: /** @type {'pseudo_ref' | 'ref_only'} */ (mode),
        sessionHash: hashIdentitySession(sessionKey),
        sessionKey,
      };
    }
  } catch (/** @type {any} */ err) {
    process.stderr.write(
      `warning: could not read the identity mode (${err?.message ?? err}); running in open mode\n`,
    );
  }
  const statePath = resolveMcpStatePath({
    env,
    configPath: config.configPath,
    home: homedir(),
  });
  const server = createMcpServer({
    spec,
    callApi: (op, args) => client.call(op, args),
    statePath,
    readFile,
    remoteIdentity,
  });
  await server.connect(new StdioServerTransport());
  return 0;
}

try {
  process.exitCode = await main();
} catch (/** @type {any} */ err) {
  process.stderr.write(`${err?.message ?? err}\n`);
  process.exitCode = 2;
}
