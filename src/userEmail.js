import { randomBytes } from 'node:crypto';
import { effectiveGroupsOf, isAccountUsable, isAddressTaken } from './accounts.js';
import { isReservedAgentEmail } from './agentRules.js';
import { isValidEmail } from './emailAddress.js';
import { createSignupRule } from './emailRules.js';
import {
  insertCodeRow,
  macCode,
  makeCodeMaterial,
  MAX_ATTEMPTS,
  reserveSendSlot,
  sameMac,
} from './codes.js';

/**
 * Confirming your own address (docs/invitations-plan.md, phase 1). A person who joined by an
 * invitation and has no address yet may add one. A code goes to it; typing the code stores the
 * address. Changing or removing an existing address is not offered.
 *
 * Copies the shape of src/agentEmail.js. The address is never stored in users.email before the
 * code is typed, and nothing here writes it to the audit log or the logs.
 */

/** How long a pending code lives, in the database's own clock. */
const CODE_TTL = '10 minutes';
const DAY_MS = 86_400_000;

/** A refusal with a code the page can translate. `invalid_email` and `email_domain` reveal nothing about accounts. */
export class UserEmailError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   */
  constructor(status, code, message) {
    super(message);
    this.name = 'UserEmailError';
    this.status = status;
    this.code = code;
  }
}

/**
 * Shape and domain of a new address. Returns the normalised address. The agent placeholder domain
 * is refused. SIGNUP_EMAIL_DENY is applied; SIGNUP_EMAIL_ALLOW is not (any other address may be
 * added, as a sign-up address may not be restricted here).
 * @param {{ signupDeny?: string }} config
 * @param {unknown} raw
 * @returns {string}
 */
export function checkUserEmailShape(config, raw) {
  const email = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!isValidEmail(email)) {
    throw new UserEmailError(400, 'invalid_email', 'Check the email address.');
  }
  const denied = !createSignupRule({ allow: '*', deny: config.signupDeny ?? '' })(email);
  if (isReservedAgentEmail(email) || denied) {
    throw new UserEmailError(400, 'email_domain', 'Addresses in this domain cannot be used.');
  }
  return email;
}

/**
 * @template T
 * @param {import('pg').Pool} pool
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function inTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Lock the person's row and say whether they may add an address: an invited person with no address,
 * whose account is usable, who is not an administrator and not in the admin group. Staff never get
 * this. The answer does not say which rule applied.
 * @param {import('pg').PoolClient} client
 * @param {string} userId
 * @returns {Promise<boolean>}
 */
async function lockEligiblePerson(client, userId) {
  const { rows } = await client.query(
    `SELECT id, email, status, activates_at, disables_at, joined_by_invite, is_admin, account_type
       FROM users WHERE id = $1 FOR UPDATE`,
    [userId],
  );
  const user = rows[0];
  const groups = user ? await effectiveGroupsOf(client, userId) : [];
  const staff = Boolean(user?.is_admin) || groups.some((g) => g.name === 'admin');
  return Boolean(
    user &&
    user.account_type === 'person' &&
    user.joined_by_invite &&
    user.email === null &&
    !staff &&
    isAccountUsable(user),
  );
}

/**
 * Ask for a code for an address. The answer is the same whether or not the address is taken: a
 * taken address gets a request row whose code can never match, and no mail. Both count against the
 * sending limits. `send` is what the caller must mail after the response is ready.
 * @param {{ pool: import('pg').Pool, config: any }} deps
 * @param {string} userId
 * @param {unknown} raw the address as typed
 * @param {{ ip?: string | null }} [options]
 * @returns {Promise<{ outcome: 'pending' | 'limited', send: null | { email: string, code: string } }>}
 */
export async function requestUserEmail({ pool, config }, userId, raw, { ip = null } = {}) {
  const email = checkUserEmailShape(config, raw);
  const secret = config.keyEncryptionSecret;
  return inTransaction(pool, async (client) => {
    if (!(await lockEligiblePerson(client, userId))) {
      throw new UserEmailError(404, 'not_found', 'Not available');
    }
    const refused = await reserveSendSlot(client, {
      limits: config.limits,
      email,
      ip,
      purpose: 'user_email',
    });
    if (refused) return { outcome: 'limited', send: null };

    const taken = await isAddressTaken(client, email);
    const material = makeCodeMaterial();
    // A taken address stores a value no typed code can match, so the page cannot tell the cases apart.
    const stored = taken ? randomBytes(32).toString('base64url') : material.code;
    await client.query(
      `INSERT INTO user_email_requests (user_id, email, code_hash, expires_at, attempts, created_at)
       VALUES ($1, $2, $3, now() + $4::interval, 0, now())
       ON CONFLICT (user_id) DO UPDATE
         SET email = EXCLUDED.email, code_hash = EXCLUDED.code_hash,
             expires_at = EXCLUDED.expires_at, attempts = 0, created_at = EXCLUDED.created_at`,
      [userId, email, macCode(secret, stored), CODE_TTL],
    );
    await insertCodeRow(client, {
      secret,
      email,
      code: stored,
      linkToken: material.linkToken,
      purpose: 'user_email',
      uid: `user-email:${userId}`,
      ip,
    });
    return {
      outcome: 'pending',
      send: taken ? null : { email, code: material.code },
    };
  });
}

