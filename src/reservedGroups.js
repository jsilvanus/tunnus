/**
 * Group names that only the platform may use. Groups under `parish/<slug>/...` belong to one parish;
 * these slugs stand for no parish, so a parish must never be created with one of them. Names under
 * `platform/` (for example `platform/valopankki-admin`) are not reserved here.
 *
 * Every path that creates or renames a group checks the name with `reservedGroupNameError`.
 */
export const RESERVED_PARISH_SLUGS = Object.freeze(['platform', 'parish']);

/**
 * True when a group name is `parish/<reserved slug>` or lies under it, in any letter case.
 * `parish/platformx` is not reserved: the slug must match the whole segment.
 * @param {unknown} name
 * @returns {boolean}
 */
export function isReservedGroupName(name) {
  if (typeof name !== 'string') return false;
  const segments = name.trim().toLowerCase().split('/');
  return (
    segments.length >= 2 && segments[0] === 'parish' && RESERVED_PARISH_SLUGS.includes(segments[1])
  );
}

/**
 * The message to show when a group name is reserved, or null when the name may be used.
 * @param {unknown} name
 * @returns {string | null}
 */
export function reservedGroupNameError(name) {
  if (!isReservedGroupName(name)) return null;
  return `"${String(name).trim()}" is reserved for platform use and cannot be a parish group`;
}
