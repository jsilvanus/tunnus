import { describe, expect, it } from 'vitest';
import { mayDeleteOwnAccount } from '../src/inviteRules.js';

/**
 * Who may delete their own account (docs/invitations-plan.md, phase 5). Pure: no database.
 */
describe('mayDeleteOwnAccount', () => {
  const invited = {
    joined_by_invite: true,
    account_type: 'person',
    is_admin: false,
    groups: ['rota'],
  };

  it('allows a person who joined by invitation', () => {
    expect(mayDeleteOwnAccount(invited)).toBe(true);
    expect(mayDeleteOwnAccount({ ...invited, groups: [] })).toBe(true);
  });

  it('refuses a person who did not join by invitation', () => {
    expect(mayDeleteOwnAccount({ ...invited, joined_by_invite: false })).toBe(false);
  });

  it('refuses an administrator and a member of the group admin', () => {
    expect(mayDeleteOwnAccount({ ...invited, is_admin: true })).toBe(false);
    expect(mayDeleteOwnAccount({ ...invited, groups: ['rota', 'admin'] })).toBe(false);
  });

  it('refuses an agent, whatever else it is', () => {
    expect(mayDeleteOwnAccount({ ...invited, account_type: 'agent' })).toBe(false);
  });

  it('a missing flag is not a yes', () => {
    expect(mayDeleteOwnAccount({})).toBe(false);
  });
});
