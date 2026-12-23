import { AdminError } from '../errors.js';
import { decodeCursor, page } from '../paging.js';
import { projectAuditDetails } from '../../mcp/identity.js';

/** @typedef {import('../types.js').HandlerContext} HandlerContext */
/** @typedef {import('../types.js').HandlerResult} HandlerResult */

const BIGINT_MAX = 9223372036854775807n;

/** @returns {AdminError} */
function invalidCursor() {
  return new AdminError(400, 'invalid_request', 'Invalid request', [
    { path: '/cursor', message: 'not a valid cursor' },
  ]);
}

/**
 * The id from a cursor we issued: a bigint held as a string.
 * @param {string} cursor
 * @param {string} secret config.keyEncryptionSecret
 * @returns {string}
 */
function cursorId(cursor, secret) {
  const { id } = decodeCursor(cursor, secret);
  if (typeof id !== 'string' || !/^\d{1,19}$/.test(id) || BigInt(id) > BIGINT_MAX) {
    throw invalidCursor();
  }
  return id;
}

/**
 * Escape LIKE wildcards so a prefix matches literally.
 * @param {string} s
 */
function escapeLike(s) {
  return s.replace(/[\\%_]/g, '\\$&');
}

/**
 * The AuditEvent schema.
 * @param {Record<string, any>} row
 */
function auditJson(row) {
  return {
    id: String(row.id),
    at: new Date(row.at).toISOString(),
    actor_user_id: row.actor_user_id ?? null,
    action: row.action,
    target_type: row.target_type ?? null,
    target_id: row.target_id ?? null,
    ip: row.ip ?? null,
    details: row.details ?? {},
  };
}

/**
 * True unless the event names an agent as actor or target, or its details contain an agent's id or
 * confirmed address (the placeholder address is never stored in details).
 */
const NO_AGENT_INVOLVED = `NOT EXISTS (
  SELECT 1 FROM users a
   WHERE a.account_type = 'agent'
     AND (a.id = audit_events.actor_user_id
          OR a.id::text = audit_events.target_id
          OR position(a.id::text IN audit_events.details::text) > 0
          OR (a.email NOT LIKE '%@agents.invalid'
              AND position(lower(a.email) IN lower(audit_events.details::text)) > 0)))`;

export const handlers = {
  /**
   * Newest first (id descending). Filters combine with AND.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async listAuditEvents(ctx) {
    const q = ctx.query;
    const limit = Number(q.limit ?? 50);
    /** @type {string[]} */
    const where = [];
    /** @type {unknown[]} */
    const params = [];
    /**
     * @param {string} sql a condition with one `?` for the parameter
     * @param {unknown} value
     */
    const bind = (sql, value) => {
      params.push(value);
      where.push(sql.replace('?', `$${params.length}`));
    };

    if (q.action !== undefined) {
      const action = /** @type {string} */ (q.action);
      if (action.endsWith('*')) {
        bind('action LIKE ?', `${escapeLike(action.slice(0, -1))}%`);
      } else {
        bind('action = ?', action);
      }
    }
    if (q.actor_user_id !== undefined) bind('actor_user_id = ?::uuid', q.actor_user_id);
    if (q.target_type !== undefined) bind('target_type = ?', q.target_type);
    if (q.target_id !== undefined) bind('target_id = ?', q.target_id);
    if (q.since !== undefined) bind('at >= ?::timestamptz', q.since);
    if (q.until !== undefined) bind('at < ?::timestamptz', q.until);
    if (q.cursor !== undefined)
      bind('id < ?::bigint', cursorId(q.cursor, ctx.config.keyEncryptionSecret));
    // Restricted MCP identity modes leave out every event that involves an agent, so no agent id,
    // name, address or owner is listed (the rows are dropped here, so paging stays exact).
    const identityMode = /** @type {{ identityMode?: string }} */ (ctx).identityMode;
    if (identityMode && identityMode !== 'open') where.push(NO_AGENT_INVOLVED);

    params.push(limit + 1);
    const sql = `SELECT id, at, actor_user_id, action, target_type, target_id, ip, details
                   FROM audit_events
                  ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                  ORDER BY id DESC
                  LIMIT $${params.length}`;
    const { rows } = await ctx.pool.query(sql, params);
    const { items, next_cursor: nextCursor } = page(
      rows,
      limit,
      (row) => ({ id: String(row.id) }),
      ctx.config.keyEncryptionSecret,
    );
    const identityScope = /** @type {{ identityScope?: any }} */ (ctx).identityScope;
    /** @type {Record<string, any>[]} */
    const out = [];
    for (const row of items) {
      const json = auditJson(row);
      // Free-form details can hold user ids and addresses, so restricted modes represent them too.
      // The target and actor fields are projected from the schema (x-tunnus-user-id).
      if (identityMode && identityMode !== 'open' && identityScope) {
        json.details = await projectAuditDetails(
          ctx.pool,
          identityScope,
          /** @type {'pseudo_ref' | 'ref_only'} */ (identityMode),
          json.details,
        );
      }
      out.push(json);
    }
    return { body: { items: out, next_cursor: nextCursor } };
  },
};
