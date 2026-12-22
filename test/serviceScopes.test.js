import { afterEach, describe, expect, it } from 'vitest';
import {
  configureServiceScopes,
  isInServiceFamily,
  isServiceScope,
  mergeFamilies,
  parseServiceScopesConfig,
  serviceScopeList,
} from '../src/oidc/serviceScopes.js';
import { serviceClientRuleDetails } from '../src/clients/validate.js';
import { scopeAllows, scopeInstances } from '../src/client/scopeAllows.js';
import { loadConfig } from '../src/config.js';

afterEach(() => configureServiceScopes());

describe('built-in families', () => {
  it('lists the capability scopes of the planned services', () => {
    const list = serviceScopeList();
    for (const sc of [
      'stt:use',
      'media:flash',
      'fleet:submit',
      'fleet:work',
      'print:submit',
      'print:generate',
      'notify:send',
      'relay:captions:write',
      'events:read',
      'publish:write',
      'print:submit:*',
    ]) {
      expect(list).toContain(sc);
    }
  });
  it('has mail:read as a service scope and no mail:write', () => {
    expect(isServiceScope('mail:read')).toBe(true);
    expect(isServiceScope('mail:write')).toBe(false);
    expect(serviceScopeList()).toContain('mail:read');
    expect(serviceScopeList()).not.toContain('mail:write');
  });
  it('has no print:admin, no instance scopes on plain families, and no people scopes', () => {
    const list = serviceScopeList();
    expect(list).not.toContain('print:admin');
    expect(list).not.toContain('stt:use:*');
    expect(list).not.toContain('openid');
    expect(list).not.toContain('groups');
  });
});

describe('deployment config', () => {
  it('adds printers as instances and expands instance scopes', () => {
    configureServiceScopes(
      parseServiceScopesConfig('{"families":{"print":{"instances":["hall","office"]}}}'),
    );
    expect(isServiceScope('print:submit:hall')).toBe(true);
    expect(isServiceScope('print:read:office')).toBe(true);
    expect(isServiceScope('print:submit:*')).toBe(true);
    expect(isServiceScope('print:submit:garage')).toBe(false);
    expect(isServiceScope('stt:use:hall')).toBe(false);
  });
  it('adds a new family and extends a built-in one', () => {
    configureServiceScopes(
      parseServiceScopesConfig(
        '{"families":{"signage":{"actions":["push"],"instances":["lobby"]},"notify":{"actions":["test"]}}}',
      ),
    );
    expect(isServiceScope('signage:push:lobby')).toBe(true);
    expect(isServiceScope('notify:test')).toBe(true);
    expect(isServiceScope('notify:send')).toBe(true);
  });
  it('refuses reserved families, bad names and bad JSON', () => {
    for (const name of ['openid', 'groups', 'canva', 'sissi', 'sound', 'pa', 'picontrol']) {
      expect(() => mergeFamilies({ families: { [name]: { actions: ['x'] } } })).toThrow(/reserved/);
    }
    expect(() => mergeFamilies({ families: { Bad: { actions: ['x'] } } })).toThrow(/valid name/);
    expect(() => mergeFamilies({ families: { x: { actions: ['Up'] } } })).toThrow(/lowercase/);
    expect(() => mergeFamilies({ families: { x: {} } })).toThrow(/needs "actions"/);
    expect(() => mergeFamilies({ families: { print: { instances: ['*'] } } })).toThrow(/slugs/);
    expect(() => parseServiceScopesConfig('{nope')).toThrow(/not valid JSON/);
  });
  it('loadConfig parses SERVICE_SCOPES', () => {
    const env = {
      ISSUER: 'http://localhost:3000',
      DATABASE_URL: 'postgres://x',
      KEY_ENCRYPTION_SECRET: 'k'.repeat(32),
      COOKIE_SECRETS: 'c'.repeat(32),
      SERVICE_SCOPES: '{"families":{"print":{"instances":["hall"]}}}',
    };
    expect(loadConfig(env).serviceScopes.print.instances).toEqual(['hall']);
  });
});

describe('client validation with instance scopes', () => {
  const base = {
    grant_types: ['client_credentials'],
    token_endpoint_auth_method: 'client_secret_basic',
    allowed_resources: ['https://sipsi.example/api/v1'],
  };
  it('accepts configured printer scopes and refuses unknown ones', () => {
    configureServiceScopes(
      parseServiceScopesConfig('{"families":{"print":{"instances":["hall"]}}}'),
    );
    expect(serviceClientRuleDetails({ ...base, scope: 'print:submit:hall print:read:*' })).toEqual(
      [],
    );
    const bad = serviceClientRuleDetails({ ...base, scope: 'print:submit:garage' });
    expect(bad[0].path).toBe('/scope');
  });
  it('refuses service scopes on a sign-in client', () => {
    const d = serviceClientRuleDetails({
      grant_types: ['authorization_code'],
      scope: 'print:submit:*',
    });
    expect(d[0].message).toMatch(/client_credentials/);
  });
  it('keeps people scopes out of service clients', () => {
    expect(serviceClientRuleDetails({ ...base, scope: 'openid' })[0].path).toBe('/scope');
  });
});

describe('family check for sign-in stripping', () => {
  it('matches any scope of a service family, registered or not', () => {
    expect(isInServiceFamily('print:submit:anything')).toBe(true);
    expect(isInServiceFamily('openid')).toBe(false);
    expect(isInServiceFamily('profile')).toBe(false);
  });
});

describe('scopeAllows', () => {
  it('matches instance, wildcard and bare scopes', () => {
    expect(scopeAllows('print:submit:hall', 'print:submit', 'hall')).toBe(true);
    expect(scopeAllows('print:submit:hall', 'print:submit', 'office')).toBe(false);
    expect(scopeAllows('print:submit:*', 'print:submit', 'office')).toBe(true);
    expect(scopeAllows(['print:submit'], 'print:submit', 'office')).toBe(true);
    expect(scopeAllows('print:submit', 'print:submit', 'office', { bareMeansAll: false })).toBe(
      false,
    );
    expect(scopeAllows('print:read:hall', 'print:submit', 'hall')).toBe(false);
  });
  it('needs every instance when none is named', () => {
    expect(scopeAllows('print:submit:hall', 'print:submit')).toBe(false);
    expect(scopeAllows('print:submit:*', 'print:submit')).toBe(true);
  });
  it('lists the instances a token names', () => {
    expect(
      scopeInstances('print:submit:hall print:submit:office print:read:x', 'print:submit'),
    ).toEqual(['hall', 'office']);
    expect(scopeInstances('print:submit:*', 'print:submit')).toBe('*');
    expect(scopeInstances('relay:captions:write:main', 'relay:captions:write')).toEqual(['main']);
  });
});
