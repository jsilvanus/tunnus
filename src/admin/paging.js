import { AdminError } from './errors.js';
import { decryptWithKey, deriveSubkey, encryptWithKey } from '../oidc/keys.js';

/**
 * Cursors are opaque and sealed with AES-256-GCM under a key derived from the key-encryption secret
 * (purpose `admin-cursor`). A cursor carries sort keys that can include a person's address and id,
 * so a restricted client that holds one must not be able to read it. A cursor that does not open
 * (plain JSON, altered, or from another secret) is refused with the usual 400.
 */
const CURSOR_PURPOSE = 'admin-cursor';

/**
 * Encode a cursor: the JSON sort key of the last row returned, sealed and base64url-encoded.
 * @param {Record<string, unknown>} obj
 * @param {string} secret
 * @returns {string}
 */
export function encodeCursor(obj, secret) {
  const sealed = encryptWithKey(JSON.stringify(obj), deriveSubkey(secret, CURSOR_PURPOSE));
  return Buffer.from(sealed, 'base64').toString('base64url');
}

/**
 * Decode a cursor produced by encodeCursor.
 * @param {string} str
 * @param {string} secret
 * @returns {Record<string, any>}
 * @throws {AdminError} 400 invalid_request when the cursor is not one we issued
 */
export function decodeCursor(str, secret) {
  /** @type {unknown} */
  let obj;
  try {
    const plain = decryptWithKey(
      Buffer.from(str, 'base64url').toString('base64'),
      deriveSubkey(secret, CURSOR_PURPOSE),
    );
    obj = JSON.parse(plain);
  } catch {
    obj = undefined;
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new AdminError(400, 'invalid_request', 'Invalid request', [
      { path: '/cursor', message: 'not a valid cursor' },
    ]);
  }
  return /** @type {Record<string, any>} */ (obj);
}

/**
 * Shape one page. The caller fetched `limit + 1` rows; the extra row only signals that a next page exists.
 * `keyOf` returns the JSON-safe sort key of a row (ids as strings, timestamps as ISO strings).
 * @template T
 * @param {T[]} rows
 * @param {number} limit
 * @param {(row: T) => Record<string, unknown>} keyOf
 * @param {string} secret the key-encryption secret (config.keyEncryptionSecret)
 * @returns {{ items: T[], next_cursor: string | null }}
 */
export function page(rows, limit, keyOf, secret) {
  const items = rows.slice(0, limit);
  return {
    items,
    next_cursor: rows.length > limit ? encodeCursor(keyOf(items[limit - 1]), secret) : null,
  };
}
