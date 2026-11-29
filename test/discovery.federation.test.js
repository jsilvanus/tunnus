import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import http from 'node:http';
import { once } from 'node:events';
import {
  createDiscoveryFederation,
  parseDiscoveryUpstreams,
  readIncomingHops,
} from '../src/services/discoveryFederation.js';
import { createDiscoveryRouter } from '../src/web/discovery.js';

const silentLogger = { warn: () => {} };

/** @param {any[]} services */
function remoteCatalog(services) {
  return { updated_at: '2026-11-28T10:00:00Z', services };
}

/**
 * @param {string} id
 * @param {Record<string, any>} [overrides]
 */
function service(id, overrides = {}) {
  return {
    id,
    name: `Service ${id}`,
    type: 'piprogram',
    venue: 'kappeli',
    url: `https://${id}.example.org/api`,
    endpoint_url: `https://${id}.example.org/api`,
    auth: { type: 'none' },
    capabilities: ['slides'],
    metadata: {},
    owner_client_id: 'secret-owner',
    ...overrides,
  };
}

/**
 * A fetch double that answers from a map of base URL to catalog body (or an Error).
 * @param {Record<string, any>} answers
 */
function fakeFetch(answers) {
  return vi.fn(async (url) => {
    const base = url.replace(/\/api\/v1\/discovery$/, '');
    const answer = answers[base];
    if (answer instanceof Error) throw answer;
    if (answer === undefined) return new Response('nope', { status: 404 });
    return new Response(JSON.stringify(answer), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
}

describe('parseDiscoveryUpstreams', () => {
  it('normalises, de-duplicates and accepts https or local http', () => {
    expect(
      parseDiscoveryUpstreams([
        'https://a.example.org/',
        'https://a.example.org',
        'http://localhost:3000',
      ]),
    ).toEqual(['https://a.example.org', 'http://localhost:3000']);
  });

  it('rejects non-URLs, remote plain http, and URLs with query strings', () => {
    expect(() => parseDiscoveryUpstreams(['not a url'])).toThrow(/not a URL/);
    expect(() => parseDiscoveryUpstreams(['http://b.example.org'])).toThrow(/https/);
    expect(() => parseDiscoveryUpstreams(['https://b.example.org/?x=1'])).toThrow(/bare base URL/);
  });

  it('returns an empty list for no entries', () => {
    expect(parseDiscoveryUpstreams([])).toEqual([]);
  });
});

describe('readIncomingHops', () => {
  it('reads a numeric header and treats missing or invalid values as 0', () => {
    expect(readIncomingHops({ 'x-tunnus-discovery-hops': '2' })).toBe(2);
    expect(readIncomingHops({})).toBe(0);
    expect(readIncomingHops({ 'x-tunnus-discovery-hops': 'abc' })).toBe(0);
    expect(readIncomingHops({ 'x-tunnus-discovery-hops': '-4' })).toBe(0);
  });
});

describe('createDiscoveryFederation.merge', () => {
  const local = {
    updated_at: '2026-11-29T08:00:00Z',
    services: [
      { id: 'local-one', name: 'Local', type: 'piprogram', venue: 'kappeli', capabilities: [] },
    ],
  };

  it('adds upstream services tagged with their source and strips private fields', async () => {
    const fetchImpl = fakeFetch({
      'https://up.example.org': remoteCatalog([service('remote-one')]),
    });
    const fed = createDiscoveryFederation({
      upstreams: ['https://up.example.org'],
      fetchImpl,
      logger: silentLogger,
    });

    const merged = await fed.merge(local, { incomingHops: 0 });

    expect(merged.services.map((s) => s.id)).toEqual(['local-one', 'remote-one']);
    const remote = merged.services[1];
    expect(remote.source).toBe('https://up.example.org');
    expect(remote.owner_client_id).toBeUndefined();
    const init = /** @type {any} */ (fetchImpl.mock.calls[0])[1];
    expect(init.headers['x-tunnus-discovery-hops']).toBe('1');
  });

  it('lets local services win over upstream services with the same id', async () => {
    const fetchImpl = fakeFetch({
      'https://up.example.org': remoteCatalog([service('local-one', { name: 'Remote copy' })]),
    });
    const fed = createDiscoveryFederation({
      upstreams: ['https://up.example.org'],
      fetchImpl,
      logger: silentLogger,
    });

    const merged = await fed.merge(local, { incomingHops: 0 });

    expect(merged.services).toHaveLength(1);
    expect(merged.services[0].name).toBe('Local');
  });

  it('applies the request filters to upstream services', async () => {
    const fetchImpl = fakeFetch({
      'https://up.example.org': remoteCatalog([
        service('keep', { venue: 'kappeli', type: 'signage', capabilities: ['screen_push'] }),
        service('wrong-venue', {
          venue: 'keskuskirkko',
          type: 'signage',
          capabilities: ['screen_push'],
        }),
        service('wrong-type', {
          venue: 'kappeli',
          type: 'piprogram',
          capabilities: ['screen_push'],
        }),
        service('wrong-cap', { venue: 'kappeli', type: 'signage', capabilities: ['slides'] }),
      ]),
    });
    const fed = createDiscoveryFederation({
      upstreams: ['https://up.example.org'],
      fetchImpl,
      logger: silentLogger,
    });

    const merged = await fed.merge(local, {
      incomingHops: 0,
      type: 'signage',
      venue: 'kappeli',
      capability: 'screen_push',
    });

    expect(merged.services.map((s) => s.id)).toEqual(['local-one', 'keep']);
  });

  it('does not federate once the hop limit is reached', async () => {
    const fetchImpl = fakeFetch({
      'https://up.example.org': remoteCatalog([service('remote-one')]),
    });
    const fed = createDiscoveryFederation({
      upstreams: ['https://up.example.org'],
      fetchImpl,
      maxHops: 3,
      logger: silentLogger,
    });

    const merged = await fed.merge(local, { incomingHops: 3 });

    expect(merged).toBe(local);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('never federates with its own origin', async () => {
    const fetchImpl = fakeFetch({ 'https://self.example.org': remoteCatalog([service('loop')]) });
    const fed = createDiscoveryFederation({
      upstreams: ['https://self.example.org'],
      selfOrigin: 'https://self.example.org',
      fetchImpl,
      logger: silentLogger,
    });

    const merged = await fed.merge(local, { incomingHops: 0 });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(merged.services.map((s) => s.id)).toEqual(['local-one']);
  });

  it('caches upstream results within the TTL', async () => {
    let clock = 1_000;
    const fetchImpl = fakeFetch({
      'https://up.example.org': remoteCatalog([service('remote-one')]),
    });
    const fed = createDiscoveryFederation({
      upstreams: ['https://up.example.org'],
      fetchImpl,
      cacheTtlMs: 60_000,
      now: () => clock,
      logger: silentLogger,
    });

    await fed.merge(local, { incomingHops: 0 });
    clock += 30_000;
    await fed.merge(local, { incomingHops: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    clock += 60_000;
    await fed.merge(local, { incomingHops: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('falls back to the last good result when an upstream fails, and skips it when there is none', async () => {
    let clock = 0;
    /** @type {Record<string, any>} */
    const answers = { 'https://up.example.org': remoteCatalog([service('remote-one')]) };
    const fetchImpl = fakeFetch(answers);
    const fed = createDiscoveryFederation({
      upstreams: ['https://up.example.org', 'https://down.example.org'],
      fetchImpl,
      cacheTtlMs: 1,
      now: () => clock,
      logger: silentLogger,
    });

    const first = await fed.merge(local, { incomingHops: 0 });
    expect(first.services.map((s) => s.id)).toEqual(['local-one', 'remote-one']);

    answers['https://up.example.org'] = new Error('connection refused');
    clock += 10;
    const second = await fed.merge(local, { incomingHops: 0 });
    expect(second.services.map((s) => s.id)).toEqual(['local-one', 'remote-one']);
  });

  it('ignores a malformed upstream catalog', async () => {
    const fetchImpl = fakeFetch({ 'https://up.example.org': { nope: true } });
    const fed = createDiscoveryFederation({
      upstreams: ['https://up.example.org'],
      fetchImpl,
      logger: silentLogger,
    });

    const merged = await fed.merge(local, { incomingHops: 0 });

    expect(merged.services.map((s) => s.id)).toEqual(['local-one']);
  });
});

describe('discovery router with federation', () => {
  const sampleRows = [
    {
      id: 'local-one',
      name: 'Local',
      type: 'piprogram',
      venue: 'kappeli',
      endpoint_url: 'https://local.example.org/api',
      auth: { type: 'none' },
      capabilities: [],
      metadata: {},
      disabled: false,
      created_at: new Date('2026-11-20T10:00:00Z'),
      updated_at: new Date('2026-11-20T10:00:00Z'),
      max_updated_at: new Date('2026-11-20T10:00:00Z'),
    },
  ];
  const pool = {
    async query() {
      return { rows: [...sampleRows] };
    },
  };

  /**
   * @param {import('express').Express} app
   * @param {string} path
   * @param {Record<string, string>} [headers]
   * @returns {Promise<any>}
   */
  async function request(app, path, headers = {}) {
    const server = http.createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers });
      return {
        status: res.status,
        headers: res.headers,
        body: await res.json().catch(() => undefined),
      };
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }

  it('includes federated services in the public catalog and changes the ETag with them', async () => {
    const fetchImpl = fakeFetch({
      'https://up.example.org': remoteCatalog([service('remote-one')]),
    });
    const federation = createDiscoveryFederation({
      upstreams: ['https://up.example.org'],
      fetchImpl,
      logger: silentLogger,
    });
    const app = express();
    app.use(createDiscoveryRouter({ pool: /** @type {any} */ (pool), federation }));

    const res = await request(app, '/api/v1/discovery');

    expect(res.status).toBe(200);
    expect(res.body.services.map((/** @type {any} */ s) => s.id)).toEqual([
      'local-one',
      'remote-one',
    ]);
    expect(res.headers.get('etag')).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
  });

  it('keeps the plain catalog when no federation is configured', async () => {
    const app = express();
    app.use(createDiscoveryRouter({ pool: /** @type {any} */ (pool) }));

    const res = await request(app, '/api/v1/discovery');

    expect(res.body.services.map((/** @type {any} */ s) => s.id)).toEqual(['local-one']);
  });
});
