import { randomBytes } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { inTransaction } from './admin/handlerHelpers.js';

/**
 * Passkey core (docs/passkeys-plan.md): options, checks and storage. No HTTP here. Callers
 * decide whether the account may sign in and which page to show.
 */

/** Most passkeys one person may have. */
export const MAX_PASSKEYS = 20;
/** How long a challenge is valid, in milliseconds. */
export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** Longest passkey name, in code points. */
export const PASSKEY_NAME_MAX = 60;
/** COSE algorithms accepted for new passkeys: EdDSA, ES256, RS256. */
export const SUPPORTED_ALGORITHMS = [-8, -7, -257];

const DEFAULT_NAME = 'Passkey';
const DAY_MS = 86_400_000;
/** Longest JSON answer read from a client. */
const MAX_ANSWER_CHARS = 64 * 1024;
/** Longest credential id read from a client. */
const MAX_CREDENTIAL_ID_CHARS = 1024;
/** Credential ids are base64url (RFC 4648 section 5). Anything else is refused before the database. */
const CREDENTIAL_ID_RE = /^[A-Za-z0-9_-]+$/;
/** Transport names as WebAuthn defines them: lowercase words, such as 'internal' or 'usb'. */
const TRANSPORT_RE = /^[a-z0-9-]{1,32}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_RE = /[\p{Cc}\u2028\u2029]/gu;
const BIDI_RE = /[\u202a-\u202e\u2066-\u2069]/gu;

/**
 * @typedef {{ ok: true, userId: string, passkeyId: string } | { ok: false, reason: 'disabled' | 'malformed' | 'expired' | 'unknown' | 'wrong_user' | 'not_accepted' | 'replayed' }} SigninResult
 * @typedef {{ ok: true, passkeyId: string } | { ok: false, reason: 'disabled' | 'malformed' | 'expired' | 'wrong_user' | 'not_accepted' | 'limit' | 'exists' }} RegisterResult
 * @typedef {import('pg').Pool | import('pg').PoolClient} Db
 */

/**
 * @template {string} R
 * @param {R} reason
 * @returns {{ ok: false, reason: R }}
 */
const fail = (reason) => ({ ok: false, reason });

/**
 * A registration answer that passed every check, ready to store. `rpId` is added by the caller.
 * @typedef {{ credential: { id: string, publicKey: Uint8Array, counter: number }, deviceType: string, backedUp: boolean, transports: string[], name: string }} PasskeyCheck
 */

/**
 * A passkey name as the person may see it: no control or bidi characters, one line, trimmed,
 * at most PASSKEY_NAME_MAX code points. Empty when nothing is left.
 * @param {unknown} raw
 * @returns {string}
 */
export function cleanPasskeyName(raw) {
  if (typeof raw !== 'string') return '';
  const text = raw.replace(BIDI_RE, '').replace(CONTROL_RE, ' ').replace(/\s+/gu, ' ').trim();
  return Array.from(text).slice(0, PASSKEY_NAME_MAX).join('').trim();
}

/**
 * The WebAuthn user handle of a person, made on first use (32 random bytes, base64url).
 * Throws for agents and unknown accounts.
 * @param {import('pg').Pool} pool
 * @param {string} userId
 * @returns {Promise<string>}
 */
export async function ensureUserHandle(pool, userId) {
  const handle = randomBytes(32).toString('base64url');
  const { rows } = await pool.query(
    `UPDATE users SET passkey_user_handle = COALESCE(passkey_user_handle, $2)
      WHERE id = $1 AND account_type = 'person'
      RETURNING passkey_user_handle`,
    [userId, handle],
  );
  if (!rows[0]) throw new Error('passkeys are for person accounts only');
  return rows[0].passkey_user_handle;
}

/**
 * Store the challenge for one browser. `binding` identifies the browser (the caller passes a
 * hash of its cookie). Replaces any challenge already stored for that binding.
 * @param {import('pg').Pool} pool
 * @param {{ binding: string, purpose: string, challenge: string, userId?: string | null }} input
 */
