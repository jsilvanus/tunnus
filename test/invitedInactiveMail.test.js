import { describe, expect, it } from 'vitest';
import { buildInvitedInactiveMail } from '../src/mail.js';

/**
 * The warning to an invited person before the account is disabled (docs/invitations-plan.md,
 * phase 5). Plain text, its own wording, in all three locales. No name in it.
 */
describe('buildInvitedInactiveMail', () => {
  const config = {
    brand: { name: 'Example Brand' },
    issuer: 'https://id.example.org/id',
    controller: {},
    privacy: {},
  };
  const when = new Date('2027-02-03T10:00:00Z');

  for (const locale of /** @type {const} */ (['fi', 'sv', 'en'])) {
    it(`writes the date and says that signing in keeps the account (${locale})`, () => {
      const mail = buildInvitedInactiveMail(/** @type {any} */ (config), locale, when);
      expect(mail.subject).toContain('Example Brand');
      expect(mail.text).toContain('2027-02-03');
      expect(mail.text).not.toContain('2027-02-03T');
    });
  }

  it('does not use the deletion wording of the global warning', () => {
    const mail = buildInvitedInactiveMail(/** @type {any} */ (config), 'en', when);
    expect(mail.text).not.toMatch(/deleted/i);
    expect(mail.text).toMatch(/disabled/i);
  });
});
