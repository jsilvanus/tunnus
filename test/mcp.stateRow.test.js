import { describe, expect, it } from 'vitest';
import { MAX_CONCURRENT_RUNS, tryStartRun } from '../src/mcp/stateRow.js';

describe('run slots', () => {
  it('lets two runs start at once and answers the third busy until a slot is freed', () => {
    expect(MAX_CONCURRENT_RUNS).toBe(2);
    const first = tryStartRun();
    const second = tryStartRun();
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(tryStartRun()).toBeNull();
    first?.();
    first?.();
    const third = tryStartRun();
    expect(third).not.toBeNull();
    expect(tryStartRun()).toBeNull();
    second?.();
    third?.();
  });
});
