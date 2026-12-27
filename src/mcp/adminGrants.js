// Which OAuth grants reach Tunnus's own admin MCP (config.mcp.resourceUrl).
//
// The scope `mcp` alone says nothing about the address: other apps with their own MCP server use the
// same scope. A grant reaches the admin MCP only when its `resources` map has the admin address as a
// key whose scope value holds the word `mcp`. The admin API accepts only tokens for that address.

/**
 * True when a Grant payload gives the `mcp` scope for exactly `resourceUrl`.
 * Odd payloads (null, arrays, strings, non-string scopes) give false.
 * @param {unknown} payload
 * @param {string} resourceUrl
 * @returns {boolean}
 */
export function grantReachesAdminMcp(payload, resourceUrl) {
  if (!isPlainObject(payload) || typeof resourceUrl !== 'string' || !resourceUrl) return false;
  const resources = /** @type {Record<string, unknown>} */ (payload).resources;
  if (!isPlainObject(resources)) return false;
  if (!Object.prototype.hasOwnProperty.call(resources, resourceUrl)) return false;
  const scope = /** @type {Record<string, unknown>} */ (resources)[resourceUrl];
  return typeof scope === 'string' && scope.split(/\s+/).includes('mcp');
}

/**
 * Whether an owner has an unexpired grant for a client that reaches the admin MCP.
 * @param {import('pg').Pool} pool
 * @param {{ userId: string, clientId: string, resourceUrl: string }} scope
 * @returns {Promise<boolean>}
 */
export async function hasAdminMcpGrant(pool, { userId, clientId, resourceUrl }) {
  const { rows } = await pool.query(
    `SELECT payload FROM oidc_payloads
      WHERE type = 'Grant' AND payload->>'accountId' = $1 AND payload->>'clientId' = $2
        AND (expires_at IS NULL OR expires_at > now())
        AND jsonb_typeof(payload->'resources') = 'object'`,
    [userId, clientId],
  );
  return rows.some((r) => grantReachesAdminMcp(r.payload, resourceUrl));
}

/**
 * Delete never-chosen OAuth identity settings (migration 036 wrote them for every MCP grant) whose
 * client has no unexpired grant that reaches the admin MCP. One statement: a row chosen in the
 * meantime (chosen = true) is never deleted, and neither is an admin token row.
 * Does nothing when MCP OAuth is off or the admin MCP address is empty.
 * @param {import('pg').Pool} pool
 * @param {{ oauthEnabled: boolean, resourceUrl: string }} mcp
 * @returns {Promise<number>} rows deleted
 */
export async function removeUnreachableUnchosenOauthSettings(pool, mcp) {
  if (!mcp?.oauthEnabled || !mcp.resourceUrl) return 0;
  const result = await pool.query(
    `DELETE FROM mcp_client_settings s
      WHERE s.auth_kind = 'oauth'
        AND s.chosen = false
        AND NOT EXISTS (
          SELECT 1 FROM oidc_payloads p
           WHERE p.type = 'Grant'
             AND (CASE WHEN jsonb_typeof(p.payload) = 'object'
                       THEN p.payload->>'accountId' END) = s.owner_user_id::text
             AND (CASE WHEN jsonb_typeof(p.payload) = 'object'
                       THEN p.payload->>'clientId' END) = s.auth_client_key
             AND (p.expires_at IS NULL OR p.expires_at > now())
             AND (CASE WHEN jsonb_typeof(p.payload) = 'object'
                            AND jsonb_typeof(p.payload->'resources') = 'object'
                       THEN (p.payload->'resources') ->> $1::text END)
                 ~ '(^|[[:space:]])mcp([[:space:]]|$)'
        )`,
    [mcp.resourceUrl],
  );
  return result.rowCount ?? 0;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
