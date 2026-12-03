/**
 * In-memory token bucket per client key with configurable IP retention time.
 * Each key starts with `capacity` tokens and refills at `capacity / windowMs`.
 * Buckets idle for at least `retentionMs` are pruned so IP addresses are never
 * retained in memory beyond the configured retention window.
 *
 * @param {{ capacity?: number, windowMs?: number, retentionMs?: number, now?: () => number, maxKeys?: number }} [options]
 */
export function createTokenBucket({
  capacity = 30,
  windowMs = 60_000,
  retentionMs = windowMs,
  now = () => Date.now(),
  maxKeys = 10_000,
} = {}) {
  const refillPerMs = capacity / windowMs;
  const effectiveRetentionMs = Math.max(windowMs, retentionMs);
  /** @type {Map<string, { tokens: number, last: number }>} */
  const buckets = new Map();

  /** @param {number} [at] */
  function prune(at = now()) {
    for (const [key, bucket] of buckets) {
      if (at - bucket.last >= effectiveRetentionMs) buckets.delete(key);
    }
  }

  return {
    /**
     * @param {string} key
     * @returns {{ allowed: boolean, retryAfter: number }} retryAfter in whole seconds
     */
    take(key) {
      const at = now();
      let bucket = buckets.get(key);
      if (bucket && at - bucket.last >= effectiveRetentionMs) {
        buckets.delete(key);
        bucket = undefined;
      }
      if (!bucket) {
        if (buckets.size >= maxKeys) prune(at);
        bucket = { tokens: capacity, last: at };
        buckets.set(key, bucket);
      } else {
        bucket.tokens = Math.min(capacity, bucket.tokens + (at - bucket.last) * refillPerMs);
        bucket.last = at;
      }
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1;
        return { allowed: true, retryAfter: 0 };
      }
      const retryAfter = Math.max(1, Math.ceil((1 - bucket.tokens) / refillPerMs / 1000));
      return { allowed: false, retryAfter };
    },
    prune,
    size: () => buckets.size,
  };
}

/**
 * Express middleware that responds with 429 and Retry-After when a key exhausts its bucket.
 * Setting `capacity <= 0` disables rate limiting.
 *
 * @param {{ capacity?: number, windowMs?: number, retentionMs?: number, now?: () => number, maxKeys?: number,
 *   key?: (req: import('express').Request) => string | undefined }} [options]
 * @returns {import('express').RequestHandler}
 */
export function rateLimit(options = {}) {
  const { capacity = 30, key = (req) => req.ip, ...bucketOptions } = options;
  if (capacity <= 0) {
    return (_req, _res, next) => next();
  }
  const bucket = createTokenBucket({ capacity, ...bucketOptions });
  return (req, res, next) => {
    const result = bucket.take(key(req) ?? 'unknown');
    if (!result.allowed) {
      res.set('Retry-After', String(result.retryAfter));
      res.status(429).json({ error: 'Too many requests' });
      return;
    }
    next();
  };
}
