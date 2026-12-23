import { describe, expect, it } from 'vitest';
import { unavailableAdminApi } from '../src/web/changes.js';
import { recallRun, rememberRun } from '../src/web/runResults.js';

describe('the result of a web run', () => {
  it('is given back to its own account, under a token that is not the result itself', () => {
    const run = { status: 'ran', executed: [{ prepared: 'Create group x' }] };
    const token = rememberRun('user-a', run);
    expect(token).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(recallRun('user-a', token)).toEqual(run);
    expect(recallRun('user-b', token)).toBeNull();
    expect(recallRun('user-a', 'nope')).toBeNull();
    expect(recallRun('user-a', ['a', 'b'])).toBeNull();
  });
});

describe('the admin API when it is not wired', () => {
  it('fails loudly instead of answering with a fake result', async () => {
    await expect(unavailableAdminApi()({}, {})).rejects.toThrow('Admin API not available');
  });
});
