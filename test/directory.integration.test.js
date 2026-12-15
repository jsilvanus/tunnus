import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTunnus } from './helpers/harness.js';

const STAFF = 'parish/riihimaki/staff';
const OFFICE = 'parish/riihimaki/office';
const VOLUNTEERS = 'volunteers';
const RESOURCE = 'https://app.example.org/api';

const CLIENTS = [
  {
    client_id: 'pickers',
    client_secret: 'pickers-secret-0123456789abcdef0123456',
    grant_types: ['client_credentials'],
    scope: 'directory:read',
    allowed_resources: [RESOURCE],
    directory_groups: [STAFF],
  },
  {
    client_id: 'relay',
    client_secret: 'relay-secret-0123456789abcdef0123456789',
    grant_types: ['client_credentials'],
    scope: 'stt:use',
    allowed_resources: [RESOURCE],
  },
];

describe('staff directory lookup', () => {
  /** @type {Awaited<ReturnType<typeof startTunnus>>} */
  let t;
  /** @type {Record<string, string>} */
  const ids = {};

  beforeAll(async () => {
    t = await startTunnus({ schema: 'tunnus_directory_test', clients: CLIENTS });
    const { pool } = t;
    // Groups: office implies staff, so office members are staff too.
    for (const g of [STAFF, OFFICE, VOLUNTEERS]) {
      await pool.query(
        'INSERT INTO groups (name, description) VALUES ($1, $1) ON CONFLICT DO NOTHING',
        [g],
      );
    }
    const gid = async (/** @type {string} */ name) =>
      (await pool.query('SELECT id FROM groups WHERE name = $1', [name])).rows[0].id;
    await pool.query(
      'INSERT INTO group_implications (source_group_id, implied_group_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [await gid(OFFICE), await gid(STAFF)],
    );
    /** @type {[string, string, string][]} */
    const people = [
      ['anna@example.org', 'Anna Staff', STAFF],
      ['olli@example.org', 'Olli Office', OFFICE],
      ['vera@example.org', 'Vera Volunteer', VOLUNTEERS],
    ];
    for (const [email, name, group] of people) {
      const { rows } = await pool.query(
        `INSERT INTO users (email, display_name, status, title) VALUES ($1, $2, 'active', 'Kanttori')
         RETURNING id`,
        [email, name],
      );
      ids[name] = rows[0].id;
      await pool.query('INSERT INTO user_groups (user_id, group_id) VALUES ($1, $2)', [
        rows[0].id,
        await gid(group),
      ]);
    }
  });
  afterAll(async () => {
    await t.close();
  });

  /**
   * @param {string} path
   * @param {{ id: string, secret: string } | null} [cred]
   */
  const get = (path, cred = null) =>
    fetch(`${t.issuer}${path}`, {
      headers: cred
        ? { authorization: `Basic ${Buffer.from(`${cred.id}:${cred.secret}`).toString('base64')}` }
        : {},
    });

  const PICKERS = { id: 'pickers', secret: CLIENTS[0].client_secret };
  const RELAY = { id: 'relay', secret: CLIENTS[1].client_secret };

  it('refuses anonymous callers', async () => {
    const r = await get(`/api/v1/directory/groups/${encodeURIComponent(STAFF)}/members`);
    expect(r.status).toBe(401);
  });

  it('refuses clients without directory:read', async () => {
    const r = await get(`/api/v1/directory/groups/${encodeURIComponent(STAFF)}/members`, RELAY);
    expect(r.status).toBe(403);
  });

  it('returns a profile card for a staff member', async () => {
    const r = await get(`/api/v1/directory/profiles/${ids['Anna Staff']}`, PICKERS);
    expect(r.status).toBe(200);
    const body = /** @type {any} */ (await r.json());
    expect(body).toMatchObject({
      sub: ids['Anna Staff'],
      name: 'Anna Staff',
      title: 'Kanttori',
      picture: null,
    });
  });

  it('hides a volunteer from the profile lookup', async () => {
    const r = await get(`/api/v1/directory/profiles/${ids['Vera Volunteer']}`, PICKERS);
    expect(r.status).toBe(404);
  });

  it('lists members of an allowed group, including through an implying group', async () => {
    const r = await get(`/api/v1/directory/groups/${encodeURIComponent(STAFF)}/members`, PICKERS);
    expect(r.status).toBe(200);
    const body = /** @type {any} */ (await r.json());
    const names = body.members.map((/** @type {any} */ m) => m.name).sort();
    expect(names).toEqual(['Anna Staff', 'Olli Office']);
  });

  it('refuses a group outside the client directory_groups', async () => {
    const r = await get(
      `/api/v1/directory/groups/${encodeURIComponent(VOLUNTEERS)}/members`,
      PICKERS,
    );
    expect(r.status).toBe(403);
  });
});
