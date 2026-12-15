import { logger as defaultLogger } from '../logger.js';
import { openSubscriptionSecret, signDelivery } from './events.js';

/** Attempts before an event is parked as dead (kept in the table for inspection). */
export const MAX_ATTEMPTS = 12;
/** Seconds a claimed row is hidden from other workers while its POST is in flight. */
const LEASE_SECONDS = 300;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_BACKOFF_MINUTES = 6 * 60;

/**
 * Minutes to wait before attempt `attempts + 1`: 1, 2, 4, ... capped at six hours.
 * @param {number} attempts attempts already made
 */
export function backoffMinutes(attempts) {
  return Math.min(2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MINUTES);
}

/**
 * Deliver due outbox rows once. Each row is claimed first (its next_attempt_at is pushed out by a
 * lease), so two workers never send the same event at the same time. A 2xx response marks the row
 * delivered. Anything else schedules a retry with exponential backoff, and after MAX_ATTEMPTS the
 * row is marked dead.
 *
 * Request headers: `X-Tunnus-Event`, `X-Tunnus-Delivery` (the outbox id, the same on every retry,
 * so the receiver can de-duplicate), `X-Tunnus-Signature` (see signDelivery).
 *
 * @param {{
 *   pool: import('pg').Pool,
 *   keyEncryptionSecret: string,
 *   fetchImpl?: typeof fetch,
 *   batchSize?: number,
 *   logger?: { info: Function, warn: Function, error: Function },
 * }} deps
 * @returns {Promise<{ delivered: number, retrying: number, dead: number }>}
 */
export async function deliverDueEvents({
  pool,
  keyEncryptionSecret,
  fetchImpl = fetch,
  batchSize = 50,
  logger = defaultLogger,
}) {
  const { rows: claimed } = await pool.query(
    `UPDATE subject_event_outbox o
        SET next_attempt_at = now() + make_interval(secs => $2)
      WHERE o.id IN (
        SELECT ob.id FROM subject_event_outbox ob
          JOIN subject_subscriptions s ON s.id = ob.subscription_id
         WHERE ob.delivered_at IS NULL AND NOT ob.dead
           AND ob.next_attempt_at <= now() AND s.active
         ORDER BY ob.next_attempt_at, ob.id
         LIMIT $1
         FOR UPDATE OF ob SKIP LOCKED)
      RETURNING o.id, o.event, o.payload, o.attempts, o.subscription_id`,
    [batchSize, LEASE_SECONDS],
  );

  const result = { delivered: 0, retrying: 0, dead: 0 };
  for (const row of claimed) {
    const { rows: subs } = await pool.query(
      'SELECT url, secret_enc FROM subject_subscriptions WHERE id = $1',
      [row.subscription_id],
    );
    const sub = subs[0];
    const attempt = Number(row.attempts) + 1;
    /** @type {string} */
    let error;
    try {
      if (!sub) throw new Error('subscription missing');
      const secret = openSubscriptionSecret(sub.secret_enc, keyEncryptionSecret);
      const body = JSON.stringify(row.payload);
      const signature = signDelivery(secret, body, Math.floor(Date.now() / 1000));
      const response = await fetchImpl(sub.url, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Tunnus-Subject-Events/1.0',
          'X-Tunnus-Event': row.event,
          'X-Tunnus-Delivery': String(row.id),
          'X-Tunnus-Signature': signature,
        },
        body,
      });
      if (response.ok) {
        await pool.query(
          `UPDATE subject_event_outbox
              SET delivered_at = now(), attempts = $2, last_error = NULL WHERE id = $1`,
          [row.id, attempt],
        );
        result.delivered++;
        continue;
      }
      error = `HTTP ${response.status}`;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }

    if (attempt >= MAX_ATTEMPTS) {
      await pool.query(
        'UPDATE subject_event_outbox SET dead = true, attempts = $2, last_error = $3 WHERE id = $1',
        [row.id, attempt, error],
      );
      result.dead++;
      logger.error({ delivery: String(row.id), attempts: attempt, error }, 'subject event dead');
    } else {
      await pool.query(
        `UPDATE subject_event_outbox
            SET attempts = $2, last_error = $3,
                next_attempt_at = now() + make_interval(mins => $4)
          WHERE id = $1`,
        [row.id, attempt, error, backoffMinutes(attempt)],
      );
      result.retrying++;
      logger.warn({ delivery: String(row.id), attempt, error }, 'subject event will retry');
    }
  }
  return result;
}

/**
 * In-process delivery loop. Started only when SUBJECT_EVENTS_ENABLED=true, so with the default
 * setting nothing is sent. Outbox rows written while disabled wait and go out once it is enabled.
 * @param {{
 *   pool: import('pg').Pool,
 *   keyEncryptionSecret: string,
 *   intervalMs: number,
 *   logger?: { info: Function, warn: Function, error: Function },
 * }} deps
 * @returns {{ stop(): Promise<void> }}
 */
export function startSubjectDeliveryScheduler({
  pool,
  keyEncryptionSecret,
  intervalMs,
  logger = defaultLogger,
}) {
  /** @type {Promise<void> | null} */
  let inFlight = null;
  const tick = () => {
    if (inFlight) return;
    inFlight = deliverDueEvents({ pool, keyEncryptionSecret, logger })
      .then(() => undefined)
      .catch((err) => {
        logger.error(
          { err: err instanceof Error ? err.message : String(err) },
          'subject event delivery failed',
        );
      })
      .finally(() => {
        inFlight = null;
      });
  };
  const interval = setInterval(tick, intervalMs);
  interval.unref();
  logger.info({ intervalMs }, 'subject event delivery scheduled');
  return {
    stop() {
      clearInterval(interval);
      return inFlight ?? Promise.resolve();
    },
  };
}
