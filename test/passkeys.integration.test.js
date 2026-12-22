import { randomUUID, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAuthenticator } from './helpers/authenticator.js';
import { startTunnus } from './helpers/harness.js';
import * as passkeys from '../src/passkeys.js';
import { deleteExpiredCodes } from '../src/jobs/cleanup.js';

/** @type {Awaited<ReturnType<typeof startTunnus>>} */
let t;

beforeAll(async () => {
  // The issuer is http://localhost:<port>, so the origin is allowed and the RP ID is localhost.
  t = await startTunnus({
    schema: 'tunnus_passkeys_it',
    hostname: 'localhost',
    env: { PASSKEYS_ENABLED: 'true', PASSKEY_RP_ID: 'localhost' },
  });
});

afterAll(async () => {
  await t.close();
});

let seq = 0;

/**
 * A person row, made directly in the database.
 * @param {string} [label]
 */
async function person(label = 'person') {
  const email = `${label}-${++seq}@example.org`;
  const { rows } = await t.pool.query(
    'INSERT INTO users (email, display_name) VALUES ($1, $2) RETURNING id',
    [email, 'Test Person'],
  );
  return { id: /** @type {string} */ (rows[0].id), email, displayName: 'Test Person' };
}

/**
 * An agent row owned by `owner`, made directly in the database.
 * @param {string} ownerId
 */
async function agent(ownerId) {
  const email = `agent-${++seq}@example.org`;
  const { rows } = await t.pool.query(
    "INSERT INTO users (email, display_name, account_type, owner_user_id) VALUES ($1, 'Agent', 'agent', $2) RETURNING id",
    [email, ownerId],
  );
  return { id: /** @type {string} */ (rows[0].id), email, displayName: 'Agent' };
}

/** A new authenticator for the test origin. */
const newAuth = (/** @type {number} */ counter = 0) =>
  createAuthenticator({ rpId: 'localhost', origin: t.origin, counter });

/**
 * Add a passkey for `user` through the real registration path.
 * @param {{ id: string, email: string, displayName: string }} user
 * @param {{ name?: unknown, auth?: ReturnType<typeof newAuth>, cfg?: any }} [opts]
 */
async function enroll(user, { name = 'My phone', auth = newAuth(), cfg = t.config } = {}) {
  const binding = `reg-${randomUUID()}`;
  const opts = await passkeys.registrationOptions(t.pool, cfg, { binding, user });
  if (!opts.ok) throw new Error(`registration refused: ${opts.reason}`);
  const response = auth.register(opts.options);
  const result = await passkeys.verifyRegistration(t.pool, cfg, {
    binding,
    user,
    response,
    name,
  });
  return { auth, result, binding, response };
}

/**
 * Ask for sign-in options, answer them with the authenticator and check the answer.
 * @param {ReturnType<typeof newAuth>} auth
 * @param {{ purpose?: string, userId?: string, overrides?: Record<string, any>, cfg?: any, binding?: string }} [opts]
 */
async function signIn(auth, { purpose, userId, overrides, cfg = t.config, binding } = {}) {
  const b = binding ?? `sign-${randomUUID()}`;
  const options = await passkeys.signinOptions(t.pool, cfg, { binding: b, purpose, userId });
  const response = auth.get(options, overrides);
  const result = await passkeys.verifySignin(t.pool, cfg, {
    binding: b,
    purpose,
    userId,
    response,
  });
  return { binding: b, options, response, result };
}

/** @param {string} binding */
const challengeRows = async (binding) =>
  (await t.pool.query('SELECT binding FROM passkey_challenges WHERE binding = $1', [binding])).rows
    .length;

