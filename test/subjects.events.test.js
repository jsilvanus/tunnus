import { createHmac, createSign, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  enqueueUserDeleted,
  signDelivery,
  validateSubscriptionUrl,
  openSubscriptionSecret,
} from '../src/subjects/events.js';
import { backoffMinutes, deliverDueEvents, MAX_ATTEMPTS } from '../src/subjects/delivery.js';
import { lookupSubjects } from '../src/subjects/lookup.js';
import { verifyMcpJwt } from '../src/mcp/oauth.js';
import { encryptWithKey, deriveSubkey } from '../src/oidc/keys.js';
import { isServiceScope } from '../src/oidc/serviceScopes.js';

const KEK = 'test-key-encryption-secret-0123456789';
const silent = { info() {}, warn() {}, error() {} };

describe('signDelivery', () => {
  it('signs t.body with HMAC-SHA256 in t=,v1= format', () => {
    const body = '{"event":"user.deleted"}';
    const header = signDelivery('whsec_x', body, 1_700_000_000);
    const v1 = createHmac('sha256', 'whsec_x').update(`1700000000.${body}`).digest('hex');
    expect(header).toBe(`t=1700000000,v1=${v1}`);
  });
});

describe('validateSubscriptionUrl', () => {
  it('accepts https and localhost http', () => {
    expect(validateSubscriptionUrl('https://svc.example/hook')).toBe('https://svc.example/hook');
    expect(validateSubscriptionUrl('http://localhost:3000/h')).toBe('http://localhost:3000/h');
  });
  it('rejects plain http, query strings and credentials', () => {
    expect(() => validateSubscriptionUrl('http://svc.example/h')).toThrow(/https/);
    expect(() => validateSubscriptionUrl('https://svc.example/h?x=1')).toThrow(/query/);
    expect(() => validateSubscriptionUrl('https://u:p@svc.example/h')).toThrow(/credentials/);
    expect(() => validateSubscriptionUrl('not a url')).toThrow(/valid URL/);
  });
});

describe('enqueueUserDeleted', () => {
  it('writes one outbox insert with the sub and reason only', async () => {
    const query = vi.fn(async () => ({ rowCount: 2 }));
    const n = await enqueueUserDeleted(
      { query },
      '11111111-2222-3333-4444-555555555555',
      'inactive',
      new Date('2026-12-14T00:00:00Z'),
    );
    expect(n).toBe(2);
    const [sql, params] = /** @type {any} */ (query.mock.calls[0]);
    expect(sql).toMatch(/INSERT INTO subject_event_outbox/);
    expect(sql).toMatch(/'user\.deleted' = ANY\(events\)/);
    expect(JSON.parse(params[0])).toEqual({
      event: 'user.deleted',
      sub: '11111111-2222-3333-4444-555555555555',
      deleted_at: '2026-12-14T00:00:00.000Z',
      reason: 'inactive',
    });
  });
});

describe('subscription secret', () => {
  it('round-trips through the key-encryption secret', () => {
    const enc = encryptWithKey('whsec_abc', deriveSubkey(KEK, 'subject-webhook'));
    expect(openSubscriptionSecret(enc, KEK)).toBe('whsec_abc');
    expect(() => openSubscriptionSecret(enc, 'another-secret-0123456789abcdef-x')).toThrow();
  });
});

describe('backoffMinutes', () => {
  it('doubles from one minute and caps at six hours', () => {
    expect([1, 2, 3, 4].map(backoffMinutes)).toEqual([1, 2, 4, 8]);
    expect(backoffMinutes(40)).toBe(360);
  });
});

