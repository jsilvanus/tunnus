import { describe, expect, it } from 'vitest';
import { LOCALES, t } from '../src/i18n.js';
import { pendingJoinsBlock, STYLE } from '../src/web/invitePages.js';
import { peoplePage } from '../src/web/recoverPages.js';

/**
 * Phone layout of the leader's tables (ui-fixes.md, item 1): each row becomes a block below 600 px,
 * labels come from data-label, and the purpose is the one value that may break inside a word.
 */

/** A page context with only the fields the layout reads. @param {Partial<any>} o @returns {any} */
const ctx = (o = {}) => ({
  locale: 'en',
  config: {
    brand: { name: 'Example', color: '#0a5', copyright: '', links: [] },
    issuer: 'http://localhost/id',
    ...o,
  },
});

const LONG = 'x'.repeat(60);

describe('the table styles of the invitation pages', () => {
  it('shows rows as blocks below 600 px and keeps the table above it', () => {
    expect(STYLE()).toContain('@media (max-width:600px)');
    expect(STYLE()).toContain('content:attr(data-label)');
    expect(STYLE()).toContain('.inv-table td.inv-wide{overflow-wrap:anywhere}');
  });

  it('breaks words only in the purpose', () => {
    expect(STYLE()).toContain(
      '.inv-table th,.inv-table td{overflow-wrap:normal;word-break:normal}',
    );
    expect(STYLE()).not.toMatch(/\.inv-table td\{[^}]*anywhere/);
  });
});

describe('pendingJoinsBlock', () => {
  const items = [
    { id: 'j1', name: 'Pat Example', purpose: LONG, createdAt: new Date('2026-01-05') },
  ];

  it('labels every value cell and marks the purpose and the actions', () => {
    const html = pendingJoinsBlock(ctx(), { basePath: '', csrf: 'c', items, showPurpose: true });
    expect(html).toContain('class="inv-table"');
    expect(html).toContain(`data-label="${t('en', 'name')}"`);
    expect(html).toContain(`class="inv-wide" data-label="${t('en', 'invitations_col_purpose')}"`);
    expect(html).toContain('class="inv-actions"');
  });

  it('leaves the purpose column out when the page does not show it, without a stray label', () => {
    const html = pendingJoinsBlock(ctx(), { basePath: '', csrf: 'c', items, showPurpose: false });
    expect(html).not.toContain(`data-label="${t('en', 'invitations_col_purpose')}"`);
  });

  it('keeps a 60-character purpose inside the page (it is the value that may break)', () => {
    const html = pendingJoinsBlock(ctx(), { basePath: '', csrf: 'c', items, showPurpose: true });
    expect(html).toContain(LONG);
  });
});

describe('peoplePage', () => {
  it('labels each cell and marks the button cell', () => {
    const html = peoplePage(ctx(), {
      basePath: '',
      csrf: 'c',
      people: [
        {
          id: 'u1',
          name: 'Pat Example',
          groups: ['rota'],
          createdAt: new Date('2026-01-05'),
          state: 'active',
          action: 'recover',
        },
      ],
    });
    expect(html).toContain('class="inv-table"');
    for (const key of [
      'name',
      'invitations_col_groups',
      'invitations_col_joined',
      'people_col_state',
    ]) {
      expect(html).toContain(`data-label="${t('en', key)}"`);
    }
    expect(html).toContain('class="inv-actions"');
  });
});

describe('translations for the account and the delete page', () => {
  it('uses the Swedish word for passkey in the delete text', () => {
    const text = t('sv', 'delete_verify_pending');
    expect(text).toContain('lösennyckel');
    expect(text).not.toMatch(/(?<!lösen)nyckel/);
  });

  it.each(LOCALES)('has the account link and address link in %s', (locale) => {
    for (const key of ['account_mcp_link', 'account_address_add_link']) {
      expect(t(locale, key), `${locale}.${key}`).not.toBe(key);
    }
  });

  it('translates the MCP link into Finnish and Swedish, not English', () => {
    expect(t('fi', 'account_mcp_link')).toBe('Hallitse MCP-peitenimiä ja väliaikaisia viitteitä');
    expect(t('sv', 'account_mcp_link')).toBe('Hantera MCP-pseudonymer och tillfälliga referenser');
  });

  it('gives the address row the short link text', () => {
    expect(t('fi', 'account_address_add_link')).toBe('Lisää osoite');
    expect(t('en', 'account_address_add_link')).toBe('Add an address');
    expect(t('sv', 'account_address_add_link')).toBe('Lägg till en adress');
  });
});
