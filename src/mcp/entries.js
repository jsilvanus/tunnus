import { createHash } from 'node:crypto';

/** Staged entries per user. A list this long is refused with a clear error, never cut. */
export const MAX_STAGED = 200;

/**
 * Canonical JSON: object keys sorted at every depth, no whitespace, undefined dropped. Two equal
 * values always give the same text, so a hash of it is stable across reads and writes.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value)
    .filter((key) => /** @type {any} */ (value)[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(/** @type {any} */ (value)[key])}`).join(',')}}`;
}

/**
 * The hash of what an entry will do: its operation, path/query parameters and body. Its id and
 * its staging time are not part of it.
 * @param {{ operationId: string, params?: unknown, body?: unknown }} item
 * @returns {string} hex sha256
 */
export function entryHash(item) {
  return createHash('sha256')
    .update(
      canonicalJson({
        operationId: item.operationId,
        params: item.params ?? {},
        body: item.body ?? null,
      }),
    )
    .digest('hex');
}

/**
 * The value a web checkbox carries: `<entry id>:<hash>`. A run sends these back; the server checks
 * that the entry still has the same hash.
 * @param {{ id: string, operationId: string, params?: unknown, body?: unknown }} item
 */
export function selectionValue(item) {
  return `${item.id}:${entryHash(item)}`;
}

/**
 * Split a selection value. Returns null for anything that is not `<id>:<64 hex>`.
 * @param {unknown} value
 * @returns {{ id: string, hash: string } | null}
 */
export function parseSelection(value) {
  if (typeof value !== 'string') return null;
  const match = /^([^:\s]{1,100}):([0-9a-f]{64})$/.exec(value);
  return match ? { id: match[1], hash: match[2] } : null;
}