describe('passkeys: register and sign in', () => {
  it('registers a passkey, then signs in with it', async () => {
    const user = await person('happy');
    const { auth, result } = await enroll(user, { name: 'Kitchen tablet' });
    expect(result).toMatchObject({ ok: true });

    const signed = await signIn(auth);
    expect(signed.result).toEqual({
      ok: true,
      userId: user.id,
      passkeyId: /** @type {any} */ (result).passkeyId,
    });

    const list = await passkeys.listPasskeys(t.pool, user.id);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      name: 'Kitchen tablet',
      backedUp: false,
      credentialId: auth.credentialId,
      rpId: 'localhost',
    });
    expect(list[0].lastUsedAt).not.toBeNull();

    const { rows } = await t.pool.query('SELECT passkey_user_handle FROM users WHERE id = $1', [
      user.id,
    ]);
    expect(rows[0].passkey_user_handle).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('keeps only well-formed transports, and stores them', async () => {
    const user = await person('transports');
    const auth = newAuth();
    const binding = `reg-${randomUUID()}`;
    const opts = /** @type {any} */ (
      await passkeys.registrationOptions(t.pool, t.config, { binding, user })
    );
    const base = auth.register(opts.options);
    const response = {
      ...base,
      response: { ...base.response, transports: ['\u0000', 'internal'] },
    };
    const result = await passkeys.verifyRegistration(t.pool, t.config, {
      binding,
      user,
      response,
      name: 'Transports',
    });
    expect(result).toMatchObject({ ok: true });
    const { rows } = await t.pool.query('SELECT transports FROM passkeys WHERE id = $1', [
      /** @type {any} */ (result).passkeyId,
    ]);
    expect(rows[0].transports).toEqual(['internal']);
  });

  it('stores a blank name as Passkey', async () => {
    const user = await person('noname');
    const { result } = await enroll(user, { name: '   ' });
    const [row] = await passkeys.listPasskeys(t.pool, user.id);
    expect(result).toMatchObject({ ok: true });
    expect(row.name).toBe('Passkey');
  });
});

