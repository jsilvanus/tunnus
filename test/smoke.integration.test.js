import { describe, it, expect } from 'vitest';
import pg from 'pg';
import { createPool } from '../src/db.js';

describe('database', () => {
  it('connects', async () => {
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const r = await client.query('select 1 as ok');
    await client.end();
    expect(r.rows[0].ok).toBe(1);
  });

  it('pools from createPool run with JIT off, with and without a schema', async () => {
    const url = /** @type {string} */ (process.env.DATABASE_URL);
    for (const schema of [undefined, 'public']) {
      const pool = createPool(url, schema);
      try {
        const { rows } = await pool.query('SHOW jit');
        expect(rows[0].jit).toBe('off');
      } finally {
        await pool.end();
      }
    }
  });
});
