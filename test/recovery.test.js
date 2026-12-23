import { describe, expect, it } from 'vitest';
import { messageKeys, LOCALES, t } from '../src/i18n.js';
import { targetEligible, leaderMayGive, recoveryTokenHash } from '../src/recovery.js';
import { tokenHash } from '../src/invitations.js';
import { logPath } from '../src/web/requestLog.js';
import { RECOVERY_HOURS } from '../src/recovery.js';

/**
 * Pure parts of account recovery (docs/invitations-plan.md, phase 4): the target's eligibility,
 * the maker's groups, the separation of the token hashes, the redacted log path, and the texts.
 */

/** A target row as listRecoverablePeople and targetRow return it. @param {Partial<any>} o */
const row = (o = {}) => ({
  id: 'u1',
  account_type: 'person',
  email: null,
  status: 'active',
  activates_at: null,
  disables_at: null,
  inactive_disabled_at: null,
  joined_by_invite: true,
  pending_approval: false,
  is_admin: false,
  invited_by: 'leader',
  group_ids: ['10'],
  group_names: ['rota'],
  ...o,
});

describe('targetEligible: recovery', () => {
  it('accepts an active invited person without an address', () => {
    expect(targetEligible(row(), { reactivate: false })).toBe(true);
  });

  it.each([
    ['has an address', { email: 'a@example.org' }],
    ['is disabled', { status: 'disabled' }],
    ['is disabled for inactivity', { status: 'disabled', inactive_disabled_at: new Date() }],
    ['is an administrator', { is_admin: true }],
    ['is in the admin group', { group_names: ['admin', 'rota'] }],
    ['waits for approval', { pending_approval: true }],
    ['did not join by invitation', { joined_by_invite: false }],
    ['is an agent', { account_type: 'agent' }],
    ['is not active yet', { activates_at: new Date(Date.now() + 86_400_000) }],
    ['is past its disabling time', { disables_at: new Date(Date.now() - 60_000) }],
  ])('refuses a target who %s', (_label, change) => {
    expect(targetEligible(row(change), { reactivate: false })).toBe(false);
  });
});

describe('targetEligible: reactivation', () => {
  const inactive = { status: 'disabled', inactive_disabled_at: new Date() };

  it('accepts a person disabled for inactivity, with or without an address', () => {
    expect(targetEligible(row(inactive), { reactivate: true })).toBe(true);
    expect(targetEligible(row({ ...inactive, email: 'a@example.org' }), { reactivate: true })).toBe(
      true,
    );
  });

  it('refuses an account an administrator disabled (no marker)', () => {
    expect(targetEligible(row({ status: 'disabled' }), { reactivate: true })).toBe(false);
  });

  it('refuses an active account, and an administrator or pending one', () => {
    expect(targetEligible(row(), { reactivate: true })).toBe(false);
    expect(targetEligible(row({ ...inactive, is_admin: true }), { reactivate: true })).toBe(false);
    expect(targetEligible(row({ ...inactive, pending_approval: true }), { reactivate: true })).toBe(
      false,
    );
  });
});

describe('leaderMayGive', () => {
  it('needs every effective group of the target to be giveable', () => {
    const giveable = new Set([10, 11]);
    expect(leaderMayGive(row({ group_ids: ['10', '11'] }), 'leader', giveable)).toBe(true);
    expect(leaderMayGive(row({ group_ids: ['10', '12'] }), 'leader', giveable)).toBe(false);
  });

  it('lets a target with no groups be handled only by the person who invited them', () => {
    const none = row({ group_ids: [], group_names: [] });
    expect(leaderMayGive(none, 'leader', new Set())).toBe(true);
    expect(leaderMayGive(none, 'someone-else', new Set())).toBe(false);
    expect(leaderMayGive(row({ group_ids: [], invited_by: null }), 'leader', new Set())).toBe(
      false,
    );
  });
});

describe('token hashes', () => {
  const config = { keyEncryptionSecret: 'x'.repeat(64) };

  it('keeps recovery tokens apart from invitation tokens', () => {
    expect(recoveryTokenHash(config, 'abc')).not.toBe(tokenHash(config, 'abc'));
    expect(recoveryTokenHash(config, 'abc')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is 24 hours long', () => {
    expect(RECOVERY_HOURS).toBe(24);
  });
});

describe('logPath', () => {
  it('replaces the token of a recovery link', () => {
    expect(logPath('/recover/abcDEF_-123?x=1')).toBe('/recover/:token');
    expect(logPath('/recover/abcDEF_-123/passkey/options')).toBe('/recover/:token/passkey/options');
  });
});

describe('translations', () => {
  it.each(LOCALES)('%s defines every key that the other locales define', (locale) => {
    const keys = new Set(messageKeys(locale));
    for (const other of LOCALES) {
      const missing = messageKeys(other).filter((k) => !keys.has(k));
      expect(missing, `${locale} is missing keys of ${other}`).toEqual([]);
    }
  });

  it('has text, not the key, for every recovery and second-passkey key in each locale', () => {
    const keys = [
      'people_title',
      'people_help',
      'people_col_state',
      'people_state_active',
      'people_state_inactive',
      'people_recover_button',
      'people_reactivate_button',
      'people_none',
      'people_link_from_invitations',
      'people_notice_reactivated',
      'people_err_forbidden',
      'people_verify',
      'recovery_link_title',
      'recovery_link_for',
      'recovery_link_warning',
      'recovery_link_expires',
      'recovery_link_replaces',
      'recovery_link_back',
      'recover_title',
      'recover_for',
      'recover_help',
      'recover_passkey_title',
      'recover_passkey_help',
      'recover_back',
      'second_passkey_title',
      'second_passkey_body',
      'passkeys_err_last',
    ];
    for (const locale of LOCALES) {
      for (const key of keys) {
        const text = t(locale, key, { name: 'N', count: '1' });
        expect(text, `${locale}.${key}`).not.toBe(key);
        expect(text.length).toBeGreaterThan(0);
      }
    }
  });

  it('uses the plain Finnish word for a passkey', () => {
    expect(t('fi', 'recover_passkey_title')).toContain('avainkoodi');
  });
});
