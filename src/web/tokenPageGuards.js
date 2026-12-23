/**
 * The guards of the public pages that take a link token (/invite/:token, /recover/:token): the
 * answer is never cached and never sends the link as a referrer, the address is rate limited, and
 * every route is a 404 page while the feature is off. The routes of each page are registered after
 * these, so none can be added without them.
 * @param {import('express').Router} router
 * @param {{
 *   prefix: string,
 *   limiter: import('express').RequestHandler,
 *   on: () => boolean,
 *   notFound: (req: any) => string,
 * }} options
 */
export function tokenPageGuards(router, { prefix, limiter, on, notFound }) {
  router.use(prefix, (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    next();
  });
  router.use(prefix, limiter);
  router.use(prefix, (/** @type {any} */ req, /** @type {any} */ res, /** @type {any} */ next) => {
    if (on()) return next();
    res.status(404).send(notFound(req));
  });
}
