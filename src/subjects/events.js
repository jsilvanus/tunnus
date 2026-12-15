import { createHmac, randomBytes } from 'node:crypto';
import { decryptWithKey, deriveSubkey, encryptWithKey } from '../oidc/keys.js';

/** Events a subscription can ask for. */
export const SUBJECT_EVENTS = Object.freeze(['user.deleted', 'user.disabled', 'user.enabled']);

/**
 * Why the change happened. Sent in the payload, never a personal detail.
 * deleted: admin | inactive. disabled and enabled: admin | scheduled.
 */
export const EVENT_REASONS = Object.freeze({
  'user.deleted': ['admin', 'inactive'],
  'user.disabled': ['admin', 'scheduled'],
  'user.enabled': ['admin', 'scheduled'],
});

/** @param {string} secret */
function subscriptionKey(secret) {
  return deriveSubkey(secret, 'subject-webhook');
}

/**
 * Write one outbox row per active subscription that asked for `event`. Called inside the same
 * transaction as the change it describes, so the event exists if and only if the change happened.
 * With no subscriptions (the default) this inserts nothing.
 *
 * Payload: `{ event, sub, <time>, reason }`. For user.deleted the time key is `deleted_at` (the
 * original contract); for user.disabled and user.enabled it is `changed_at`.
 *
 * @param {{ query: (sql: string, params?: any[]) => Promise<any> }} db
 * @param {'user.deleted' | 'user.disabled' | 'user.enabled'} event
 * @param {string} userId
 * @param {string} reason one of EVENT_REASONS[event]
 * @param {Date} [now]
 * @returns {Promise<number>} outbox rows written
 */
export async function enqueueSubjectEvent(db, event, userId, reason, now = new Date()) {
  if (!SUBJECT_EVENTS.includes(event)) throw new Error(`unknown event: ${event}`);
  const timeKey = event === 'user.deleted' ? 'deleted_at' : 'changed_at';
  const payload = { event, sub: userId, [timeKey]: now.toISOString(), reason };
  const { rowCount } = await db.query(
    `INSERT INTO subject_event_outbox (subscription_id, event, payload)
     SELECT id, $1, $2::jsonb FROM subject_subscriptions
     WHERE active AND $1 = ANY(events)`,
    [event, JSON.stringify(payload)],
  );
  return rowCount ?? 0;
}

/**
 * user.deleted, queued when a user row is deleted.
 * @param {{ query: (sql: string, params?: any[]) => Promise<any> }} db
 * @param {string} userId
 * @param {string} reason 'admin' or 'inactive'
 * @param {Date} [now]
 */
export function enqueueUserDeleted(db, userId, reason, now = new Date()) {
  return enqueueSubjectEvent(db, 'user.deleted', userId, reason, now);
}

/**
 * Sign a delivery body. Header format `t=<unix seconds>,v1=<hex>`, where the HMAC-SHA256 is
 * computed over `<t>.<body>` with the subscription's secret (the same scheme as Stripe-style
 * webhooks, so a receiver can reject old timestamps as well as forged bodies).
 * @param {string} secret
 * @param {string} body
 * @param {number} timestamp unix seconds
 */
export function signDelivery(secret, body, timestamp) {
  const v1 = createHmac('sha256', secret).update(`${timestamp}.${body}`, 'utf8').digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

/**
 * Create a subscription. Returns the signing secret once; it is stored encrypted.
 * @param {import('pg').Pool} pool
 * @param {string} keyEncryptionSecret
 * @param {{ clientId: string, url: string, events?: string[] }} input
 */
export async function createSubscription(pool, keyEncryptionSecret, input) {
  const url = validateSubscriptionUrl(input.url);
  const events = input.events?.length ? input.events : ['user.deleted'];
  for (const e of events) {
    if (!SUBJECT_EVENTS.includes(e)) throw new Error(`unknown event: ${e}`);
  }
  const secret = `whsec_${randomBytes(32).toString('base64url')}`;
  const enc = encryptWithKey(secret, subscriptionKey(keyEncryptionSecret));
  const { rows } = await pool.query(
    `INSERT INTO subject_subscriptions (client_id, url, secret_enc, events)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [input.clientId, url, enc, events],
  );
  return { id: Number(rows[0].id), secret };
}

/**
 * Replace a subscription's signing secret. Returns the new secret once; the old one stops working
 * as soon as the receiver is updated, so rotate on both sides in one step.
 * @param {import('pg').Pool} pool
 * @param {string} keyEncryptionSecret
 * @param {number} id
 * @returns {Promise<string | null>} the new secret, or null when no such subscription exists
 */
export async function rotateSubscriptionSecret(pool, keyEncryptionSecret, id) {
  const secret = `whsec_${randomBytes(32).toString('base64url')}`;
  const enc = encryptWithKey(secret, subscriptionKey(keyEncryptionSecret));
  const { rowCount } = await pool.query(
    'UPDATE subject_subscriptions SET secret_enc = $2, updated_at = now() WHERE id = $1',
    [id, enc],
  );
  return rowCount ? secret : null;
}

/**
 * Decrypt a subscription's signing secret.
 * @param {string} secretEnc
 * @param {string} keyEncryptionSecret
 */
export function openSubscriptionSecret(secretEnc, keyEncryptionSecret) {
  return decryptWithKey(secretEnc, subscriptionKey(keyEncryptionSecret));
}

/**
 * Only https endpoints, or http on localhost for development. No credentials, query or fragment.
 * @param {string} raw
 * @returns {string} the normalized URL
 */
export function validateSubscriptionUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('url is not a valid URL');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('url must use https (http is allowed for localhost only)');
  }
  if (url.search || url.hash || url.username || url.password) {
    throw new Error('url must not contain a query, fragment or credentials');
  }
  return url.toString();
}
