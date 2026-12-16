import { audit } from '../audit.js';

export const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const ALLOWED_STATUSES = new Set(['active', 'reauthorization_required', 'disconnected']);
const FORBIDDEN_METADATA_KEYS = new Set([
  'access_token',
  'refresh_token',
  'id_token',
  'token',
  'secret',
  'client_secret',
  'password',
  'authorization_code',
  'credentials',
]);

/**
 * Error for connected-integrations validation or authorization failures.
 */
export class IntegrationError extends Error {
  /**
   * @param {'invalid_request' | 'not_found' | 'forbidden'} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'IntegrationError';
    this.code = code;
  }
}

/**
 * @param {unknown} v
 * @returns {v is Record<string, unknown>}
 */
function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Recursively ensure metadata contains no credential/token keys.
 * @param {Record<string, unknown>} obj
 */
function assertNoSecretKeys(obj) {
  for (const [k, val] of Object.entries(obj)) {
    if (FORBIDDEN_METADATA_KEYS.has(k.toLowerCase())) {
      throw new IntegrationError(
        'invalid_request',
        `metadata must not contain credential field '${k}'`,
      );
    }
    if (isPlainObject(val)) {
      assertNoSecretKeys(val);
    }
  }
}

/**
 * Validate an incoming connected-integration payload.
 * @param {unknown} body
 */
export function validateIntegrationInput(body) {
  if (!isPlainObject(body)) {
    throw new IntegrationError('invalid_request', 'Request body must be a JSON object');
  }

  if (typeof body.provider !== 'string' || !PROVIDER_PATTERN.test(body.provider.trim())) {
    throw new IntegrationError(
      'invalid_request',
      'provider must be 1-64 chars matching ^[a-z0-9][a-z0-9._-]{0,63}$',
    );
  }
  const provider = body.provider.trim();

  const rawRef = body.connection_ref ?? 'default';
  if (typeof rawRef !== 'string' || rawRef.trim().length === 0 || rawRef.trim().length > 128) {
    throw new IntegrationError('invalid_request', 'connection_ref must be 1-128 characters');
  }
  const connection_ref = rawRef.trim();

  let account_label = null;
  if (body.account_label !== undefined && body.account_label !== null) {
    if (typeof body.account_label !== 'string' || body.account_label.trim().length > 128) {
      throw new IntegrationError(
        'invalid_request',
        'account_label must be a string up to 128 characters',
      );
    }
    account_label = body.account_label.trim() || null;
  }

  const status = body.status ?? 'active';
  if (typeof status !== 'string' || !ALLOWED_STATUSES.has(status)) {
    throw new IntegrationError(
      'invalid_request',
      `status must be one of: ${[...ALLOWED_STATUSES].join(', ')}`,
    );
  }

  let manage_url = null;
  if (body.manage_url !== undefined && body.manage_url !== null && body.manage_url !== '') {
    if (typeof body.manage_url !== 'string') {
      throw new IntegrationError('invalid_request', 'manage_url must be a valid http(s) URL');
    }
    let parsed;
    try {
      parsed = new URL(body.manage_url.trim());
    } catch {
      throw new IntegrationError('invalid_request', 'manage_url must be a valid http(s) URL');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new IntegrationError('invalid_request', 'manage_url must use http or https');
    }
    manage_url = parsed.toString();
  }

  /** @type {Record<string, unknown>} */
  let metadata = {};
  if (body.metadata !== undefined) {
    if (!isPlainObject(body.metadata)) {
      throw new IntegrationError('invalid_request', 'metadata must be a JSON object');
    }
    assertNoSecretKeys(body.metadata);
    metadata = body.metadata;
  }

  return { provider, connection_ref, account_label, status, manage_url, metadata };
}

/**
 * Format a database row as a connected integration JSON object.
 * @param {Record<string, any>} row
 */
export function integrationJson(row) {
  return {
    id: row.id,
    user_id: row.user_id,
    client_id: row.client_id,
    provider: row.provider,
    connection_ref: row.connection_ref,
    account_label: row.account_label ?? null,
    status: row.status,
    manage_url: row.manage_url ?? null,
    metadata: isPlainObject(row.metadata) ? row.metadata : {},
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

/**
 * List connected integrations for a user, optionally scoped to a client.
 * @param {import('pg').Pool} pool
 * @param {string} userId
 * @param {{ clientId?: string }} [options]
 */
export async function listUserIntegrations(pool, userId, { clientId } = {}) {
  const params = [userId];
  let where = 'WHERE user_id = $1';
  if (clientId) {
    params.push(clientId);
    where += ` AND client_id = $${params.length}`;
  }
  const res = await pool.query(
    `SELECT id, user_id, client_id, provider, connection_ref, account_label, status, manage_url, metadata, created_at, updated_at
       FROM connected_integrations
      ${where}
      ORDER BY client_id ASC, provider ASC, connection_ref ASC`,
    params,
  );
  return res.rows.map(integrationJson);
}

/**
 * Upsert a connected integration owned by `(userId, clientId)`.
 * @param {import('pg').Pool} pool
 * @param {{ userId: string, clientId: string, body: unknown }} params
 */
export async function upsertIntegration(pool, { userId, clientId, body }) {
  const v = validateIntegrationInput(body);
  const res = await pool.query(
    `INSERT INTO connected_integrations (
       user_id, client_id, provider, connection_ref, account_label, status, manage_url, metadata
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (user_id, client_id, provider, connection_ref) DO UPDATE SET
       account_label = EXCLUDED.account_label,
       status = EXCLUDED.status,
       manage_url = EXCLUDED.manage_url,
       metadata = EXCLUDED.metadata,
       updated_at = now()
     RETURNING id, user_id, client_id, provider, connection_ref, account_label, status, manage_url, metadata, created_at, updated_at, (xmax = 0) AS created`,
    [
      userId,
      clientId,
      v.provider,
      v.connection_ref,
      v.account_label,
      v.status,
      v.manage_url,
      JSON.stringify(v.metadata),
    ],
  );
  const row = res.rows[0];
  const integration = integrationJson(row);
  const created = Boolean(row.created);
  await audit(pool, {
    action: created ? 'integration.connected' : 'integration.updated',
    actorUserId: userId,
    targetType: 'connected_integration',
    targetId: integration.id,
    details: { clientId, provider: integration.provider, status: integration.status },
  }).catch(() => {});
  return { integration, created };
}

/**
 * Delete a connected integration by ID, enforcing both userId and clientId ownership.
 * @param {import('pg').Pool} pool
 * @param {{ userId: string, clientId: string, integrationId: string }} params
 */
export async function deleteIntegration(pool, { userId, clientId, integrationId }) {
  const res = await pool.query(
    'DELETE FROM connected_integrations WHERE id = $1 AND user_id = $2 AND client_id = $3 RETURNING id, provider',
    [integrationId, userId, clientId],
  );
  const deleted = (res.rowCount ?? 0) > 0;
  if (deleted) {
    await audit(pool, {
      action: 'integration.disconnected',
      actorUserId: userId,
      targetType: 'connected_integration',
      targetId: integrationId,
      details: { clientId, provider: res.rows[0]?.provider },
    }).catch(() => {});
  }
  return deleted;
}

/**
 * Delete a connected integration by `(provider, connectionRef)`, enforcing `(userId, clientId)`.
 * @param {import('pg').Pool} pool
 * @param {{ userId: string, clientId: string, provider: string, connectionRef: string }} params
 */
export async function deleteIntegrationByProviderRef(
  pool,
  { userId, clientId, provider, connectionRef },
) {
  const res = await pool.query(
    'DELETE FROM connected_integrations WHERE user_id = $1 AND client_id = $2 AND provider = $3 AND connection_ref = $4 RETURNING id',
    [userId, clientId, provider, connectionRef],
  );
  const deleted = (res.rowCount ?? 0) > 0;
  if (deleted) {
    await audit(pool, {
      action: 'integration.disconnected',
      actorUserId: userId,
      targetType: 'connected_integration',
      targetId: res.rows[0].id,
      details: { clientId, provider, connectionRef },
    }).catch(() => {});
  }
  return deleted;
}

/**
 * Remove all connected integrations for a user's revoked client grant.
 * @param {import('pg').Pool} pool
 * @param {{ userId: string, clientId: string }} params
 */
export async function deleteClientIntegrationsForUser(pool, { userId, clientId }) {
  await pool.query(
    'DELETE FROM connected_integrations WHERE user_id = $1 AND client_id = $2',
    [userId, clientId],
  );
}
