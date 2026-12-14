import http from 'node:http';
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deleteUserAccount } from '../src/accounts.js';
import { autoActivateScheduledUsers, autoDisableExpiredUsers } from '../src/jobs/cleanup.js';
import { createPool, migrate } from '../src/db.js';
import { deliverDueEvents } from '../src/subjects/delivery.js';
import { createSubscription, rotateSubscriptionSecret } from '../src/subjects/events.js';

const KEK = 'integration-key-encryption-secret-0123456789';

describe.skipIf(!process.env.DATABASE_URL)('subject events (database)', () => {
  /** @type {import('pg').Pool} */
  let pool;
  /** @type {http.Server} */
  let receiver;
  /** @type {{ headers: http.IncomingHttpHeaders, body: string }[]} */
  let received = [];
  let receiverUrl = '';
  let status = 204;

  beforeAll(async () => {
    pool = createPool(/** @type {string} */ (process.env.DATABASE_URL));
    await migrate(pool);
    receiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        res.writeHead(status).end();
      });
    });
    await new Promise((/** @type {(v?: any) => void} */ r) =>
      receiver.listen(0, '127.0.0.1', () => r()),
    );
    const { port } = /** @type {import('node:net').AddressInfo} */ (receiver.address());
    receiverUrl = `http://127.0.0.1:${port}/hook`;
  });

  afterAll(async () => {
    receiver.close();
    await pool.end();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE subject_event_outbox, subject_subscriptions');
    await pool.query('DELETE FROM users WHERE email LIKE $1', ['%@subjects.test']);
    received = [];
    status = 204;
  });

  /** @param {string} email */
  async function newUser(email) {
    const { rows } = await pool.query(
      'INSERT INTO users (email, display_name) VALUES ($1, $2) RETURNING id',
      [email, 'Test'],
    );
    return String(rows[0].id);
  }

  it('queues nothing without a subscription (off by default)', async () => {
    const id = await newUser('a@subjects.test');
    await deleteUserAccount(pool, id, { reason: 'admin' });
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM subject_event_outbox');
    expect(rows[0].n).toBe(0);
  });

  it('queues user.deleted in the delete transaction and delivers it signed', async () => {
    const sub = await createSubscription(pool, KEK, {
      clientId: 'piprogram-test',
      url: receiverUrl,
    });
    const id = await newUser('b@subjects.test');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      expect(await deleteUserAccount(client, id, { reason: 'inactive' })).toBe(1);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const res = await deliverDueEvents({ pool, keyEncryptionSecret: KEK, logger: silentLogger() });
    expect(res).toEqual({ delivered: 1, retrying: 0, dead: 0 });
    expect(received).toHaveLength(1);
    const [msg] = received;
    const payload = JSON.parse(msg.body);
    expect(payload).toMatchObject({ event: 'user.deleted', sub: id, reason: 'inactive' });
    expect(Object.keys(payload).sort()).toEqual(['deleted_at', 'event', 'reason', 'sub']);
    expect(msg.headers['x-tunnus-event']).toBe('user.deleted');

    // Verify the signature the way a receiver would.
    const [tPart, v1Part] = String(msg.headers['x-tunnus-signature']).split(',');
    const t = tPart.slice(2);
    const expected = createHmac('sha256', sub.secret).update(`${t}.${msg.body}`).digest('hex');
    expect(v1Part).toBe(`v1=${expected}`);

    const { rows } = await pool.query('SELECT delivered_at FROM subject_event_outbox');
    expect(rows[0].delivered_at).not.toBeNull();
  });

  it('retries after a failure and delivers once the receiver recovers', async () => {
    await createSubscription(pool, KEK, { clientId: 'x', url: receiverUrl });
    const id = await newUser('c@subjects.test');
    await deleteUserAccount(pool, id);

    status = 500;
    expect(
      await deliverDueEvents({ pool, keyEncryptionSecret: KEK, logger: silentLogger() }),
    ).toEqual({ delivered: 0, retrying: 1, dead: 0 });

    // The retry is scheduled in the future, so nothing is due yet.
    expect(
      await deliverDueEvents({ pool, keyEncryptionSecret: KEK, logger: silentLogger() }),
    ).toEqual({ delivered: 0, retrying: 0, dead: 0 });

    // Make the row due again and let the receiver succeed.
    await pool.query(
      "UPDATE subject_event_outbox SET next_attempt_at = now() - interval '1 second'",
    );
    status = 204;
    expect(
      await deliverDueEvents({ pool, keyEncryptionSecret: KEK, logger: silentLogger() }),
    ).toEqual({ delivered: 1, retrying: 0, dead: 0 });
    expect(received.map((r) => r.headers['x-tunnus-delivery'])).toHaveLength(2);
    // The same delivery id is reused on retry so the receiver can de-duplicate.
    expect(new Set(received.map((r) => r.headers['x-tunnus-delivery'])).size).toBe(1);
  });

  it('queues user.disabled and user.enabled from the scheduled status changes', async () => {
    await createSubscription(pool, KEK, {
      clientId: 'x',
      url: receiverUrl,
      events: ['user.disabled', 'user.enabled'],
    });
    const now = new Date('2026-12-14T12:00:00Z');
    const past = new Date('2026-12-01T00:00:00Z').toISOString();
    const toDisable = await pool.query(
      "INSERT INTO users (email, display_name, disables_at) VALUES ('d@subjects.test', 'D', $1) RETURNING id",
      [past],
    );
    const toEnable = await pool.query(
      "INSERT INTO users (email, display_name, status, activates_at) VALUES ('e@subjects.test', 'E', 'disabled', $1) RETURNING id",
      [past],
    );
    const logger = /** @type {any} */ (silentLogger());
    await autoDisableExpiredUsers({
      pool,
      config: /** @type {any} */ ({ backchannel: {} }),
      getProvider: () => null,
      logger,
      now,
    });
    await autoActivateScheduledUsers({ pool, logger, now });

    const { rows } = await pool.query(
      'SELECT event, payload FROM subject_event_outbox ORDER BY id',
    );
    const byEvent = Object.fromEntries(rows.map((r) => [r.event, r.payload]));
    expect(byEvent['user.disabled']).toMatchObject({
      sub: String(toDisable.rows[0].id),
      reason: 'scheduled',
      changed_at: now.toISOString(),
    });
    expect(byEvent['user.enabled']).toMatchObject({
      sub: String(toEnable.rows[0].id),
      reason: 'scheduled',
    });
  });

  it('rotates the signing secret', async () => {
    const sub = await createSubscription(pool, KEK, { clientId: 'x', url: receiverUrl });
    const next = await rotateSubscriptionSecret(pool, KEK, sub.id);
    expect(next).toMatch(/^whsec_/);
    expect(next).not.toBe(sub.secret);
    expect(await rotateSubscriptionSecret(pool, KEK, 999_999)).toBeNull();
  });
});

function silentLogger() {
  return { info() {}, warn() {}, error() {} };
}
