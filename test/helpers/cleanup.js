import { runCleanup } from '../../src/jobs/cleanup.js';

/**
 * Run cleanup until a run is not skipped. Test files run in parallel against one database, and
 * cleanup takes a database-wide advisory lock, so a single attempt can come back `{ skipped: true }`
 * because another file is cleaning up at that moment. A skipped run changes nothing, so retrying
 * is safe. Gives up after `timeoutMs`.
 * @param {Parameters<typeof runCleanup>[0]} deps
 * @param {{ timeoutMs?: number, waitMs?: number }} [opts]
 * @returns {Promise<any>} a run result (never `{ skipped: true }`)
 */
export async function runCleanupToCompletion(deps, { timeoutMs = 10_000, waitMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    /** @type {any} */
    const result = await runCleanup(deps);
    if (!result.skipped) return result;
    if (Date.now() >= deadline) {
      throw new Error(`cleanup stayed locked by another run for ${timeoutMs} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}
