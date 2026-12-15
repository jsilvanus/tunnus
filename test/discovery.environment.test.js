// @ts-nocheck -- test doubles for fetch; types are not the point here
import { describe, it, expect, vi } from 'vitest';
import { validateServiceInput, ENVIRONMENT_PATTERN } from '../src/services/validate.js';
import { createDiscoveryClient, fetchDiscoveryCatalog } from '../src/client/discovery.js';

const base = {
  id: 'sissi-signage',
  name: 'Sissi',
  type: 'signage',
  venue: 'parish-wide',
  endpoint_url: 'https://example.org/sissi',
};

describe('environment field validation', () => {
  it('accepts any configured label in the pattern, including none and null', () => {
    expect(validateServiceInput({ ...base, environment: 'staging' }).environment).toBe('staging');
    expect(validateServiceInput({ ...base, environment: 'pilot-2' }).environment).toBe('pilot-2');
    expect(validateServiceInput({ ...base }).environment).toBeUndefined();
    expect(validateServiceInput({ ...base, environment: null }).environment).toBeNull();
  });

  it('rejects labels outside the pattern', () => {
    expect(() => validateServiceInput({ ...base, environment: 'Staging' })).toThrow();
    expect(() => validateServiceInput({ ...base, environment: 'x'.repeat(33) })).toThrow();
    expect(() => validateServiceInput({ ...base, environment: 42 })).toThrow();
    expect(ENVIRONMENT_PATTERN.test('')).toBe(false);
  });

  it('does not tie environment to the service id', () => {
    expect(validateServiceInput({ ...base, id: 'sissi-signage', environment: 'staging' }).id).toBe(
      'sissi-signage',
    );
  });
});

describe('discovery client environment', () => {
  it('sends the configured environment on registration', async () => {
    let body;
    const mockFetch = vi.fn(async (url, init) => {
      body = JSON.parse(init.body);
      return { ok: true, status: 201, json: async () => ({}) };
    });
    const client = createDiscoveryClient({
      clientId: 'c',
      clientSecret: 's',
      service: base,
      environment: 'staging',
      fetch: mockFetch,
    });
    await client.register();
    expect(body.environment).toBe('staging');
  });

  it('falls back to DISCOVERY_ENVIRONMENT and sends null when unset', async () => {
    let body;
    const mockFetch = vi.fn(async (url, init) => {
      body = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({}) };
    });
    const prev = process.env.DISCOVERY_ENVIRONMENT;
    process.env.DISCOVERY_ENVIRONMENT = 'staging';
    try {
      await createDiscoveryClient({
        clientId: 'c',
        clientSecret: 's',
        service: base,
        fetch: mockFetch,
      }).register();
      expect(body.environment).toBe('staging');
      delete process.env.DISCOVERY_ENVIRONMENT;
      await createDiscoveryClient({
        clientId: 'c',
        clientSecret: 's',
        service: base,
        fetch: mockFetch,
      }).register();
      expect(body.environment).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.DISCOVERY_ENVIRONMENT;
      else process.env.DISCOVERY_ENVIRONMENT = prev;
    }
  });

  it('fetchDiscoveryCatalog passes the environment filter', async () => {
    let url;
    const mockFetch = vi.fn(async (u) => {
      url = u;
      return { ok: true, status: 200, json: async () => ({ services: [] }) };
    });
    await fetchDiscoveryCatalog({
      tunnusUrl: 'https://t.example',
      environment: 'staging',
      fetch: mockFetch,
    });
    expect(new URL(url).searchParams.get('environment')).toBe('staging');
  });
});
