/**
 * Run `fn` for every item with at most `limit` calls in flight. A slow item only holds its own
 * slot: the other items keep going. Errors are isolated per item, and every item is attempted.
 * @template T
 * @param {readonly T[]} items
 * @param {number} limit at least 1
 * @param {(item: T) => Promise<unknown>} fn
 * @returns {Promise<unknown[]>} the errors thrown by `fn`, in the order they happened (empty when none)
 */
export async function forEachLimit(items, limit, fn) {
  if (!Number.isInteger(limit) || limit < 1)
    throw new RangeError('limit must be a positive integer');
  /** @type {unknown[]} */
  const errors = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      try {
        await fn(item);
      } catch (err) {
        errors.push(err);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return errors;
}
