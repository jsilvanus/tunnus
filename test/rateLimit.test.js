import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createTokenBucket, rateLimit } from '../src/web/rateLimit.js';

describe('createTokenBucket', () => {
  it('allows up to capacity requests then rejects with Retry-After, refilling over windowMs', () => {
    let time = 1_000_000;
    const bucket = createTokenBucket({ capacity: 2, windowMs: 60_000, now: () => time });

    expect(bucket.take('1.2.3.4')).toEqual({ allowed: true, retryAfter: 0 });
    expect(bucket.take('1.2.3.4')).toEqual({ allowed: true, retryAfter: 0 });
    const blocked = bucket.take('1.2.3.4');
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfter).toBeGreaterThanOrEqual(1);

    // Separate key has its own bucket.
    expect(bucket.take('5.6.7.8').allowed).toBe(true);

    // Half window refills 1 token.
    time += 30_000;
    expect(bucket.take('1.2.3.4')).toEqual({ allowed: true, retryAfter: 0 });
  });

  it('prunes IP entries once retentionMs has elapsed', () => {
    let time = 1_000_000;
    const bucket = createTokenBucket({
      capacity: 5,
      windowMs: 60_000,
      retentionMs: 120_000,
      now: () => time,
      maxKeys: 2,
    });

    bucket.take('10.0.0.1');
    bucket.take('10.0.0.2');
    expect(bucket.size()).toBe(2);

    // Before retentionMs, prune keeps them.
    time += 90_000;
    bucket.prune();
    expect(bucket.size()).toBe(2);

    // Past retentionMs, stale IPs are evicted.
    time += 30_000;
    bucket.prune();
    expect(bucket.size()).toBe(0);
  });
});

describe('rateLimit middleware', () => {
  it('returns 429 with Retry-After when limit is exceeded', async () => {
    let time = 1_000_000;
    const app = express();
    app.post(
      '/anon',
      rateLimit({ capacity: 2, windowMs: 60_000, now: () => time, key: (req) => req.ip }),
      (_req, res) => res.status(200).json({ ok: true }),
    );

    await request(app).post('/anon').expect(200);
    await request(app).post('/anon').expect(200);
    const res = await request(app).post('/anon').expect(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(res.body).toEqual({ error: 'Too many requests' });
  });

  it('disables limiting when capacity is 0', async () => {
    const app = express();
    app.post('/anon', rateLimit({ capacity: 0 }), (_req, res) =>
      res.status(200).json({ ok: true }),
    );
    for (let i = 0; i < 5; i++) {
      await request(app).post('/anon').expect(200);
    }
  });
});