/**
 * Check the typed code and, when it is right, store the address as the person's own and set
 * last_email_verified_at. The check counts an attempt; after MAX_ATTEMPTS the request is dead.
 * Every failure gives `invalid`: a wrong code, an expired or used request, a person who already has
 * an address, and an address taken in the meantime (the unique constraint decides that one).
 * Sessions are not ended: nothing is taken away.
 * @param {{ pool: import('pg').Pool, config: any }} deps
 * @param {string} userId
 * @param {unknown} rawCode
 * @returns {Promise<{ outcome: 'ok', email: string } | { outcome: 'invalid' }>}
 */
export async function confirmUserEmail({ pool, config }, userId, rawCode) {
  const code = String(rawCode ?? '').trim();
  const secret = config.keyEncryptionSecret;
  return inTransaction(pool, async (client) => {
    // Someone who no longer qualifies (say, an address was set meanwhile) gets the same `invalid`.
    if (!(await lockEligiblePerson(client, userId))) return { outcome: 'invalid' };
    const { rows } = await client.query(
      `SELECT email, code_hash, attempts FROM user_email_requests
        WHERE user_id = $1 AND expires_at > now() FOR UPDATE`,
      [userId],
    );
    const row = rows[0];
    if (!row || row.attempts >= MAX_ATTEMPTS) return { outcome: 'invalid' };
    await client.query(
      'UPDATE user_email_requests SET attempts = attempts + 1 WHERE user_id = $1',
      [userId],
    );
    if (!sameMac(macCode(secret, code), row.code_hash)) return { outcome: 'invalid' };

    await client.query('SAVEPOINT user_email');
    try {
      const { rowCount } = await client.query(
        `UPDATE users SET email = $2, last_email_verified_at = now()
          WHERE id = $1 AND email IS NULL`,
        [userId, row.email],
      );
      if (rowCount !== 1) {
        await client.query('ROLLBACK TO SAVEPOINT user_email');
        return { outcome: 'invalid' };
      }
    } catch (err) {
      if (/** @type {any} */ (err)?.code !== '23505') throw err;
      // Taken by someone else since the request: the same answer as a wrong code.
      await client.query('ROLLBACK TO SAVEPOINT user_email');
      return { outcome: 'invalid' };
    }
    await client.query('DELETE FROM user_email_requests WHERE user_id = $1', [userId]);
    return { outcome: 'ok', email: row.email };
  });
}

/**
 * Drop a pending request. Nothing else changes.
 * @param {import('pg').Pool} pool
 * @param {string} userId
 */
export async function cancelUserEmailRequest(pool, userId) {
  await pool.query('DELETE FROM user_email_requests WHERE user_id = $1', [userId]);
}

/**
 * The pending address of a person, or null (expired requests do not count).
 * @param {import('pg').Pool} pool
 * @param {string} userId
 * @returns {Promise<string | null>}
 */
export async function readPendingUserEmail(pool, userId) {
  const { rows } = await pool.query(
    'SELECT email FROM user_email_requests WHERE user_id = $1 AND expires_at > now()',
    [userId],
  );
  return rows[0]?.email ?? null;
}

/**
 * Delete pending requests that expired more than a day ago (src/jobs/cleanup.js).
 * @param {import('pg').Pool} pool
 * @param {Date} now
 * @returns {Promise<number>}
 */
export async function deleteExpiredUserEmailRequests(pool, now) {
  const { rowCount } = await pool.query('DELETE FROM user_email_requests WHERE expires_at < $1', [
    new Date(now.getTime() - DAY_MS),
  ]);
  return rowCount ?? 0;
}

/**
 * Whether a loaded person may add an address. Used by the account pages to decide what to show;
 * the checks that count are in lockEligiblePerson.
 * @param {Record<string, any> | null | undefined} user a loadUser result
 * @param {boolean} isStaff
 */
export function mayAddUserEmail(user, isStaff) {
  return Boolean(
    user &&
    user.account_type === 'person' &&
    user.joined_by_invite &&
    user.email === null &&
    !isStaff &&
    isAccountUsable(user),
  );
}
