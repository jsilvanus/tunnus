import { describe, expect, it } from 'vitest';
import { accountPage, mcpIdentityPage } from '../src/web/pages.js';

const mockConfig = {
  issuer: 'https://auth.example.org',
  basePath: '',
  brand: {
    name: 'Tunnus Test',
    tagline: 'Identity Service',
    color: '#7e003e',
  },
  defaultLocale: 'en',
  keyEncryptionSecret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
};

const ctx = {
  config: /** @type {any} */ (mockConfig),
  locale: /** @type {const} */ ('en'),
};

describe('MCP Identity Directory & Bulk Ref UI', () => {
  const sampleUsers = [
    { id: 'u1', email: 'alice@example.com', display_name: 'Alice Wonder' },
    { id: 'u2', email: 'bob@example.com', display_name: 'Bob Builder' },
  ];

  const sampleClients = [
    { auth_kind: 'oauth', auth_client_key: 'chatgpt-prod', label: 'OAuth: ChatGPT' },
    { auth_kind: 'admin_token', auth_client_key: 'tok-123', label: 'Admin token: CLI' },
  ];

  const sampleSubjects = [
    {
      subject_id: 'sub-1',
      tunnus_user_id: 'u1',
      email: 'alice@example.com',
      display_name: 'Alice Wonder',
      pseudonyms: [
        { id: 'p1', pseudonym: 'A-101', is_preferred: true },
        { id: 'p2', pseudonym: 'Agent-Blue', is_preferred: false },
      ],
      refs: [
        {
          id: 'ref-1',
          handle: 'AAAABBBBCCCC1111',
          auth_kind: 'oauth',
          auth_client_key: 'chatgpt-prod',
          expires_at: new Date(Date.now() + 18 * 3600 * 1000).toISOString(),
          revoked_at: null,
        },
      ],
    },
    {
      subject_id: 'sub-2',
      tunnus_user_id: null,
      label: 'External Contractor',
      pseudonyms: [],
      refs: [],
    },
  ];

  it('renders compact directory table, copy buttons, checkboxes, and quick bulk ref creator in mcpIdentityPage', () => {
    const html = mcpIdentityPage(ctx, {
      basePath: '',
      csrf: 'csrf-token-123',
      users: sampleUsers,
      clients: sampleClients,
      subjects: sampleSubjects,
    });

    // 1. Quick Bulk Reference Creator
    expect(html).toContain('Quick Bulk Reference Creator');
    expect(html).toContain('id="quick-bulk-input"');
    expect(html).toContain('id="quick-bulk-btn"');
    expect(html).toContain('id="quick-bulk-chips"');
    expect(html).toContain('datalist id="quick-bulk-users-dl"');
    expect(html).toContain('alice@example.com');
    expect(html).toContain('bob@example.com');

    // 2. Compact Directory Table
    expect(html).toContain('class="compact-table"');
    expect(html).toContain('id="dir-filter"');
    expect(html).toContain('id="check-all"');
    expect(html).toContain('id="bulk-action-bar"');
    expect(html).toContain('id="btn-copy-selected-refs"');
    expect(html).toContain('id="btn-copy-selected-pseudos"');

    // 3. Subjects & Pseudonyms
    expect(html).toContain('Alice Wonder');
    expect(html).toContain('pseudo:A-101');
    expect(html).toContain('pseudo:Agent-Blue');
    expect(html).toContain('data-copy="pseudo:A-101"');

    // 4. References & Inline Copy Buttons
    expect(html).toContain('ref:AAAABBBBCCCC1111');
    expect(html).toContain('data-copy="ref:AAAABBBBCCCC1111"');
    expect(html).toContain('📋 Copy');
    expect(html).toContain('aria-label="Copy reference ref:AAAABBBBCCCC1111"');
    // The data attributes hold JSON lists (a label may contain a comma).
    expect(html).toContain('data-refs="[&#34;ref:AAAABBBBCCCC1111&#34;]"');

    // 5. Client Script & A11y Live Region
    expect(html).toContain('id="a11y-status"');
    expect(html).toContain('role="status"');
    expect(html).toContain('copyToClipboard');
  });

  it('renders MCP Pseudonyms & References card with quick creator and copyable refs on accountPage when mcpIdentities is present', () => {
    const html = accountPage(
      ctx,
      /** @type {any} */ ({
        basePath: '',
        email: 'admin@example.org',
        displayName: 'Admin User',
        groups: ['admin'],
        totpEnabled: true,
        freshEmail: true,
        csrf: 'csrf-1',
        mcpIdentities: {
          subjects: sampleSubjects,
          users: sampleUsers,
          clients: sampleClients,
        },
      }),
    );

    expect(html).toContain('MCP Pseudonyms & References');
    expect(html).toContain('Quick Bulk Reference Creator');
    expect(html).toContain('id="quick-bulk-input"');
    expect(html).toContain('ref:AAAABBBBCCCC1111');
    expect(html).toContain('data-copy="ref:AAAABBBBCCCC1111"');
    expect(html).toContain('📋 Copy');
    expect(html).toContain('Open full MCP directory & settings →');
  });

  describe('labels are roles (the pseudonyms page)', () => {
    const owner = { id: 'owner-1', email: 'owner@example.org', display_name: 'Owner Person' };
    const people = [
      owner,
      { id: 'u1', email: 'alice@example.com', display_name: 'Alice Wonder' },
      { id: 'u2', email: 'bob@example.com', display_name: 'Bob Builder' },
    ];
    const subjects = [
      {
        subject_id: 'own-sub',
        tunnus_user_id: 'owner-1',
        email: 'owner@example.org',
        display_name: 'Owner Person',
        pseudonyms: [],
        refs: [],
      },
      {
        subject_id: 'sub-1',
        tunnus_user_id: 'u1',
        email: 'alice@example.com',
        display_name: 'Alice Wonder',
        pseudonyms: [
          { id: 'p1', pseudonym: 'Operator 1', spoken_forms: ['operator one', 'op 1'] },
          { id: 'p2', pseudonym: 'Operator, 3', spoken_forms: [] },
        ],
        refs: [],
      },
      {
        subject_id: 'sub-2',
        tunnus_user_id: null,
        label: 'External Contractor',
        pseudonyms: [],
        refs: [],
      },
    ];
    /** @param {Partial<Parameters<typeof mcpIdentityPage>[1]>} [extra] */
    const render = (extra = {}) =>
      mcpIdentityPage(ctx, {
        basePath: '',
        csrf: 'csrf-x',
        ownerId: 'owner-1',
        users: people,
        clients: sampleClients,
        subjects,
        ...extra,
      });

    it('shows the reminder at the top of the directory and no preferred alias', () => {
      const html = render();
      expect(html).toContain(
        'Labels are roles, not people. Do not use real names in labels, spoken forms or notes: the assistant sees labels and spoken forms.',
      );
      expect(html).toContain(
        'References are made for each session and expire within 24 hours. A reference you make here belongs to the first session that uses it.',
      );
      expect(html).not.toContain('Preferred');
      expect(html).not.toContain('★');
      expect(html).not.toContain('preferred');
    });

    it('shows the owner as self, with no label, reference or move action, and leaves the owner out of the selects', () => {
      const html = render();
      expect(html).toContain('You (self)');
      expect(html).toContain('The assistant always sees you as self.');
      // Only Alice's label has a move form; the owner's row has none.
      expect(html.split('Move label').length - 1).toBe(2);
      // The owner's own row may show its own address; the selects and the datalist do not.
      const datalist = html.slice(html.indexOf('<datalist'), html.indexOf('</datalist>'));
      expect(datalist).not.toContain('owner@example.org');
      expect(datalist).toContain('alice@example.com');
      expect(html).not.toMatch(/<option value="owner-1"/);
    });

    it('shows the spoken forms of a label and the edit disclosure with the move form', () => {
      const html = render();
      expect(html).toContain('Also said as: operator one, op 1');
      expect(html).toContain('Save spoken forms');
      expect(html).toContain('Move to another person');
      expect(html).toContain(
        'Only the label and its spoken forms move. Notes, references and history stay with the old person. Waiting changes that use the label must be staged again.',
      );
      // The person the label is with is not offered as its move target.
      const moveSelect = html.slice(html.indexOf('Move to another person'));
      expect(moveSelect.slice(0, moveSelect.indexOf('</select>'))).not.toContain('value="u1"');
      expect(moveSelect.slice(0, moveSelect.indexOf('</select>'))).toContain('value="u2"');
    });

    it('keeps a label with a comma whole in the copy lists', () => {
      const html = render();
      expect(html).toContain('pseudo:Operator, 3&#34;');
      expect(html).toContain(
        'data-pseudos="[&#34;pseudo:Operator 1&#34;,&#34;pseudo:Operator, 3&#34;]"',
      );
    });

    it('escapes a label and its spoken forms', () => {
      const html = render({
        subjects: [
          {
            subject_id: 'sub-x',
            tunnus_user_id: 'u2',
            display_name: 'Bob Builder',
            pseudonyms: [
              {
                id: 'px',
                pseudonym: '<img src=x onerror=alert(1)>',
                spoken_forms: ['"><script>alert(2)</script>'],
              },
            ],
            refs: [],
          },
        ],
      });
      expect(html).not.toContain('<img src=x');
      expect(html).not.toContain('<script>alert');
      expect(html).toContain('&#60;img src=x onerror=alert(1)&#62;');
      expect(html).toContain('&#60;script&#62;alert(2)&#60;/script&#62;');
    });

    it('answers the external identity label with a hint, not a real name', () => {
      const html = render();
      expect(html).toContain('A role or description, not a real name.');
    });
  });
});
