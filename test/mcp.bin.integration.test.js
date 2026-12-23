import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startAdmin } from './helpers/admin.js';

const BIN = fileURLToPath(new URL('../bin/tunnus-mcp.js', import.meta.url));
const BODY = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
const HEADERS = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

/** @type {Awaited<ReturnType<typeof startAdmin>>} */
let t;
/** @type {import('node:child_process').ChildProcess} */
let child;
let base = '';

/** A free localhost port, found by binding and releasing one. */
async function freePort() {
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', () => resolve(undefined)));
  const port = /** @type {any} */ (probe.address()).port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

beforeAll(async () => {
  t = await startAdmin({ schema: 'mcp_bin_it' });
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [BIN, '--http', '--url', t.issuer], {
    env: { ...process.env, MCP_HOST: '127.0.0.1', MCP_PORT: String(port) },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.includes('listening')) resolve(undefined);
    });
    child.once('exit', (code) => reject(new Error(`bin exited ${code}: ${stderr}`)));
  });
}, 30_000);

afterAll(async () => {
  child?.kill();
  await t?.close();
});

/** @param {string} authorization */
const post = (authorization) =>
  fetch(`${base}/mcp`, { method: 'POST', headers: { ...HEADERS, authorization }, body: BODY });

describe('tunnus-mcp --http', () => {
  it('refuses a well-formed but unknown tun_ token, without staging or reading anything', async () => {
    const res = await post(`Bearer tun_${'d'.repeat(43)}`);
    expect(res.status).toBe(401);
    expect((await res.json()).error.code).toBe('unauthorized');
  });

  it('refuses a request with no token', async () => {
    const res = await fetch(`${base}/mcp`, { method: 'POST', headers: HEADERS, body: BODY });
    expect(res.status).toBe(401);
  });

  it('accepts a token the remote GET /me verifies, and names the caller', async () => {
    const me = await fetch(`${t.issuer}/admin/api/v1/me`, {
      headers: { authorization: `Bearer ${t.token}` },
    });
    expect(me.status).toBe(200);
    const res = await post(`Bearer ${t.token}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('getMe');
  });
});