export async function saveChallenge(pool, { binding, purpose, challenge, userId }) {
  await pool.query(
    `INSERT INTO passkey_challenges (binding, purpose, challenge, user_id, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))
     ON CONFLICT (binding) DO UPDATE SET purpose = EXCLUDED.purpose,
       challenge = EXCLUDED.challenge, user_id = EXCLUDED.user_id, expires_at = EXCLUDED.expires_at`,
    [binding, purpose, challenge, userId ?? null, CHALLENGE_TTL_MS / 1000],
  );
}

/**
 * Remove and return the challenge for one browser. Each challenge can be taken once. Returns
 * null when there is none or it has expired.
 * @param {import('pg').Pool} pool
 * @param {{ binding: string, purpose: string }} input
 * @returns {Promise<{ challenge: string, user_id: string | null } | null>}
 */
export async function takeChallenge(pool, { binding, purpose }) {
  const { rows } = await pool.query(
    `DELETE FROM passkey_challenges
      WHERE binding = $1 AND purpose = $2 AND expires_at > now()
      RETURNING challenge, user_id`,
    [binding, purpose],
  );
  return rows[0] ?? null;
}

/**
 * Options for a sign-in with a passkey. With `userId` (purpose 'verify') only that person's
 * passkeys are offered. Throws when the feature is off.
 * @param {import('pg').Pool} pool
 * @param {import('./config.js').Config} config
 * @param {{ binding: string, purpose?: string, userId?: string }} input
 */
export async function signinOptions(pool, config, { binding, purpose = 'signin', userId }) {
  const cfg = config.passkeys;
  if (!cfg.enabled) throw new Error('passkeys are disabled');
  /** @type {Parameters<typeof generateAuthenticationOptions>[0]} */
  const input = { rpID: cfg.rpId, userVerification: 'required', timeout: CHALLENGE_TTL_MS };
  if (userId !== undefined) {
    const { rows } = await pool.query(
      'SELECT credential_id, transports FROM passkeys WHERE user_id = $1 AND rp_id = $2',
      [userId, cfg.rpId],
    );
    input.allowCredentials = rows.map((r) => ({ id: r.credential_id, transports: r.transports }));
  }
  const options = await generateAuthenticationOptions(input);
  await saveChallenge(pool, {
    binding,
    purpose,
    challenge: options.challenge,
    userId: userId ?? null,
  });
  return options;
}

/**
 * Read the browser's answer, which is untrusted. Returns null when the shape is wrong. Also
 * reports whether the client data says the answer came from inside a frame.
 * @param {unknown} raw a JSON string or an object
 * @param {{ attestation: boolean }} kind
 * @returns {{ answer: any, crossOrigin: boolean } | null}
 */
