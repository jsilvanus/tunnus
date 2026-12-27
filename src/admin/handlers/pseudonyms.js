import { listPseudonyms as listOwnerPseudonyms } from '../../mcp/identity.js';

/** @typedef {import('../types.js').HandlerContext} HandlerContext */
/** @typedef {import('../types.js').HandlerResult} HandlerResult */

export const handlers = {
  /**
   * The owner's labels, so that a spoken name can be matched to the exact value. Empty in
   * refs-only mode. The owner's own person is never listed.
   * @param {HandlerContext} ctx
   * @returns {Promise<HandlerResult>}
   */
  async listPseudonyms(ctx) {
    const identityMode = /** @type {{ identityMode?: string }} */ (ctx).identityMode;
    if (identityMode === 'ref_only') return { body: { items: [] } };
    const items = await listOwnerPseudonyms(ctx.pool, ctx.actor.userId);
    return { body: { items } };
  },
};
