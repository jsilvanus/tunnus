/**
 * Check a token's scopes against an action on one instance (a printer, a feed, a stream).
 *
 * Service scopes have the shape `<family>:<action>[:<instance>]`, with `*` as "every instance"
 * (see `src/oidc/serviceScopes.js`). A resource server asks:
 *
 *   const r = await verify(bearer);                       // r.scopes from the verified token
 *   if (!scopeAllows(r.scopes, 'print:submit', 'hall')) return reply.code(403).send();
 *
 * Granted when the token has `print:submit:hall`, `print:submit:*`, or (unless `bareMeansAll` is
 * false) the plain `print:submit`. Without an instance the action must be granted for every
 * instance (`print:submit:*` or the plain scope); one instance scope is not enough.
 * Zero dependencies.
 *
 * @param {string | string[]} granted Scopes of the token (a space-separated string or an array).
 * @param {string} action `<family>:<action>`, e.g. `print:submit`.
 * @param {string} [instance] e.g. a printer id. Omit to ask for "all instances".
 * @param {{ bareMeansAll?: boolean }} [options]
 * @returns {boolean}
 */
export function scopeAllows(granted, action, instance, options = {}) {
  const list = Array.isArray(granted) ? granted : String(granted ?? '').split(/\s+/);
  const set = new Set(list.filter(Boolean));
  const bareMeansAll = options.bareMeansAll ?? true;
  if (set.has(`${action}:*`)) return true;
  if (bareMeansAll && set.has(action)) return true;
  return instance !== undefined && instance !== '*' && set.has(`${action}:${instance}`);
}

/**
 * The instances a token names for an action, e.g. `['hall', 'office']`, or `'*'` when it covers
 * every instance. Use it to filter a list (the printers a caller may see).
 * @param {string | string[]} granted
 * @param {string} action
 * @param {{ bareMeansAll?: boolean }} [options]
 * @returns {'*' | string[]}
 */
export function scopeInstances(granted, action, options = {}) {
  const list = Array.isArray(granted) ? granted : String(granted ?? '').split(/\s+/);
  const bareMeansAll = options.bareMeansAll ?? true;
  const prefix = `${action}:`;
  /** @type {string[]} */
  const out = [];
  for (const sc of list) {
    if (sc === `${action}:*` || (bareMeansAll && sc === action)) return '*';
    if (sc.startsWith(prefix) && !sc.slice(prefix.length).includes(':')) {
      out.push(sc.slice(prefix.length));
    }
  }
  return [...new Set(out)];
}