function readAnswer(raw, { attestation }) {
  /** @type {unknown} */
  let value = raw;
  if (typeof raw === 'string') {
    if (raw.length > MAX_ANSWER_CHARS) return null;
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const answer = /** @type {any} */ (value);
  if (
    typeof answer.id !== 'string' ||
    answer.id.length > MAX_CREDENTIAL_ID_CHARS ||
    !CREDENTIAL_ID_RE.test(answer.id)
  )
    return null;
  if (typeof answer.type !== 'string') return null;
  const r = answer.response;
  if (!r || typeof r !== 'object' || typeof r.clientDataJSON !== 'string') return null;
  if (attestation) {
    if (typeof r.attestationObject !== 'string') return null;
  } else if (typeof r.authenticatorData !== 'string' || typeof r.signature !== 'string') {
    return null;
  }
  if (r.userHandle !== undefined && r.userHandle !== null && typeof r.userHandle !== 'string')
    return null;

  /** @type {unknown} */
  let clientData;
  try {
    clientData = JSON.parse(Buffer.from(r.clientDataJSON, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (clientData === null || typeof clientData !== 'object') return null;
  return { answer, crossOrigin: /** @type {any} */ (clientData).crossOrigin === true };
}

/**
 * Check a passkey sign-in answer. Never throws for bad input: it returns a fixed reason.
 * Takes the challenge first, so each challenge is tried once. Does not check whether the
 * account is active; the caller does.
 * @param {import('pg').Pool} pool
 * @param {import('./config.js').Config} config
 * @param {{ binding: string, purpose?: string, userId?: string, response: unknown }} input
 * @returns {Promise<SigninResult>}
 */
export async function verifySignin(
  pool,
  config,
  { binding, purpose = 'signin', userId, response },
) {
  const cfg = config.passkeys;
  if (!cfg.enabled) return fail('disabled');
  const parsed = readAnswer(response, { attestation: false });
  if (!parsed) return fail('malformed');

  const stored = await takeChallenge(pool, { binding, purpose });
  if (!stored) return fail('expired');
  if (parsed.crossOrigin) return fail('not_accepted');

  const { answer } = parsed;
  const { rows } = await pool.query(
    `SELECT p.id, p.user_id, p.credential_id, p.public_key, p.counter, p.transports,
            u.account_type, u.passkey_user_handle
       FROM passkeys p JOIN users u ON u.id = p.user_id
      WHERE p.credential_id = $1 AND p.rp_id = $2`,
    [answer.id, cfg.rpId],
  );
  const row = rows[0];
  if (!row || row.account_type !== 'person') return fail('unknown');
  if (purpose === 'verify' && row.user_id !== userId) return fail('wrong_user');

  // Sign-in needs the user handle; a re-check (verify) only compares it when the browser sent one.
  const handle = answer.response.userHandle;
  const handleMismatch = handle !== row.passkey_user_handle;
  if (purpose === 'verify' ? handle != null && handleMismatch : handleMismatch)
    return fail('not_accepted');

  /** @type {Awaited<ReturnType<typeof verifyAuthenticationResponse>>} */
  let result;
  try {
    result = await verifyAuthenticationResponse({
      response: answer,
      expectedChallenge: stored.challenge,
      expectedOrigin: cfg.origins,
      expectedRPID: cfg.rpId,
      credential: {
        id: row.credential_id,
        publicKey: new Uint8Array(row.public_key),
        counter: Number(row.counter),
        transports: /** @type {any} */ (row.transports),
      },
      requireUserVerification: true,
    });
  } catch {
    return fail('not_accepted');
  }
  if (!result.verified) return fail('not_accepted');

  const { newCounter, credentialBackedUp } = result.authenticationInfo;
  // A counter that does not grow is a replay, except that 0 stays 0 for synced passkeys.
  const { rowCount } = await pool.query(
    `UPDATE passkeys SET counter = $2::bigint, backed_up = $3, last_used_at = now()
      WHERE id = $1 AND ((counter = 0 AND $2::bigint = 0) OR counter < $2::bigint)`,
    [row.id, newCounter, credentialBackedUp],
  );
  if (!rowCount) return fail('replayed');
  return { ok: true, userId: row.user_id, passkeyId: row.id };
}

/**
 * @param {Db} db
 * @param {string} userId
 * @returns {Promise<number>}
 */
async function countPasskeys(db, userId) {
  const { rows } = await db.query('SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1', [
    userId,
  ]);
  return rows[0].n;
}

/**
 * Options for adding a passkey. Returns `{ ok: false, reason: 'limit' }` when the person already
 * has MAX_PASSKEYS. Throws when the feature is off or the account is not a person.
 * @param {import('pg').Pool} pool
 * @param {import('./config.js').Config} config
 * @param {{ binding: string, user: { id: string, email: string, displayName: string } }} input
 * @returns {Promise<{ ok: true, options: any } | { ok: false, reason: 'limit' }>}
 */
export async function registrationOptions(pool, config, { binding, user }) {
  const cfg = config.passkeys;
  if (!cfg.enabled) throw new Error('passkeys are disabled');
  const handle = await ensureUserHandle(pool, user.id);
  const { rows } = await pool.query(
    'SELECT credential_id, transports FROM passkeys WHERE user_id = $1 ORDER BY created_at, id',
    [user.id],
  );
  if (rows.length >= MAX_PASSKEYS) return { ok: false, reason: 'limit' };

  const options = await generateRegistrationOptions({
    rpName: config.brand.name,
    rpID: cfg.rpId,
    userID: new Uint8Array(Buffer.from(handle, 'base64url')),
    // A person without an address is named by the display name in the authenticator.
    userName: user.email || user.displayName,
    userDisplayName: user.displayName,
    attestationType: 'none',
    excludeCredentials: rows.map((r) => ({ id: r.credential_id, transports: r.transports })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    supportedAlgorithmIDs: SUPPORTED_ALGORITHMS,
    timeout: CHALLENGE_TTL_MS,
  });
  await saveChallenge(pool, {
    binding,
    purpose: 'register',
    challenge: options.challenge,
    userId: user.id,
  });
  return { ok: true, options };
}

/**
 * @param {unknown} raw
 * @returns {string[]}
 */
function readTransports(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((t) => typeof t === 'string' && TRANSPORT_RE.test(t)).slice(0, 8);
}

/**
 * Options for a passkey of a new account, made on the invitation pages (src/web/invite.js). The
 * account does not exist yet, so nothing is written but the challenge: the browser's binding (the
 * invitation's sealed cookie) and purpose 'invite'. The user handle comes from the cookie, so the
 * handle the authenticator stores is the one the account will get.
 * @param {import('pg').Pool} pool
 * @param {import('./config.js').Config} config
 * @param {{ binding: string, handle: string, name: string }} input
 */
export async function newAccountRegistrationOptions(pool, config, { binding, handle, name }) {
  const cfg = config.passkeys;
  if (!cfg.enabled) throw new Error('passkeys are disabled');
  const options = await generateRegistrationOptions({
    rpName: config.brand.name,
    rpID: cfg.rpId,
    userID: new Uint8Array(Buffer.from(handle, 'base64url')),
    userName: name,
    userDisplayName: name,
    attestationType: 'none',
    excludeCredentials: [],
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    supportedAlgorithmIDs: SUPPORTED_ALGORITHMS,
    timeout: CHALLENGE_TTL_MS,
  });
  await saveChallenge(pool, {
    binding,
    purpose: 'invite',
    challenge: options.challenge,
    userId: null,
  });
  return options;
}

/**
 * Options for the new passkey of a recovery (src/recovery.js). The account exists and keeps its
 * user handle, so the handle comes from the database. The challenge is stored for this browser
 * with purpose 'recover' and the person's id: checkRegistration accepts it only for that person.
 * @param {import('pg').Pool} pool
 * @param {import('./config.js').Config} config
 * @param {{ binding: string, userId: string, name: string }} input
 */
export async function recoveryRegistrationOptions(pool, config, { binding, userId, name }) {
  const cfg = config.passkeys;
  if (!cfg.enabled) throw new Error('passkeys are disabled');
  const handle = await ensureUserHandle(pool, userId);
  const options = await generateRegistrationOptions({
    rpName: config.brand.name,
    rpID: cfg.rpId,
    userID: new Uint8Array(Buffer.from(handle, 'base64url')),
    userName: name,
    userDisplayName: name,
    attestationType: 'none',
    excludeCredentials: [],
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    supportedAlgorithmIDs: SUPPORTED_ALGORITHMS,
    timeout: CHALLENGE_TTL_MS,
  });
  await saveChallenge(pool, { binding, purpose: 'recover', challenge: options.challenge, userId });
  return options;
}

/**
 * Check a registration answer against its stored challenge. Never throws for bad input and does
 * not store anything: the caller decides what to do with the checked credential (storePasskey).
 * The challenge is taken here, so each one is tried once.
 * `expectUser` is the account the challenge was made for: a person's id for an added passkey, null
 * for a new account's passkey (purpose 'invite').
 * @param {import('pg').Pool} pool
 * @param {import('./config.js').Config} config
 * Purpose 'recover' (src/recovery.js) is for the person the link is for: `expectUser` is their id.
 * @param {{ binding: string, purpose?: 'register' | 'invite' | 'recover', expectUser: string | null, response: unknown, name?: unknown }} input
 * @returns {Promise<{ ok: true, check: PasskeyCheck } | { ok: false, reason: 'disabled' | 'malformed' | 'expired' | 'wrong_user' | 'not_accepted' }>}
 */
export async function checkRegistration(
  pool,
  config,
  { binding, purpose = 'register', expectUser, response, name },
) {
  const cfg = config.passkeys;
  if (!cfg.enabled) return fail('disabled');
  const parsed = readAnswer(response, { attestation: true });
  if (!parsed) return fail('malformed');

  const stored = await takeChallenge(pool, { binding, purpose });
  if (!stored) return fail('expired');
  if (stored.user_id !== expectUser) return fail('wrong_user');
  if (parsed.crossOrigin) return fail('not_accepted');

  /** @type {Awaited<ReturnType<typeof verifyRegistrationResponse>>} */
  let result;
  try {
    result = await verifyRegistrationResponse({
      response: parsed.answer,
      expectedChallenge: stored.challenge,
      expectedOrigin: cfg.origins,
      expectedRPID: cfg.rpId,
      supportedAlgorithmIDs: SUPPORTED_ALGORITHMS,
      requireUserVerification: true,
    });
  } catch {
    return fail('not_accepted');
  }
  if (!result.verified) return fail('not_accepted');

  const { credential, credentialDeviceType, credentialBackedUp } = result.registrationInfo;
  return {
    ok: true,
    check: {
      credential,
      deviceType: credentialDeviceType,
      backedUp: credentialBackedUp,
      transports: readTransports(parsed.answer.response.transports),
      name: cleanPasskeyName(name) || DEFAULT_NAME,
    },
  };
}

/**
 * Store a checked passkey for a person. Runs on the caller's client, so a transaction can hold
 * the account together with its passkey. Throws the database's unique violation (23505) when the
 * credential is already stored; the callers map it to 'exists'.
 * @param {Db} db
 * @param {string} userId
 * @param {PasskeyCheck} check from checkRegistration
 * @param {string} rpId config.passkeys.rpId
 * @returns {Promise<string>} the passkey id
 */
export async function storePasskey(db, userId, check, rpId) {
  const { rows } = await db.query(
    `INSERT INTO passkeys
       (user_id, credential_id, public_key, counter, transports, device_type, backed_up, rp_id, name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      userId,
      check.credential.id,
      Buffer.from(check.credential.publicKey),
      check.credential.counter,
      check.transports,
      check.deviceType,
      check.backedUp,
      rpId,
      check.name,
    ],
  );
  return rows[0].id;
}

/**
 * Check a new passkey and store it for a person. Never throws for bad input. The person's row is
 * locked while the limit is checked and the passkey is inserted. A name that is empty after
 * cleaning is stored as 'Passkey'.
 * @param {import('pg').Pool} pool
 * @param {import('./config.js').Config} config
 * @param {{ binding: string, user: { id: string, email: string, displayName: string }, response: unknown, name?: unknown }} input
 * @returns {Promise<RegisterResult>}
 */
export async function verifyRegistration(pool, config, { binding, user, response, name }) {
  const cfg = config.passkeys;
  const checked = await checkRegistration(pool, config, {
    binding,
    purpose: 'register',
    expectUser: user.id,
    response,
    name,
  });
  if (!checked.ok) return checked;
  try {
    /** @type {{ passkeyId: string } | { reason: 'not_accepted' | 'limit' }} */
    const outcome = await inTransaction(pool, async (client) => {
      const { rows: locked } = await client.query(
        'SELECT account_type FROM users WHERE id = $1 FOR UPDATE',
        [user.id],
      );
      if (locked[0]?.account_type !== 'person') return { reason: 'not_accepted' };
      if ((await countPasskeys(client, user.id)) >= MAX_PASSKEYS) return { reason: 'limit' };
      return { passkeyId: await storePasskey(client, user.id, checked.check, cfg.rpId) };
    });
    if ('reason' in outcome) return fail(outcome.reason);
    return { ok: true, passkeyId: outcome.passkeyId };
  } catch (err) {
    // 23505: the credential id is already stored (unique_violation)
    if (/** @type {{ code?: string }} */ (err)?.code === '23505') return fail('exists');
    throw err;
  }
}

/**
 * A person's passkeys, oldest first, so the list does not move.
 * @param {import('pg').Pool} pool
 * @param {string} userId
 */
export async function listPasskeys(pool, userId) {
  const { rows } = await pool.query(
    `SELECT id, name, device_type, backed_up, created_at, last_used_at, credential_id, rp_id
       FROM passkeys WHERE user_id = $1 ORDER BY created_at, id`,
    [userId],
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    credentialId: r.credential_id,
    rpId: r.rp_id,
    deviceType: r.device_type,
    backedUp: r.backed_up,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
  }));
}

/**
 * Rename one of the person's passkeys. False when it is not theirs or the id is not a UUID.
 * @param {import('pg').Pool} pool
 * @param {string} userId
 * @param {string} id
 * @param {unknown} name
 * @returns {Promise<boolean>}
 */
export async function renamePasskey(pool, userId, id, name) {
  if (!UUID_RE.test(id)) return false;
  const { rowCount } = await pool.query(
    'UPDATE passkeys SET name = $3 WHERE id = $1 AND user_id = $2',
    [id, userId, cleanPasskeyName(name) || DEFAULT_NAME],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Remove one of the person's passkeys. False when it is not theirs or the id is not a UUID, or when
 * it is the last one of a person without an address (see removePasskeyOutcome).
 * @param {import('pg').Pool} pool
 * @param {string} userId
 * @param {string} id
 * @returns {Promise<boolean>}
 */
export async function removePasskey(pool, userId, id) {
  return (await removePasskeyOutcome(pool, userId, id)) === 'removed';
}

/**
 * Remove one of the person's passkeys, and say why it did not happen. 'last': the person has no
 * address and this is their only passkey, so it stays (docs/invitations-plan.md, rule 7).
 * @param {import('pg').Pool} pool
 * @param {string} userId
 * @param {string} id
 * @returns {Promise<'removed' | 'not_found' | 'last'>}
 */
export async function removePasskeyOutcome(pool, userId, id) {
  if (!UUID_RE.test(id)) return 'not_found';
  return inTransaction(pool, async (client) => {
    // Locking the person's row serialises two removals, so neither can see the other's passkey.
    // A person without an address signs in with a passkey only: their last one stays
    // (docs/invitations-plan.md, rule 7).
    const { rows } = await client.query('SELECT email FROM users WHERE id = $1 FOR UPDATE', [
      userId,
    ]);
    if (rows[0] && rows[0].email === null) {
      const { rows: count } = await client.query(
        'SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1',
        [userId],
      );
      if (count[0].n <= 1) {
        const { rows: own } = await client.query(
          'SELECT 1 FROM passkeys WHERE id = $1 AND user_id = $2',
          [id, userId],
        );
        return own[0] ? 'last' : 'not_found';
      }
    }
    const { rowCount } = await client.query('DELETE FROM passkeys WHERE id = $1 AND user_id = $2', [
      id,
      userId,
    ]);
    return (rowCount ?? 0) > 0 ? 'removed' : 'not_found';
  });
}

/**
 * Remove every passkey of a user and the user's pending passkey challenges, in one transaction.
 * Challenges go first. Sign-in challenges with no user are left alone. Does not end sessions.
 * @param {import('pg').Pool} pool
 * @param {string} userId
 * @returns {Promise<number>} the number of passkeys removed
 */
export async function removeAllPasskeys(pool, userId) {
  return inTransaction(pool, async (client) => {
    await client.query('DELETE FROM passkey_challenges WHERE user_id = $1', [userId]);
    const { rowCount } = await client.query('DELETE FROM passkeys WHERE user_id = $1', [userId]);
    return rowCount ?? 0;
  });
}

/**
 * True when a person without an address has exactly one passkey, so the account and welcome pages
 * ask for a second one on another device (docs/invitations-plan.md, phase 4). Off when passkeys are off.
 * @param {import('pg').Pool} pool
 * @param {{ passkeys?: { enabled?: boolean } }} config
 * @param {{ id: string, email: string | null, account_type?: string }} user
 * @returns {Promise<boolean>}
 */
export async function needsSecondPasskey(pool, config, user) {
  if (config.passkeys?.enabled !== true) return false;
  if (user.account_type !== undefined && user.account_type !== 'person') return false;
  if (user.email !== null) return false;
  const { rows } = await pool.query('SELECT count(*)::int AS n FROM passkeys WHERE user_id = $1', [
    user.id,
  ]);
  return rows[0].n === 1;
}

/**
 * True when a passkey sign-in must also ask for one emailed code: the check is on and the
 * address was never confirmed, or was confirmed at least PASSKEY_EMAIL_REVERIFY_DAYS ago. A person
 * without an address has no mailbox to check, so the passkey alone is enough.
 * @param {{ email?: string | null, last_email_verified_at?: string | Date | null }} user (email null: no address)
 * @param {import('./config.js').Config} config
 * @param {number} [nowMs]
 */
export function needsEmailReverify(user, config, nowMs = Date.now()) {
  const days = config.passkeys.emailReverifyDays;
  if (days <= 0) return false;
  if (user.email === null) return false;
  if (!user.last_email_verified_at) return true;
  return nowMs - new Date(user.last_email_verified_at).getTime() >= days * DAY_MS;
}
