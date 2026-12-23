import { randomBytes } from 'node:crypto';

/**
 * What the last web run did, kept for a few minutes so that the redirect after a run (POST, then GET
 * of the Changes page) shows it, and so that a reload, the poll and the "show" link keep working. The
 * URL carries only an unguessable token; the result itself stays in memory, is never written to the
 * database or a log, and is only ever given back to the account that ran it.
 */

const TTL_MS = 5 * 60 * 1000;
const MAX_RESULTS = 200;
/** @type {Map<string, { userId: string, run: any, expires: number }>} */
const results = new Map();

/** Drop what has expired, then the oldest beyond the cap. */
function prune(now = Date.now()) {
  for (const [token, entry] of results) if (entry.expires <= now) results.delete(token);
  while (results.size > MAX_RESULTS) {
    const oldest = results.keys().next().value;
    if (oldest === undefined) break;
    results.delete(oldest);
  }
}

/**
 * Keep a run's result for its account. Returns the token to put in the redirect.
 * @param {string} userId
 * @param {unknown} run
 * @returns {string}
 */
export function rememberRun(userId, run) {
  prune();
  const token = randomBytes(18).toString('base64url');
  results.set(token, { userId, run, expires: Date.now() + TTL_MS });
  return token;
}

/**
 * The result a token names, if it is still kept and belongs to this account.
 * @param {string} userId
 * @param {unknown} token
 * @returns {any | null}
 */
export function recallRun(userId, token) {
  prune();
  if (typeof token !== 'string' || token.length === 0 || token.length > 64) return null;
  const entry = results.get(token);
  if (!entry || entry.userId !== userId) return null;
  return entry.run;
}
