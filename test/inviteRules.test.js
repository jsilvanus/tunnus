import { describe, expect, it } from 'vitest';
import { hasPrivilegedPart } from '../src/agentRules.js';
import { cleanName, cleanPurpose, isGiveable, NAME_MAX_CHARS } from '../src/inviteRules.js';
import { logPath } from '../src/web/requestLog.js';
import { loadConfig, loadInvitesConfig } from '../src/config.js';

/**
 * Invitation rules that need no database (docs/invitations-plan.md): the closure decision, the
 * shared privileged-name test, the purpose cleaning, token-safe request logging and the settings.
 */

describe('hasPrivilegedPart', () => {
  it('finds admin, admins, superuser and owner between the separators, any case', () => {
    expect(hasPrivilegedPart('admin')).toBe(true);
    expect(hasPrivilegedPart('office/admin')).toBe(true);
    expect(hasPrivilegedPart('Site-Admins')).toBe(true);
    expect(hasPrivilegedPart('a.superuser.b')).toBe(true);
    expect(hasPrivilegedPart('owner_tools')).toBe(true);
  });
  it('does not match inside a word', () => {
    expect(hasPrivilegedPart('administrator')).toBe(false);
    expect(hasPrivilegedPart('rota')).toBe(false);
  });
});

describe('isGiveable', () => {
  const inviteGroups = ['leaders'];
  it('accepts a closure with no privileged part and no invite group', () => {
    expect(isGiveable(['rota'], inviteGroups)).toBe(true);
    expect(isGiveable(['rota-plus', 'rota'], inviteGroups)).toBe(true);
  });
  it('refuses a closure with a privileged name part, anywhere in it', () => {
    expect(isGiveable(['office/admin'], inviteGroups)).toBe(false);
    expect(isGiveable(['rota', 'owner'], inviteGroups)).toBe(false);
  });
  it('refuses a closure that reaches an invite group', () => {
    expect(isGiveable(['leaders'], inviteGroups)).toBe(false);
    expect(isGiveable(['helpers', 'leaders'], inviteGroups)).toBe(false);
  });
});

describe('cleanPurpose', () => {
  it('removes control and bidi characters and trims', () => {
    expect(cleanPurpose('  a\u202Eb\u0007 c\u2066 ')).toBe('ab c');
    expect(cleanPurpose('line\nbreak')).toBe('linebreak');
  });
  it('returns an empty string for anything that is not text', () => {
    expect(cleanPurpose(undefined)).toBe('');
    expect(cleanPurpose(42)).toBe('');
  });
});

describe('logPath', () => {
  it('replaces the token of invitation and recovery links, and of the older links', () => {
    expect(logPath('/invite/abc_DEF-123?x=1')).toBe('/invite/:token');
    expect(logPath('/recover/secret')).toBe('/recover/:token');
    expect(logPath('/link/secret')).toBe('/link/:token');
    expect(logPath('/account/invitations/7c9e6679-7425-40de-944b-e07fc1f90ae7')).toBe(
      '/account/invitations/7c9e6679-7425-40de-944b-e07fc1f90ae7',
    );
  });
});

describe('loadInvitesConfig', () => {
  const ON = {
    INVITES_ENABLED: 'true',
    INVITE_GROUPS: 'leaders, staff-leads',
  };

  it('uses the documented defaults when off', () => {
    expect(loadInvitesConfig({}, false)).toEqual({
      enabled: false,
      groups: [],
      minAge: 15,
      defaultDays: 7,
      maxDays: 30,
      maxUses: 100,
      accountInactiveDays: 365,
      accountDeleteDays: 30,
      pendingDays: 14,
    });
  });

  it('reads the groups and the limits when on', () => {
    const config = loadInvitesConfig(
      { ...ON, INVITE_MIN_AGE: '0', INVITE_MAX_USES: '5', INVITE_ACCOUNT_INACTIVE_DAYS: '0' },
      true,
    );
    expect(config.enabled).toBe(true);
    expect(config.groups).toEqual(['leaders', 'staff-leads']);
    expect(config.minAge).toBe(0);
    expect(config.maxUses).toBe(5);
    expect(config.accountInactiveDays).toBe(0);
  });

  it('needs passkeys and INVITE_GROUPS when on, and names the setting', () => {
    expect(() => loadInvitesConfig(ON, false)).toThrow(/PASSKEYS_ENABLED/);
    expect(() => loadInvitesConfig({ INVITES_ENABLED: 'true' }, true)).toThrow(/INVITE_GROUPS/);
  });

  it('checks the ranges when on, and names the setting', () => {
    expect(() => loadInvitesConfig({ ...ON, INVITE_MIN_AGE: '121' }, true)).toThrow(
      /INVITE_MIN_AGE/,
    );
    expect(() => loadInvitesConfig({ ...ON, INVITE_MAX_DAYS: '0' }, true)).toThrow(
      /INVITE_MAX_DAYS/,
    );
    expect(() =>
      loadInvitesConfig({ ...ON, INVITE_DEFAULT_DAYS: '31', INVITE_MAX_DAYS: '30' }, true),
    ).toThrow(/INVITE_DEFAULT_DAYS/);
    expect(() => loadInvitesConfig({ ...ON, INVITE_MAX_USES: '0' }, true)).toThrow(
      /INVITE_MAX_USES/,
    );
    expect(() => loadInvitesConfig({ ...ON, INVITE_ACCOUNT_DELETE_DAYS: '0' }, true)).toThrow(
      /INVITE_ACCOUNT_DELETE_DAYS/,
    );
    expect(() => loadInvitesConfig({ ...ON, INVITE_PENDING_DAYS: '0' }, true)).toThrow(
      /INVITE_PENDING_DAYS/,
    );
  });

  it('lets bad ranges through while off, but still refuses a malformed number', () => {
    expect(() =>
      loadInvitesConfig(
        { INVITE_MIN_AGE: '999', INVITE_DEFAULT_DAYS: '90', INVITE_MAX_DAYS: '1' },
        false,
      ),
    ).not.toThrow();
    expect(() => loadInvitesConfig({ INVITE_MAX_USES: 'many' }, false)).toThrow(
      /INVITE_MAX_USES must be a whole number/,
    );
  });

  it('is part of loadConfig, next to the passkey settings', () => {
    const config = loadConfig({
      ISSUER: 'http://localhost:3000',
      DATABASE_URL: 'postgres://localhost/tunnus',
      KEY_ENCRYPTION_SECRET: 'k'.repeat(40),
      COOKIE_SECRETS: 'cookie-secret-0123',
      PASSKEYS_ENABLED: 'true',
      PASSKEY_RP_ID: 'localhost',
      ...ON,
    });
    expect(config.invites.enabled).toBe(true);
    expect(config.invites.groups).toEqual(['leaders', 'staff-leads']);
  });
});

describe('cleanName', () => {
  it('trims, collapses spaces and turns control and bidi characters into spaces', () => {
    expect(cleanName('  Anna\u0000\n  Virtanen ')).toBe('Anna Virtanen');
    expect(cleanName('\u202eEvil\u2066name')).toBe('Evil name');
  });
  it('gives an empty string for what is not text, or only spaces', () => {
    expect(cleanName(undefined)).toBe('');
    expect(cleanName(42)).toBe('');
    expect(cleanName(' \t ')).toBe('');
  });
  it('has a limit of 100 characters for the caller to check', () => {
    expect(NAME_MAX_CHARS).toBe(100);
  });
});
