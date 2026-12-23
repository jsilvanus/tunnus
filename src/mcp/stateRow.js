/**
 * Access to one user's `mcp_state` row for a short write, without holding a pool connection while
 * waiting for the row (docs/cli-mcp.md, "Runs and waiting"). A web run keeps the row locked while it
 * calls the API; a stage, remove or clear that arrives meanwhile must not sit on a connection (the
 * run needs connections for its API calls). So it tries `FOR UPDATE NOWAIT`, releases the connection,
 * waits a little and tries again, and gives up after `WAIT_MS`.
 */

export const WAIT_MS = 30_000;
const RETRY_MIN_MS = 100;
const RETRY_JITTER_MS = 150;
/** Postgres `lock_not_available`: the row is locked by someone else right now. */
const LOCK_NOT_AVAILABLE = '55P03';

/** The value returned when the row stayed locked for `WAIT_MS`. */
export const BUSY = Symbol('busy');

/**
 * @template T
 * @param {import('pg').Pool} pool
 * @param {string} userId
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn runs inside the transaction, row locked
 * @param {{ waitMs?: number }} [options]
 * @returns {Promise<T | typeof BUSY>}
 */
export async function withStateRow(pool, userId, fn, { waitMs = WAIT_MS } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT user_id FROM mcp_state WHERE user_id = $1 FOR UPDATE NOWAIT', [
        userId,
      ]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (/** @type {any} */ (err)?.code !== LOCK_NOT_AVAILABLE) throw err;
    } finally {
      client.release();
    }
    if (Date.now() >= deadline) return BUSY;
    await new Promise((resolve) =>
      setTimeout(resolve, RETRY_MIN_MS + Math.random() * RETRY_JITTER_MS),
    );
  }
}
