/**
 * Colour theme for the built-in pages. Every accent colour on a page comes from here, as a CSS
 * custom property (`var(--tn-…)`), so one deployment can change its look with env variables:
 *
 *   BRAND_COLOR           primary   (buttons, links, focus rings, theme-color)   default #7e003e
 *   BRAND_SECONDARY_COLOR secondary (secondary buttons, profile avatars)         default #475569
 *   BRAND_SUCCESS_COLOR   success   (confirmations, active states)               default #15803d
 *   BRAND_WARNING_COLOR   warning   (caution notices, paused states)             default #b45309
 *   BRAND_DANGER_COLOR    danger    (errors, destructive actions)                default #b00020
 *   BRAND_INFO_COLOR      info      (informational badges, MCP tags)             default #0369a1
 *
 * Tints (backgrounds), borders and text shades are derived from these base colours, so the
 * page never mixes in a colour that is not part of the theme. The neutral greys for body text,
 * borders and surfaces are fixed and are not configurable.
 *
 * Process-wide: the brand is fixed per process, and `loadConfig` calls `setBrandTheme` once.
 */

/** @typedef {{ primary: string, secondary: string, success: string, warning: string, danger: string, info: string }} ThemeColors */

/** @type {ThemeColors} */
export const DEFAULT_THEME_COLORS = Object.freeze({
  primary: '#7e003e',
  secondary: '#475569',
  success: '#15803d',
  warning: '#b45309',
  danger: '#b00020',
  info: '#0369a1',
});

const HEX = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/** Expands #rgb to #rrggbb and lower-cases; returns null for anything else. */
/** @param {unknown} value @returns {string | null} */
export function normalizeHex(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!HEX.test(v)) return null;
  const body = v.slice(1);
  const full = body.length === 3 ? [...body].map((c) => c + c).join('') : body;
  return `#${full.toLowerCase()}`;
}

/** @param {string} hex @returns {number[]} */
function rgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** @param {number[]} rgbValues @returns {string} */
function toHex(rgbValues) {
  const [r, g, b] = rgbValues;
  return `#${[r, g, b]
    .map((c) =>
      Math.round(Math.min(255, Math.max(0, c)))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

/** Mixes `hex` towards `other` by `weight` (0 = hex, 1 = other). */
/** @param {string} hex @param {string} other @param {number} weight @returns {string} */
export function mix(hex, other, weight) {
  const a = rgb(hex);
  const b = rgb(other);
  return toHex(a.map((c, i) => c + (b[i] - c) * weight));
}

/** Relative luminance (WCAG) of a #rrggbb colour, 0..1. */
/** @param {string} hex @returns {number} */
export function luminance(hex) {
  const lin = rgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

/** Text colour that reads on `hex`: the theme's dark or light neutral, whichever contrasts more. */
/** @param {string} hex @returns {string} */
export function onColor(hex) {
  return luminance(hex) > 0.4 ? '#1e293b' : '#ffffff';
}

/** Darkens `hex` until it reads on `bg` at WCAG 4.5:1 (or as dark as it gets). */
/** @param {string} hex @param {string} bg @returns {string} */
export function readableShade(hex, bg) {
  if (contrast(hex, bg) >= 4.5) return hex;
  let weight = 0.25;
  let shade = mix(hex, '#000000', weight);
  while (contrast(shade, bg) < 4.5 && weight < 0.95) {
    weight += 0.05;
    shade = mix(hex, '#000000', weight);
  }
  return shade;
}

/** WCAG contrast ratio between two #rrggbb colours. */
/** @param {string} a @param {string} b @returns {number} */
export function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Builds the full token set from the six base colours.
 * @param {Partial<ThemeColors>} [colors]
 */
/** @param {Partial<ThemeColors>} [colors] @returns {Record<string, string>} */
export function buildPalette(colors = {}) {
  const base = { ...DEFAULT_THEME_COLORS };
  for (const key of /** @type {(keyof ThemeColors)[]} */ (Object.keys(base))) {
    const hex = normalizeHex(colors[key]);
    if (hex) base[key] = hex;
  }
  /** @type {Record<string, string>} */
  const tok = {};
  for (const role of /** @type {const} */ ([
    'primary',
    'secondary',
    'success',
    'warning',
    'danger',
    'info',
  ])) {
    const c = base[role];
    tok[role] = c;
    tok[`${role}-on`] = onColor(c);
    tok[`${role}-bg`] = mix(c, '#ffffff', 0.88);
    tok[`${role}-border`] = mix(c, '#ffffff', 0.55);
    tok[`${role}-text`] = readableShade(c, tok[`${role}-bg`]);
  }
  // Links sit on the page background, so they take a shade that reads on white.
  tok.link = readableShade(base.primary, '#ffffff');
  return tok;
}

/** Fixed neutral scale for text, borders and surfaces. */
const NEUTRALS = {
  text: '#1e293b',
  'text-2': '#334155',
  muted: '#64748b',
  'muted-2': '#475569',
  'muted-3': '#555555',
  border: '#cbd5e1',
  'border-2': '#94a3b8',
  'border-3': '#cccccc',
  'border-4': '#dddddd',
  surface: '#f8fafc',
  'surface-2': '#f1f5f9',
  'surface-3': '#e2e8f0',
  'surface-4': '#f8f9fa',
  white: '#ffffff',
};

/** Browser defaults that would otherwise keep their own colours: links, focus rings, form controls. */
const BASE_RULES =
  'a{color:var(--tn-link)}a:visited{color:var(--tn-link)}a:hover{color:var(--tn-link);text-decoration-thickness:2px}' +
  ':focus-visible{outline:2px solid var(--tn-primary);outline-offset:2px}' +
  'input,select,textarea{accent-color:var(--tn-primary)}' +
  'input[type=file]::file-selector-button{background:var(--tn-secondary);color:var(--tn-secondary-on);border:0;padding:.5rem .9rem;margin-inline-end:.6rem;border-radius:.3rem;font:inherit;cursor:pointer}';

let current = buildPalette();

/** Sets the theme from the brand config (called once by loadConfig). */
/** @param {any} brand */
export function setBrandTheme(brand) {
  current = buildPalette({
    primary: brand?.color,
    secondary: brand?.themeColors?.secondary,
    success: brand?.themeColors?.success,
    warning: brand?.themeColors?.warning,
    danger: brand?.themeColors?.danger,
    info: brand?.themeColors?.info,
  });
}

/** The current palette, for tests and for callers that need a concrete value. */
export function currentPalette() {
  return { ...current };
}

/**
 * CSS custom properties for `:root`. Inline into every page's <style>.
 * @returns {string}
 */
export function themeRootCss() {
  const entries = [...Object.entries(current), ...Object.entries(NEUTRALS)];
  const vars = `:root{${entries.map(([k, v]) => `--tn-${k}:${v}`).join(';')}}`;
  return `${vars}${BASE_RULES}`;
}

/** A complete <style> element with the theme variables, for a page that has its own styles. */
export function themeStyleTag() {
  return `<style>${themeRootCss()}</style>`;
}

/** The profile avatar palette, derived from the theme rather than fixed hues. */
export function profileAvatarColors() {
  return [
    current.primary,
    current.secondary,
    current.success,
    current.info,
    current.warning,
    current.danger,
    mix(current.primary, current.info, 0.5),
    mix(current.secondary, current.success, 0.5),
    mix(current.primary, current.danger, 0.4),
    mix(current.warning, current.danger, 0.5),
  ];
}
