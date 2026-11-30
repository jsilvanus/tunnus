import { describe, expect, it } from 'vitest';
import {
  serviceClientRuleDetails,
  validateMetadata,
  validateWithOidcProvider,
} from '../src/clients/validate.js';
import { isServiceOnlyClient, serviceScopesOf, splitScope } from '../src/oidc/serviceScopes.js';
import { createServiceTokenSource, authRequirementOf } from '../src/client/serviceToken.js';

const OK = {
  grant_types: ['client_credentials'],
  scope: 'stt:use',
  allowed_resources: ['https://relay.example.org/api/v1/stt'],
};

describe('service scope helpers', () => {
  it('splits and filters scopes', () => {
    expect(splitScope(' stt:use  stt:read stt:use ')).toEqual(['stt:use', 'stt:read']);
    expect(splitScope(undefined)).toEqual([]);
    expect(serviceScopesOf({ scope: 'openid stt:use mcp' })).toEqual(['stt:use']);
  });
  it('knows a service-only client', () => {
    expect(isServiceOnlyClient({ grant_types: ['client_credentials'] })).toBe(true);
    expect(isServiceOnlyClient({ grant_types: ['client_credentials', 'refresh_token'] })).toBe(
      false,
    );
    expect(isServiceOnlyClient({ grant_types: ['authorization_code'] })).toBe(false);
    expect(isServiceOnlyClient({})).toBe(false);
  });
});

describe('service client rules', () => {
  it('accepts a complete service client', () => {
    expect(serviceClientRuleDetails(OK)).toEqual([]);
  });
  it.each([
    [
      'mixed grants',
      { ...OK, grant_types: ['client_credentials', 'authorization_code'] },
      '/grant_types',
    ],
    [
      'no secret auth',
      { ...OK, token_endpoint_auth_method: 'none' },
      '/token_endpoint_auth_method',
    ],
    ['no scope', { ...OK, scope: undefined }, '/scope'],
    ['a person scope', { ...OK, scope: 'stt:use groups' }, '/scope'],
    ['no resources', { ...OK, allowed_resources: [] }, '/allowed_resources'],
  ])('refuses %s', (_name, meta, path) => {
    expect(serviceClientRuleDetails(meta).map((d) => d.path)).toContain(path);
  });
  it('keeps service scopes away from sign-in clients', () => {
    const d = serviceClientRuleDetails({
      grant_types: ['authorization_code'],
      scope: 'openid stt:use',
    });
    expect(d.map((x) => x.path)).toEqual(['/scope']);
    expect(
      serviceClientRuleDetails({ grant_types: ['authorization_code'], scope: 'openid' }),
    ).toEqual([]);
    expect(serviceClientRuleDetails({ redirect_uris: ['https://a.example.org/cb'] })).toEqual([]);
  });
  it('validates the scope key', () => {
    expect(validateMetadata({ scope: ' stt:use   stt:read ' })).toEqual({
      scope: 'stt:use stt:read',
    });
    expect(() => validateMetadata({ scope: '' })).toThrow();
    expect(() => validateMetadata({ scope: 5 })).toThrow();
  });
  it('lets oidc-provider validate a service client without redirect uris', async () => {
    await expect(
      validateWithOidcProvider({ client_id: 'svc', client_secret: 'x'.repeat(40), ...OK }),
    ).resolves.toBeUndefined();
    await expect(
      validateWithOidcProvider({ client_id: 'svc', ...OK, scope: 'groups' }),
    ).rejects.toThrow();
  });
});

describe('service token source', () => {
  const entry = {
    auth: {
      type: 'oidc',
      resource: 'https://r.example.org/stt',
      scope: 'stt:use',
      grant: 'client_credentials',
    },
  };

  it('reads what the catalog entry asks for', () => {
    expect(authRequirementOf(entry)).toEqual({
      resource: 'https://r.example.org/stt',
      scope: 'stt:use',
    });
    expect(() => authRequirementOf({ auth: { type: 'api_key' } })).toThrow(/OIDC/);
    expect(() =>
      authRequirementOf({ auth: { type: 'oidc', resource: 'x', grant: 'password' } }),
    ).toThrow(/grant/);
    expect(() => authRequirementOf({ auth: { type: 'oidc' } })).toThrow(/resource/);
  });

  it('caches until the margin, shares concurrent requests and does not leak the secret', async () => {
    let calls = 0;
    let clock = 0;
    /** @type {any} */
    let lastInit;
    /** @type {any} */
    const fetch = async (/** @type {string} */ url, /** @type {any} */ init) => {
      calls++;
      lastInit = { url, ...init };
      return new Response(JSON.stringify({ access_token: `t${calls}`, expires_in: 600 }), {
        status: 200,
      });
    };
    const src = createServiceTokenSource({
      tunnusUrl: 'https://id.example.org/identity/',
      clientId: 'a',
      clientSecret: 's3cret',
      fetch,
      now: () => clock,
    });
    const [a, b] = await Promise.all([src.getToken(entry), src.getToken(entry)]);
    expect([a, b]).toEqual(['t1', 't1']);
    expect(lastInit.url).toBe('https://id.example.org/identity/token');
    expect(lastInit.body.get('grant_type')).toBe('client_credentials');
    expect(lastInit.body.get('resource')).toBe('https://r.example.org/stt');
    clock = 500_000;
    expect(await src.getToken(entry)).toBe('t1');
    clock = 545_000; // inside the 60 s margin of the 600 s lifetime
    expect(await src.getToken(entry)).toBe('t2');
  });

  it('turns an error response into an error without secrets', async () => {
    /** @type {any} */
    const fetch = async () =>
      new Response(JSON.stringify({ error: 'invalid_client' }), { status: 401 });
    const src = createServiceTokenSource({
      tunnusUrl: 'https://id.example.org',
      clientId: 'a',
      clientSecret: 's3cret',
      fetch,
    });
    await expect(src.getToken(entry)).rejects.toThrow(/401 invalid_client/);
    await expect(src.getToken(entry)).rejects.not.toThrow(/s3cret/);
  });
});
