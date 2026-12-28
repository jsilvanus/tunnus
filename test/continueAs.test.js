import { describe, expect, it } from 'vitest';
import { continueAsQualifies } from '../src/continueAs.js';
import { refuseNewInteraction } from '../src/oidc/provider.js';
import { LOCALES, t } from '../src/i18n.js';

/**
 * The request rule of "continue as an agent" (docs/agent-accounts-plan.md, phase 5). Pure: the
 * database checks are in the integration test.
 */

const NOW = 1_800_000_000;
const ON = { enabled: true, resourceUrls: [] };
const app = { clientId: 'app', allow_agents: true };
const base = { scope: 'openid email offline_access', response_type: 'code', client_id: 'app' };

describe('continueAsQualifies', () => {
  it('qualifies a plain offline_access request from an accepting client', () => {
    expect(continueAsQualifies({ agents: ON, client: app, params: base, now: NOW })).toBe(true);
  });

  it('is off with the feature off, with no client, and with no params', () => {
    expect(continueAsQualifies({ agents: { enabled: false }, client: app, params: base })).toBe(
      false,
    );
    expect(continueAsQualifies({ agents: ON, client: undefined, params: base })).toBe(false);
    expect(continueAsQualifies({ agents: ON, client: app, params: undefined })).toBe(false);
  });

  it('needs no offline_access or mcp: an ordinary sign-in can end with an agent too', () => {
    expect(
      continueAsQualifies({ agents: ON, client: app, params: { ...base, scope: 'openid email' } }),
    ).toBe(true);
    expect(
      continueAsQualifies({ agents: ON, client: app, params: { ...base, scope: 'openid mcp' } }),
    ).toBe(true);
  });

  it('refuses prompt=login, but allows prompt=consent', () => {
    expect(
      continueAsQualifies({ agents: ON, client: app, params: { ...base, prompt: 'login' } }),
    ).toBe(false);
    expect(
      continueAsQualifies({
        agents: ON,
        client: app,
        params: { ...base, prompt: 'login consent' },
      }),
    ).toBe(false);
    expect(
      continueAsQualifies({ agents: ON, client: app, params: { ...base, prompt: 'consent' } }),
    ).toBe(true);
  });

  it('needs the code response type', () => {
    expect(
      continueAsQualifies({
        agents: ON,
        client: app,
        params: { ...base, response_type: 'id_token' },
      }),
    ).toBe(false);
  });

  it('refuses the parameters that would make oidc-provider ask the owner again', () => {
    for (const extra of [
      { id_token_hint: 'x.y.z' },
      { claims: '{"id_token":{}}' },
      { authorization_details: '[]' },
    ]) {
      expect(continueAsQualifies({ agents: ON, client: app, params: { ...base, ...extra } })).toBe(
        false,
      );
    }
  });

  it('refuses a max_age the owner login is past, and accepts one it is within', () => {
    const params = { ...base, max_age: '3600' };
    expect(
      continueAsQualifies({ agents: ON, client: app, params, loginTs: NOW - 60, now: NOW }),
    ).toBe(true);
    expect(
      continueAsQualifies({ agents: ON, client: app, params, loginTs: NOW - 7200, now: NOW }),
    ).toBe(false);
    expect(continueAsQualifies({ agents: ON, client: app, params, now: NOW })).toBe(false);
  });

  it('refuses a client that does not accept agents', () => {
    expect(
      continueAsQualifies({
        agents: ON,
        client: { clientId: 'app', allow_agents: false },
        params: base,
        now: NOW,
      }),
    ).toBe(false);
  });

  it('follows the resource list for a client identified by a metadata document', () => {
    const cimd = { clientId: 'https://app.example.org/client.json' };
    const withResource = {
      ...base,
      client_id: cimd.clientId,
      resource: 'https://gw.example.org/mcp',
    };
    expect(
      continueAsQualifies({
        agents: { enabled: true, resourceUrls: ['https://gw.example.org/mcp'] },
        client: cimd,
        params: withResource,
        now: NOW,
      }),
    ).toBe(true);
    expect(
      continueAsQualifies({
        agents: { enabled: true, resourceUrls: [] },
        client: cimd,
        params: withResource,
        now: NOW,
      }),
    ).toBe(false);
    expect(
      continueAsQualifies({
        agents: { enabled: true, resourceUrls: ['https://gw.example.org/mcp'] },
        client: cimd,
        params: base,
        now: NOW,
      }),
    ).toBe(false);
  });
});

describe('refuseNewInteraction', () => {
  it('ends an agent continuation with access_denied instead of a new prompt', () => {
    let caught;
    try {
      refuseNewInteraction({ oidc: { result: { agent: { accountId: 'a', consented: true } } } });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect(/** @type {any} */ (caught).error).toBe('access_denied');
  });

  it('does nothing for any other request', () => {
    expect(() => refuseNewInteraction({ oidc: {} })).not.toThrow();
    expect(() =>
      refuseNewInteraction({ oidc: { result: { login: { accountId: 'a' } } } }),
    ).not.toThrow();
  });
});

describe('continue-as translations', () => {
  const KEYS = [
    'continue_as_agents_title',
    'continue_as_agents_help',
    'continue_as_consent_title',
    'continue_as_consent_body',
  ];
  it.each(LOCALES)('has every key in %s', (locale) => {
    for (const key of KEYS) {
      expect(t(locale, key), `${locale}.${key}`).not.toBe(key);
    }
    expect(t(locale, 'continue_as_consent_body', { agent: 'X' })).toContain('X');
  });
});