describe('passkeys: refused answers', () => {
  /** @type {[string, Record<string, any>][]} */
  const bad = [
    ['origin', { origin: 'https://evil.example.org' }],
    ['rpId', { rpId: 'example.org' }],
    ['challenge', { challenge: randomBytes(32).toString('base64url') }],
    ['user not verified', { userVerified: false }],
    ['crossOrigin', { crossOrigin: true }],
    ['user handle mismatch', { userHandle: 'someone-else' }],
    ['user handle missing', { userHandle: null }],
    ['tampered signature', { tampered: true }],
  ];

  for (const [name, overrides] of bad) {
    it(`refuses a bad ${name}, and the challenge cannot be used again`, async () => {
      const user = await person('bad');
      const { auth } = await enroll(user);

      const failed = await signIn(auth, { overrides });
      expect(failed.result.ok).toBe(false);
      expect(typeof (/** @type {any} */ (failed.result).reason)).toBe('string');

      // The good answer to the same challenge is refused now: the challenge was used up.
      const retry = await passkeys.verifySignin(t.pool, t.config, {
        binding: failed.binding,
        response: auth.get(failed.options),
      });
      expect(retry).toEqual({ ok: false, reason: 'expired' });
    });
  }

  it('gives a fixed reason and no library text', async () => {
    const user = await person('fixed');
    const { auth } = await enroll(user);
    const { result } = await signIn(auth, { overrides: { origin: 'https://evil.example.org' } });
    expect(result).toEqual({ ok: false, reason: 'not_accepted' });
  });

  it('refuses malformed input without throwing', async () => {
    for (const response of ['not json', '[]', { id: 1 }, null, 42, '{"id":"x"}']) {
      const b = `bad-${randomUUID()}`;
      await passkeys.signinOptions(t.pool, t.config, { binding: b });
      await expect(
        passkeys.verifySignin(t.pool, t.config, { binding: b, response }),
      ).resolves.toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('refuses the user handle of another person', async () => {
    const a = await person('handlea');
    const b = await person('handleb');
    const authA = newAuth();
    await enroll(a, { auth: authA });
    await enroll(b, { auth: newAuth() });
    const { rows } = await t.pool.query('SELECT passkey_user_handle FROM users WHERE id = $1', [
      b.id,
    ]);
    const otherHandle = rows[0].passkey_user_handle;
    expect(otherHandle).toMatch(/^[A-Za-z0-9_-]{43}$/);

    const signed = await signIn(authA, { overrides: { userHandle: otherHandle } });
    expect(signed.result).toEqual({ ok: false, reason: 'not_accepted' });

    const verified = await signIn(authA, {
      purpose: 'verify',
      userId: a.id,
      overrides: { userHandle: otherHandle },
    });
    expect(verified.result).toEqual({ ok: false, reason: 'not_accepted' });
  });

  it('refuses an unknown passkey', async () => {
    const stranger = newAuth();
    const { result } = await signIn(stranger);
    expect(result).toEqual({ ok: false, reason: 'unknown' });
  });
});

describe('passkeys: challenges', () => {
  it('refuses a credential id that is not base64url, without throwing', async () => {
    const user = await person('badid');
    const { auth } = await enroll(user);
    for (const id of ['\u0000', 'a b']) {
      const b = `badid-${randomUUID()}`;
      const options = await passkeys.signinOptions(t.pool, t.config, { binding: b });
      const response = { ...auth.get(options), id };
      await expect(
        passkeys.verifySignin(t.pool, t.config, { binding: b, response }),
      ).resolves.toEqual({ ok: false, reason: 'malformed' });
    }
  });

  it('a challenge is used once, even for a good answer', async () => {
    const user = await person('once');
    const { auth } = await enroll(user);
    const b = `once-${randomUUID()}`;
    const options = await passkeys.signinOptions(t.pool, t.config, { binding: b });

    const first = await passkeys.verifySignin(t.pool, t.config, {
      binding: b,
      response: auth.get(options),
    });
    expect(first.ok).toBe(true);

    const second = await passkeys.verifySignin(t.pool, t.config, {
      binding: b,
      response: auth.get(options),
    });
    expect(second).toEqual({ ok: false, reason: 'expired' });
    expect(await challengeRows(b)).toBe(0);
  });

  it('a new challenge for the same browser replaces the old one', async () => {
    const user = await person('replace');
    const { auth } = await enroll(user);
    const b = `replace-${randomUUID()}`;
    const old = await passkeys.signinOptions(t.pool, t.config, { binding: b });
    const fresh = await passkeys.signinOptions(t.pool, t.config, { binding: b });
    expect(
      await passkeys.verifySignin(t.pool, t.config, {
        binding: b,
        response: auth.get(old),
      }),
    ).toEqual({ ok: false, reason: 'not_accepted' });
    expect(
      await passkeys.verifySignin(t.pool, t.config, {
        binding: b,
        response: auth.get(fresh),
      }),
    ).toEqual({ ok: false, reason: 'expired' });
  });

  it('an expired challenge is refused', async () => {
    const user = await person('expired');
    const { auth } = await enroll(user);
    const b = `expired-${randomUUID()}`;
    const options = await passkeys.signinOptions(t.pool, t.config, { binding: b });
    await t.pool.query(
      "UPDATE passkey_challenges SET expires_at = now() - interval '1 second' WHERE binding = $1",
      [b],
    );
    const result = await passkeys.verifySignin(t.pool, t.config, {
      binding: b,
      response: auth.get(options),
    });
    expect(result).toEqual({ ok: false, reason: 'expired' });
  });

  it('cleanup deletes expired challenges and keeps live ones', async () => {
    const user = await person('cleanup');
    await enroll(user);
    const dead = `dead-${randomUUID()}`;
    const live = `live-${randomUUID()}`;
    await passkeys.signinOptions(t.pool, t.config, { binding: dead });
    await passkeys.signinOptions(t.pool, t.config, { binding: live });
    await t.pool.query(
      "UPDATE passkey_challenges SET expires_at = now() - interval '1 minute' WHERE binding = $1",
      [dead],
    );
    await deleteExpiredCodes(t.pool, new Date());
    expect(await challengeRows(dead)).toBe(0);
    expect(await challengeRows(live)).toBe(1);
  });
});

describe('passkeys: origins and RP IDs', () => {
  it('refuses a sibling subdomain when the RP ID is a parent domain', async () => {
    const parentCfg = {
      ...t.config,
      passkeys: {
        enabled: true,
        rpId: 'example.org',
        origins: ['https://a.example.org'],
        emailReverifyDays: 90,
      },
    };
    const user = await person('sibling');
    const auth = createAuthenticator({ rpId: 'example.org', origin: 'https://a.example.org' });
    const reg = await enroll(user, { auth, cfg: parentCfg });
    expect(reg.result).toMatchObject({ ok: true });

    const fromB = await signIn(auth, {
      cfg: parentCfg,
      overrides: { origin: 'https://b.example.org' },
    });
    expect(fromB.result).toEqual({ ok: false, reason: 'not_accepted' });

    const fromA = await signIn(auth, { cfg: parentCfg });
    expect(fromA.result).toMatchObject({ ok: true, userId: user.id });
  });

  it('does not accept a passkey under another RP ID', async () => {
    const user = await person('rpid');
    const { auth } = await enroll(user);
    const other = { ...t.config, passkeys: { ...t.config.passkeys, rpId: 'other.localhost' } };
    const b = `rp-${randomUUID()}`;
    const options = await passkeys.signinOptions(t.pool, t.config, { binding: b });
    const result = await passkeys.verifySignin(t.pool, other, {
      binding: b,
      response: auth.get(options),
    });
    expect(result).toEqual({ ok: false, reason: 'unknown' });
  });
});

describe('passkeys: counters', () => {
  it('accepts a growing counter and refuses an equal or lower one', async () => {
    const user = await person('counter');
    const auth = newAuth(5);
    const { result } = await enroll(user, { auth });
    expect(result).toMatchObject({ ok: true });

    expect((await signIn(auth, { overrides: { counter: 6 } })).result.ok).toBe(true);
    const equal = await signIn(auth, { overrides: { counter: 6 } });
    expect(equal.result.ok).toBe(false);
    const lower = await signIn(auth, { overrides: { counter: 3 } });
    expect(lower.result.ok).toBe(false);
    expect((await signIn(auth, { overrides: { counter: 7 } })).result.ok).toBe(true);

    const { rows } = await t.pool.query('SELECT counter FROM passkeys WHERE user_id = $1', [
      user.id,
    ]);
    expect(Number(rows[0].counter)).toBe(7);
  });

  it('keeps counter 0 working for synced passkeys', async () => {
    const user = await person('synced');
    const auth = newAuth(0);
    await enroll(user, { auth });
    expect((await signIn(auth, { overrides: { counter: 0 } })).result.ok).toBe(true);
    expect((await signIn(auth, { overrides: { counter: 0 } })).result.ok).toBe(true);
  });
});

describe('passkeys: agents never have passkeys', () => {
  it('refuses agents in code', async () => {
    const owner = await person('owner');
    const bot = await agent(owner.id);
    await expect(passkeys.ensureUserHandle(t.pool, bot.id)).rejects.toThrow(/person accounts/);
    await expect(
      passkeys.registrationOptions(t.pool, t.config, { binding: 'x', user: bot }),
    ).rejects.toThrow(/person accounts/);
  });

  it('refuses agents in the database, on insert and on move', async () => {
    const owner = await person('owner2');
    const bot = await agent(owner.id);
    await expect(
      t.pool.query(
        'INSERT INTO passkeys (user_id, credential_id, public_key, device_type, rp_id, name) VALUES ($1, $2, $3, $4, $5, $6)',
        [bot.id, 'agent-cred', Buffer.from([1]), 'singleDevice', 'localhost', 'x'],
      ),
    ).rejects.toThrow(/person accounts only/);

    const { rows } = await t.pool.query(
      "INSERT INTO passkeys (user_id, credential_id, public_key, device_type, rp_id, name) VALUES ($1, $2, $3, 'singleDevice', 'localhost', 'x') RETURNING id",
      [owner.id, `move-${randomUUID()}`, Buffer.from([1])],
    );
    await expect(
      t.pool.query('UPDATE passkeys SET user_id = $1 WHERE id = $2', [bot.id, rows[0].id]),
    ).rejects.toThrow(/person accounts only/);
  });
});

describe('passkeys: sign-in for a named person (verify)', () => {
  it('offers only that person passkeys and refuses another person passkey', async () => {
    const a = await person('va');
    const b = await person('vb');
    const authA = newAuth();
    const authB = newAuth();
    await enroll(a, { auth: authA });
    await enroll(b, { auth: authB });

    const options = await passkeys.signinOptions(t.pool, t.config, {
      binding: `v-${randomUUID()}`,
      purpose: 'verify',
      userId: b.id,
    });
    expect((options.allowCredentials ?? []).map((c) => c.id)).toEqual([authB.credentialId]);

    const wrong = await signIn(authA, { purpose: 'verify', userId: b.id });
    expect(wrong.result).toEqual({ ok: false, reason: 'wrong_user' });

    const right = await signIn(authA, { purpose: 'verify', userId: a.id });
    expect(right.result).toMatchObject({ ok: true, userId: a.id });
  });
});

describe('passkeys: limit and duplicates', () => {
  it('refuses a registration past 20 passkeys, also when the limit is reached while answering', async () => {
    const user = await person('limit');
    const fill = (/** @type {number} */ from, /** @type {number} */ to) =>
      t.pool.query(
        `INSERT INTO passkeys (user_id, credential_id, public_key, device_type, rp_id, name)
         SELECT $1, 'fake-' || $2 || '-' || g, '\\x00'::bytea, 'singleDevice', 'localhost', 'fake'
           FROM generate_series($3::int, $4::int) g`,
        [user.id, user.id, from, to],
      );
    await fill(1, 19);

    const binding = `limit-${randomUUID()}`;
    const opts = await passkeys.registrationOptions(t.pool, t.config, { binding, user });
    expect(opts.ok).toBe(true);

    await fill(20, 20);
    const auth = newAuth();
    const result = await passkeys.verifyRegistration(t.pool, t.config, {
      binding,
      user,
      response: auth.register(/** @type {any} */ (opts).options),
      name: 'Too many',
    });
    expect(result).toEqual({ ok: false, reason: 'limit' });
    expect(await passkeys.registrationOptions(t.pool, t.config, { binding: 'l2', user })).toEqual({
      ok: false,
      reason: 'limit',
    });
  });

  it('refuses a credential that is already stored', async () => {
    const first = await person('dup1');
    const second = await person('dup2');
    const { auth } = await enroll(first);

    const binding = `dup-${randomUUID()}`;
    const opts = await passkeys.registrationOptions(t.pool, t.config, { binding, user: second });
    expect(opts.ok).toBe(true);
    const other = newAuth();
    const response = other.register(/** @type {any} */ (opts).options, {
      credentialId: auth.credentialId,
    });
    const result = await passkeys.verifyRegistration(t.pool, t.config, {
      binding,
      user: second,
      response,
      name: 'Copy',
    });
    expect(result).toEqual({ ok: false, reason: 'exists' });
    expect(await passkeys.listPasskeys(t.pool, second.id)).toEqual([]);
  });
});

describe('passkeys: managing the list', () => {
  it('renames and removes only the person own passkeys', async () => {
    const owner = await person('mine');
    const other = await person('theirs');
    const { result } = await enroll(owner, { name: 'Old' });
    const id = /** @type {{ passkeyId: string }} */ (result).passkeyId;

    expect(await passkeys.renamePasskey(t.pool, other.id, id, 'Hijack')).toBe(false);
    expect(await passkeys.removePasskey(t.pool, other.id, id)).toBe(false);
    expect(await passkeys.renamePasskey(t.pool, owner.id, 'not-a-uuid', 'x')).toBe(false);
    expect(await passkeys.removePasskey(t.pool, owner.id, 'not-a-uuid')).toBe(false);
    expect((await passkeys.listPasskeys(t.pool, owner.id))[0].name).toBe('Old');

    expect(await passkeys.renamePasskey(t.pool, owner.id, id, '  New\u202e name  ')).toBe(true);
    expect((await passkeys.listPasskeys(t.pool, owner.id))[0].name).toBe('New name');
    expect(await passkeys.removePasskey(t.pool, owner.id, id)).toBe(true);
    expect(await passkeys.listPasskeys(t.pool, owner.id)).toEqual([]);
  });
});

describe('passkeys: the feature is off', () => {
  it('refuses everything', async () => {
    const user = await person('off');
    const { auth } = await enroll(user);
    const off = { ...t.config, passkeys: { ...t.config.passkeys, enabled: false } };

    const sign = await signIn(auth, { cfg: t.config });
    expect(
      await passkeys.verifySignin(t.pool, off, {
        binding: sign.binding,
        response: sign.response,
      }),
    ).toEqual({ ok: false, reason: 'disabled' });
    await expect(passkeys.signinOptions(t.pool, off, { binding: 'o' })).rejects.toThrow(/disabled/);
    await expect(passkeys.registrationOptions(t.pool, off, { binding: 'o', user })).rejects.toThrow(
      /disabled/,
    );
    expect(
      await passkeys.verifyRegistration(t.pool, off, {
        binding: 'o',
        user,
        response: {},
        name: 'x',
      }),
    ).toEqual({ ok: false, reason: 'disabled' });
  });
});

describe('passkeys: pure helpers', () => {
  it('cleans names', () => {
    expect(passkeys.cleanPasskeyName('  a\tb\n c \u2028d\u2066e\u2069  ')).toBe('a b c de');
    expect(passkeys.cleanPasskeyName('\u0000\u0007 ')).toBe('');
    expect(passkeys.cleanPasskeyName(42)).toBe('');
    expect(passkeys.cleanPasskeyName('ä'.repeat(70))).toBe('ä'.repeat(60));
    expect(passkeys.cleanPasskeyName('😀'.repeat(61))).toBe('😀'.repeat(60));
  });

  it('asks for an emailed code when the address was not confirmed recently', () => {
    const cfg = t.config;
    const day = 86_400_000;
    const now = Date.parse('2026-12-01T00:00:00Z');
    expect(passkeys.needsEmailReverify({ last_email_verified_at: null }, cfg, now)).toBe(true);
    expect(
      passkeys.needsEmailReverify({ last_email_verified_at: new Date(now - 10 * day) }, cfg, now),
    ).toBe(false);
    expect(
      passkeys.needsEmailReverify({ last_email_verified_at: new Date(now - 91 * day) }, cfg, now),
    ).toBe(true);
    const off = { ...cfg, passkeys: { ...cfg.passkeys, emailReverifyDays: 0 } };
    expect(passkeys.needsEmailReverify({ last_email_verified_at: null }, off, now)).toBe(false);
  });
});
