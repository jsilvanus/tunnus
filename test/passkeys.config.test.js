import { describe, expect, it } from 'vitest';
import { loadConfig, loadPasskeysConfig } from '../src/config.js';

const ON = { PASSKEYS_ENABLED: 'true' };

/** @param {string} issuer @param {Record<string, string>} env */
const load = (issuer, env) => loadPasskeysConfig({ ...ON, ...env }, issuer);

describe('loadPasskeysConfig: defaults and disabled feature', () => {
  it('is off unless PASSKEYS_ENABLED is exactly true', () => {
    expect(loadPasskeysConfig({}, 'https://id.example.org').enabled).toBe(false);
    expect(loadPasskeysConfig({ PASSKEYS_ENABLED: 'yes' }, 'https://id.example.org').enabled).toBe(
      false,
    );
  });

  it('uses the issuer host and origin by default, with 90 days', () => {
    expect(load('https://id.example.org', {})).toEqual({
      enabled: true,
      rpId: 'id.example.org',
      origins: ['https://id.example.org'],
      emailReverifyDays: 90,
    });
  });

  it('does not check RP ID or origins when the feature is off', () => {
    const cfg = loadPasskeysConfig(
      { PASSKEY_RP_ID: 'https://bad', PASSKEY_ORIGINS: 'http://x.org/path' },
      'http://127.0.0.1:3000',
    );
    expect(cfg.enabled).toBe(false);
  });

  it('trims and lowercases PASSKEY_RP_ID', () => {
    const cfg = load('https://id.example.org', { PASSKEY_RP_ID: '  Example.ORG ' });
    expect(cfg.rpId).toBe('example.org');
  });

  it('reads PASSKEY_EMAIL_REVERIFY_DAYS and names the variable when it is bad', () => {
    expect(
      load('https://id.example.org', { PASSKEY_EMAIL_REVERIFY_DAYS: '0' }).emailReverifyDays,
    ).toBe(0);
    expect(() => load('https://id.example.org', { PASSKEY_EMAIL_REVERIFY_DAYS: '-1' })).toThrow(
      /PASSKEY_EMAIL_REVERIFY_DAYS/,
    );
  });
});

describe('loadPasskeysConfig: RP ID', () => {
  const issuer = 'https://id.example.org';

  it('accepts the issuer host and a parent domain of it', () => {
    expect(load(issuer, { PASSKEY_RP_ID: 'id.example.org' }).rpId).toBe('id.example.org');
    expect(load(issuer, { PASSKEY_RP_ID: 'example.org' }).rpId).toBe('example.org');
  });

  it('accepts localhost on a localhost issuer', () => {
    expect(load('http://localhost:3000', {}).rpId).toBe('localhost');
  });

  it('refuses a domain that only looks like a parent', () => {
    expect(() => load('https://evilexample.org', { PASSKEY_RP_ID: 'example.org' })).toThrow(
      /parent domain/,
    );
    expect(() => load(issuer, { PASSKEY_RP_ID: 'other.org' })).toThrow(/parent domain/);
    expect(() => load(issuer, { PASSKEY_RP_ID: 'sub.id.example.org' })).toThrow(/parent domain/);
  });

  it('refuses IP addresses', () => {
    expect(() => load('https://192.168.1.10', {})).toThrow(/not an IP address/);
    expect(() => load(issuer, { PASSKEY_RP_ID: '10.0.0.1' })).toThrow(/not an IP address/);
    expect(() => load(issuer, { PASSKEY_RP_ID: '[::1]' })).toThrow(/PASSKEY_RP_ID/);
  });

  it('refuses a scheme, port, path, and leading or trailing dots', () => {
    for (const bad of [
      'https://example.org',
      'example.org:443',
      'example.org/x',
      '.example.org',
      'example.org.',
    ]) {
      expect(() => load(issuer, { PASSKEY_RP_ID: bad })).toThrow(/PASSKEY_RP_ID/);
    }
  });

  it('refuses a single label other than localhost', () => {
    expect(() => load('https://intranet', {})).toThrow(/must contain a dot/);
  });
});

describe('loadPasskeysConfig: origins', () => {
  const issuer = 'https://id.example.org';

  it('accepts exact https origins at the RP ID or below it, and the issuer origin', () => {
    const cfg = load(issuer, {
      PASSKEY_RP_ID: 'example.org',
      PASSKEY_ORIGINS: 'https://id.example.org, https://example.org',
    });
    expect(cfg.origins).toEqual(['https://id.example.org', 'https://example.org']);
  });

  it('refuses an origin that is not exact', () => {
    for (const bad of [
      'https://id.example.org/',
      'https://id.example.org/path',
      'https://ID.example.org',
      'https://id.example.org:443',
    ]) {
      expect(() => load(issuer, { PASSKEY_ORIGINS: `${issuer}, ${bad}` })).toThrow(/exact origins/);
    }
  });

  it('refuses http except for localhost', () => {
    expect(() => load(issuer, { PASSKEY_ORIGINS: `${issuer}, http://id.example.org` })).toThrow(
      /https/,
    );
    const local = load('http://localhost:3000', {});
    expect(local.origins).toEqual(['http://localhost:3000']);
  });

  it('refuses an origin outside the RP ID, including a sibling subdomain', () => {
    expect(() =>
      load(issuer, {
        PASSKEY_RP_ID: 'id.example.org',
        PASSKEY_ORIGINS: `${issuer}, https://evil.example.org`,
      }),
    ).toThrow(/at PASSKEY_RP_ID or below/);
    expect(() =>
      load('https://a.example.org', {
        PASSKEY_RP_ID: 'a.example.org',
        PASSKEY_ORIGINS: 'https://a.example.org, https://evilexample.org',
      }),
    ).toThrow(/at PASSKEY_RP_ID or below/);
  });

  it('requires the issuer origin in the list', () => {
    expect(() =>
      load('https://id.example.org', {
        PASSKEY_RP_ID: 'example.org',
        PASSKEY_ORIGINS: 'https://example.org',
      }),
    ).toThrow(/include the ISSUER origin/);
  });
});

describe('loadConfig passkeys section', () => {
  it('returns the passkey settings with the rest of the configuration', () => {
    const config = loadConfig({
      ISSUER: 'https://id.example.org',
      DATABASE_URL: 'postgres://x',
      KEY_ENCRYPTION_SECRET: 'test-key-encryption-secret-0123456789',
      COOKIE_SECRETS: 'cookie-secret-0123',
      MAIL_PROVIDER: 'smtp',
      SMTP_URL: 'smtp://localhost',
      PASSKEYS_ENABLED: 'true',
      PASSKEY_RP_ID: 'example.org',
      PASSKEY_ORIGINS: 'https://id.example.org',
    });
    expect(config.passkeys).toEqual({
      enabled: true,
      rpId: 'example.org',
      origins: ['https://id.example.org'],
      emailReverifyDays: 90,
    });
  });

  it('fails start-up with a clear message when the RP ID is wrong', () => {
    expect(() =>
      loadConfig({
        ISSUER: 'https://id.example.org',
        DATABASE_URL: 'postgres://x',
        KEY_ENCRYPTION_SECRET: 'test-key-encryption-secret-0123456789',
        COOKIE_SECRETS: 'cookie-secret-0123',
        MAIL_PROVIDER: 'smtp',
        SMTP_URL: 'smtp://localhost',
        PASSKEYS_ENABLED: 'true',
        PASSKEY_RP_ID: 'other.org',
      }),
    ).toThrow(/PASSKEY_RP_ID/);
  });
});
