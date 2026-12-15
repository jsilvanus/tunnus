import { describe, expect, it } from 'vitest';
import express from 'express';
import http from 'node:http';
import { once } from 'node:events';
import { createDiscoveryCors } from '../src/web/discoveryCors.js';

const CANVA = 'https://app-aagrmsxkmvw.canva-apps.com';

/**
 * @param {import('express').Express} app
 * @param {{ method?: string, path: string, headers?: Record<string, string> }} opts
 */
async function request(app, { method = 'GET', path, headers = {} }) {
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers });
    await res.text();
    return { status: res.status, headers: res.headers };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

/** @param {string[]} allowedOrigins */
function buildApp(allowedOrigins) {
  const app = express();
  app.use(createDiscoveryCors({ allowedOrigins }));
  app.get('/api/v1/discovery', (_req, res) => res.json({ services: [] }));
  app.get('/discovery/:type', (_req, res) => res.json({ services: [] }));
  app.get('/other', (_req, res) => res.json({ ok: true }));
  return app;
}

describe('Discovery CORS allow-list', () => {
  it('adds Allow-Origin on GET for an allowed origin', async () => {
    const res = await request(buildApp([CANVA]), {
      path: '/api/v1/discovery?capability=export_target',
      headers: { Origin: CANVA },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(CANVA);
    expect(res.headers.get('vary')).toContain('Origin');
  });

  it('answers the preflight with method and header allowances', async () => {
    const res = await request(buildApp([CANVA]), {
      method: 'OPTIONS',
      path: '/api/v1/discovery',
      headers: {
        Origin: CANVA,
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'authorization',
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(CANVA);
    expect(res.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS');
    expect(res.headers.get('access-control-allow-headers')).toBe('Authorization, Accept');
    expect(res.headers.get('access-control-max-age')).toBe('600');
  });

  it('covers the typed discovery route too', async () => {
    const res = await request(buildApp([CANVA]), {
      path: '/discovery/export_target',
      headers: { Origin: CANVA },
    });
    expect(res.headers.get('access-control-allow-origin')).toBe(CANVA);
  });

  it('sends no CORS headers for an origin that is not on the list', async () => {
    const res = await request(buildApp([CANVA]), {
      path: '/api/v1/discovery',
      headers: { Origin: 'https://evil.example' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('does not match a wildcard-looking or lookalike origin', async () => {
    const app = buildApp([CANVA]);
    for (const origin of ['https://x.canva-apps.com', `${CANVA}.evil.example`]) {
      const res = await request(app, { path: '/api/v1/discovery', headers: { Origin: origin } });
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  it('leaves other paths alone', async () => {
    const res = await request(buildApp([CANVA]), {
      path: '/other',
      headers: { Origin: CANVA },
    });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('does nothing when the allow-list is empty', async () => {
    const res = await request(buildApp([]), {
      path: '/api/v1/discovery',
      headers: { Origin: CANVA },
    });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});
