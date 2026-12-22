import { describe, expect, it, vi } from 'vitest';
import { dispatchAllBackchannelLogouts, BACKCHANNEL_CONCURRENCY } from '../src/oidc/backchannel.js';
import { forEachLimit } from '../src/concurrency.js';
import { encrypt, generateKey } from '../src/oidc/keys.js';

const KEY_SECRET = 'test-key-encryption-secret-01234567890123456789';
const { kid, priv } = generateKey();
const config = /** @type {any} */ ({
  issuer: 'https://id.example.org',
  keyEncryptionSecret: KEY_SECRET,
});

/** A pool whose only job is to answer the queries of the back-channel path. */
/** @param {string[]} clientIds */
function createPool(clientIds) {
  return /** @type {any} */ ({
    query: async (/** @type {string} */ sql) => {
      if (sql.includes('SELECT DISTINCT payload->>')) {
        return { rows: clientIds.map((/** @type {string} */ client_id) => ({ client_id })) };
      }
      if (sql.includes("FROM signing_keys WHERE status = 'active'")) {
        return { rows: [{ kid, private_jwk: encrypt(JSON.stringify(priv), KEY_SECRET) }] };
      }
      return { rows: [] };
    },
  });
}

/** A getProvider whose clients all have a back-channel logout URI. */
function createGetProvider() {
  return () => ({
    Client: {
      find: async (/** @type {string} */ id) => ({
        clientId: id,
        backchannel_logout_uri: `https://${id}.example.org/logout`,
      }),
    },
  });
}

/**
 * Wait until `check()` is true, polling every few ms (fails the test after `ms`).
 * @param {() => boolean} check
 * @param {number} [ms]
 */
async function until(check, ms = 2000) {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > ms) throw new Error('condition not reached in time');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe('forEachLimit', () => {
  it('never has more than the limit in flight, and does run in parallel', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const items = Array.from({ length: 20 }, (_, i) => i);
    const errors = await forEachLimit(items, 5, async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 3));
      inFlight -= 1;
    });
    expect(errors).toEqual([]);
    expect(maxInFlight).toBe(5);
  });

  it('attempts every item and returns each error, without stopping at the first', async () => {
    /** @type {number[]} */
    const seen = [];
    const errors = await forEachLimit([1, 2, 3, 4], 2, async (n) => {
      seen.push(n);
      if (n % 2 === 0) throw new Error(`boom ${n}`);
    });
    expect(seen.sort()).toEqual([1, 2, 3, 4]);
    expect(errors.map((e) => /** @type {Error} */ (e).message)).toEqual(['boom 2', 'boom 4']);
  });

  it('rejects a limit below 1', async () => {
    await expect(forEachLimit([1], 0, async () => {})).rejects.toThrow(RangeError);
  });

  it('handles an empty list', async () => {
    expect(await forEachLimit([], 5, async () => {})).toEqual([]);
  });
});

describe('dispatchAllBackchannelLogouts concurrency', () => {
  it('keeps the broadcast parallel with a cap of five', async () => {
    expect(BACKCHANNEL_CONCURRENCY).toBe(5);
    const clientIds = Array.from({ length: 12 }, (_, i) => `client${i}`);
    let inFlight = 0;
    let maxInFlight = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return new Response('OK', { status: 200 });
    });
    try {
      const result = await dispatchAllBackchannelLogouts({
        config,
        pool: createPool(clientIds),
        getProvider: createGetProvider(),
        userId: 'user-1',
        revoke: false,
      });
      expect(result.clientIds).toEqual(clientIds);
      expect(globalThis.fetch).toHaveBeenCalledTimes(12);
      expect(maxInFlight).toBe(5);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('does not let one slow client block the others', async () => {
    const clientIds = ['slow', ...Array.from({ length: 11 }, (_, i) => `fast${i}`)];
    let releaseSlow = /** @type {() => void} */ (() => {});
    const slowGate = new Promise((resolve) => {
      releaseSlow = () => resolve(undefined);
    });
    /** @type {string[]} */
    const fastCalls = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url) => {
      if (String(url).startsWith('https://slow.')) {
        await slowGate;
        return new Response('OK', { status: 200 });
      }
      fastCalls.push(String(url));
      return new Response('OK', { status: 200 });
    });
    try {
      const pending = dispatchAllBackchannelLogouts({
        config,
        pool: createPool(clientIds),
        getProvider: createGetProvider(),
        userId: 'user-1',
        revoke: false,
      });
      // All eleven fast clients are served while the slow one is still waiting on its response.
      await until(() => fastCalls.length === 11);
      expect(fastCalls).toHaveLength(11);
      releaseSlow();
      const result = await pending;
      expect(result.clientIds).toHaveLength(12);
      expect(globalThis.fetch).toHaveBeenCalledTimes(12);
    } finally {
      releaseSlow();
      globalThis.fetch = originalFetch;
    }
  });

  it('isolates a failing client: the others are still sent', async () => {
    const clientIds = ['broken', 'ok1', 'ok2'];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url) => {
      if (String(url).startsWith('https://broken.')) throw new TypeError('fetch failed');
      return new Response('OK', { status: 200 });
    });
    try {
      await dispatchAllBackchannelLogouts({
        config,
        pool: createPool(clientIds),
        getProvider: createGetProvider(),
        userId: 'user-1',
        revoke: false,
      });
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
