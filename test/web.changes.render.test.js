import { describe, expect, it } from 'vitest';
import { changesPage } from '../src/web/changes.js';
import { reason } from '../src/mcp/reasons.js';

/**
 * A Changes page with the given entries. Each entry is shown as the page builds it.
 * @param {Partial<any>} [over]
 * @param {'en' | 'fi' | 'sv'} [locale]
 */
function page(over = {}, locale = 'en') {
  return changesPage(
    { locale, config: { brand: { privacyNoticeUrl: '' }, issuer: 'https://id.example' } },
    {
      basePath: '/base',
      csrf: 'token',
      canRun: true,
      fixedTimeRunning: false,
      remainingMinutes: 0,
      listLocked: false,
      notice: null,
      mcpNotice: null,
      mcpError: null,
      run: null,
      entries: [],
      ids: [],
      ...over,
    },
  );
}

/** @param {Partial<any>} fields */
const entry = (fields) => ({
  id: 'c-1',
  number: 1,
  sentence: 'Create group camp',
  value: 'c-1:abc',
  ok: true,
  reasons: [],
  needs: [],
  neededBy: [],
  tick: true,
  aliases: [],
  destructive: false,
  stagedBy: 'MCP client',
  stagedAt: '2026-12-23T10:00:00Z',
  json: '{}',
  ...fields,
});

describe('the Changes page', () => {
  it('calls the run button "Run (N)", localised, not "Commit actions"', () => {
    const html = page({ entries: [entry({})] });
    expect(html).toContain('>Run (<span id="run-count">0</span>)</button>');
    expect(html).not.toContain('Commit actions');
    expect(page({ entries: [entry({})] }, 'fi')).toContain('>Suorita (');
    expect(page({ entries: [entry({})] }, 'sv')).toContain('>Kör (');
  });

  it('does not repeat "Removes only this change." next to Remove', () => {
    const html = page({ entries: [entry({})] });
    expect(html).toContain('>Remove</button></form>');
    expect(html).not.toContain('Removes only this change.');
  });

  it('labels the direct-window badge with what it says', () => {
    expect(page({})).toContain('Direct running: off');
    expect(page({})).not.toContain('Inactive');
    const on = page({ fixedTimeRunning: true, remainingMinutes: 12 });
    expect(on).toContain('Direct running: on, 12 min left');
    expect(page({ fixedTimeRunning: true, remainingMinutes: 12 }, 'fi')).toContain(
      'Suoraajo: päällä, 12 min jäljellä',
    );
  });

  it('does not say "Needs #N" for an entry that cannot run; its reason names the entry', () => {
    const html = page({
      entries: [
        entry({
          id: 'c-2',
          number: 2,
          ok: false,
          reasons: [reason('check_user_deleted_by', { entry: 5 })],
          needs: [5],
          tick: false,
        }),
      ],
    });
    expect(html).not.toContain('Needs #5');
    expect(html).toContain('The user is deleted by #5');
  });

  it('shows a reason in the page language, from its key and parameters', () => {
    const entries = [
      entry({
        id: 'c-3',
        number: 3,
        ok: false,
        reasons: [reason('check_group_exists', { group: 'kuoro' })],
        needs: [],
        tick: false,
      }),
    ];
    expect(page({ entries }, 'fi')).toContain('Ryhmä kuoro on jo olemassa');
    expect(page({ entries }, 'sv')).toContain('Gruppen kuoro finns redan');
    expect(page({ entries })).toContain('Group kuoro already exists');
  });

  it('still says "Needs #N" for a runnable entry that waits for an earlier one', () => {
    const html = page({ entries: [entry({ needs: [2] })] });
    expect(html).toContain('Needs #2');
  });

  it('disables the run button on submit, so a second press cannot start a run', () => {
    const html = page({ entries: [entry({})] });
    expect(html).toContain("runForm.addEventListener('submit'");
    expect(html).toContain('btn.disabled = true');
  });
});
