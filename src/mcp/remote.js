import { createHash } from 'node:crypto';

/**
 * The local MCP program (bin/tunnus-mcp.js) has no database: it asks the admin API who a token is and
 * in which identity mode (GET /me). The mode is absent, and so `open`, for an unrestricted credential.
 * @param {any} body the GET /me answer
 * @returns {string}
 */
export function identityModeOfMe(body) {
  return typeof body?.identity_mode === 'string' ? body.identity_mode : 'open';
}

/**
 * Resolve an admin token by asking the admin API (GET /me). A restricted answer names no user and no
 * token: the credential is `self`, and the grouping key is the hash of the token (local use only).
 * @param {{ url: string, fetch?: typeof globalThis.fetch }} options
 * @returns {(token: string) => Promise<
 *   | { ok: true, user: { id: string, email?: string }, token: { id: string, label?: string }, identityMode: string }
 *   | { ok: false, reason: string }
 * >}
 */
export function createRemoteTokenResolver({ url, fetch = globalThis.fetch }) {
  return async (token) => {
    try {
      const res = await fetch(`${url}/admin/api/v1/me`, {
        headers: { authorization: `Bearer ${token}`, 'tunnus-client': 'mcp' },
      });
      if (!res.ok) return { ok: false, reason: 'invalid_token' };
      const body = /** @type {any} */ (await res.json());
      const user = body?.user;
      const tokenInfo = body?.token;
      const mode = identityModeOfMe(body);
      if (mode !== 'open') {
        if (user?.id !== 'self') return { ok: false, reason: 'invalid_token' };
        return {
          ok: true,
          user: { id: 'self' },
          token: { id: createHash('sha256').update(token).digest('hex').slice(0, 32) },
          identityMode: mode,
        };
      }
      if (typeof user?.id !== 'string' || typeof tokenInfo?.id !== 'string') {
        return { ok: false, reason: 'invalid_token' };
      }
      return {
        ok: true,
        user: { id: user.id, email: user.email },
        token: { id: tokenInfo.id, label: tokenInfo.label },
        identityMode: 'open',
      };
    } catch {
      return { ok: false, reason: 'invalid_token' };
    }
  };
}

/**
 * The identity mode of a bearer token as the admin API answers it (`open` when it cannot be read).
 * @param {{ url: string, fetch?: typeof globalThis.fetch }} options
 * @returns {(token: string) => Promise<string>}
 */
export function createRemoteModeOf({ url, fetch = globalThis.fetch }) {
  return async (token) => {
    const res = await fetch(`${url}/admin/api/v1/me`, {
      headers: { authorization: `Bearer ${token}`, 'tunnus-client': 'mcp' },
    });
    return res.ok ? identityModeOfMe(await res.json()) : 'open';
  };
}
