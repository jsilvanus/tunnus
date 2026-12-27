import { describe, it, expect, afterEach } from 'vitest';
import {
  buildPalette,
  currentPalette,
  mix,
  normalizeHex,
  onColor,
  profileAvatarColors,
  setBrandTheme,
  themeRootCss,
  DEFAULT_THEME_COLORS,
} from '../src/web/theme.js';
import { loadConfig } from '../src/config.js';
import { layout } from '../src/web/pages.js';

const MINIMAL = {
  ISSUER: 'https://id.example.org',
  DATABASE_URL: 'postgres://localhost/tunnus',
  KEY_ENCRYPTION_SECRET: 'test-key-encryption-secret-0123456789',
  COOKIE_SECRETS: 'cookie-secret-0123',
  ALLOW_CONSOLE_MAIL: 'true',
};

afterEach(() => setBrandTheme({}));

describe('normalizeHex', () => {
  it('accepts #rgb and #rrggbb and lower-cases them', () => {
    expect(normalizeHex('#ABC')).toBe('#aabbcc');
    expect(normalizeHex(' #7E003E ')).toBe('#7e003e');
  });

  it('rejects anything else', () => {
    expect(normalizeHex('red')).toBeNull();
    expect(normalizeHex('#12345')).toBeNull();
    expect(normalizeHex('#zzzzzz')).toBeNull();
    expect(normalizeHex(undefined)).toBeNull();
  });
});

describe('mix and onColor', () => {
  it('mixes towards another colour by weight', () => {
    expect(mix('#000000', '#ffffff', 0.5)).toBe('#808080');
    expect(mix('#1f4e79', '#1f4e79', 0.7)).toBe('#1f4e79');
  });

  it('picks dark text on light colours and white on dark ones', () => {
    expect(onColor('#ffffff')).toBe('#1e293b');
    expect(onColor('#1f4e79')).toBe('#ffffff');
  });
});

describe('buildPalette', () => {
  it('uses the defaults when nothing is configured', () => {
    /** @type {Record<string, string>} */
    const p = buildPalette();
    for (const role of /** @type {const} */ ([
      'primary',
      'secondary',
      'success',
      'warning',
      'danger',
      'info',
    ])) {
      expect(p[role]).toBe(DEFAULT_THEME_COLORS[role]);
      expect(p[`${role}-bg`]).toMatch(/^#[0-9a-f]{6}$/);
      expect(p[`${role}-on`]).toMatch(/^#[0-9a-f]{6}$|^#[0-9a-f]{3}$/);
    }
  });

  it('replaces only the colours that are valid', () => {
    /** @type {Record<string, string>} */
    const p = buildPalette({ primary: '#7e003e', success: 'not-a-colour' });
    expect(p.primary).toBe('#7e003e');
    expect(p.success).toBe(DEFAULT_THEME_COLORS.success);
  });
});

describe('theme variables', () => {
  it('emits the theme as :root custom properties', () => {
    setBrandTheme({ color: '#7e003e', themeColors: { success: '#0a7d3b' } });
    const css = themeRootCss();
    expect(css.startsWith(':root{')).toBe(true);
    expect(css).toContain('--tn-primary:#7e003e');
    expect(css).toContain('--tn-success:#0a7d3b');
    expect(css).toContain('--tn-warning:');
    expect(css).toContain('--tn-muted:#64748b');
    expect(currentPalette().primary).toBe('#7e003e');
  });

  it('puts the variables into every page that is rendered through layout', () => {
    setBrandTheme({ color: '#7e003e' });
    /** @type {any} */
    const ctx = {
      config: {
        issuer: 'https://id.example.org',
        brand: {
          name: 'T',
          color: '#7e003e',
          themeColors: {},
          privacyNoticeUrl: '',
          termsUrl: '',
          supportUrl: '',
          copyright: '',
          tagline: '',
          faviconUrl: '',
          logoUrl: '',
        },
      },
      locale: 'en',
    };
    const html = layout(ctx, 'Sign in', '<p>x</p>');
    expect(html).toContain('--tn-primary:#7e003e');
    expect(html).toContain('background:var(--tn-primary)');
  });

  it('derives the avatar palette from the theme', () => {
    setBrandTheme({ color: '#7e003e' });
    const colours = profileAvatarColors();
    expect(colours[0]).toBe('#7e003e');
    expect(colours.every((c) => /^#[0-9a-f]{6}$/.test(c))).toBe(true);
  });
});

describe('theme configuration in loadConfig', () => {
  it('reads the secondary, success, warning, danger and info colours and applies them', () => {
    const config = loadConfig(
      {
        ...MINIMAL,
        BRAND_COLOR: '#7e003e',
        BRAND_SECONDARY_COLOR: '#334155',
        BRAND_SUCCESS_COLOR: '#0a7d3b',
        BRAND_WARNING_COLOR: '#c2410c',
        BRAND_DANGER_COLOR: '#9f1239',
        BRAND_INFO_COLOR: '#0e7490',
      },
      {},
    );
    expect(config.brand.color).toBe('#7e003e');
    expect(config.brand.themeColors).toEqual({
      secondary: '#334155',
      success: '#0a7d3b',
      warning: '#c2410c',
      danger: '#9f1239',
      info: '#0e7490',
    });
    expect(currentPalette().danger).toBe('#9f1239');
  });

  it('falls back to the defaults for an invalid colour', () => {
    const config = loadConfig(
      { ...MINIMAL, BRAND_COLOR: 'hotpink', BRAND_SUCCESS_COLOR: '#zzz' },
      {},
    );
    expect(config.brand.color).toBe(DEFAULT_THEME_COLORS.primary);
    expect(config.brand.themeColors.success).toBe(DEFAULT_THEME_COLORS.success);
  });
});

describe('readable text shades', () => {
  it('darkens a light colour until its text reads on the tint', async () => {
    const { buildPalette, contrast } = await import('../src/web/theme.js');
    /** @type {Record<string, string>} */
    /** @type {Record<string, string>} */
    const p = buildPalette({
      success: '#86efac',
      warning: '#fde68a',
      info: '#c4b5fd',
      danger: '#fca5a5',
    });
    for (const role of /** @type {const} */ (['success', 'warning', 'info', 'danger'])) {
      expect(contrast(p[`${role}-text`], p[`${role}-bg`])).toBeGreaterThanOrEqual(4.5);
    }
  });
});
