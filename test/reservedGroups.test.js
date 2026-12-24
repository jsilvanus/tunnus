import { describe, expect, it } from 'vitest';
import { isReservedGroupName, reservedGroupNameError } from '../src/reservedGroups.js';

describe('isReservedGroupName', () => {
  it('refuses parish/platform and parish/parish themselves', () => {
    expect(isReservedGroupName('parish/platform')).toBe(true);
    expect(isReservedGroupName('parish/parish')).toBe(true);
  });

  it('refuses everything under those slugs, in any letter case', () => {
    expect(isReservedGroupName('parish/platform/sissi-read')).toBe(true);
    expect(isReservedGroupName('PARISH/Platform')).toBe(true);
    expect(isReservedGroupName('Parish/PLATFORM/x')).toBe(true);
    expect(isReservedGroupName('parish/Parish/sissi-write')).toBe(true);
    expect(isReservedGroupName('  parish/platform  ')).toBe(true);
  });

  it('allows platform/ names and slugs that only begin with the word', () => {
    expect(isReservedGroupName('platform/valopankki-admin')).toBe(false);
    expect(isReservedGroupName('parish/platformx')).toBe(false);
    expect(isReservedGroupName('parish/platform-two/sissi-read')).toBe(false);
    expect(isReservedGroupName('parish/parishioners')).toBe(false);
  });

  it('allows ordinary parish groups and other names', () => {
    expect(isReservedGroupName('parish/riihimaki')).toBe(false);
    expect(isReservedGroupName('parish/riihimaki/sissi-read')).toBe(false);
    expect(isReservedGroupName('admin')).toBe(false);
    expect(isReservedGroupName('parish')).toBe(false);
    expect(isReservedGroupName(undefined)).toBe(false);
  });
});

describe('reservedGroupNameError', () => {
  it('returns a message for a reserved name and null otherwise', () => {
    expect(reservedGroupNameError('parish/platform/x')).toMatch(/reserved/);
    expect(reservedGroupNameError('parish/riihimaki')).toBeNull();
  });
});
