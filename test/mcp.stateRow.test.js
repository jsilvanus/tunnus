import { describe, expect, it } from 'vitest';
import { MAX_CONCURRENT_RUNS, runCapFor, tryStartRun } from '../src/mcp/stateRow.js';

describe('run slots', () => {
  it('lets two runs start at once and answers the third busy until a slot is freed', () => {
    expect(MAX_CONCURRENT_RUNS).toBe(2);
    const first = tryStartRun('user-a');
    const second = tryStartRun('user-b');
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(tryStartRun('user-c')).toBeNull();
    first?.();
    first?.();
    const third = tryStartRun('user-c');
    expect(third).not.toBeNull();
    expect(tryStartRun('user-d')).toBeNull();
    second?.();
    third?.();
  });

  it('allows one run at a time per user, whatever slots are free', () => {
    const first = tryStartRun('user-solo');
    expect(first).not.toBeNull();
    expect(tryStartRun('user-solo')).toBeNull();
    // Another user still has a slot.
    const other = tryStartRun('user-other');
    expect(other).not.toBeNull();
    first?.();
    const again = tryStartRun('user-solo');
    expect(again).not.toBeNull();
    again?.();
    other?.();
  });

  it('caps the runs below the pool size, and never below one', () => {
    expect(runCapFor(1)).toBe(1);
    expect(runCapFor(2)).toBe(1);
    expect(runCapFor(3)).toBe(2);
    expect(runCapFor(10)).toBe(MAX_CONCURRENT_RUNS);
    const only = tryStartRun('user-cap', runCapFor(2));
    expect(only).not.toBeNull();
    expect(tryStartRun('user-cap-2', runCapFor(2))).toBeNull();
    only?.();
  });
});
