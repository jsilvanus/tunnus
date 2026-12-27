import { AdminError } from '../errors.js';
import { listingCursor, listingKeyOf, notFound } from '../handlerHelpers.js';
import { decodeCursor, page } from '../paging.js';
import { invitationJson } from '../serialize.js';
import {
  listAllInvitations,
  listInvitationsInOrder,
  revokeAnyInvitation,
} from '../../invitations.js';

/** @typedef {import('../types.js').HandlerContext} HandlerContext */
/** @typedef {import('../types.js').HandlerResult} HandlerResult */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** @returns {AdminError} */
const invalidCursor = () =>
  new AdminError(400, 'invalid_request', 'Invalid request', [
    { path: '/cursor', message: 'not a valid cursor' },
  ]);

/**
 * The keyset position of a page sorted by (created_at, id) descending. Null for the first page.
 * @param {string | undefined} cursor
 * @param {string} secret config.keyEncryptionSecret
 * @returns {{ createdAt: string, id: string } | null}
 */
function keysetOf(cursor, secret) {
  if (cursor === undefined) return null;
  const obj = decodeCursor(cursor, secret);
  const createdAt = obj.created_at;
  if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) throw invalidCursor();
  if (typeof obj.id !== 'string' || !UUID_RE.test(obj.id)) throw invalidCursor();
  return { createdAt, id: obj.id.toLowerCase() };
}

export const handlers = {
  /**
   * Newest first. Never the link token.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async listInvitations(ctx) {
    const { limit } = ctx.query;
    // Restricted modes: a random order per listing, sealed to this session (like listUsers).
    const identityMode = /** @type {any} */ (ctx).identityMode;
    if (identityMode && identityMode !== 'open') {
      const listing = listingCursor(ctx.query.cursor, ctx.config.keyEncryptionSecret, ctx);
      const rows = await listInvitationsInOrder(ctx.pool, {
        limit: limit + 1,
        seed: listing.seed,
        after: listing.after,
      });
      const result = page(
        rows,
        limit,
        listingKeyOf(listing.seed, listing.sessionHash),
        ctx.config.keyEncryptionSecret,
      );
      return { body: { items: result.items.map(invitationJson), next_cursor: result.next_cursor } };
    }
    const after = keysetOf(ctx.query.cursor, ctx.config.keyEncryptionSecret);
    const rows = await listAllInvitations(ctx.pool, { limit: limit + 1, after });
    const result = page(
      rows,
      limit,
      (row) => ({
        created_at: new Date(row.created_at).toISOString(),
        id: row.id,
      }),
      ctx.config.keyEncryptionSecret,
    );
    return {
      body: {
        items: result.items.map(invitationJson),
        next_cursor: result.next_cursor,
      },
    };
  },

  /**
   * Final and idempotent: a revoked link stops working at once.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async revokeInvitation(ctx) {
    const id = String(ctx.params.invitationId);
    // A reference (`inv:`) is mapped to its id before this point, in the restricted modes only.
    if (!UUID_RE.test(id)) {
      throw new AdminError(400, 'invalid_request', 'Invalid request', [
        { path: '/invitationId', message: 'must be an invitation id' },
      ]);
    }
    const { found, changed } = await revokeAnyInvitation(ctx.pool, id);
    if (!found) throw notFound('Invitation not found');
    return {
      status: 204,
      audit: changed ? { targetType: 'invitation', targetId: id, details: {} } : undefined,
    };
  },
};
