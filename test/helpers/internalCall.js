import { createAdminRouter } from '../../src/admin/router.js';
import { createLocalAdminFetch } from '../../src/app.js';
import { createApiClient } from '../../src/client/http.js';

/**
 * The in-process call a web run makes (src/app.js `callAdminApi`): the admin API with the internal
 * actor, which is the only caller that accepts a stored `subject:` value (createUser).
 * @param {{ issuer: string, pool: import('pg').Pool, config: any, adminId: string }} t
 * @returns {(op: any, args: { params?: Record<string, unknown>, body?: unknown }) => Promise<any>}
 */
export function internalCall(t) {
  const router = createAdminRouter(
    /** @type {any} */ ({
      config: { ...t.config, issuer: t.issuer, adminValidateResponses: false },
      pool: t.pool,
      reloadKeys: async () => {},
    }),
  );
  const fetch = createLocalAdminFetch(router, `${t.issuer}/admin/api/v1`);
  const client = createApiClient({
    url: t.issuer,
    fetch,
    admin: {
      userId: t.adminId,
      user: { id: t.adminId },
      tokenId: 'internal',
      token: { label: 'web-account' },
    },
  });
  return (op, args) => client.call(op, args);
}
