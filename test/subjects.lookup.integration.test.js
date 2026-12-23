import { createPrivateKey, sign as nodeSign } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createPool, migrate } from '../src/db.js';
import { ensureSigningKey, getActiveKey } from '../src/oidc/keys.js';
import { createSubjectLookupRouter } from '../src/subjects/lookup.js';

const KEK = 'lookup-key-encryption-secret-0123456789ab';
const ISSUER = 'https://id.test';
const RESOURCE = 'https://id.test/api/v1/subjects';
const CLIENT = 'svc-lookup-test';

describe.skipIf(!process.env.DATABASE_URL)('POST /api/v1/subjects/lookup (database)', () => {
  /** @type {import('pg').Pool} */
  let pool;
  /** @type {any} */
  let app;
  /** @type {any} */
  let jwk;
  let activeId = '';
  let disabledId = '';

  beforeAll(async () => {
    pool = createPool(/** @type {string} */ (process.env.DATABASE_URL));
    await migrate(pool);
    await ensureSigningKey(pool, KEK);
    jwk = await getActiveKey(pool, KEK);
    app = express();
    app.use(
      createSubjectLookupRouter({
        pool,
        issuer: ISSUER,
        lookupResource: RESOURCE,
        keyEncryptionSecret: KEK,
      }),
    );
  });

  afterAll(async () => {
    await pool.query('DELETE FROM users WHERE email LIKE $1', ['%@lookup.test']);
    await pool.query('DELETE FROM oidc_clients WHERE client_id = $1', [CLIENT]);
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM users WHERE email LIKE $1', ['%@lookup.test']);
    await pool.query('DELETE FROM oidc_clients WHERE client_id = $1', [CLIENT]);
    await pool.query(
      `INSERT INTO oidc_clients (client_id, metadata, disabled) VALUES ($1, '{}'::jsonb, false)`,
      [CLIENT],
    );
    const a = await pool.query(
      "INSERT INTO users (email, display_name) VALUES ('on@lookup.test', 'On') RETURNING id",
    );
    const d = await pool.query(
      "INSERT INTO users (email, display_name, status) VALUES ('off@lookup.test', 'Off', 'disabled') RETURNING id",
    );
    activeId = String(a.rows[0].id);
    disabledId = String(d.rows[0].id);
  });

  /** @param {Record<string, any>} over */
  function token(over = {}) {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: ISSUER,
      aud: RESOURCE,
      sub: CLIENT,
      client_id: CLIENT,
      scope: 'subject:lookup',
      iat: now,
      exp: now + 300,
      ...over,
    };
    const b64 = (/** @type {any} */ o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = `${b64({ alg: 'RS256', typ: 'JWT', kid: jwk.kid })}.${b64(claims)}`;
    const key = createPrivateKey({ key: jwk, format: 'jwk' });
    return `${head}.${nodeSign('RSA-SHA256', Buffer.from(head), key).toString('base64url')}`;
  }

  it('returns display names only with subject:name', async () => {
    const unknown = '00000000-0000-4000-8000-000000000000';
    const ask = (/** @type {string} */ scope) =>
      request(app)
        .post('/api/v1/subjects/names')
        .set('Authorization', `Bearer ${token({ scope })}`)
        .send({ subjects: [disabledId, unknown, activeId] });
    const denied = await ask('subject:lookup');
    expect(denied.status).toBe(403);
    expect(denied.headers['www-authenticate']).toContain('scope="subject:name"');
    const res = await ask('subject:name');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.results).toEqual([
      { sub: disabledId, name: 'Off' },
      { sub: unknown, name: null },
      { sub: activeId, name: 'On' },
    ]);
  });

  it('answers 401 without a token', async () => {
    const res = await request(app)
      .post('/api/v1/subjects/lookup')
      .send({ subjects: [activeId] });
    expect(res.status).toBe(401);
  });

  it('answers 403 for a token without subject:lookup', async () => {
    const res = await request(app)
      .post('/api/v1/subjects/lookup')
      .set('Authorization', `Bearer ${token({ scope: 'stt:use' })}`)
      .send({ subjects: [activeId] });
    expect(res.status).toBe(403);
  });

  it('answers 401 for a token meant for another resource', async () => {
    const res = await request(app)
      .post('/api/v1/subjects/lookup')
      .set('Authorization', `Bearer ${token({ aud: 'https://other.example/x' })}`)
      .send({ subjects: [activeId] });
    expect(res.status).toBe(401);
  });

  it('answers 401 once the client is disabled', async () => {
    await pool.query('UPDATE oidc_clients SET disabled = true WHERE client_id = $1', [CLIENT]);
    const res = await request(app)
      .post('/api/v1/subjects/lookup')
      .set('Authorization', `Bearer ${token()}`)
      .send({ subjects: [activeId] });
    expect(res.status).toBe(401);
  });

  it('returns only status per subject, in request order', async () => {
    const unknown = '00000000-0000-4000-8000-000000000000';
    const res = await request(app)
      .post('/api/v1/subjects/lookup')
      .set('Authorization', `Bearer ${token()}`)
      .send({ subjects: [unknown, disabledId, activeId] });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      results: [
        { sub: unknown, status: 'not_found' },
        { sub: disabledId, status: 'disabled' },
        { sub: activeId, status: 'active' },
      ],
    });
    expect(Object.keys(res.body.results[2])).toEqual(['sub', 'status']);
  });

  it('answers 429 with Retry-After once the per-client limit is reached', async () => {
    const limited = express();
    limited.use(
      createSubjectLookupRouter({
        pool,
        issuer: ISSUER,
        lookupResource: RESOURCE,
        keyEncryptionSecret: KEK,
        rateLimitPerMinute: 2,
      }),
    );
    const auth = `Bearer ${token()}`;
    const send = () =>
      request(limited)
        .post('/api/v1/subjects/lookup')
        .set('Authorization', auth)
        .send({ subjects: [activeId] });
    expect((await send()).status).toBe(200);
    expect((await send()).status).toBe(200);
    const third = await send();
    expect(third.status).toBe(429);
    expect(Number(third.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('rejects malformed or oversized batches with 400', async () => {
    const auth = `Bearer ${token()}`;
    for (const body of [
      {},
      { subjects: [] },
      { subjects: ['not-a-uuid'] },
      { subjects: Array(501).fill(activeId) },
    ]) {
      const res = await request(app)
        .post('/api/v1/subjects/lookup')
        .set('Authorization', auth)
        .send(body);
      expect(res.status).toBe(400);
    }
  });
});
