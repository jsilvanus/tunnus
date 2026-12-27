/**
 * Helpers shared by the user and group handlers.
 */
import { randomBytes } from 'node:crypto';
import { AdminError } from './errors.js';
import { decodeCursor } from './paging.js';
import { listingHash } from '../mcp/identity.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Paging of a restricted listing (docs/mcp-unlinkable-identities.md, rule 6): a random order per
 * listing. The first page draws the seed; a cursor carries the seed, the last sort hash and the
 * session it was made in, and is refused in any other session or for any other kind of listing.
 * @param {string | undefined} cursor
 * @param {string} secret config.keyEncryptionSecret
 * @param {any} ctx
 * @returns {{ seed: string, after: string | null, sessionHash: string }}
 */
export function listingCursor(cursor, secret, ctx) {
  const sessionHash = ctx.identitySession?.hash ?? null;
  if (sessionHash === null) {
    throw new AdminError(400, 'invalid_request', 'This client keeps no session', [
      { path: '/cursor', message: 'no identity session' },
    ]);
  }
  if (cursor === undefined) {
    return { seed: randomBytes(16).toString('hex'), after: null, sessionHash };
  }
  const obj = decodeCursor(cursor, secret);
  if (
    obj.k !== 'r' ||
    typeof obj.s !== 'string' ||
    !/^[0-9a-f]{32}$/.test(obj.s) ||
    typeof obj.h !== 'string' ||
    !/^[0-9a-f]{64}$/.test(obj.h) ||
    obj.x !== sessionHash
  ) {
    throw new AdminError(400, 'invalid_request', 'Invalid request', [
      { path: '/cursor', message: 'not a valid cursor' },
    ]);
  }
  return { seed: obj.s, after: obj.h, sessionHash };
}

/**
 * The sort key of one row of a restricted listing, sealed into the next cursor.
 * A membership row carries `user_id`; a user row carries `id`.
 * @param {string} seed
 * @param {string} sessionHash
 * @returns {(row: { id?: string, user_id?: string }) => Record<string, unknown>}
 */
export function listingKeyOf(seed, sessionHash) {
  return (row) => ({
    k: 'r',
    s: seed,
    h: listingHash(seed, /** @type {string} */ (row.user_id ?? row.id)),
    x: sessionHash,
  });
}

/** @param {string} message */
export const notFound = (message) => new AdminError(404, 'not_found', message);

/** @param {string} message */
export const conflict = (message) => new AdminError(409, 'conflict', message);

/**
 * The sort-key field of an opaque cursor, which must be a string.
 * @param {string} cursor
 * @param {string} field
 * @param {string} secret config.keyEncryptionSecret
 * @returns {string}
 * @throws {AdminError} 400 when the cursor carries no such field
 */
export function cursorField(cursor, field, secret) {
  const value = decodeCursor(cursor, secret)[field];
  if (typeof value !== 'string') {
    throw new AdminError(400, 'invalid_request', 'Invalid request', [
      { path: '/cursor', message: 'not a valid cursor' },
    ]);
  }
  return value;
}

/**
 * The keyset position of a page sorted by email with people who have no address last
 * (`ORDER BY email NULLS LAST, id`). Returns the mode the SQL switches on:
 *   0: the first page; 1: after an address (also an old cursor that carries only `email`);
 *   2: after a row with no address, by id.
 * @param {string | undefined} cursor
 * @param {string} secret config.keyEncryptionSecret
 * @returns {{ mode: 0 | 1 | 2, email: string | null, id: string | null }}
 * @throws {AdminError} 400 invalid_request for a cursor this shape does not allow
 */
export function emailKeyset(cursor, secret) {
  if (cursor === undefined) return { mode: 0, email: null, id: null };
  const obj = decodeCursor(cursor, secret);
  if (typeof obj.email === 'string') return { mode: 1, email: obj.email, id: null };
  if (obj.email === null && typeof obj.id === 'string' && UUID_RE.test(obj.id)) {
    return { mode: 2, email: null, id: obj.id.toLowerCase() };
  }
  throw new AdminError(400, 'invalid_request', 'Invalid request', [
    { path: '/cursor', message: 'not a valid cursor' },
  ]);
}

/**
 * Escape LIKE wildcards so that user input matches literally.
 * @param {string} text
 */
export function escapeLike(text) {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** @param {unknown} err */
function errorCode(err) {
  return typeof err === 'object' && err !== null
    ? /** @type {{ code?: unknown }} */ (err).code
    : undefined;
}

/** @param {unknown} err */
export const isUniqueViolation = (err) => errorCode(err) === '23505';

/** @param {unknown} err */
export const isForeignKeyViolation = (err) => errorCode(err) === '23503';

/**
 * Run `fn` in a transaction on one pooled client. Any error rolls back and is rethrown unchanged.
 * @template T
 * @param {import('pg').Pool} pool
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function inTransaction(pool, fn) {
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
 * Resolve a group reference (integer id or name) to a group row ({ id, name }).
 * @param {any} db
 * @param {string | number} ref
 * @returns {Promise<{ id: number, name: string }>}
 */
export async function resolveGroup(db, ref) {
  const str = String(ref).trim();
  if (/^\d+$/.test(str)) {
    const { rows } = await db.query('SELECT id, name FROM groups WHERE id = $1', [Number(str)]);
    if (rows[0]) return { id: Number(rows[0].id), name: rows[0].name };
  }
  const { rows } = await db.query('SELECT id, name FROM groups WHERE name = $1', [str]);
  if (rows[0]) return { id: Number(rows[0].id), name: rows[0].name };
  throw notFound(`Group not found: ${ref}`);
}

/**
 * Resolve a user reference (UUID or email address) to a user row ({ id, email }).
 * With `personOnly`, an agent that the reference names is refused with 409 `agent_account`: the
 * caller is about to give the account a person's right (docs/agent-accounts-plan.md, phase 6).
 * @param {any} db
 * @param {string} ref
 * @param {{ personOnly?: boolean }} [options]
 * @returns {Promise<{ id: string, email: string }>}
 */
export async function resolveUser(db, ref, { personOnly = false } = {}) {
  const str = String(ref).trim();
  /** @type {{ id: string, email: string, account_type: string } | undefined} */
  let found;
  if (str.includes('@')) {
    const { rows } = await db.query('SELECT id, email, account_type FROM users WHERE email = $1', [
      str.toLowerCase(),
    ]);
    found = rows[0];
  } else {
    const { rows } = await db.query('SELECT id, email, account_type FROM users WHERE id = $1', [
      str,
    ]);
    found = rows[0];
    if (!found) {
      const byEmail = await db.query('SELECT id, email, account_type FROM users WHERE email = $1', [
        str.toLowerCase(),
      ]);
      found = byEmail.rows[0];
    }
  }
  if (!found) throw notFound(`User not found: ${ref}`);
  if (personOnly && found.account_type === 'agent') throw agentAccountRefused();
  return { id: String(found.id), email: found.email };
}

/**
 * The 409 for giving an agent a person's right.
 * @param {string} [message]
 */
export function agentAccountRefused(
  message = 'An agent account cannot be given this right. Agents never hold groups or admin tokens.',
) {
  return new AdminError(409, 'agent_account', message);
}
