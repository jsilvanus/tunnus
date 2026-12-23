import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LOCALES, messageKeys, t } from '../src/i18n.js';
import { reason, REASON_KEYS, reasonText } from '../src/mcp/reasons.js';

const here = dirname(fileURLToPath(import.meta.url));
const src = (/** @type {string} */ file) => readFileSync(join(here, '..', 'src', file), 'utf8');

/** The placeholders of a message, sorted. @param {string} text */
const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('reason keys have a message in every locale', () => {
  it('every key of REASON_KEYS is translated in fi, sv and en', () => {
    for (const locale of LOCALES) {
      const have = new Set(messageKeys(locale));
      const missing = REASON_KEYS.filter((key) => !have.has(key));
      expect(missing, `missing in ${locale}`).toEqual([]);
    }
  });

  it('every check key used in the checks or the run is listed in REASON_KEYS', () => {
    const used = new Set(
      [
        ...src('mcp/checks.js').matchAll(/'(check_\w+)'/g),
        ...src('mcp/commitRun.js').matchAll(/'(check_\w+)'/g),
      ].map((m) => m[1]),
    );
    expect([...used].filter((key) => !REASON_KEYS.includes(key))).toEqual([]);
    expect(REASON_KEYS.filter((key) => !used.has(key))).toEqual([]);
  });

  it('each translation uses the same placeholders as English', () => {
    for (const key of REASON_KEYS) {
      const english = placeholders(t('en', key));
      for (const locale of ['fi', 'sv']) {
        expect(placeholders(t(/** @type {any} */ (locale), key)), `${locale} ${key}`).toEqual(
          english,
        );
      }
    }
  });
});

describe('reason text', () => {
  it('keeps the English wording MCP and CLI replies have always had', () => {
    expect(reasonText(reason('check_group_deleted_by', { group: 'choir', entry: 1 }))).toBe(
      'Group choir is deleted by #1',
    );
    expect(reasonText(reason('check_missing_param', { name: 'groupId' }))).toBe('Missing groupId');
    expect(reasonText(reason('check_needs_unselected', { entry: 2 }))).toBe(
      'needs entry #2, which is not selected',
    );
    expect(reasonText(reason('check_body_schema', { paths: '/name' }))).toBe(
      'The body does not match the API schema (/name)',
    );
  });

  it('translates with the page translator when one is given', () => {
    const fi = (/** @type {string} */ key, /** @type {Record<string, string>} */ vars) =>
      t('fi', key, vars);
    expect(reasonText(reason('check_user_deleted_by', { entry: 5 }), fi)).toBe(
      'Käyttäjä on poistettu kohdassa #5',
    );
  });

  it('shows an old plain string as it is', () => {
    expect(reasonText('Group choir does not exist')).toBe('Group choir does not exist');
  });
});