describe('deliverDueEvents', () => {
  const claimedRow = (over = {}) => ({
    id: '7',
    event: 'user.deleted',
    payload: { event: 'user.deleted', sub: 'abc' },
    attempts: 0,
    subscription_id: '3',
    ...over,
  });

  /**
   * @param {any} row
   * @param {any} [subRow]
   * @returns {any}
   */
  function fakePool(row, subRow = null) {
    /** @type {{ text: string, params: any }[]} */
    const sql = [];
    const pool = {
      sql,
      query: vi.fn(async (/** @type {string} */ text, /** @type {any} */ params) => {
        sql.push({ text, params });
        if (/UPDATE subject_event_outbox o/.test(text)) return { rows: [row] };
        if (/FROM subject_subscriptions WHERE id/.test(text))
          return { rows: subRow ? [subRow] : [] };
        return { rows: [], rowCount: 1 };
      }),
    };
    return pool;
  }

  const enc = encryptWithKey('whsec_test', deriveSubkey(KEK, 'subject-webhook'));

  it('posts a signed body and marks the row delivered on 2xx', async () => {
    const pool = fakePool(claimedRow(), { url: 'https://svc.example/h', secret_enc: enc });
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    const res = await deliverDueEvents({
      pool,
      keyEncryptionSecret: KEK,
      fetchImpl,
      logger: silent,
    });
    expect(res).toEqual({ delivered: 1, retrying: 0, dead: 0 });
    const [url, init] = /** @type {any} */ (fetchImpl.mock.calls[0]);
    expect(url).toBe('https://svc.example/h');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.headers['X-Tunnus-Event']).toBe('user.deleted');
    expect(init.headers['X-Tunnus-Delivery']).toBe('7');
    expect(init.headers['X-Tunnus-Signature']).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(init.body).toBe(JSON.stringify({ event: 'user.deleted', sub: 'abc' }));
    expect(pool.sql.some((/** @type {any} */ q) => /delivered_at = now\(\)/.test(q.text))).toBe(
      true,
    );
  });

  it('schedules a retry on a non-2xx response', async () => {
    const pool = fakePool(claimedRow({ attempts: 2 }), {
      url: 'https://svc.example/h',
      secret_enc: enc,
    });
    const fetchImpl = vi.fn(async () => new Response('no', { status: 503 }));
    const res = await deliverDueEvents({
      pool,
      keyEncryptionSecret: KEK,
      fetchImpl,
      logger: silent,
    });
    expect(res).toEqual({ delivered: 0, retrying: 1, dead: 0 });
    const retry = pool.sql.find((/** @type {any} */ q) => /make_interval\(mins/.test(q.text));
    expect(retry.params).toEqual(['7', 3, 'HTTP 503', 4]);
  });

  it('parks the row as dead after MAX_ATTEMPTS', async () => {
    const pool = fakePool(claimedRow({ attempts: MAX_ATTEMPTS - 1 }), {
      url: 'https://svc.example/h',
      secret_enc: enc,
    });
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const res = await deliverDueEvents({
      pool,
      keyEncryptionSecret: KEK,
      fetchImpl,
      logger: silent,
    });
    expect(res).toEqual({ delivered: 0, retrying: 0, dead: 1 });
    expect(pool.sql.some((/** @type {any} */ q) => /SET dead = true/.test(q.text))).toBe(true);
  });
});

describe('lookupSubjects', () => {
  it('returns status per subject in request order, unknown ids as not_found', async () => {
    const a = '11111111-1111-4111-8111-111111111111';
    const b = '22222222-2222-4222-8222-222222222222';
    const pool = /** @type {any} */ ({
      query: vi.fn(async () => ({ rows: [{ id: a, status: 'disabled' }] })),
    });
    const out = await lookupSubjects(pool, [b, a]);
    expect(out).toEqual([
      { sub: b, status: 'not_found' },
      { sub: a, status: 'disabled' },
    ]);
    expect(/** @type {any} */ (pool.query.mock.calls[0])[1][0]).toEqual([b, a]);
  });
});

describe('subject:lookup scope', () => {
  it('is a registered service scope, never a person scope', () => {
    expect(isServiceScope('subject:lookup')).toBe(true);
  });
});

describe('verifyMcpJwt with a custom scope', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' };
  const getJwks = async () => ({ keys: [jwk] });
  const issuer = 'https://id.example';
  const audience = 'https://id.example/api/v1/subjects';
  const b64 = (/** @type {any} */ o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const token = (/** @type {any} */ claims) => {
    const head = `${b64({ alg: 'RS256', kid: 'k1' })}.${b64(claims)}`;
    const s = createSign('RSA-SHA256');
    s.update(head);
    return `${head}.${s.sign(privateKey).toString('base64url')}`;
  };
  const base = {
    iss: issuer,
    aud: audience,
    sub: 'client-1',
    client_id: 'client-1',
    exp: 4_000_000_000,
  };

  it('accepts a token carrying subject:lookup', async () => {
    const t = token({ ...base, scope: 'subject:lookup' });
    const r = await verifyMcpJwt({
      token: t,
      issuer,
      audience,
      getJwks,
      requiredScope: 'subject:lookup',
    });
    expect(r.ok).toBe(true);
  });

  it('refuses a token without the scope, and one for another audience', async () => {
    const noScope = token({ ...base, scope: 'stt:use' });
    expect(
      await verifyMcpJwt({
        token: noScope,
        issuer,
        audience,
        getJwks,
        requiredScope: 'subject:lookup',
      }),
    ).toEqual({ ok: false, reason: 'missing_scope' });
    const other = token({ ...base, aud: 'https://other.example', scope: 'subject:lookup' });
    expect(
      await verifyMcpJwt({
        token: other,
        issuer,
        audience,
        getJwks,
        requiredScope: 'subject:lookup',
      }),
    ).toEqual({ ok: false, reason: 'bad_audience' });
  });

  it('still defaults to the mcp scope', async () => {
    const t = token({ ...base, scope: 'subject:lookup' });
    expect(await verifyMcpJwt({ token: t, issuer, audience, getJwks })).toEqual({
      ok: false,
      reason: 'missing_scope',
    });
  });
});
