import { t } from '../i18n.js';
import { themeRootCss, profileAvatarColors } from './theme.js';
import { REAL_NAMES_WARNING } from '../mcp/realNamesWarning.js';

/** @param {unknown} s */
export function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** @param {unknown} name */
export function profileInitials(name) {
  const words = String(name ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return '?';
  const letters = words.length === 1 ? [words[0]] : [words[0], words[words.length - 1]];
  return letters
    .map((word) => Array.from(word)[0] ?? '')
    .join('')
    .toUpperCase();
}

/** @param {unknown} name */
export function profileColor(name) {
  const value = String(name ?? '')
    .trim()
    .toLowerCase();
  let hash = 0;
  for (const char of value) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const colors = profileAvatarColors();
  return colors[hash % colors.length];
}

/**
 * @typedef {{ config: import('../config.js').Config, locale: import('../i18n.js').Locale }} Ctx
 */

/**
 * @param {Ctx} ctx
 * @param {string} title
 * @param {string} body
 * @param {{ logoAlign?: 'left' | 'right', refreshSeconds?: number }} [opts]
 */
export function layout({ config, locale }, title, body, opts = {}) {
  const { brand } = config;
  const privacyUrl = brand.privacyNoticeUrl || `${config.issuer}/privacy`;
  const footerLinks = [`<a href="${esc(privacyUrl)}">${esc(t(locale, 'footer_privacy'))}</a>`];
  if (brand.termsUrl) {
    footerLinks.push(`<a href="${esc(brand.termsUrl)}">${esc(t(locale, 'footer_terms'))}</a>`);
  }
  if (brand.supportUrl) {
    footerLinks.push(`<a href="${esc(brand.supportUrl)}">${esc(t(locale, 'footer_support'))}</a>`);
  }
  const faviconHtml = brand.faviconUrl
    ? `\n<link rel="icon" href="${esc(brand.faviconUrl)}">`
    : brand.logoUrl
      ? `\n<link rel="icon" href="${esc(brand.logoUrl)}">`
      : '';
  const logoHtml = brand.logoUrl
    ? `<img src="${esc(brand.logoUrl)}" alt="${esc(brand.name)}" height="56">`
    : '';
  const headerHtml =
    opts.logoAlign === 'right'
      ? `<div class="brand-header brand-header--right"><div><h1>${esc(brand.name)}</h1>${brand.tagline ? `<p class="tagline">${esc(brand.tagline)}</p>` : ''}</div>${logoHtml}</div>`
      : `${logoHtml}
<h1>${esc(brand.name)}</h1>${brand.tagline ? `<p class="tagline">${esc(brand.tagline)}</p>` : ''}`;
  return `<!doctype html>
<html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="${esc(brand.color)}">${faviconHtml}${opts.refreshSeconds ? `\n<meta http-equiv="refresh" content="${Number(opts.refreshSeconds)}">` : ''}
<title>${esc(title)} · ${esc(brand.name)}</title>
<style>${themeRootCss()}body{font:16px system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem}
button{background:var(--tn-primary);color:var(--tn-primary-on);border:0;padding:.6rem 1rem;border-radius:.3rem;font:inherit;cursor:pointer}
button.alt{background:var(--tn-secondary);color:var(--tn-secondary-on)}
button.secondary{background:none;color:var(--tn-link);text-decoration:underline;padding-left:0}
.actions form+form{margin-top:.6rem}
input{font:inherit;padding:.5rem;width:100%;box-sizing:border-box;margin:.4rem 0 1rem}.err{color:var(--tn-danger)}
.brand-header--right{display:flex;align-items:center;justify-content:space-between;gap:1rem}
.brand-header--right h1{margin:0}
.brand-header--right .tagline{margin:.25rem 0 0}
.brand-header--right img{flex:none;margin-inline-start:auto}
.error-box{border-inline-start:4px solid var(--tn-danger);background:var(--tn-danger-bg);padding:.85rem 1rem;border-radius:.35rem;margin:1rem 0}
.error-details{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--tn-text)}
.error-actions{margin-top:.75rem;display:flex;align-items:center;gap:.5rem}
.copy{position:relative;display:inline-flex;align-items:center;gap:.5rem}
.copy-button{display:inline-flex;align-items:center;gap:.4rem;min-inline-size:24px;min-block-size:24px;padding:.45rem .8rem;font-size:.9rem;background:var(--tn-white);color:var(--tn-text);border:1px solid var(--tn-border);border-radius:.3rem}
.copy-button:hover{background:var(--tn-surface);border-color:var(--tn-border-2)}
.copy-button:focus-visible{outline:2px solid var(--tn-primary);outline-offset:2px}
.copy-button .icon-check{display:none}
.copy-button[data-copied] .icon-copy{display:none}
.copy-button[data-copied] .icon-check{display:inline}
.copy-button[data-copied]{background:var(--tn-success-bg);color:var(--tn-success-text);border-color:var(--tn-success-border)}
.copy-button[data-failed]{background:var(--tn-danger-bg);color:var(--tn-danger-text);border-color:var(--tn-danger-border)}
.tip{font-size:.85rem;color:var(--tn-text-2);opacity:0;transition:opacity .15s ease}
.copy-button[data-copied]+.tip,.copy-button[data-failed]+.tip{opacity:1}
@media (prefers-reduced-motion:reduce){.tip{transition:opacity .01ms}}
.code{font-size:2rem;letter-spacing:.3rem;font-weight:600}
table{border-collapse:collapse;width:100%}th,td{text-align:left;vertical-align:top;padding:.3rem .4rem;border-bottom:1px solid var(--tn-border-4);overflow-wrap:anywhere}
.tagline{color:var(--tn-muted-2);margin:-0.5rem 0 1.5rem;font-size:1rem}
footer{margin-top:3rem;font-size:.875rem}footer a{color:var(--tn-link)}
footer .links a+a{margin-left:.75rem}
.copyright{color:var(--tn-muted);margin:0 0 .5rem}</style>
</head><body>${headerHtml}${body}
<footer>
${brand.copyright ? `<p class="copyright">${esc(brand.copyright)}</p>\n` : ''}<p class="links">${footerLinks.join(' · ')}</p>
</footer>
</body></html>`;
}

/**
 * @param {string} error
 * @param {Ctx} ctx
 */
const errorLine = (error, ctx) => (error ? `<p class="err">${esc(t(ctx.locale, error))}</p>` : '');

/**
 * Styles for the passkey blocks and the passkey page. Kept apart from AGENT_STYLE, which the agent
 * pages use.
 */
function PASSKEY_STYLE() {
  return `<style>${themeRootCss()}
.pk-block{margin-top:.75rem}
.pk-block .err:empty{margin:0;padding:0}
.pk-muted{color:var(--tn-muted-2);font-size:.9rem}
.pk-list{list-style:none;padding:0;margin:.5rem 0}
.pk-item{padding:.75rem 0;border-bottom:1px solid var(--tn-border)}
.pk-item strong{display:block}
.pk-item .pk-muted{margin:.25rem 0}
.pk-item form{margin:.5rem 0 0}
.pk-rename{display:flex;gap:.5rem;align-items:center}
.pk-rename input{flex:1;min-width:0;margin:0}
.pk-rename button{flex:none}
.pk-danger{background:var(--tn-danger);color:var(--tn-white);border-color:var(--tn-danger)}
</style>`;
}

/**
 * Sign-in with a passkey, under a sign-in form. The button is hidden until the script finds that
 * the browser supports passkeys, so the page works without scripts. A failure text is written
 * outside the hidden block, so it shows even without the script.
 * @typedef {{ optionsUrl: string, action: string, error?: string }} PasskeySigninOptions
 * @param {Ctx} ctx
 * @param {PasskeySigninOptions} passkey
 */
export function passkeySigninBlock(ctx, passkey) {
  const { locale, config } = ctx;
  const msg = (/** @type {string} */ key) => esc(t(locale, key));
  const failure = passkey.error ? `<p class="err" role="alert">${msg(passkey.error)}</p>` : '';
  return `${PASSKEY_STYLE()}${failure}
<div hidden class="pk-block" data-passkey="get" data-options-url="${esc(passkey.optionsUrl)}" data-action="${esc(passkey.action)}" data-msg-failed="${msg('passkey_failed')}" data-msg-cancelled="${msg('passkey_cancelled')}" data-msg-exists="${msg('passkey_exists')}" data-msg-busy="${msg('passkey_busy')}">
<button class="alt" type="button" data-passkey-start>${msg('passkey_signin')}</button>
<p class="err" role="alert"></p>
</div>
<script src="${esc(config.issuer)}/passkeys.js" defer></script>`;
}

/**
 * @param {Ctx} ctx
 * @param {string} action
 * @param {string} [error] message key
 * @param {{ anonymousAction?: string, agentAction?: string, passkey?: PasskeySigninOptions }} [opts]
 */
export function emailPage(ctx, action, error, opts = {}) {
  const { locale } = ctx;
  const anonForm = opts.anonymousAction
    ? `\n<div class="actions" style="margin-top:.8rem">
<form method="post" action="${esc(opts.anonymousAction)}"><button class="alt">${esc(t(locale, 'continue_anonymous'))}</button></form>
</div>`
    : '';
  return layout(
    ctx,
    t(locale, 'signin'),
    `<form method="post" action="${esc(action)}">
<label>${esc(t(locale, 'email'))}<input type="email" name="email" autocomplete="email" required autofocus></label>
${errorLine(error ?? '', ctx)}<button>${esc(t(locale, 'send_code'))}</button></form>${anonForm}${agentSignInForm(ctx, opts.agentAction)}${opts.passkey ? passkeySigninBlock(ctx, opts.passkey) : ''}`,
  );
}

/**
 * The "Sign in as an agent" button (a POST form, no script). Empty when the action is not given.
 * @param {Ctx} ctx
 * @param {string | undefined} action
 */
function agentSignInForm(ctx, action) {
  if (!action) return '';
  return `\n<div class="actions" style="margin-top:.8rem">
<form method="post" action="${esc(action)}"><button class="alt">${esc(t(ctx.locale, 'agent_signin_button'))}</button></form>
</div>`;
}

/**
 * @param {Ctx} ctx
 * @param {string} action
 * @param {string} [error] message key
 * @param {{ resendAction?: string, messageKey?: string }} [opts]
 */
export function codePage(ctx, action, error, opts = {}) {
  const { locale } = ctx;
  const message = t(locale, opts.messageKey ?? (opts.resendAction ? 'code_prompt' : 'code_sent'));
  const resendForm = opts.resendAction
    ? `\n<form method="post" action="${esc(opts.resendAction)}"><button class="secondary">${esc(t(locale, 'send_email_code'))}</button></form>`
    : '';
  return layout(
    ctx,
    t(locale, 'code'),
    `<p>${esc(message)}</p>
<form method="post" action="${esc(action)}">
<label>${esc(t(locale, 'code'))}<input name="code" inputmode="numeric" pattern="[0-9]{6}" autocomplete="one-time-code" required autofocus></label>
${errorLine(error ?? '', ctx)}<button>${esc(t(locale, 'continue'))}</button></form>${resendForm}`,
  );
}

/**
 * "Continue as" page shown when a Tunnus session already exists. The agents are not listed here:
 * the identity step after it chooses between the person and an agent (identityPage).
 * @param {Ctx} ctx
 * @param {{ continueAction: string, otherAction: string, logoutAction?: string, anonymousAction?: string, agentAction?: string, name: string, email: string }} p
 */
export function continuePage(ctx, p) {
  const { locale } = ctx;
  const displayName = p.name || p.email || '';
  const anonForm = p.anonymousAction
    ? `\n<form method="post" action="${esc(p.anonymousAction)}"><button class="alt">${esc(t(locale, 'continue_anonymous'))}</button></form>`
    : '';
  const logoutForm = p.logoutAction
    ? `\n<form method="post" action="${esc(p.logoutAction)}"><button class="secondary">${esc(t(locale, 'logout_title'))}</button></form>`
    : '';
  return layout(
    ctx,
    t(locale, 'signin'),
    `${p.email ? `<p>${esc(p.email)}</p>` : ''}
<div class="actions">
<form method="post" action="${esc(p.continueAction)}"><button>${esc(t(locale, 'continue_as', { name: displayName }))}</button></form>
<form method="post" action="${esc(p.otherAction)}"><button class="alt">${esc(t(locale, 'other_account'))}</button></form>${anonForm}${agentSignInForm(ctx, p.agentAction)}${logoutForm}
</div>`,
  );
}

/**
 * The identity step (docs/agent-accounts-plan.md, "Sign-in 2"): whose rights the application gets.
 * The first card is the person themselves; then one card per usable agent with its name and its
 * rights, one per line (at most four, then "and N more"). Each card is one bordered button. The
 * help sentence is said once, below the cards. Plain forms, no script; every value is escaped.
 * @param {Ctx} ctx
 * @param {{
 *   selfAction: string,
 *   agentAction: string,
 *   createAgentUrl?: string,
 *   otherAction: string,
 *   clientName: string,
 *   ownerName: string,
 *   host: string | null,
 *   resource: string | null,
 *   agents: Array<{ id: string, name: string, groups: Array<{ label: string }> }>,
 * }} p
 */
export function identityPage(ctx, p) {
  const { locale } = ctx;
  const cardStyle =
    'display:block;width:100%;min-height:44px;box-sizing:border-box;padding:.75rem .9rem;margin:.5rem 0;border:1px solid var(--tn-border-3);border-radius:.5rem;background:var(--tn-white);color:inherit;text-align:left;white-space:normal;overflow-wrap:anywhere;font:inherit;cursor:pointer';
  const selfCard = `<form method="post" action="${esc(p.selfAction)}"><button style="${cardStyle}"><strong style="display:block">${esc(t(locale, 'identity_me', { name: p.ownerName }))}</strong><span style="display:block;color:var(--tn-muted-3);font-size:.9rem">${esc(t(locale, 'identity_self'))}</span></button></form>`;
  const agentCards = p.agents
    .map((a) => {
      const shown = a.groups
        .slice(0, 4)
        .map(
          (g) =>
            `<span style="display:block;font-size:.9rem;color:var(--tn-muted-3)">${esc(g.label)}</span>`,
        );
      const more =
        a.groups.length > 4
          ? `<span style="display:block;font-size:.9rem;color:var(--tn-muted-3)">${esc(t(locale, 'identity_more', { n: String(a.groups.length - 4) }))}</span>`
          : '';
      const rights = shown.length
        ? shown.join('') + more
        : `<span style="display:block;font-size:.9rem;color:var(--tn-muted-3)">${esc(t(locale, 'identity_no_rights'))}</span>`;
      return `<form method="post" action="${esc(p.agentAction)}"><input type="hidden" name="agent" value="${esc(a.id)}"><button style="${cardStyle}"><strong style="display:block">${esc(a.name)}</strong>${rights}</button></form>`;
    })
    .join('\n');
  const hostLine = p.host ? `<p>${esc(t(locale, 'identity_host', { host: p.host }))}</p>` : '';
  const resourceLine = p.resource
    ? `<p>${esc(t(locale, 'identity_resource', { resource: p.resource }))}</p>`
    : '';
  return layout(
    ctx,
    t(locale, 'identity_title', { client: p.clientName }),
    `<h2>${esc(t(locale, 'identity_title', { client: p.clientName }))}</h2>
${hostLine}${resourceLine}
${selfCard}
${p.agents.length ? `<h3 style="margin:1rem 0 0;font-size:1rem">${esc(t(locale, 'identity_agents_title'))}</h3>` : ''}
${agentCards}
<p style="margin:.8rem 0 0;color:var(--tn-muted-3);font-size:.9rem">${esc(t(locale, 'identity_help'))}</p>
${p.createAgentUrl ? `<div class="actions" style="margin-top:1rem"><a href="${esc(p.createAgentUrl)}">${esc(t(locale, 'identity_create_agent'))}</a></div>` : ''}
<form method="post" action="${esc(p.otherAction)}" style="margin-top:.8rem"><button class="secondary">${esc(t(locale, 'other_account'))}</button></form>`,
  );
}

/**
 * The consent step for an agent continuation at a client that is not first party. It says that the
 * access goes to the agent by name, not to the owner's own account. Allow posts the same route with
 * confirm=1; Deny uses the interaction's abort route.
 * @param {Ctx} ctx
 * @param {{ confirmAction: string, cancelAction: string, agentId: string, agentName: string, clientName: string, scopes: string[] }} p
 */
export function continueAsConsentPage(ctx, p) {
  const { locale } = ctx;
  return layout(
    ctx,
    t(locale, 'continue_as_consent_title'),
    `<h2>${esc(t(locale, 'continue_as_consent_title'))}</h2>
<p>${esc(t(locale, 'consent', { client: p.clientName, scopes: p.scopes.join(', ') }))}</p>
<p>${esc(t(locale, 'continue_as_consent_body', { agent: p.agentName }))}</p>
<form method="post" action="${esc(p.confirmAction)}"><input type="hidden" name="agent" value="${esc(p.agentId)}"><input type="hidden" name="confirm" value="1"><button>${esc(t(locale, 'allow'))}</button></form>
<form method="post" action="${esc(p.cancelAction)}"><button class="secondary">${esc(t(locale, 'deny'))}</button></form>`,
  );
}

/**
 * Shown when a signed-in agent reaches a client that does not accept agent accounts. The only
 * way on is to sign in with another account (a form, no script).
 * @param {Ctx} ctx
 * @param {{ otherAction: string }} p
 */
export function agentRefusedPage(ctx, p) {
  const { locale } = ctx;
  return layout(
    ctx,
    t(locale, 'signin'),
    `<div class="error-box"><h2 style="margin-top:0">${esc(t(locale, 'agent_refused_title'))}</h2><p style="margin-bottom:0">${esc(t(locale, 'agent_refused_body'))}</p></div>
<div class="actions" style="margin-top:.8rem"><form method="post" action="${esc(p.otherAction)}"><button class="alt">${esc(t(locale, 'other_account'))}</button></form></div>`,
  );
}

/**
 * @param {Ctx} ctx
 * @param {string} action
 * @param {string} name prefilled display name
 */
export function namePage(ctx, action, name) {
  const { locale } = ctx;
  return layout(
    ctx,
    t(locale, 'name_title'),
    `<p>${esc(t(locale, 'name_help'))}</p>
<form method="post" action="${esc(action)}">
<label>${esc(t(locale, 'name'))}<input name="name" value="${esc(name)}" maxlength="100" required autofocus></label>
<button>${esc(t(locale, 'create_account'))}</button></form>`,
  );
}

/**
 * Link landing page: sign-in completes only when the button is pressed (POST).
 * @param {Ctx} ctx
 * @param {string} action
 */
export function linkConfirmPage(ctx, action) {
  const { locale } = ctx;
  return layout(
    ctx,
    t(locale, 'link_title'),
    `<p>${esc(t(locale, 'link_help'))}</p>
<form method="post" action="${esc(action)}"><button>${esc(t(locale, 'continue'))}</button></form>`,
  );
}

/**
 * Link opened in another browser: show the code to type in the original one.
 * @param {Ctx} ctx
 * @param {string} code
 */
export function linkCodePage(ctx, code) {
  const { locale } = ctx;
  return layout(
    ctx,
    t(locale, 'link_title'),
    `<p>${esc(t(locale, 'link_other_browser'))}</p><p class="code">${esc(code)}</p>`,
  );
}

/** @param {Ctx} ctx */
export function linkInvalidPage(ctx) {
  const returnUrl = ctx.config?.basePath ? `${ctx.config.basePath}/` : '/';
  return layout(
    ctx,
    t(ctx.locale, 'link_title'),
    `<p class="err">${esc(t(ctx.locale, 'link_invalid'))}</p>
<div class="actions" style="margin-top:1.5rem">
<a href="${esc(returnUrl)}" class="button" style="display:inline-block;padding:.6rem 1.2rem;background:var(--tn-primary);color:var(--tn-white);border-radius:.375rem;text-decoration:none;font-weight:600">${esc(t(ctx.locale, 'signin'))}</a>
</div>`,
  );
}

/**
 * @param {Ctx} ctx
 * @param {string} action
 * @param {string} clientName
 * @param {string[]} scopes
 */
export function consentPage(ctx, action, clientName, scopes) {
  const { locale } = ctx;
  return layout(
    ctx,
    t(locale, 'allow'),
    `<p>${esc(t(locale, 'consent', { client: clientName, scopes: scopes.join(', ') }))}</p>
<form method="post" action="${esc(action)}"><button>${esc(t(locale, 'allow'))}</button></form>
<form method="post" action="${esc(action)}/abort"><button class="secondary">${esc(t(locale, 'deny'))}</button></form>`,
  );
}

/**
 * The branded page for an unexpected error. It names no cause; the request id is in the response
 * header and the log. Places the logo on the right as a visual cue of an error.
 * @param {Ctx} ctx
 */
export function errorPage(ctx) {
  const title = t(ctx.locale, 'error_title');
  return layout(
    ctx,
    title,
    `<div class="error-box"><h2 style="margin-top:0">${esc(title)}</h2><p style="margin-bottom:0">${esc(t(ctx.locale, 'error_body'))}</p></div>`,
    { logoAlign: 'right' },
  );
}

/**
 * Branded OIDC provider error page (replaces oidc-provider's default "oops! something went wrong").
 * Places the logo on the right as a visual cue of an error and includes a copy button for the error.
 * @param {Ctx} ctx
 * @param {Record<string, any> | import('oidc-provider').ErrorOut} out
 */
export function oidcErrorPage(ctx, out) {
  const { config, locale } = ctx;
  const title = t(locale, 'error_title');
  const lines = Object.entries(out ?? {})
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => `${key}: ${String(value)}`);
  const detailsText = lines.join('\n');
  const scriptSrc = `${config.basePath}/error-copy.js`;
  const copyIcon = `<svg class="icon-copy" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
  const checkIcon = `<svg class="icon-check" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>`;
  const detailsBlock = detailsText
    ? `<div class="error-box">
<pre id="oidc-error-details" class="error-details" tabindex="0">${esc(detailsText)}</pre>
</div>
<div class="error-actions">
<span class="copy">
<button type="button" class="copy-button" command="--copy" commandfor="oidc-error-details" data-copied-label="${esc(t(locale, 'copied'))}" data-failed-label="${esc(t(locale, 'copy_failed'))}">${copyIcon}${checkIcon}<span>${esc(t(locale, 'copy_error'))}</span></button>
<span class="tip" role="status"></span>
</span>
</div>
<script src="${esc(scriptSrc)}" defer></script>`
    : '';
  return layout(
    ctx,
    title,
    `<h2>${esc(title)}</h2><p>${esc(t(locale, 'error_body'))}</p>${detailsBlock}`,
    { logoAlign: 'right' },
  );
}

/** Client-side script for the error page copy button (served at `/error-copy.js`). */
export const ERROR_COPY_SCRIPT = `(function () {
  var timers = new WeakMap();
  var lastMessage = '';

  function legacyCopy(text) {
    var previousFocus = document.activeElement;
    var field = Object.assign(document.createElement('textarea'), { value: text });
    field.setAttribute('readonly', '');
    field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
    document.body.append(field);
    field.select();
    try {
      return document.execCommand('copy');
    } finally {
      field.remove();
      if (previousFocus && typeof previousFocus.focus === 'function') {
        previousFocus.focus({ preventScroll: true });
      }
    }
  }

  function report(button, ok) {
    var tip = button.nextElementSibling;
    if (!tip) return;
    clearTimeout(timers.get(button));
    button.removeAttribute('data-copied');
    button.removeAttribute('data-failed');
    var message = ok
      ? button.getAttribute('data-copied-label') || 'Copied'
      : button.getAttribute('data-failed-label') || 'Copy failed';
    if (message === lastMessage) message += '\\u00A0';
    lastMessage = message;
    tip.textContent = '';
    void button.offsetWidth;
    button.setAttribute(ok ? 'data-copied' : 'data-failed', '');
    requestAnimationFrame(function () {
      tip.textContent = message;
    });
    timers.set(
      button,
      setTimeout(function () {
        button.removeAttribute('data-copied');
        button.removeAttribute('data-failed');
        tip.textContent = '';
      }, 2000)
    );
  }

  async function copy(button, target) {
    if (!target) return;
    var text = target.matches('input, textarea') ? target.value : target.innerText.trim();
    if (!text) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else if (!legacyCopy(text)) {
        throw new Error('Copy failed');
      }
      report(button, true);
    } catch {
      try {
        if (legacyCopy(text)) {
          report(button, true);
          return;
        }
      } catch {
        // fall through to failure state
      }
      report(button, false);
    }
  }

  document.addEventListener(
    'command',
    function (event) {
      if (event.command && event.command.startsWith('--copy')) {
        copy(event.source, event.target);
      }
    },
    true
  );

  if (!('CommandEvent' in window)) {
    document.addEventListener('click', function (event) {
      if (event.defaultPrevented) return;
      var button = event.target && event.target.closest('button[command^="--copy"]');
      if (!button) return;
      var target = document.getElementById(button.getAttribute('commandfor'));
      if (target) copy(button, target);
    });
  }
})();
`;

/**
 * Logout confirmation. `form` is the form oidc-provider builds (it carries the xsrf field and the
 * action); the buttons submit it by id. No script: the page works under the CSP.
 * @param {Ctx} ctx
 * @param {string} form
 */
export function logoutPage(ctx, form) {
  const title = t(ctx.locale, 'logout_title');
  return layout(
    ctx,
    title,
    `<h2>${esc(t(ctx.locale, 'logout_question'))}</h2>
${form}
<p><button type="submit" form="op.logoutForm" name="logout" value="yes">${esc(t(ctx.locale, 'logout_yes'))}</button></p>
<p><button type="submit" form="op.logoutForm" class="secondary">${esc(t(ctx.locale, 'logout_no'))}</button></p>`,
  );
}

/**
 * Shown after sign-out when the client gave no post-logout redirect.
 * @param {Ctx} ctx
 */
export function logoutDonePage(ctx) {
  const title = t(ctx.locale, 'logout_done_title');
  return layout(
    ctx,
    title,
    `<h2>${esc(title)}</h2><p>${esc(t(ctx.locale, 'logout_done_body'))}</p>`,
  );
}

/**
 * @param {Ctx} ctx
 * @param {string} action
 * @param {string} [error]
 * @param {{ passkey?: PasskeySigninOptions }} [opts]
 */
export function accountLoginPage(ctx, action, error, opts = {}) {
  const { locale } = ctx;
  return layout(
    ctx,
    t(locale, 'account_title'),
    `<h2>${esc(t(locale, 'account_title'))}</h2>
<p>${esc(t(locale, 'account_signin_help'))}</p>
<form method="post" action="${esc(action)}">
<label>${esc(t(locale, 'email'))}<input type="email" name="email" autocomplete="email" required autofocus></label>
${errorLine(error ?? '', ctx)}<button>${esc(t(locale, 'send_code'))}</button></form>${opts.passkey ? passkeySigninBlock(ctx, opts.passkey) : ''}`,
  );
}

/**
 * @param {Ctx} ctx
 * @param {string} action
 * @param {string} [error]
 * @param {{ resendAction?: string, messageKey?: string }} [opts]
 */
export function accountCodePage(ctx, action, error, opts = {}) {
  const { locale } = ctx;
  const message = t(locale, opts.messageKey ?? (opts.resendAction ? 'code_prompt' : 'code_sent'));
  const resendForm = opts.resendAction
    ? `\n<form method="post" action="${esc(opts.resendAction)}"><button class="secondary">${esc(t(locale, 'send_email_code'))}</button></form>`
    : '';
  return layout(
    ctx,
    t(locale, 'account_title'),
    `<h2>${esc(t(locale, 'account_title'))}</h2>
<p>${esc(message)}</p>
<form method="post" action="${esc(action)}">
<label>${esc(t(locale, 'code'))}<input name="code" inputmode="numeric" pattern="[0-9]{6}" autocomplete="one-time-code" required autofocus></label>
${errorLine(error ?? '', ctx)}<button>${esc(t(locale, 'continue'))}</button></form>${resendForm}`,
  );
}

/**
 * @typedef {{ id: string, pseudonym: string, spoken_forms?: string[] }} McpPseudonym
 */

/**
 * @typedef {{ id?: string, handle: string, expires_at: string, revoked_at?: string | null, auth_kind?: string, auth_client_key?: string }} McpRef
 */

/**
 * @typedef {{
 *   subject_id: string,
 *   label?: string,
 *   display_name?: string | null,
 *   email?: string | null,
 *   tunnus_user_id?: string | null,
 *   pseudonyms?: McpPseudonym[],
 *   refs?: McpRef[],
 * }} McpSubject
 */

/**
 * @typedef {{ id: string, email: string, display_name?: string | null }} DirectoryUser
 */

/**
 * @typedef {{ auth_kind: string, auth_client_key: string, label: string, identity_mode?: string, chosen?: boolean, unset?: boolean }} McpClientOption
 */

/**
 * The page where a person without an address adds one (docs/invitations-plan.md, phase 1): the
 * request form, or the code form while a request is pending.
 * @param {Ctx} ctx
 * @param {{ basePath: string, csrf: string, pending: string | null, notice?: string, error?: string }} p
 */
export function userEmailPage(ctx, p) {
  const { locale } = ctx;
  const base = esc(p.basePath);
  const csrf = `<input type="hidden" name="csrf" value="${esc(p.csrf)}">`;
  const body = p.pending
    ? `<p>${esc(t(locale, 'account_email_pending_for', { email: p.pending }))}</p>
<form method="post" action="${base}/account/email/confirm">${csrf}
<label>${esc(t(locale, 'account_email_code'))}<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required></label>
<button>${esc(t(locale, 'account_email_confirm'))}</button></form>
<form method="post" action="${base}/account/email/cancel" style="margin-top:.8rem">${csrf}
<button class="alt">${esc(t(locale, 'account_cancel'))}</button></form>`
    : `<p>${esc(t(locale, 'account_email_help'))}</p>
<form method="post" action="${base}/account/email">${csrf}
<label>${esc(t(locale, 'account_email_field'))}<input type="email" name="email" maxlength="254" autocomplete="email" required></label>
<button>${esc(t(locale, 'account_email_request'))}</button></form>`;
  return layout(
    ctx,
    t(locale, 'account_email_title'),
    `<h2>${esc(t(locale, 'account_email_title'))}</h2>
<p><a href="${base}/account">${esc(t(locale, 'passkeys_back'))}</a></p>
${p.notice ? agentNotice(p.notice) : ''}${p.error ? agentError(p.error) : ''}
${body}`,
  );
}

/**
 * Agent accounts (docs/agent-accounts-plan.md, phase 3). Plain forms, no script.
 */
function AGENT_STYLE() {
  return `<style>${themeRootCss()}
body{max-width:48rem}
.agent-check{display:flex;align-items:center;gap:.5rem;margin:.4rem 0;font-weight:normal}
.agent-check input[type=checkbox],.agent-check input[type=radio]{width:auto;margin:0;flex:none}
.agent-box{border:1px solid var(--tn-border-3);border-radius:.4rem;padding:1rem;margin-top:1.5rem}
.agent-box h3,.agent-box h4{margin-top:0}
.agent-group-box{border:1px solid var(--tn-border);border-radius:.35rem;padding:.5rem .9rem;margin:.4rem 0 1rem}
.agent-group-box legend{padding:0 .3rem}
.agent-state{display:inline-block;padding:.15rem .4rem;border-radius:.25rem;font-size:.8rem;font-weight:600;background:var(--tn-surface-2);color:var(--tn-text-2)}
.agent-state-active{background:var(--tn-success-bg);color:var(--tn-success-text)}
.agent-state-paused{background:var(--tn-warning-bg);color:var(--tn-warning-text)}
.agent-state-expired,.agent-state-admin_disabled{background:var(--tn-danger-bg);color:var(--tn-danger-text)}
.agent-muted{color:var(--tn-muted);font-size:.9rem}
.agent-rows{list-style:none;padding:0;margin:.4rem 0}
.agent-row{margin:.7rem 0}
.agent-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.agent-row-name{display:block}
.agent-row-meta{display:flex;align-items:center;flex-wrap:wrap;gap:.5rem;margin-top:.25rem}
.agent-danger{background:var(--tn-danger)}
</style>`;
}

/** @param {Ctx} ctx @param {string} state */
function agentStateLabel(ctx, state) {
  return t(ctx.locale, `agents_state_${state}`);
}

/** @param {Ctx} ctx @param {string} state */
function agentStateBadge(ctx, state) {
  return `<span class="agent-state agent-state-${esc(state)}">${esc(agentStateLabel(ctx, state))}</span>`;
}

/** @param {Ctx} ctx @param {unknown} date */
function agentDate(ctx, date) {
  if (!date) return '—';
  return new Date(/** @type {string} */ (date)).toLocaleDateString(ctx.locale, {
    day: 'numeric',
    month: 'numeric',
    year: 'numeric',
  });
}

/** @param {string} message */
const agentNotice = (message) =>
  `<p style="color:var(--tn-success-text);background:var(--tn-success-bg);padding:.5rem;border-radius:.3rem;font-size:.9rem">${esc(message)}</p>`;

/** @param {string} message */
const agentError = (message) =>
  `<p style="color:var(--tn-danger-text);background:var(--tn-danger-bg);padding:.5rem;border-radius:.3rem;font-size:.9rem">${esc(message)}</p>`;

/**
 * The "Agents" section of the account page. Shown only when agents are enabled and the person may
 * own agents, or already has some.
 * @param {Ctx} ctx
 * @param {{ basePath: string, csrf: string, items: Array<{ name: string, state: string, disables_at: string | null }>, mayCreate: boolean }} p
 */
export function accountAgentsSection(ctx, p) {
  const { locale } = ctx;
  const rows = p.items.length
    ? `<ul class="agent-rows">${p.items
        .map(
          (a) =>
            `<li class="agent-row"><strong class="agent-row-name">${esc(a.name)}</strong><span class="agent-row-meta">${agentStateBadge(ctx, a.state)}<span class="agent-muted">${esc(t(locale, 'agents_expires'))} ${esc(agentDate(ctx, a.disables_at))}</span></span></li>`,
        )
        .join('')}</ul>`
    : `<p class="agent-muted">${esc(t(locale, 'account_agents_none'))}</p>`;
  return `${AGENT_STYLE()}<div class="agent-box">
<h3>${esc(t(locale, 'account_agents_title'))}</h3>
<p class="agent-muted" style="margin-top:0">${esc(t(locale, 'account_agents_help'))}</p>
${rows}
<p><a href="${esc(p.basePath)}/account/agents">${esc(t(locale, 'account_agents_manage'))}</a>
 · <a href="${esc(p.basePath)}/account/agents/approve">${esc(t(locale, 'agents_approve_link'))}</a></p>
</div>`;
}

/**
 * For a person with no address: one line and a link to the address section, instead of an email
 * check that cannot work.
 * @param {Ctx} ctx
 * @param {string} basePath
 */
function addEmailFirstLine(ctx, basePath) {
  return `<p>${esc(t(ctx.locale, 'account_email_add_first'))} <a href="${esc(basePath)}/account/email">${esc(t(ctx.locale, 'account_email_add_link'))}</a></p>`;
}

/**
 * Plain verify-first block: agent changes need a fresh email code. Posts to the existing verify form.
 * @param {Ctx} ctx
 * @param {{ basePath: string, csrf: string, hasEmail?: boolean, next?: string }} p
 */
function agentVerifyBlock(ctx, p) {
  if (p.hasEmail === false) return addEmailFirstLine(ctx, p.basePath);
  return `<p>${esc(t(ctx.locale, 'agents_verify_first'))}</p>
<form method="post" action="${esc(p.basePath)}/account/verify">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">${p.next ? `<input type="hidden" name="next" value="${esc(p.next)}">` : ''}
<button>${esc(t(ctx.locale, 'send_email_code'))}</button></form>`;
}

/**
 * The agent's own email address: what is set, a request, the code field while one is pending, and
 * removal. Every form carries the owner's CSRF token; request, confirm and remove need a fresh
 * email of the owner (`verify`), so they show the verify block instead.
 * @param {Ctx} ctx
 * @param {{ basePath: string, csrf: string, agent: { id: string }, email?: { address: string | null, pending: string | null }, freshEmail: boolean, hasEmail?: boolean }} p
 * @param {boolean} verify
 */
function agentEmailBox(ctx, p, verify) {
  const { locale } = ctx;
  const base = `${esc(p.basePath)}/account/agents/${esc(p.agent.id)}`;
  const csrf = `<input type="hidden" name="csrf" value="${esc(p.csrf)}">`;
  const address = p.email?.address ?? null;
  const pending = p.email?.pending ?? null;
  // "No address" is hidden while a request is pending: the pending block says what is going on.
  let current = '';
  if (address) current = `<strong style="overflow-wrap:anywhere">${esc(address)}</strong>`;
  else if (!pending)
    current = `<span class="agent-muted">${esc(t(locale, 'agents_email_none'))}</span>`;
  const cancel = `<form method="post" action="${base}/email/cancel" style="display:inline">${csrf}
<button class="alt">${esc(t(locale, 'agents_email_cancel'))}</button></form>`;

  let body;
  if (pending) {
    const confirm = verify
      ? agentVerifyBlock(ctx, p)
      : `<form method="post" action="${base}/email/confirm">${csrf}
<label>${esc(t(locale, 'agents_email_code'))}<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required></label>
<button>${esc(t(locale, 'agents_email_confirm'))}</button></form>`;
    body = `<p>${esc(t(locale, 'agents_email_pending'))}</p>
<p class="agent-muted" style="margin-top:0">${esc(t(locale, 'agents_email_pending_for', { email: pending }))}</p>
${confirm}
<p>${cancel}</p>`;
  } else {
    const request = verify
      ? agentVerifyBlock(ctx, p)
      : `<form method="post" action="${base}/email">${csrf}
<label>${esc(t(locale, address ? 'agents_email_field_new' : 'agents_email_field'))}<input type="email" name="email" maxlength="254" autocomplete="off" required></label>
<button>${esc(t(locale, 'agents_email_request'))}</button></form>`;
    const remove =
      address && !verify
        ? `<form method="post" action="${base}/email/remove" style="margin-top:.8rem">${csrf}
<button class="agent-danger">${esc(t(locale, 'agents_email_remove'))}</button></form>`
        : '';
    body = `${request}${remove}`;
  }
  return `<div class="agent-box">
<h3>${esc(t(locale, 'agents_email_title'))}</h3>
<p class="agent-muted" style="margin-top:0">${esc(t(locale, 'agents_email_help'))}</p>
${current ? `<p>${current}</p>` : ''}
${body}
</div>`;
}

/**
 * Checkboxes for the groups an agent may get. Values are group ids; names are shown.
 * @param {Ctx} ctx
 * @param {Array<{ id: number, name: string }>} assignable
 * @param {string[]} ticked names in effect
 */
function agentGroupCheckboxes(ctx, assignable, ticked) {
  return assignable
    .map(
      (g) =>
        `<label class="agent-check"><input type="checkbox" name="groups" value="${esc(g.id)}"${ticked.includes(g.name) ? ' checked' : ''}><span>${esc(g.name)}</span></label>`,
    )
    .join('\n');
}

/**
 * The list of the owner's agents, with the create form (or why there is none).
 * @param {Ctx} ctx
 * @param {{
 *   basePath: string,
 *   csrf: string,
 *   agents: Array<{ id: string, name: string, address?: string | null, state: string, disables_at: string | null, groups: string[] }>,
 *   assignable: Array<{ id: number, name: string }>,
 *   mayCreate: boolean,
 *   limitReached: boolean,
 *   maxPerOwner: number,
 *   freshEmail: boolean,
 *   hasEmail?: boolean,
 *   notice?: string,
 *   error?: string,
 * }} p
 */
export function agentsListPage(ctx, p) {
  const { locale } = ctx;
  const base = esc(p.basePath);
  const rows = p.agents.length
    ? `<div style="overflow-x:auto"><table style="font-size:.95rem">
<thead><tr><th>${esc(t(locale, 'agents_name'))}</th><th>${esc(t(locale, 'agents_col_state'))}</th><th>${esc(t(locale, 'agents_expires'))}</th><th>${esc(t(locale, 'agents_col_groups'))}</th><th></th></tr></thead>
<tbody>${p.agents
        .map(
          (a) => `<tr>
<td><strong>${esc(a.name)}</strong>${a.address ? `<br><span class="agent-muted">${esc(a.address)}</span>` : ''}</td>
<td>${agentStateBadge(ctx, a.state)}</td>
<td>${esc(agentDate(ctx, a.disables_at))}</td>
<td>${a.groups.length ? a.groups.map((g) => esc(g)).join(', ') : '<span class="agent-muted">—</span>'}</td>
<td style="text-align:right"><a href="${base}/account/agents/${esc(a.id)}">${esc(t(locale, 'agents_open'))}</a></td>
</tr>`,
        )
        .join('')}</tbody></table></div>`
    : `<p class="agent-muted">${esc(t(locale, 'account_agents_none'))}</p>`;

  let createBox;
  if (!p.mayCreate) {
    createBox = `<p>${esc(t(locale, 'agents_cannot_create'))}</p>`;
  } else if (p.limitReached) {
    createBox = `<p>${esc(t(locale, 'agents_limit_reached', { count: String(p.maxPerOwner) }))}</p>`;
  } else if (!p.freshEmail) {
    // After the code, the create form is shown again: the list page, not the account page.
    createBox = agentVerifyBlock(ctx, { ...p, next: 'agents' });
  } else {
    const groupsBlock = p.assignable.length
      ? `<fieldset class="agent-group-box"><legend>${esc(t(locale, 'agents_groups_title'))}</legend>
<p class="agent-muted" style="margin-top:0">${esc(t(locale, 'agents_groups_help'))}</p>
${agentGroupCheckboxes(ctx, p.assignable, [])}
</fieldset>`
      : `<p class="agent-muted">${esc(t(locale, 'agents_no_assignable_groups'))}</p>`;
    createBox = `<p class="agent-muted" style="margin-top:0">${esc(t(locale, 'agents_create_help'))}</p>
<form method="post" action="${base}/account/agents">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<label>${esc(t(locale, 'agents_name'))}<input name="name" maxlength="100" required></label>
<label>${esc(t(locale, 'agents_email_field_optional'))}<input type="email" name="email" maxlength="254" autocomplete="off"></label>
<p class="agent-muted" style="margin-top:0">${esc(t(locale, 'agents_email_help'))}</p>
${groupsBlock}
<button>${esc(t(locale, 'agents_create'))}</button>
</form>`;
  }

  return layout(
    ctx,
    t(locale, 'account_agents_title'),
    `${AGENT_STYLE()}
<h2>${esc(t(locale, 'account_agents_title'))}</h2>
<p><a href="${base}/account">${esc(t(locale, 'agents_back_account'))}</a> · <a href="${base}/account/agents/approve">${esc(t(locale, 'agents_approve_link'))}</a></p>
<p class="agent-muted">${esc(t(locale, 'account_agents_help'))}</p>
${p.notice ? agentNotice(p.notice) : ''}${p.error ? agentError(p.error) : ''}
<div class="agent-box">
<h3>${esc(t(locale, 'agents_list_title'))}</h3>
${rows}
</div>
<div class="agent-box">
<h3>${esc(t(locale, 'agents_new_title'))}</h3>
${createBox}
</div>`,
  );
}

/**
 * One agent: rename, groups, expiry, pause and resume, delete.
 * @param {Ctx} ctx
 * @param {{
 *   basePath: string,
 *   csrf: string,
 *   agent: { id: string, name: string, state: string, admin_locked: boolean, disables_at: string | null, groups: string[], picks: string[] },
 *   email?: { address: string | null, pending: string | null },
 *   assignable: Array<{ id: number, name: string }>,
 *   freshEmail: boolean,
 *   hasEmail?: boolean,
 *   defaultDays: number,
 *   notice?: string,
 *   error?: string,
 * }} p
 */
export function agentEditPage(ctx, p) {
  const { locale } = ctx;
  const { agent } = p;
  const base = `${esc(p.basePath)}/account/agents/${esc(agent.id)}`;
  const csrf = `<input type="hidden" name="csrf" value="${esc(p.csrf)}">`;
  const locked = agent.admin_locked;
  const verify = !p.freshEmail;

  const lockedNotice = locked
    ? `<p class="agent-state agent-state-admin_disabled" style="padding:.5rem .7rem;font-weight:normal">${esc(t(locale, 'agents_locked_notice'))}</p>`
    : '';

  const notInEffect = agent.picks.filter((name) => !agent.groups.includes(name));
  const notInEffectNote = notInEffect.length
    ? `<p class="agent-muted">${esc(t(locale, 'agents_not_in_effect', { groups: notInEffect.join(', ') }))}</p>`
    : '';

  let groupsBox;
  if (verify) {
    groupsBox = agentVerifyBlock(ctx, p);
  } else if (!p.assignable.length) {
    groupsBox = `<p>${esc(t(locale, 'agents_no_assignable_groups'))}</p>${notInEffectNote}`;
  } else {
    groupsBox = `<form method="post" action="${base}/groups">${csrf}
<fieldset class="agent-group-box"><legend class="agent-sr">${esc(t(locale, 'agents_groups_title'))}</legend>
${agentGroupCheckboxes(ctx, p.assignable, agent.groups)}
</fieldset>
<p class="agent-muted" style="margin-top:0">${esc(t(locale, 'agents_groups_help'))}</p>
${notInEffectNote}
<button>${esc(t(locale, 'agents_save_groups'))}</button>
</form>`;
  }

  const emailBox = agentEmailBox(ctx, p, verify);

  let expiryBox = '';
  if (!locked) {
    const renew = verify
      ? agentVerifyBlock(ctx, p)
      : `<form method="post" action="${base}/renew" style="display:inline">${csrf}
<button>${esc(t(locale, 'agents_renew', { days: String(p.defaultDays) }))}</button></form>`;
    let pauseOrResume = '';
    if (agent.state === 'active') {
      pauseOrResume = `<form method="post" action="${base}/pause" style="margin-top:.8rem">${csrf}
<button class="alt">${esc(t(locale, 'agents_pause'))}</button></form>
<p class="agent-muted" style="margin:.3rem 0 0">${esc(t(locale, 'agents_pause_help'))}</p>`;
    } else if (agent.state === 'paused') {
      pauseOrResume = `<form method="post" action="${base}/resume" style="margin-top:.8rem">${csrf}
<button>${esc(t(locale, 'agents_resume'))}</button></form>`;
    }
    expiryBox = `<div class="agent-box">
<h3>${esc(t(locale, 'agents_expiry_title'))}</h3>
<p>${esc(t(locale, 'agents_expires'))}: <strong>${esc(agentDate(ctx, agent.disables_at))}</strong></p>
<p class="agent-muted" style="margin-top:0">${esc(t(locale, 'agents_expiry_help'))}</p>
${renew}
${pauseOrResume}
</div>`;
  }

  const deleteBox = verify
    ? `<div class="agent-box"><h3>${esc(t(locale, 'agents_delete_title'))}</h3>${agentVerifyBlock(ctx, p)}</div>`
    : `<div class="agent-box"><h3>${esc(t(locale, 'agents_delete_title'))}</h3>
<p class="agent-muted" style="margin-top:0">${esc(t(locale, 'agents_delete_help'))}</p>
<form method="post" action="${base}/delete">${csrf}
<label class="agent-check"><input type="checkbox" name="confirm" value="yes" required><span>${esc(t(locale, 'agents_delete_confirm'))}</span></label>
<button class="agent-danger">${esc(t(locale, 'agents_delete'))}</button></form>
</div>`;

  return layout(
    ctx,
    agent.name,
    `${AGENT_STYLE()}
<p><a href="${esc(p.basePath)}/account/agents">${esc(t(locale, 'agents_back_agents'))}</a></p>
<h2 style="overflow-wrap:anywhere">${esc(agent.name)}</h2>
<p>${agentStateBadge(ctx, agent.state)}</p>
${lockedNotice}
${p.notice ? agentNotice(p.notice) : ''}${p.error ? agentError(p.error) : ''}
<div class="agent-box">
<form method="post" action="${base}/rename">${csrf}
<label>${esc(t(locale, 'agents_name'))}<input name="name" value="${esc(agent.name)}" maxlength="100" required></label>
<button>${esc(t(locale, 'agents_save_name'))}</button>
</form>
</div>
<div class="agent-box">
<h3>${esc(t(locale, 'agents_groups_title'))}</h3>
${groupsBox}
</div>
${emailBox}
${expiryBox}
${deleteBox}`,
  );
}

/**
 * Shown to an agent's own browser: the account is managed by its owner. It offers the same
 * sign-out form as the ordinary account page.
 * @param {Ctx} ctx
 * @param {{ ownerName?: string | null, basePath: string, csrf: string }} p
 */
export function agentManagedPage(ctx, p) {
  const { locale } = ctx;
  const owner = p.ownerName
    ? `<p class="agent-muted">${esc(t(locale, 'agents_managed_owner', { name: p.ownerName }))}</p>`
    : '';
  return layout(
    ctx,
    t(locale, 'agents_managed_title'),
    `${AGENT_STYLE()}
<div class="agent-box" style="margin-top:0"><h2 style="margin-top:0">${esc(t(locale, 'agents_managed_title'))}</h2>
<p>${esc(t(locale, 'agents_managed_body'))}</p>${owner}
<form method="post" action="${esc(p.basePath)}/account/logout" style="margin-top:1rem">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<button class="secondary">${esc(t(locale, 'logout_title'))}</button></form>
</div>`,
  );
}

/**
 * A short page with a title, a text and a way back. Used for 404 and refused requests.
 * @param {Ctx} ctx
 * @param {{ title: string, body: string, backHref: string, backLabel: string }} p
 */
export function agentMessagePage(ctx, p) {
  return layout(
    ctx,
    p.title,
    `<div class="error-box"><h2 style="margin-top:0">${esc(p.title)}</h2><p style="margin-bottom:0">${esc(p.body)}</p></div>
<p><a href="${esc(p.backHref)}">${esc(p.backLabel)}</a></p>`,
  );
}

/**
 * The warning that an approval is only for a code the owner expected. Shown on both owner pages.
 * @param {import("../i18n.js").Locale} locale
 */
const agentCaution = (locale) =>
  `<div class="error-box" style="margin:.8rem 0"><p style="margin:0">${esc(t(locale, 'agents_approve_caution'))}</p></div>`;

/**
 * The agent's sign-in page: the application's name, the code in two groups of four, the approval
 * address on a line of its own (so it can be copied), how long the code lives, and a refresh (meta
 * refresh, no script) that also continues the sign-in once approved.
 * @param {Ctx} ctx
 * @param {{ code: string, approvalUrl: string, continueAction: string, clientName: string }} p code already formatted
 */
export function agentLoginCodePage(ctx, p) {
  const { locale } = ctx;
  return layout(
    ctx,
    t(locale, 'agent_login_title'),
    `${AGENT_STYLE()}
<h2 style="margin-top:0">${esc(t(locale, 'agent_login_title'))}</h2>
<p><strong>${esc(t(locale, 'agents_approve_app'))}:</strong> ${esc(p.clientName)}</p>
<p>${esc(t(locale, 'agent_login_instruction'))}</p>
<p class="agent-login-url" style="margin:.2rem 0"><code>${esc(p.approvalUrl)}</code></p>
<p class="agent-login-code" style="font-size:2.4rem;letter-spacing:.12em;font-weight:700;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;margin:.8rem 0">${esc(p.code)}</p>
<p class="agent-muted">${esc(t(locale, 'agent_login_valid'))}</p>
<p class="agent-muted">${esc(t(locale, 'agent_login_waiting'))}</p>
<form method="get" action="${esc(p.continueAction)}"><button>${esc(t(locale, 'continue'))}</button></form>`,
    { refreshSeconds: 5 },
  );
}

/**
 * The request ran out, or was already used. The only way on is a new code.
 * @param {Ctx} ctx
 * @param {{ newCodeAction: string }} p
 */
export function agentLoginExpiredPage(ctx, p) {
  const { locale } = ctx;
  return layout(
    ctx,
    t(locale, 'agent_login_title'),
    `<div class="error-box"><h2 style="margin-top:0">${esc(t(locale, 'agent_login_expired_title'))}</h2><p style="margin-bottom:0">${esc(t(locale, 'agent_login_expired_body'))}</p></div>
<div class="actions" style="margin-top:.8rem"><form method="post" action="${esc(p.newCodeAction)}"><button>${esc(t(locale, 'agent_login_new_code'))}</button></form></div>`,
  );
}

/**
 * A plain message on the agent's sign-in page (no refresh). `otherAction` offers the email form.
 * @param {Ctx} ctx
 * @param {{ title: string, body: string, otherAction?: string }} p
 */
export function agentLoginMessagePage(ctx, p) {
  const { locale } = ctx;
  const other = p.otherAction
    ? `<div class="actions" style="margin-top:.8rem"><form method="post" action="${esc(p.otherAction)}"><button class="alt">${esc(t(locale, 'other_account'))}</button></form></div>`
    : '';
  return layout(
    ctx,
    t(locale, 'agent_login_title'),
    `<div class="error-box"><h2 style="margin-top:0">${esc(p.title)}</h2><p style="margin-bottom:0">${esc(p.body)}</p></div>${other}`,
  );
}

/**
 * The owner's page to type an agent's code.
 * @param {Ctx} ctx
 * @param {{ basePath: string, csrf: string, error?: string, notice?: string }} p
 */
export function agentApproveCodePage(ctx, p) {
  const { locale } = ctx;
  const base = esc(p.basePath);
  return layout(
    ctx,
    t(locale, 'agents_approve_title'),
    `${AGENT_STYLE()}
<h2 style="margin-top:0">${esc(t(locale, 'agents_approve_title'))}</h2>
<p><a href="${base}/account/agents">${esc(t(locale, 'agents_back_agents'))}</a></p>
<p class="agent-muted">${esc(t(locale, 'agents_approve_help'))}</p>
${agentCaution(locale)}
${p.notice ? agentNotice(p.notice) : ''}${p.error ? agentError(p.error) : ''}
<form method="post" action="${base}/account/agents/approve">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<label>${esc(t(locale, 'agents_approve_code'))}<input name="code" maxlength="20" autocomplete="off" autocapitalize="characters" required autofocus></label>
<button>${esc(t(locale, 'agents_approve_next'))}</button>
</form>`,
  );
}

/**
 * The confirmation step: who is asking, how long ago (waitedSeconds is counted by the database,
 * not by this server's clock), and which of the owner's agents to approve.
 * @param {Ctx} ctx
 * @param {{
 *   basePath: string,
 *   csrf: string,
 *   code: string,
 *   client: { name: string, host: string | null },
 *   waitedSeconds: number,
 *   agents: Array<{ id: string, name: string }>,
 * }} p code is the normalised code, sent back in a hidden field only
 */
export function agentApproveConfirmPage(ctx, p) {
  const { locale } = ctx;
  const base = esc(p.basePath);
  const minutes = Math.floor(Math.max(0, p.waitedSeconds) / 60);
  const when =
    minutes < 1
      ? t(locale, 'agents_approve_ago_under_minute')
      : t(locale, 'agents_approve_ago_minutes', { n: String(minutes) });
  const host = p.client.host
    ? `<p class="agent-muted" style="margin:.2rem 0">${esc(t(locale, 'agents_approve_host'))}: ${esc(p.client.host)}</p>`
    : '';
  // One form: the radio buttons, the hidden fields and the submit button must all be inside it.
  const picks = p.agents.length
    ? `<form method="post" action="${base}/account/agents/approve/confirm">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<input type="hidden" name="code" value="${esc(p.code)}">
<fieldset class="agent-group-box"><legend>${esc(t(locale, 'agents_approve_pick'))}</legend>
${p.agents
  .map(
    (a, i) =>
      `<label class="agent-check"><input type="radio" name="agent" value="${esc(a.id)}"${p.agents.length === 1 && i === 0 ? ' checked' : ''} required><span>${esc(a.name)}</span></label>`,
  )
  .join('\n')}
</fieldset>
<p class="agent-muted">${esc(t(locale, 'agents_approve_warning'))}</p>
${agentCaution(locale)}
<button>${esc(t(locale, 'agents_approve_submit'))}</button>
</form>`
    : `<p>${esc(t(locale, 'agents_approve_no_agents'))}</p>
<p><a href="${base}/account/agents">${esc(t(locale, 'agents_create'))}</a></p>`;
  return layout(
    ctx,
    t(locale, 'agents_approve_title'),
    `${AGENT_STYLE()}
<h2 style="margin-top:0">${esc(t(locale, 'agents_approve_confirm_title'))}</h2>
<div class="agent-box" style="margin-top:0">
<p style="margin-top:0"><strong>${esc(t(locale, 'agents_approve_app'))}:</strong> ${esc(p.client.name)}</p>
${host}
<p class="agent-muted" style="margin:.2rem 0">${esc(t(locale, 'agents_approve_when'))}: ${esc(when)}</p>
</div>
${picks}
<p><a href="${base}/account/agents/approve">${esc(t(locale, 'agents_approve_other_code'))}</a></p>`,
  );
}

/**
 * Shown after an approval. The agent's own page continues by itself.
 * @param {Ctx} ctx
 * @param {{ basePath: string }} p
 */
export function agentApproveDonePage(ctx, p) {
  const { locale } = ctx;
  return layout(
    ctx,
    t(locale, 'agents_approve_done_title'),
    `${AGENT_STYLE()}
<h2 style="margin-top:0">${esc(t(locale, 'agents_approve_done_title'))}</h2>
${agentNotice(t(locale, 'agents_approve_done'))}
<p><a href="${esc(p.basePath)}/account/agents">${esc(t(locale, 'agents_back_agents'))}</a></p>`,
  );
}

/**
 * @param {Ctx} ctx
 * @param {{
 *   basePath: string,
 *   email: string | null,
 *   canAddEmail?: boolean,
 *   emailNotice?: string,
 *   displayName: string,
 *   title?: string | null,
 *   phoneNumber?: string | null,
 *   profilePhoto?: string | null,
 *   profileNotice?: string,
 *   status?: string,
 *   isActive?: boolean,
 *   activatesAt?: string | Date | null,
 *   disablesAt?: string | Date | null,
 *   groups: string[],
 *   totpEnabled: boolean,
 *   freshEmail: boolean,
 *   hasEmail?: boolean,
 *   csrf: string,
 *   apps?: Array<{
 *     clientId: string,
 *     clientName: string,
 *     scopes: string[],
 *     resources?: Array<{ address: string, label: string, detail: string }>,
 *     issuedAt?: string | null,
 *     isMcp?: boolean,
 *     adminMcp?: boolean,
 *     identityChosen?: boolean,
 *   }>,
 *   isStaff?: boolean,
 *   appNotice?: string,
 *   mcp?: {
 *     fixedTimeRunning: boolean,
 *     remainingMinutes: number,
 *     listLocked: boolean,
 *     canRunChanges: boolean,
 *     commitList: any[],
 *     notice?: string,
 *     error?: string,
 *   } | null,
 *   mcpIdentities?: {
 *     subjects: McpSubject[],
 *     clients: McpClientOption[],
 *     users: DirectoryUser[],
 *   } | null,
 *   agents?: { items: Array<{ name: string, state: string, disables_at: string | null }>, mayCreate: boolean } | null,
 *   passkeys?: { count: number },
 *   secondPasskey?: boolean,
 *   invitations?: { pendingCount: number },
 *   deleteOwn?: boolean,
 *   pendingApproval?: boolean,
 *   adminUsers?: {
 *     users: DirectoryUser[],
 *     selectedUser: DirectoryUser | null,
 *     selectedGroups: Array<{ name: string }>,
 *     allGroups: Array<{ name: string }>,
 *     userSearch?: string,
 *     notice?: string,
 *     error?: string,
 *   } | null,
 * }} p
 */
export function accountPage(ctx, p) {
  const { locale } = ctx;
  const statusText = p.totpEnabled
    ? t(locale, 'account_totp_enabled')
    : t(locale, 'account_totp_disabled');
  // An account without an address has no TOTP (it needs the address), so neither the row nor the
  // "add an address first" line is shown for it; the address row above already links to adding one.
  let totpAction = '';
  if (p.email == null) {
    // No address: nothing to show here.
  } else if (!p.freshEmail) {
    totpAction = `<p>${esc(t(locale, 'account_totp_verify_first'))}</p>
<form method="post" action="${esc(p.basePath)}/account/verify">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<button>${esc(t(locale, 'send_email_code'))}</button></form>`;
  } else if (p.totpEnabled) {
    totpAction = `<form method="post" action="${esc(p.basePath)}/account/totp/disable">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<button class="alt">${esc(t(locale, 'account_totp_disable'))}</button></form>`;
  } else {
    totpAction = `<form method="post" action="${esc(p.basePath)}/account/totp/start">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<button>${esc(t(locale, 'account_totp_setup'))}</button></form>`;
  }
  let groupsHtml = '';
  if (p.groups.length > 0) {
    const sorted = [...p.groups].sort((a, b) => a.localeCompare(b, locale));
    if (sorted.length <= 5) {
      groupsHtml = sorted.map((g) => `<div>${esc(g)}</div>`).join('');
    } else {
      const first5 = sorted
        .slice(0, 5)
        .map((g) => `<div>${esc(g)}</div>`)
        .join('');
      const rest = sorted
        .slice(5)
        .map((g) => `<div>${esc(g)}</div>`)
        .join('');
      const moreText = t(locale, 'account_groups_see_more', { count: String(sorted.length - 5) });
      groupsHtml = `${first5}<details style="margin-top:.3rem"><summary style="cursor:pointer;color:var(--tn-primary);font-size:.9rem">${esc(moreText)}</summary><div style="margin-top:.2rem">${rest}</div></details>`;
    }
  }
  const groupsRow = p.groups.length
    ? `<tr><th>${esc(t(locale, 'account_groups'))}</th><td>${groupsHtml}</td></tr>`
    : '';

  // Staged changes are reviewed and run on the Changes page; the account page only summarises them.
  let mcpSection = '';
  if (p.mcp) {
    const waiting = p.mcp.commitList.length;
    const link = `${esc(p.basePath)}/account/changes`;
    mcpSection = `<div style="border:1px solid var(--tn-border-3);border-radius:.4rem;padding:1rem;margin-top:1.5rem">
<h3 style="margin-top:0">${esc(t(locale, 'account_mcp_title'))}</h3>
<p style="margin:.3rem 0"><strong>${esc(t(locale, 'account_mcp_waiting', { count: String(waiting) }))}</strong></p>
<p style="margin:.5rem 0 0"><a href="${link}">${esc(t(locale, 'account_mcp_review'))}</a></p>
</div>`;
  }

  const apps = p.apps ?? [];
  const appNoticeBanner = p.appNotice
    ? `<p style="color:var(--tn-success-text);background:var(--tn-success-bg);padding:.5rem;border-radius:.3rem;font-size:.9rem">${esc(p.appNotice)}</p>`
    : '';

  // Scope names in plain words. openid is left out, and mcp shows through the addresses instead.
  const SCOPE_WORDS = new Map([
    ['email', 'account_apps_scope_email'],
    ['profile', 'account_apps_scope_profile'],
    ['phone', 'account_apps_scope_phone'],
    ['groups', 'account_apps_scope_groups'],
    ['offline_access', 'account_apps_scope_offline'],
  ]);
  /** @param {string} scope */
  const scopeWord = (scope) => {
    const key = SCOPE_WORDS.get(scope);
    return key ? t(locale, key) : scope;
  };
  /** @param {string | null} iso */
  const signedInText = (iso) => {
    const date = iso ? new Date(iso) : null;
    return date && !Number.isNaN(date.getTime())
      ? date.toLocaleDateString(locale, { day: 'numeric', month: 'numeric', year: 'numeric' })
      : '—';
  };

  let appsContent;
  if (apps.length === 0) {
    appsContent = `<p style="color:var(--tn-muted-3);font-size:.9rem">${esc(t(locale, 'account_apps_none'))}</p>`;
  } else {
    const rows = apps
      .map((app) => {
        const idSubtitle =
          app.clientName !== app.clientId
            ? `<br><small style="color:var(--tn-muted-3)">${esc(app.clientId)}</small>`
            : '';
        const mcpBadge = app.isMcp
          ? ` <span style="display:inline-block;padding:.1rem .3rem;border-radius:.2rem;font-size:.7rem;font-weight:600;background:var(--tn-info-bg);color:var(--tn-info-text)">MCP</span>`
          : '';
        const items = [
          ...app.scopes
            .filter((s) => s !== 'openid' && s !== 'mcp')
            .map((s) => `<li>${esc(scopeWord(s))}</li>`),
          ...(app.resources ?? []).map(
            (r) =>
              `<li>${esc(r.label)}${r.detail && r.detail !== r.label ? `<br><small style="color:var(--tn-muted-3)">${esc(r.detail)}</small>` : ''}</li>`,
          ),
        ];
        const accessHtml = items.length
          ? `<ul style="margin:0;padding-left:1.1rem;font-size:.9rem">${items.join('')}</ul>`
          : `<small style="color:var(--tn-muted-3)">${esc(t(locale, 'account_apps_signin_only'))}</small>`;
        // Names are chosen on the MCP identities page, for staff only (it answers 403 to others).
        const identityLink =
          app.adminMcp && p.isStaff
            ? `<p style="margin:.4rem 0 0;font-size:.85rem"><a href="${esc(p.basePath)}/account/mcp-identities">${esc(t(locale, 'account_apps_identity_link'))}</a>${
                app.identityChosen === false
                  ? `<br><small class="hint">${esc(t(locale, 'account_apps_never_chosen'))}</small>`
                  : ''
              }</p>`
            : '';
        return `<tr>
<td data-label="${esc(t(locale, 'account_apps_app'))}"><strong>${esc(app.clientName)}</strong>${mcpBadge}${idSubtitle}</td>
<td data-label="${esc(t(locale, 'account_apps_access'))}">${accessHtml}${identityLink}</td>
<td data-label="${esc(t(locale, 'account_apps_signed_in'))}"><small>${esc(signedInText(app.issuedAt ?? null))}</small></td>
<td style="text-align:right">
<form method="post" action="${esc(p.basePath)}/account/apps/revoke" style="display:inline">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<input type="hidden" name="clientId" value="${esc(app.clientId)}">
<button class="alt" style="padding:.3rem .6rem;font-size:.85rem">${esc(t(locale, 'account_apps_revoke'))}</button>
</form>
</td>
</tr>`;
      })
      .join('\n');

    appsContent = `<style>
.apps-table th{overflow-wrap:normal;word-break:normal}
@media (max-width:600px){
.apps-table,.apps-table tbody,.apps-table tr,.apps-table td{display:block;width:100%}
.apps-table thead{display:none}
.apps-table tr{border-bottom:1px solid var(--tn-border-4);padding:.5rem 0}
.apps-table td{border:0;padding:.15rem 0;overflow-wrap:break-word}
.apps-table td[data-label]::before{content:attr(data-label);display:block;font-size:.75rem;color:var(--tn-muted-2);text-transform:uppercase;letter-spacing:.02em}
.apps-table td[style]{text-align:left!important;padding-top:.4rem}
}
</style>
<div style="overflow-x:auto">
<table class="apps-table" style="width:100%;font-size:.9rem">
<thead>
<tr>
<th>${esc(t(locale, 'account_apps_app'))}</th>
<th>${esc(t(locale, 'account_apps_access'))}</th>
<th>${esc(t(locale, 'account_apps_signed_in'))}</th>
<th></th>
</tr>
</thead>
<tbody>
${rows}
</tbody>
</table>
</div>`;
  }

  // The general link to the MCP identities page is for staff only.
  const identitiesLink = p.isStaff
    ? `<p><a href="${esc(p.basePath)}/account/mcp-identities">${esc(t(locale, 'account_mcp_link'))}</a></p>`
    : '';
  const appsSection = `<div style="border:1px solid var(--tn-border-3);border-radius:.4rem;padding:1rem;margin-top:1.5rem">
<h3 style="margin-top:0">${esc(t(locale, 'account_apps_title'))}</h3>
<p style="color:var(--tn-muted-3);font-size:.9rem;margin:.3rem 0 .8rem">${esc(t(locale, 'account_apps_intro'))}</p>
${appNoticeBanner}
${appsContent}
${identitiesLink}
</div>`;

  let mcpIdentitiesSection = '';
  if (p.mcpIdentities) {
    const { subjects = [], users = [], clients = [] } = p.mcpIdentities;
    const clientOptions = clients
      .map(
        (c) =>
          `<option value="${esc(c.auth_kind)}|${esc(c.auth_client_key)}">${esc(c.label)}</option>`,
      )
      .join('');
    const userDatalistOptions = users
      .map(
        (u) =>
          `<option value="${esc(u.email || u.id)}">${esc(u.display_name || u.email || u.id)}${u.email ? ` (${esc(u.email)})` : ''}</option>`,
      )
      .join('\n');

    const allActiveRefs = [];
    for (const s of subjects) {
      const sLabel = s.display_name || s.label || s.email || s.subject_id;
      for (const r of s.refs || []) {
        if (!r.revoked_at && new Date(r.expires_at).getTime() > Date.now()) {
          allActiveRefs.push({
            subjectLabel: sLabel,
            handle: r.handle,
            client: r.auth_client_key || r.auth_kind,
            expiresAt: r.expires_at,
          });
        }
      }
    }

    let activeRefsTable;
    if (allActiveRefs.length === 0) {
      activeRefsTable = `<p style="color:var(--tn-muted);font-size:.85rem;margin:.5rem 0">No active temporary references.</p>`;
    } else {
      const rows = allActiveRefs
        .map((r) => {
          const diffHours = Math.max(
            0,
            Math.round((new Date(r.expiresAt).getTime() - Date.now()) / (1000 * 60 * 60)),
          );
          return `<tr>
<td><strong>${esc(r.subjectLabel)}</strong></td>
<td><code>ref:${esc(r.handle)}</code> <button type="button" class="copy-btn" data-copy="ref:${esc(r.handle)}" aria-label="Copy reference ref:${esc(r.handle)}">📋 Copy</button></td>
<td><small style="color:var(--tn-muted)">${esc(r.client)}</small></td>
<td><small style="color:var(--tn-muted)">${diffHours}h left</small></td>
</tr>`;
        })
        .join('\n');

      activeRefsTable = `<div style="overflow-x:auto;margin-top:.5rem">
<table class="compact-table">
<thead><tr><th>Subject</th><th>Reference</th><th>Credential</th><th>Expires</th></tr></thead>
<tbody>${rows}</tbody>
</table>
</div>`;
    }

    mcpIdentitiesSection = `<div style="border:1px solid var(--tn-border-3);border-radius:.4rem;padding:1rem;margin-top:1.5rem">
<div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:.5rem">
<h3 style="margin:0">MCP Pseudonyms & References</h3>
<a href="${esc(p.basePath)}/account/mcp-identities" style="font-size:.85rem;font-weight:600">Open full MCP directory & settings →</a>
</div>
<p style="color:var(--tn-muted);font-size:.85rem;margin:.4rem 0">${esc(REFERENCES_NOTE)}</p>
<p class="reminder" role="note" style="font-size:.85rem;margin:.4rem 0">${esc(LABELS_REMINDER)}</p>

<div style="background:var(--tn-surface);border:1px solid var(--tn-border);border-radius:.4rem;padding:1rem;margin:1rem 0">
  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:.5rem;margin-bottom:.5rem">
    <strong style="font-size:1rem">⚡ Quick Bulk Reference Creator</strong>
    <span style="font-size:.8rem;color:var(--tn-muted)">Type user emails/names & press Enter</span>
  </div>
  <div style="display:flex;gap:.5rem;flex-wrap:wrap;margin-bottom:.5rem">
    <div style="flex:1;min-width:14rem">
      <label style="font-size:.8rem;color:var(--tn-muted-2);display:block;margin-bottom:.2rem">MCP Credential</label>
      <select id="quick-bulk-cred" style="width:100%;padding:.45rem;font:inherit;border-radius:.3rem;border:1px solid var(--tn-border)">${clientOptions}</select>
    </div>
    <div style="flex:2;min-width:18rem">
      <label style="font-size:.8rem;color:var(--tn-muted-2);display:block;margin-bottom:.2rem">Type User (Enter to add)</label>
      <input id="quick-bulk-input" list="quick-bulk-users-dl" placeholder="Type email or name, then press Enter..." autocomplete="off" style="margin:0;padding:.45rem;border:1px solid var(--tn-border);border-radius:.3rem">
      <datalist id="quick-bulk-users-dl">${userDatalistOptions}</datalist>
    </div>
  </div>
  <div style="margin-bottom:.6rem">
    <label style="font-size:.8rem;color:var(--tn-muted-2);display:block;margin-bottom:.2rem">Recipients / Subjects to create refs for:</label>
    <div id="quick-bulk-chips" class="chip-container">
      <span style="color:var(--tn-border-2);font-size:.85rem;padding:.2rem">Type email or name, then press Enter...</span>
    </div>
  </div>
  <div style="display:flex;gap:.5rem;align-items:center;flex-wrap:wrap">
    <button type="button" id="quick-bulk-btn" data-csrf="${esc(p.csrf)}" data-basepath="${esc(p.basePath)}" style="background:var(--tn-info);font-weight:600;padding:.5rem 1rem">⚡ Create Refs & Copy to Clipboard</button>
    <button type="button" id="quick-bulk-clear" class="secondary" style="font-size:.85rem">Clear</button>
    <span style="font-size:.75rem;color:var(--tn-muted)">Shortcut: press <strong>Ctrl+Enter</strong> anytime</span>
  </div>
  <div id="quick-bulk-banner" style="display:none;margin-top:.75rem;padding:.75rem;border-radius:.35rem;background:var(--tn-success-bg);border:1px solid var(--tn-success-border);color:var(--tn-success-text)"></div>
</div>

<h4 style="margin:1rem 0 .4rem 0">Active References (${allActiveRefs.length})</h4>
${activeRefsTable}
</div>`;
  }

  let adminSection = '';
  if (p.adminUsers) {
    const { adminUsers } = p;
    const adminNoticeBanner = adminUsers.notice
      ? `<p style="color:var(--tn-success-text);background:var(--tn-success-bg);padding:.5rem;border-radius:.3rem;font-size:.9rem">${esc(adminUsers.notice)}</p>`
      : '';
    const adminErrorBanner = adminUsers.error
      ? `<p style="color:var(--tn-danger-text);background:var(--tn-danger-bg);padding:.5rem;border-radius:.3rem;font-size:.9rem">${esc(adminUsers.error)}</p>`
      : '';

    const userDatalistOptions = (adminUsers.users || [])
      .map(
        (u) =>
          `<option value="${esc(u.email || u.id)}">${esc(u.display_name || u.email || u.id)}${u.email ? ` (${esc(u.email)})` : ''}</option>`,
      )
      .join('\n');

    const allGroupDatalistOptions = (adminUsers.allGroups || [])
      .map((g) => `<option value="${esc(g.name)}"></option>`)
      .join('\n');

    let userDetail = '';
    if (adminUsers.selectedUser) {
      const u = adminUsers.selectedUser;
      const groups = adminUsers.selectedGroups || [];
      const groupItems = groups.length
        ? groups
            .map(
              (g) => `<li style="display:flex;align-items:center;gap:.5rem;margin:.3rem 0">
<code>${esc(g.name)}</code>
<form method="post" action="${esc(p.basePath)}/account/admin/groups/remove" style="display:inline;margin:0">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<input type="hidden" name="userId" value="${esc(u.id)}">
<input type="hidden" name="groupName" value="${esc(g.name)}">
<input type="hidden" name="userSearch" value="${esc(adminUsers.userSearch || '')}">
<button class="secondary" style="padding:.15rem .4rem;font-size:.75rem">✕ ${esc(t(locale, 'account_admin_users_delete'))}</button>
</form>
</li>`,
            )
            .join('\n')
        : `<li style="color:var(--tn-muted-3)"><em>${esc(t(locale, 'account_admin_users_no_groups'))}</em></li>`;

      userDetail = `<div style="background:var(--tn-surface-4);border:1px solid var(--tn-border-4);border-radius:.4rem;padding:1rem;margin-top:1rem">
<h4 style="margin:0 0 .5rem 0">${esc(u.display_name || u.email || u.id)} ${u.email ? `<small style="color:var(--tn-muted-3);font-weight:normal">(${esc(u.email)})</small>` : ''}</h4>
<p style="margin:.3rem 0"><strong>${esc(t(locale, 'account_admin_users_groups'))}:</strong></p>
<ul style="list-style:none;padding:0;margin:.5rem 0">
${groupItems}
</ul>
<form method="post" action="${esc(p.basePath)}/account/admin/groups/add" style="display:flex;gap:.5rem;align-items:center;margin-top:.8rem">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<input type="hidden" name="userId" value="${esc(u.id)}">
<input type="hidden" name="userSearch" value="${esc(adminUsers.userSearch || '')}">
<input type="text" name="groupName" list="admin-all-groups-datalist" placeholder="${esc(t(locale, 'account_admin_users_add_placeholder'))}" style="width:180px;padding:.3rem .5rem;font-size:.85rem" required pattern="^[a-zA-Z0-9_\\u00c0-\\u017e]+([./:@_-][a-zA-Z0-9_\\u00c0-\\u017e*]+)*$">
<datalist id="admin-all-groups-datalist">
${allGroupDatalistOptions}
</datalist>
<button class="alt" style="padding:.3rem .6rem;font-size:.85rem">${esc(t(locale, 'account_admin_users_add_button'))}</button>
</form>
</div>`;
    } else if (adminUsers.userSearch) {
      userDetail = `<p style="color:var(--tn-muted-3);font-size:.9rem;margin-top:.5rem"><em>${esc(t(locale, 'account_admin_users_not_found', { query: adminUsers.userSearch }))}</em></p>`;
    }

    adminSection = `<div style="border:1px solid var(--tn-border-3);border-radius:.4rem;padding:1rem;margin-top:1.5rem">
<h3 style="margin-top:0">${esc(t(locale, 'account_admin_users_title'))}</h3>
${adminNoticeBanner}
${adminErrorBanner}
<form method="get" action="${esc(p.basePath)}/account" style="display:flex;gap:.5rem;align-items:center">
<input type="text" name="user_search" list="admin-users-datalist" placeholder="${esc(t(locale, 'account_admin_users_search_placeholder'))}" value="${esc(adminUsers.userSearch || '')}" style="flex:1" autocomplete="off">
<datalist id="admin-users-datalist">
${userDatalistOptions}
</datalist>
<button class="alt" style="padding:.4rem .8rem">${esc(t(locale, 'account_admin_users_find'))}</button>
${adminUsers.userSearch ? `<a href="${esc(p.basePath)}/account" style="font-size:.85rem;color:var(--tn-muted-3);text-decoration:none">${esc(t(locale, 'account_admin_users_clear'))}</a>` : ''}
</form>
${userDetail}
</div>`;
  }

  const statusBadge =
    p.isActive !== false
      ? `<span style="display:inline-block;padding:.2rem .4rem;border-radius:.25rem;font-size:.8rem;font-weight:600;background:var(--tn-success-bg);color:var(--tn-success-text)">${esc(t(locale, 'account_status_active'))}</span>`
      : `<span style="display:inline-block;padding:.2rem .4rem;border-radius:.25rem;font-size:.8rem;font-weight:600;background:var(--tn-warning-bg);color:var(--tn-warning-text)">${esc(t(locale, 'account_status_inactive'))}</span>`;

  const titleRow = `<tr><th>${esc(t(locale, 'title'))}</th><td>${esc(p.title || '—')}</td></tr>`;
  const phoneRow = `<tr><th>${esc(t(locale, 'phone_number'))}</th><td>${esc(p.phoneNumber || '—')}</td></tr>`;
  const statusRow = `<tr><th>${esc(t(locale, 'account_status'))}</th><td>${statusBadge}</td></tr>`;
  const profileNotice = p.profileNotice
    ? `<p style="color:var(--tn-success-text);background:var(--tn-success-bg);padding:.5rem;border-radius:.3rem;font-size:.9rem">${esc(p.profileNotice)}</p>`
    : '';
  const initials = profileInitials(p.displayName);
  // The avatar keeps its size in a flex row on phones (flex-shrink 0), or it turns into an oval.
  const profilePhotoHtml = p.profilePhoto
    ? `<img src="${esc(p.profilePhoto)}" alt="${esc(p.displayName)}" width="128" height="128" style="flex-shrink:0;width:128px;height:128px;object-fit:cover;border-radius:50%;border:1px solid var(--tn-border)">`
    : `<div role="img" aria-label="${esc(p.displayName)}" style="flex-shrink:0;width:128px;height:128px;border-radius:50%;background:var(--tn-primary);display:flex;align-items:center;justify-content:center;color:var(--tn-primary-on);font-size:3rem;font-weight:700;letter-spacing:.05em;border:1px solid var(--tn-border)">${esc(initials)}</div>`;
  const removeProfilePhoto = p.profilePhoto
    ? `<form method="post" action="${esc(p.basePath)}/account/profile-photo/remove" style="margin:.6rem 0 0">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<button class="secondary">${esc(t(locale, 'account_profile_photo_remove'))}</button>
</form>`
    : '';
  const profilePhotoSection = `<div style="display:flex;flex-wrap:wrap;gap:1rem;align-items:flex-start;margin:1rem 0">
${profilePhotoHtml}
<div>
<strong>${esc(t(locale, 'account_profile_photo'))}</strong>
<form method="post" action="${esc(p.basePath)}/account/profile-photo" enctype="multipart/form-data" style="margin-top:.5rem;max-width:100%">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<input type="file" name="photo" accept="image/jpeg,image/png,image/gif,image/webp" required style="max-width:18rem">
<button>${esc(t(locale, 'account_profile_photo_upload'))}</button>
</form>
<small style="color:var(--tn-muted-3)">${esc(t(locale, 'account_profile_photo_help'))}</small>
${removeProfilePhoto}
</div>
</div>`;

  let lifecycleRows = '';
  if (p.activatesAt) {
    lifecycleRows += `<tr><th>${esc(t(locale, 'account_activates_at'))}</th><td>${esc(new Date(p.activatesAt).toLocaleString(locale))}</td></tr>`;
  }
  if (p.disablesAt) {
    lifecycleRows += `<tr><th>${esc(t(locale, 'account_disables_at'))}</th><td>${esc(new Date(p.disablesAt).toLocaleString(locale))}</td></tr>`;
  }

  // A person waiting for approval reads that instead of the disabled text (docs/invitations-plan.md).
  const noticeKey = p.pendingApproval
    ? 'account_pending_notice'
    : p.isActive === false
      ? 'account_inactive_notice'
      : '';
  const inactiveNotice = noticeKey
    ? `<div style="background:var(--tn-warning-bg);color:var(--tn-warning-text);border:1px solid var(--tn-warning-bg);padding:.8rem 1rem;border-radius:.4rem;margin:1rem 0">${esc(t(locale, noticeKey))}</div>`
    : '';

  return layout(
    ctx,
    t(locale, 'account_title'),
    `<h2>${esc(t(locale, 'account_title'))}</h2>
${inactiveNotice}
${p.emailNotice ? agentNotice(p.emailNotice) : ''}
${profileNotice}
${profilePhotoSection}
<style>${themeRootCss()}
.acct-table th{overflow-wrap:normal;word-break:normal}
@media (max-width:600px){
.acct-table,.acct-table tbody,.acct-table tr,.acct-table th,.acct-table td{display:block;width:100%}
.acct-table tr{border-bottom:1px solid var(--tn-border-4);padding:.3rem 0}
.acct-table th,.acct-table td{border:0;padding:.1rem 0}
.acct-table th{color:var(--tn-muted-2);font-size:.85rem;padding-top:.4rem}
.acct-table td{overflow-wrap:break-word}
}
</style>
<table class="acct-table">
<tr><th>${esc(t(locale, 'name'))}</th><td>${esc(p.displayName)}</td></tr>
<tr><th>${esc(t(locale, 'email'))}</th><td>${p.email ? esc(p.email) : `${esc(t(locale, 'account_email_none'))}${p.canAddEmail ? ` · <a href="${esc(p.basePath)}/account/email">${esc(t(locale, 'account_address_add_link'))}</a>` : ''}`}</td></tr>
${titleRow}
${phoneRow}
${statusRow}
${lifecycleRows}
${groupsRow}
${p.email == null ? '' : `<tr><th>${esc(t(locale, 'account_totp_title'))}</th><td>${esc(statusText)}</td></tr>`}${p.passkeys ? `<tr><th>${esc(t(locale, 'passkeys_title'))}</th><td>${esc(String(p.passkeys.count))} · <a href="${esc(p.basePath)}/account/passkeys">${esc(t(locale, 'passkeys_manage'))}</a></td></tr>` : ''}
</table>
${p.secondPasskey ? secondPasskeyBlock(ctx, p.basePath) : ''}
${p.isActive !== false && p.agents ? accountAgentsSection(ctx, { basePath: p.basePath, csrf: p.csrf, items: p.agents.items, mayCreate: p.agents.mayCreate }) : ''}
${
  p.isActive !== false && p.invitations
    ? `<div class="agent-box">
<h3>${esc(t(locale, 'account_invitations_title'))}</h3>
<p class="agent-muted" style="margin-top:0">${esc(t(locale, 'account_invitations_help'))}</p>
${p.invitations.pendingCount ? `<p>${esc(t(locale, 'account_invitations_waiting', { count: String(p.invitations.pendingCount) }))}</p>` : ''}
<p><a href="${esc(p.basePath)}/account/invitations">${esc(t(locale, 'account_invitations_manage'))}</a></p>
</div>`
    : ''
}
${p.isActive !== false ? appsSection : ''}
${p.isActive !== false ? mcpSection : ''}
${p.isActive !== false ? mcpIdentitiesSection : ''}
${p.isActive !== false ? adminSection : ''}
${p.deleteOwn ? `<p><a href="${esc(p.basePath)}/account/delete">${esc(t(locale, 'account_delete_link'))}</a></p>` : ''}
<div class="actions" style="margin-top:1.5rem">
${totpAction}
<form method="post" action="${esc(p.basePath)}/account/logout">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<button class="secondary">${esc(t(locale, 'logout_title'))}</button></form>
</div>
${p.mcpIdentities ? mcpScriptAndStyles() : ''}`,
  );
}

/**
 * @param {Ctx} ctx
 * @param {{
 *   action: string,
 *   cancelHref: string,
 *   qrUrl: string,
 *   secret: string,
 *   csrf: string,
 *   error?: string,
 * }} p
 */
export function accountTotpSetupPage(ctx, p) {
  const { locale } = ctx;
  return layout(
    ctx,
    t(locale, 'account_totp_title'),
    `<h2>${esc(t(locale, 'account_totp_title'))}</h2>
<p>${esc(t(locale, 'account_totp_scan'))}</p>
<p><img src="${esc(p.qrUrl)}" alt="QR" width="200" height="200"></p>
<p><strong>${esc(t(locale, 'account_totp_secret'))}:</strong> <code>${esc(p.secret)}</code></p>
<p>${esc(t(locale, 'account_totp_confirm'))}</p>
<form method="post" action="${esc(p.action)}">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<label>${esc(t(locale, 'code'))}<input name="code" inputmode="numeric" pattern="[0-9]{6}" autocomplete="one-time-code" required autofocus></label>
${errorLine(p.error ?? '', ctx)}<button>${esc(t(locale, 'continue'))}</button></form>
<p><a href="${esc(p.cancelHref)}">${esc(t(locale, 'account_cancel'))}</a></p>`,
  );
}

function mcpScriptAndStyles() {
  return `<style>${themeRootCss()}
body{max-width:64rem}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}
.copy-btn{font:inherit;padding:.2rem .45rem;font-size:.75rem;border-radius:.25rem;cursor:pointer;background:var(--tn-surface-3);color:var(--tn-text);border:1px solid var(--tn-border);display:inline-flex;align-items:center;gap:.25rem;transition:background-color .15s,border-color .15s}
.copy-btn:hover{background:var(--tn-border)}
.copy-btn.copied{background:var(--tn-success-bg) !important;color:var(--tn-success-text) !important;border-color:var(--tn-success-border) !important}
.chip-container{display:flex;flex-wrap:wrap;gap:.35rem;padding:.4rem;border:1px solid var(--tn-border);border-radius:.35rem;background:var(--tn-white);min-height:2.5rem;align-items:center}
.chip{display:inline-flex;align-items:center;gap:.35rem;background:var(--tn-surface-2);color:var(--tn-text-2);padding:.2rem .5rem;border-radius:1rem;font-size:.8rem;border:1px solid var(--tn-surface-3)}
.chip-remove{background:none;border:none;color:var(--tn-border-2);cursor:pointer;padding:0;font-size:.95rem;line-height:1}
.chip-remove:hover{color:var(--tn-danger-text)}
.compact-table{width:100%;border-collapse:collapse;font-size:.85rem;margin-top:.5rem}
.compact-table th{background:var(--tn-surface);border-bottom:2px solid var(--tn-border);padding:.4rem .5rem;text-align:left}
.compact-table td{padding:.4rem .5rem;border-bottom:1px solid var(--tn-surface-3);vertical-align:top}
.badge{display:inline-block;padding:.15rem .35rem;border-radius:.25rem;font-size:.7rem;font-weight:600}
.badge-blue{background:var(--tn-info-bg);color:var(--tn-info)}
.badge-gray{background:var(--tn-surface-2);color:var(--tn-muted-2)}
.badge-green{background:var(--tn-success-bg);color:var(--tn-success-text)}
.reminder{background:var(--tn-warning-bg);border:1px solid var(--tn-warning-border);border-radius:.4rem;padding:.6rem .75rem;font-size:.9rem;margin:.5rem 0 .75rem;color:var(--tn-warning-text)}
.hint{font-size:.78rem;color:var(--tn-muted);margin:.2rem 0 .4rem}
.label-block{border:1px solid var(--tn-surface-3);border-radius:.3rem;padding:.4rem .5rem;margin:.3rem 0;background:var(--tn-white)}
.label-head{display:flex;flex-wrap:wrap;align-items:center;gap:.35rem}
.label-head code{overflow-wrap:anywhere}
.label-forms{font-size:.8rem;color:var(--tn-muted-2);margin-top:.2rem;overflow-wrap:anywhere}
.label-actions{display:flex;flex-wrap:wrap;gap:.5rem .75rem;align-items:flex-start;margin-top:.3rem}
.label-edit{flex:0 0 auto}
.label-edit[open]{flex:1 1 100%}
.label-edit>summary,.add-label>summary{cursor:pointer;font-size:.78rem;color:var(--tn-info);font-weight:600;white-space:nowrap}
.edit-form{margin:.4rem 0;padding:.5rem;background:var(--tn-surface);border:1px solid var(--tn-border);border-radius:.3rem;text-align:left}
.edit-form .field{display:block;font-size:.8rem;margin:0 0 .25rem}
.edit-form input,.edit-form select{display:block;width:100%;box-sizing:border-box;margin:.15rem 0 .2rem;padding:.35rem;font:inherit;font-size:.85rem}
.edit-form .hint{margin:0 0 .4rem}
.edit-form button+.hint{margin-top:.4rem}
.inline-form{display:inline;margin:0}
.danger-link{padding:0;font-size:.78rem;color:var(--tn-danger-text);background:none;border:0;text-decoration:underline;cursor:pointer}
.add-label{display:inline-block;margin-top:.3rem}
.dir-table th,.dir-table td{min-width:0}
.dir-table th:nth-child(2),.dir-table td[data-label="Person"]{min-width:12rem;overflow-wrap:break-word}
.dir-table th:nth-child(3),.dir-table td[data-label="Labels"]{min-width:13rem;overflow-wrap:break-word}
.dir-table td{overflow-wrap:break-word}
.dir-table td.cb{text-align:center}
.dir-table button{white-space:nowrap}
.dir-table td[data-label="References (24 h)"] div[style*="inline-flex"]{display:flex!important;flex-wrap:wrap;max-width:100%;box-sizing:border-box}
.dir-table td.actions{white-space:normal}
@media (max-width:640px){
.dir-table thead{display:none}
.dir-table table,.dir-table tbody,.dir-table tr,.dir-table td{display:block;width:100%;box-sizing:border-box}
.dir-table td code{overflow-wrap:anywhere}
.dir-table tr{border:1px solid var(--tn-border);border-radius:.4rem;margin:.6rem 0;padding:.4rem .5rem;background:var(--tn-white)}
.dir-table td{border:0;padding:.2rem 0}
.dir-table td[data-label]::before{content:attr(data-label);display:block;font-size:.7rem;color:var(--tn-muted);text-transform:uppercase;letter-spacing:.02em}
.dir-table td.cb{padding:0 0 .2rem}
.dir-table td.cb::before{content:none}
.dir-table td.cb{text-align:left}
.dir-table td.cb .row-select{width:1.1rem;height:1.1rem}
}
</style>
<div id="a11y-status" role="status" aria-live="polite" class="sr-only"></div>
<script>
(function() {
  function copyToClipboard(text, btn) {
    if (!text) return;
    function announce() {
      if (btn) {
        var orig = btn.innerHTML;
        btn.classList.add('copied');
        btn.innerHTML = '✓ Copied!';
        setTimeout(function() {
          btn.classList.remove('copied');
          btn.innerHTML = orig;
        }, 2000);
      }
      var live = document.getElementById('a11y-status');
      if (live) live.textContent = 'Copied to clipboard: ' + text.slice(0, 60);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(announce).catch(function() { fallback(text, announce); });
    } else {
      fallback(text, announce);
    }
  }
  function fallback(text, cb) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try { document.execCommand('copy'); if (cb) cb(); } catch(e) {}
    document.body.removeChild(ta);
  }

  document.addEventListener('click', function(e) {
    var btn = e.target.closest('.copy-btn');
    if (btn && btn.dataset.copy) {
      copyToClipboard(btn.dataset.copy, btn);
    }
  });

  var bulkInput = document.getElementById('quick-bulk-input');
  var chipsBox = document.getElementById('quick-bulk-chips');
  var btnCreate = document.getElementById('quick-bulk-btn');
  var btnClear = document.getElementById('quick-bulk-clear');
  var banner = document.getElementById('quick-bulk-banner');
  var credSelect = document.getElementById('quick-bulk-cred');
  var chips = [];

  function renderChips() {
    if (!chipsBox) return;
    chipsBox.innerHTML = '';
    if (chips.length === 0) {
      var ph = document.createElement('span');
      ph.style.color = 'var(--tn-border-2)';
      ph.style.fontSize = '.85rem';
      ph.style.padding = '.2rem';
      ph.textContent = 'Type email or name, then press Enter...';
      chipsBox.appendChild(ph);
      return;
    }
    chips.forEach(function(val, idx) {
      var chip = document.createElement('span');
      chip.className = 'chip';
      chip.textContent = val + ' ';
      var rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'chip-remove';
      rm.textContent = '✕';
      rm.setAttribute('aria-label', 'Remove ' + val);
      rm.onclick = function() { chips.splice(idx, 1); renderChips(); };
      chip.appendChild(rm);
      chipsBox.appendChild(chip);
    });
  }

  function addChipFromInput() {
    if (!bulkInput) return;
    var val = bulkInput.value.trim().replace(/^[,\\s]+|[,\\s]+$/g, '');
    if (val && chips.indexOf(val) === -1) {
      chips.push(val);
      bulkInput.value = '';
      renderChips();
    }
  }

  if (bulkInput) {
    bulkInput.addEventListener('keydown', function(e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        triggerBulkCreate();
      } else if (e.key === 'Enter' || e.key === ',') {
        e.preventDefault();
        addChipFromInput();
      } else if (e.key === 'Backspace' && !bulkInput.value && chips.length > 0) {
        chips.pop();
        renderChips();
      }
    });
  }

  if (btnClear) {
    btnClear.addEventListener('click', function() {
      chips = [];
      if (bulkInput) bulkInput.value = '';
      renderChips();
      if (banner) banner.style.display = 'none';
    });
  }

  function triggerBulkCreate() {
    addChipFromInput();
    if (chips.length === 0) {
      alert('Please enter at least one email or identity identifier.');
      if (bulkInput) bulkInput.focus();
      return;
    }
    var cred = credSelect ? credSelect.value : '';
    if (!cred) {
      alert('Please select an MCP credential.');
      return;
    }
    var csrf = btnCreate ? btnCreate.dataset.csrf : '';
    var basePath = (btnCreate ? btnCreate.dataset.basepath : '') || '';
    if (btnCreate) {
      btnCreate.disabled = true;
      btnCreate.textContent = '⏳ Creating refs...';
    }
    fetch(basePath + '/account/mcp-identities/refs/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ csrf: csrf, credential: cred, inputs: chips })
    })
    .then(function(res) {
      return res.json().then(function(data) {
        if (!res.ok) throw new Error(data.error || 'Server error');
        return data;
      });
    })
    .then(function(data) {
      copyToClipboard(data.text);
      if (banner) {
        banner.style.display = 'block';
        banner.innerHTML = '<strong>✓ Created ' + data.count + ' reference(s) and copied to clipboard!</strong><br>' +
          '<small>Paste them directly into your client. They expire in 24 hours.</small><br>' +
          '<textarea readonly style="width:100%;margin-top:.4rem;padding:.4rem;font-size:.8rem;height:4rem;box-sizing:border-box" onclick="this.select()">' +
          data.text + '</textarea>';
      }
      chips = [];
      renderChips();
      if (window.location.pathname.indexOf('/mcp-identities') !== -1) {
        setTimeout(function() { window.location.reload(); }, 1500);
      }
    })
    .catch(function(err) {
      alert('Error creating references: ' + err.message);
    })
    .finally(function() {
      if (btnCreate) {
        btnCreate.disabled = false;
        btnCreate.textContent = '⚡ Create Refs & Copy to Clipboard';
      }
    });
  }

  if (btnCreate) {
    btnCreate.addEventListener('click', triggerBulkCreate);
  }

  var dirFilter = document.getElementById('dir-filter');
  if (dirFilter) {
    dirFilter.addEventListener('input', function() {
      var q = dirFilter.value.toLowerCase().trim();
      var rows = document.querySelectorAll('.dir-row');
      rows.forEach(function(row) {
        var s = (row.dataset.search || '').toLowerCase();
        row.style.display = (!q || s.indexOf(q) !== -1) ? '' : 'none';
      });
    });
  }

  // Lists of handles or labels are JSON arrays in the data attributes (a label may hold a comma).
  function parseList(value) {
    try {
      var list = JSON.parse(value || '[]');
      return Array.isArray(list) ? list.filter(function(x) { return typeof x === 'string' && x; }) : [];
    } catch (e) {
      return [];
    }
  }

  var checkAll = document.getElementById('check-all');
  var bulkBar = document.getElementById('bulk-action-bar');
  var selCount = document.getElementById('selected-rows-count');
  var btnCopySelRefs = document.getElementById('btn-copy-selected-refs');
  var btnCopySelPseudos = document.getElementById('btn-copy-selected-pseudos');
  var btnClearSel = document.getElementById('btn-clear-selection');

  function updateBulkSelection() {
    var checked = document.querySelectorAll('.row-select:checked');
    if (selCount) selCount.textContent = checked.length;
    if (bulkBar) {
      bulkBar.style.display = checked.length > 0 ? 'flex' : 'none';
    }
  }

  if (checkAll) {
    checkAll.addEventListener('change', function() {
      var visibleRows = document.querySelectorAll(".dir-row:not([style*='display: none']) .row-select");
      visibleRows.forEach(function(cb) { cb.checked = checkAll.checked; });
      updateBulkSelection();
    });
  }

  document.addEventListener('change', function(e) {
    if (e.target.classList.contains('row-select')) {
      updateBulkSelection();
    }
  });

  if (btnClearSel) {
    btnClearSel.addEventListener('click', function() {
      document.querySelectorAll('.row-select').forEach(function(cb) { cb.checked = false; });
      if (checkAll) checkAll.checked = false;
      updateBulkSelection();
    });
  }

  if (btnCopySelRefs) {
    btnCopySelRefs.addEventListener('click', function() {
      var items = [];
      document.querySelectorAll('.row-select:checked').forEach(function(cb) {
        parseList(cb.dataset.refs).forEach(function(h) { if (items.indexOf(h) === -1) items.push(h); });
      });
      if (items.length === 0) {
        alert('No active references in selected rows.');
        return;
      }
      copyToClipboard(items.join('\\n'), btnCopySelRefs);
    });
  }

  if (btnCopySelPseudos) {
    btnCopySelPseudos.addEventListener('click', function() {
      var items = [];
      document.querySelectorAll('.row-select:checked').forEach(function(cb) {
        parseList(cb.dataset.pseudos).forEach(function(h) { if (items.indexOf(h) === -1) items.push(h); });
      });
      if (items.length === 0) {
        alert('No pseudonyms in selected rows.');
        return;
      }
      copyToClipboard(items.join('\\n'), btnCopySelPseudos);
    });
  }
})();
</script>`;
}

/**
 * Shown instead of saving `open` for a client that is not open by choice. It works without
 * JavaScript: the form posts the same fields with `confirm=yes`. Cancel changes nothing.
 * @param {Ctx} ctx
 * @param {{ basePath: string, csrf: string, authKind: string, authClientKey: string, label: string }} p
 */
export function mcpOpenConfirmPage(ctx, p) {
  const base = esc(p.basePath);
  return layout(
    ctx,
    'Show real names to this client?',
    `<h2 style="margin-top:0">Show real names to this client?</h2>
<div style="margin:.75rem 0;padding:.75rem;border-radius:.4rem;border:1px solid var(--tn-warning-text);color:var(--tn-warning-text);background:var(--tn-warning-bg)">
<p style="margin:0 0 .5rem"><strong>${esc(p.label)}</strong></p>
<p style="margin:0">${esc(REAL_NAMES_WARNING)}</p>
</div>
<form method="post" action="${base}/account/mcp/identity-mode" style="display:flex;gap:.75rem;align-items:center;flex-wrap:wrap">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<input type="hidden" name="authKind" value="${esc(p.authKind)}">
<input type="hidden" name="authClientKey" value="${esc(p.authClientKey)}">
<input type="hidden" name="mode" value="open">
<input type="hidden" name="confirm" value="yes">
<button>Show real names</button>
<a href="${base}/account/mcp-identities">Cancel</a>
</form>`,
  );
}

/** The explanation of each identity mode, shown under the mode selects. */
const MODE_EXPLANATIONS = [
  ['Open', 'real names and e-mail addresses are shown. Only for an AI that runs locally.'],
  ['Pseudonym + refs', 'labels you gave and temporary references, never both for one person.'],
  ['Refs only', 'temporary references only. New clients start here.'],
];

/** The reminder that sits at the top of the directory and on the account page. */
const LABELS_REMINDER =
  'Labels are roles, not people. Do not use real names in labels, spoken forms or notes: the assistant sees labels and spoken forms.';

/** The sentence about the lifetime of references, the same on both pages. */
const REFERENCES_NOTE =
  'References are made for each session and expire within 24 hours. A reference you make here belongs to the first session that uses it.';

/**
 * The owner's MCP directory: labels, references, the identity modes and the forms that change them.
 * The owner's own row is shown as `self`: no label, reference or move action applies to it.
 * @param {Ctx} ctx
 * @param {{ basePath: string, csrf: string, ownerId?: string, subjects: McpSubject[], users: DirectoryUser[], clients: McpClientOption[], notice?: string, error?: string }} p
 */
export function mcpIdentityPage(ctx, p) {
  const ownerId = p.ownerId ?? null;
  const isOwnSubject = (/** @type {McpSubject} */ s) =>
    ownerId !== null && s.tunnus_user_id === ownerId;
  const users = p.users.filter((u) => u.id !== ownerId);
  const userOptions = users
    .map(
      (u) =>
        `<option value="${esc(u.id)}">${esc(u.display_name || u.email || u.id)}${u.email ? ` · ${esc(u.email)}` : ''}</option>`,
    )
    .join('');
  const userDatalistOptions = users
    .map(
      (u) =>
        `<option value="${esc(u.email || u.id)}">${esc(u.display_name || u.email || u.id)}${u.email ? ` (${esc(u.email)})` : ''}</option>`,
    )
    .join('\n');
  const subjectOptions = p.subjects
    .filter((s) => !isOwnSubject(s))
    .map(
      (s) =>
        `<option value="${esc(s.subject_id)}">${esc(s.display_name || s.label || s.email || s.subject_id)}</option>`,
    )
    .join('');
  const modeLegend = `<ul class="hint" style="margin:.5rem 0;padding-left:1.1rem">${MODE_EXPLANATIONS.map(
    ([name, text]) => `<li><strong>${esc(name)}:</strong> ${esc(text)}</li>`,
  ).join('')}</ul>`;
  const clientSettings = p.clients
    .map(
      (c) =>
        '<form method="post" action="' +
        esc(p.basePath) +
        '/account/mcp/identity-mode" style="margin:.5rem 0;padding:.5rem;border:1px solid var(--tn-border-4);border-radius:.3rem">' +
        '<input type="hidden" name="csrf" value="' +
        esc(p.csrf) +
        '">' +
        '<input type="hidden" name="authKind" value="' +
        esc(c.auth_kind) +
        '">' +
        '<input type="hidden" name="authClientKey" value="' +
        esc(c.auth_client_key) +
        '">' +
        '<strong>' +
        esc(c.label) +
        '</strong><br><label style="font-size:.85rem">Identity mode <select name="mode" style="margin:.3rem 0;font:inherit">' +
        '<option value="open" ' +
        (c.identity_mode === 'open' ? 'selected' : '') +
        '>Open (real names)</option>' +
        '<option value="pseudo_ref" ' +
        (c.identity_mode === 'pseudo_ref' ? 'selected' : '') +
        '>Pseudonym + refs</option>' +
        '<option value="ref_only" ' +
        (c.identity_mode === 'ref_only' ? 'selected' : '') +
        '>Refs only</option>' +
        '</select></label> <button class="alt" style="padding:.3rem .6rem">Save mode</button>' +
        (c.chosen === false
          ? '<br><small class="hint">' +
            (c.auth_kind === 'admin_token'
              ? 'Open because no mode was ever chosen. A restricted mode also applies to scripts and the CLI that use this token.'
              : 'Open because no mode was ever chosen. Choose one.') +
            '</small>'
          : '') +
        (c.unset && c.auth_kind === 'admin_token'
          ? '<br><small class="hint">Refs only for MCP clients, open for scripts and the CLI. A mode you save applies to all of them.</small>'
          : '') +
        '</form>',
    )
    .join('');
  const unchosenCount = p.clients.filter((c) => c.chosen === false).length;
  const unchosenNotice =
    unchosenCount > 0
      ? `<p class="hint" style="color:var(--tn-warning-text);background:var(--tn-warning-bg);padding:.4rem .5rem;border-radius:.3rem">${unchosenCount === 1 ? 'One MCP client has' : `${unchosenCount} MCP clients have`} no chosen identity mode: it is open. Choose one below.</p>`
      : '';
  const clientOptions = p.clients
    .map(
      (c) =>
        `<option value="${esc(c.auth_kind)}|${esc(c.auth_client_key)}">${esc(c.label)}</option>`,
    )
    .join('');

  /**
   * One label of a person: the label, its copy button, the spoken forms, and (for the others) an
   * Edit disclosure with the forms and the move, and the delete button.
   * @param {McpPseudonym} a
   * @param {McpSubject} s
   * @param {boolean} own
   */
  const labelBlock = (a, s, own) => {
    const forms = a.spoken_forms ?? [];
    const formsText = esc(forms.join(', '));
    const formsLine = forms.length
      ? `<div class="label-forms">Also said as: ${formsText}</div>`
      : '';
    const moveOptions = users
      .filter((u) => u.id !== s.tunnus_user_id)
      .map(
        (u) =>
          `<option value="${esc(u.id)}">${esc(u.display_name || u.email || u.id)}${u.email ? ` · ${esc(u.email)}` : ''}</option>`,
      )
      .join('');
    const edit = own
      ? ''
      : `<details class="label-edit">
  <summary>Edit</summary>
  <form method="post" action="${esc(p.basePath)}/account/mcp-identities/pseudonyms/forms" class="edit-form">
    <input type="hidden" name="csrf" value="${esc(p.csrf)}"><input type="hidden" name="pseudonymId" value="${esc(a.id)}">
    <label class="field"><span>Also said as (comma separated)</span>
      <input name="spokenForms" value="${formsText}" maxlength="1000"></label>
    <p class="hint">Other ways the label is said. Not real names.</p>
    <button class="alt">Save spoken forms</button>
  </form>
  <form method="post" action="${esc(p.basePath)}/account/mcp-identities/pseudonyms/move" class="edit-form">
    <input type="hidden" name="csrf" value="${esc(p.csrf)}"><input type="hidden" name="pseudonymId" value="${esc(a.id)}">
    <label class="field"><span>Move to another person</span>
      <select name="userId" required><option value="">Select person</option>${moveOptions}</select></label>
    <button class="alt">Move label</button>
    <p class="hint">Only the label and its spoken forms move. Notes, references and history stay with the old person. Waiting changes that use the label must be staged again.</p>
  </form>
</details>`;
    const remove = `<form method="post" action="${esc(p.basePath)}/account/mcp-identities/pseudonyms/delete" class="inline-form">
  <input type="hidden" name="csrf" value="${esc(p.csrf)}"><input type="hidden" name="pseudonymId" value="${esc(a.id)}">
  <button class="secondary danger-link" aria-label="Delete pseudo:${esc(a.pseudonym)}">Delete</button>
</form>`;
    return `<div class="label-block">
  <div class="label-head"><code>pseudo:${esc(a.pseudonym)}</code>
    <button type="button" class="copy-btn" data-copy="pseudo:${esc(a.pseudonym)}" aria-label="Copy pseudo:${esc(a.pseudonym)}">📋 Copy</button></div>
  ${formsLine}
  <div class="label-actions">${edit}${remove}</div>
</div>`;
  };

  const directoryRows = p.subjects
    .map((s) => {
      const own = isOwnSubject(s);
      const label = s.display_name || s.label || s.email || s.subject_id;
      const aliases = s.pseudonyms || [];
      const activeRefs = own
        ? []
        : (s.refs || []).filter(
            (r) => !r.revoked_at && new Date(r.expires_at).getTime() > Date.now(),
          );
      const searchTerms = [
        label,
        s.email || '',
        s.tunnus_user_id || '',
        ...aliases.map((a) => a.pseudonym),
        ...aliases.flatMap((a) => a.spoken_forms ?? []),
        ...activeRefs.map((r) => r.handle),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

      // JSON lists: a label may contain a comma, so the copy buttons cannot split on commas.
      const refsHandles = JSON.stringify(activeRefs.map((r) => `ref:${r.handle}`));
      const pseudoHandles = JSON.stringify(own ? [] : aliases.map((a) => `pseudo:${a.pseudonym}`));

      const pseudonymsHtml = aliases.length
        ? aliases.map((a) => labelBlock(a, s, own)).join('')
        : '<span style="color:var(--tn-border-2);font-size:.8rem">—</span>';

      const refsHtml = activeRefs.length
        ? activeRefs
            .map((r) => {
              const diffHours = Math.max(
                0,
                Math.round((new Date(r.expires_at).getTime() - Date.now()) / (1000 * 60 * 60)),
              );
              return `
      <div style="display:inline-flex;align-items:center;gap:.35rem;margin:.15rem 0;background:var(--tn-surface);border:1px solid var(--tn-border);padding:.15rem .4rem;border-radius:.25rem;font-size:.8rem">
        <code>ref:${esc(r.handle)}</code>
        <button type="button" class="copy-btn" data-copy="ref:${esc(r.handle)}" aria-label="Copy reference ref:${esc(r.handle)}" style="padding:.1rem .35rem;font-size:.75rem">📋 Copy</button>
        <span style="font-size:.75rem;color:var(--tn-muted)">${esc(r.auth_client_key || r.auth_kind)} · ${diffHours}h left</span>
        <form method="post" action="${esc(p.basePath)}/account/mcp-identities/refs/extend" style="display:inline;margin:0">
          <input type="hidden" name="csrf" value="${esc(p.csrf)}"><input type="hidden" name="refId" value="${esc(r.id)}">
          <button class="alt" style="padding:.1rem .3rem;font-size:.7rem" title="Extend 24 hours">+24h</button>
        </form>
        <form method="post" action="${esc(p.basePath)}/account/mcp-identities/refs/revoke" style="display:inline;margin:0">
          <input type="hidden" name="csrf" value="${esc(p.csrf)}"><input type="hidden" name="refId" value="${esc(r.id)}">
          <button class="secondary" style="padding:.1rem .2rem;font-size:.7rem;color:var(--tn-danger-text);text-decoration:none" title="Revoke reference">Revoke</button>
        </form>
      </div>`;
            })
            .join('<br>')
        : '<span style="color:var(--tn-border-2);font-size:.8rem">—</span>';

      const subjectBadge = own
        ? `<div style="margin-top:.2rem"><span class="badge badge-blue">You (self)</span></div>
<div class="hint">The assistant always sees you as self.</div>`
        : s.tunnus_user_id
          ? `<div style="font-size:.75rem;color:var(--tn-muted)"><span class="badge badge-green">Linked</span> ${esc(s.email || s.tunnus_user_id)}</div>`
          : `<div style="font-size:.75rem;color:var(--tn-muted)"><span class="badge badge-gray">External</span></div>`;

      const actions = own
        ? '<span style="color:var(--tn-border-2);font-size:.8rem">—</span>'
        : `<details class="add-label">
  <summary>+ Label</summary>
  <form method="post" action="${esc(p.basePath)}/account/mcp-identities/pseudonyms" class="edit-form">
    <input type="hidden" name="csrf" value="${esc(p.csrf)}"><input type="hidden" name="subjectId" value="${esc(s.subject_id)}">
    <label class="field"><span>Label</span>
      <input name="pseudonym" placeholder="Operator 1" maxlength="100" required></label>
    <p class="hint">A role, such as Operator 1. Not a real name.</p>
    <label class="field"><span>Also said as (comma separated)</span>
      <input name="spokenForms" maxlength="1000"></label>
    <p class="hint">For example: operator 1, op 1. Not real names.</p>
    <button>Add label</button>
  </form>
</details>
${
  !s.tunnus_user_id
    ? `<details class="add-label">
  <summary>Link User</summary>
  <form method="post" action="${esc(p.basePath)}/account/mcp-identities/link" class="edit-form">
    <input type="hidden" name="csrf" value="${esc(p.csrf)}"><input type="hidden" name="subjectId" value="${esc(s.subject_id)}">
    <label class="field"><span>Tunnus user</span>
      <select name="userId" required><option value="">Select user</option>${userOptions}</select></label>
    <button class="alt">Link</button>
  </form>
</details>`
    : ''
}`;

      const selectBox = own
        ? '<td class="cb"></td>'
        : `<td class="cb"><input type="checkbox" class="row-select" data-refs="${esc(refsHandles)}" data-pseudos="${esc(pseudoHandles)}" aria-label="Select ${esc(label)}"></td>`;

      return `<tr class="dir-row" data-search="${esc(searchTerms)}" data-refs="${esc(refsHandles)}" data-pseudos="${esc(pseudoHandles)}">
${selectBox}
<td data-label="Person"><strong>${esc(label)}</strong>${subjectBadge}</td>
<td data-label="Labels">${pseudonymsHtml}</td>
<td data-label="References (24 h)">${refsHtml}</td>
<td data-label="Actions" class="actions">${actions}</td>
</tr>`;
    })
    .join('\n');

  const notice = p.notice
    ? `<p style="color:var(--tn-success-text);background:var(--tn-success-bg);padding:.5rem;border-radius:.3rem;font-size:.9rem">${esc(p.notice)}</p>`
    : '';
  const error = p.error
    ? `<p class="err" style="background:var(--tn-danger-bg);padding:.5rem;border-radius:.3rem;font-size:.9rem">${esc(p.error)}</p>`
    : '';

  return layout(
    ctx,
    'MCP pseudonyms and references',
    `<p><a href="${esc(p.basePath)}/account">← Back to Account</a></p>
<h2>MCP Pseudonyms & References Directory</h2>
<p style="color:var(--tn-muted-2)">Labels and temporary references are private to this account. ${esc(REFERENCES_NOTE)}</p>
${notice}${error}

<div style="background:var(--tn-surface);border:1px solid var(--tn-border);border-radius:.4rem;padding:1rem;margin:1rem 0">
  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:.5rem;margin-bottom:.5rem">
    <strong style="font-size:1rem">⚡ Quick Bulk Reference Creator</strong>
    <span style="font-size:.8rem;color:var(--tn-muted)">Type user emails/names & press Enter</span>
  </div>
  <div style="display:flex;gap:.5rem;flex-wrap:wrap;margin-bottom:.5rem">
    <div style="flex:1;min-width:14rem">
      <label style="font-size:.8rem;color:var(--tn-muted-2);display:block;margin-bottom:.2rem">MCP Credential</label>
      <select id="quick-bulk-cred" style="width:100%;padding:.45rem;font:inherit;border-radius:.3rem;border:1px solid var(--tn-border)">${clientOptions}</select>
    </div>
    <div style="flex:2;min-width:18rem">
      <label style="font-size:.8rem;color:var(--tn-muted-2);display:block;margin-bottom:.2rem">Type User (Enter to add)</label>
      <input id="quick-bulk-input" list="quick-bulk-users-dl" placeholder="Type email or name, then press Enter..." autocomplete="off" style="margin:0;padding:.45rem;border:1px solid var(--tn-border);border-radius:.3rem">
      <datalist id="quick-bulk-users-dl">${userDatalistOptions}</datalist>
    </div>
  </div>
  <div style="margin-bottom:.6rem">
    <label style="font-size:.8rem;color:var(--tn-muted-2);display:block;margin-bottom:.2rem">Recipients / Subjects to create refs for:</label>
    <div id="quick-bulk-chips" class="chip-container">
      <span style="color:var(--tn-border-2);font-size:.85rem;padding:.2rem">Type email or name, then press Enter...</span>
    </div>
  </div>
  <div style="display:flex;gap:.5rem;align-items:center;flex-wrap:wrap">
    <button type="button" id="quick-bulk-btn" data-csrf="${esc(p.csrf)}" data-basepath="${esc(p.basePath)}" style="background:var(--tn-info);font-weight:600;padding:.5rem 1rem">⚡ Create Refs & Copy to Clipboard</button>
    <button type="button" id="quick-bulk-clear" class="secondary" style="font-size:.85rem">Clear</button>
    <span style="font-size:.75rem;color:var(--tn-muted)">Shortcut: press <strong>Ctrl+Enter</strong> anytime</span>
  </div>
  <div id="quick-bulk-banner" style="display:none;margin-top:.75rem;padding:.75rem;border-radius:.35rem;background:var(--tn-success-bg);border:1px solid var(--tn-success-border);color:var(--tn-success-text)"></div>
</div>

<div style="margin-top:1.5rem">
  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:.5rem;margin-bottom:.5rem">
    <h3 style="margin:0">Identity Directory (${p.subjects.length})</h3>
    <input type="search" id="dir-filter" placeholder="🔍 Search directory..." style="max-width:18rem;margin:0;padding:.35rem .6rem;font-size:.85rem;border:1px solid var(--tn-border);border-radius:.3rem">
  </div>
  <p class="reminder" role="note">${esc(LABELS_REMINDER)}</p>

  <div id="bulk-action-bar" style="display:none;background:var(--tn-info-bg);border:1px solid var(--tn-info-bg);padding:.4rem .75rem;border-radius:.35rem;margin-bottom:.75rem;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:.5rem">
    <span style="font-weight:600;font-size:.85rem;color:var(--tn-info)"><span id="selected-rows-count">0</span> row(s) selected</span>
    <div style="display:flex;gap:.5rem;align-items:center;flex-wrap:wrap">
      <button type="button" class="copy-btn" id="btn-copy-selected-refs">📋 Copy Selected Active Refs</button>
      <button type="button" class="copy-btn" id="btn-copy-selected-pseudos">📋 Copy Selected Pseudonyms</button>
      <button type="button" class="secondary" id="btn-clear-selection" style="font-size:.8rem">Clear selection</button>
    </div>
  </div>

  <div class="dir-table" style="overflow-x:auto">
  <table class="compact-table">
    <thead>
      <tr>
        <th style="width:2rem;text-align:center"><input type="checkbox" id="check-all" aria-label="Select all rows"></th>
        <th>Subject / Person</th>
        <th>Labels</th>
        <th>Active References (24 h)</th>
        <th style="text-align:right">Actions</th>
      </tr>
    </thead>
    <tbody>
      ${directoryRows || '<tr><td colspan="5" style="text-align:center;color:var(--tn-muted);padding:1rem">No identity subjects yet.</td></tr>'}
    </tbody>
  </table>
  </div>
</div>

<details style="border:1px solid var(--tn-surface-3);border-radius:.4rem;padding:.75rem;margin-top:1.5rem">
<summary style="cursor:pointer;font-weight:600">Add External / Custom Identity Subject</summary>
<form method="post" action="${esc(p.basePath)}/account/mcp-identities/subjects" style="margin-top:.75rem">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<label>Existing Tunnus user (optional)<select name="userId"><option value="">External / not linked</option>${userOptions}</select></label>
<label>Label for external identity<input name="label" maxlength="200" aria-describedby="external-label-hint"></label>
<p id="external-label-hint" class="hint">A role or description, not a real name.</p>
<button>Create subject</button>
</form>
</details>

<details${unchosenCount > 0 ? ' open' : ''} style="border:1px solid var(--tn-surface-3);border-radius:.4rem;padding:.75rem;margin-top:.75rem">
<summary style="cursor:pointer;font-weight:600">MCP Client Identity Modes</summary>
<div style="margin-top:.75rem">${unchosenNotice}${modeLegend}${clientSettings || '<p>No active MCP credentials found.</p>'}</div>
</details>

<details style="border:1px solid var(--tn-surface-3);border-radius:.4rem;padding:.75rem;margin-top:.75rem">
<summary style="cursor:pointer;font-weight:600">Create Single Reference (Manual)</summary>
<form method="post" action="${esc(p.basePath)}/account/mcp-identities/refs" style="margin-top:.75rem">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<label>Existing identity subject<select name="subjectId"><option value="">Select subject</option>${subjectOptions}</select></label>
<label>Or select Tunnus user<select name="userId"><option value="">Select user</option>${userOptions}</select></label>
<label>MCP credential<select name="credential" required><option value="">Select client</option>${clientOptions}</select></label>
<button>Create new reference (24 h)</button>
</form>
</details>
${mcpScriptAndStyles()}`,
  );
}

/** Longest passkey name in code points; the same limit as src/passkeys.js. */
const PASSKEY_NAME_MAX_CHARS = 60;

/**
 * @typedef {{
 *   id: string,
 *   name: string,
 *   rpId: string,
 *   createdAt: string | Date,
 *   lastUsedAt: string | Date | null,
 * }} PasskeyRow
 */

/**
 * The account's passkey page (docs/passkeys-plan.md). Without a fresh proof the forms are replaced
 * by the verify-first choice. The signal element is for the browser's password-manager hint.
 * @param {Ctx} ctx
 * @param {{
 *   csrf: string,
 *   hasEmail?: boolean,
 *   passkeys: PasskeyRow[],
 *   rpId: string,
 *   fresh: boolean,
 *   usable: boolean,
 *   atLimit: boolean,
 *   hasPasskeyForRp: boolean,
 *   signal: { rpId: string, userId: string, allAcceptedCredentialIds: string[] } | null,
 *   maxPasskeys: number,
 *   notice?: string,
 *   error?: string,
 * }} p
 */
export function passkeysPage(ctx, p) {
  const { locale, config } = ctx;
  const base = esc(config.issuer);
  const csrf = `<input type="hidden" name="csrf" value="${esc(p.csrf)}">`;
  const date = (/** @type {string | Date | null} */ value) =>
    value
      ? esc(
          new Date(value).toLocaleDateString(locale, {
            day: 'numeric',
            month: 'numeric',
            year: 'numeric',
          }),
        )
      : esc(t(locale, 'passkeys_never'));

  const rows = p.passkeys.length
    ? `<ul class="pk-list">\n${p.passkeys
        .map((k) => {
          const other =
            k.rpId !== p.rpId
              ? `<p class="pk-muted">${esc(t(locale, 'passkeys_other_domain'))}</p>`
              : '';
          const forms = p.fresh
            ? `<form class="pk-rename" method="post" action="${base}/account/passkeys/${esc(k.id)}/rename">${csrf}
<input name="name" maxlength="${esc(String(PASSKEY_NAME_MAX_CHARS))}" value="${esc(k.name)}" aria-label="${esc(t(locale, 'passkeys_name'))}">
<button class="secondary">${esc(t(locale, 'passkeys_rename'))}</button></form>
<form method="post" action="${base}/account/passkeys/${esc(k.id)}/remove">${csrf}
<button class="pk-danger" aria-label="${esc(`${t(locale, 'passkeys_remove')} ${k.name}`)}">${esc(t(locale, 'passkeys_remove'))}</button></form>`
            : '';
          return `<li class="pk-item"><strong>${esc(k.name)}</strong>
<p class="pk-muted">${esc(t(locale, 'passkeys_created'))}: ${date(k.createdAt)} · ${esc(t(locale, 'passkeys_last_used'))}: ${date(k.lastUsedAt)}</p>
${other}${forms}</li>`;
        })
        .join('\n')}\n</ul>`
    : `<p class="pk-muted">${esc(t(locale, 'passkeys_none'))}</p>`;

  let actions;
  if (!p.fresh) {
    const passkeyVerify = p.hasPasskeyForRp
      ? `<div hidden class="pk-block" data-passkey="get" data-options-url="${base}/account/passkeys/verify/options" data-action="${base}/account/passkeys/verify" data-csrf="${esc(p.csrf)}" data-msg-failed="${esc(t(locale, 'passkey_failed'))}" data-msg-cancelled="${esc(t(locale, 'passkey_cancelled'))}" data-msg-exists="${esc(t(locale, 'passkey_exists'))}" data-msg-busy="${esc(t(locale, 'passkey_busy'))}">
<button class="alt" type="button" data-passkey-start>${esc(t(locale, 'passkeys_verify_passkey'))}</button>
<p class="err" role="alert"></p>
</div>`
      : '';
    const emailVerify =
      p.hasEmail === false
        ? ''
        : `<form method="post" action="${base}/account/verify">${csrf}
<input type="hidden" name="next" value="passkeys">
<button>${esc(t(locale, 'send_email_code'))}</button></form>`;
    actions = `<p>${esc(t(locale, 'passkeys_verify_first'))}</p>
${emailVerify}
${passkeyVerify}`;
  } else {
    const limit = p.atLimit ? `<p class="err">${esc(t(locale, 'passkeys_limit'))}</p>` : '';
    const add =
      p.usable && !p.atLimit
        ? `<div hidden class="pk-block" data-passkey="create" data-options-url="${base}/account/passkeys/options" data-action="${base}/account/passkeys" data-csrf="${esc(p.csrf)}" data-msg-failed="${esc(t(locale, 'passkeys_err_add'))}" data-msg-cancelled="${esc(t(locale, 'passkey_cancelled'))}" data-msg-exists="${esc(t(locale, 'passkey_exists'))}" data-msg-busy="${esc(t(locale, 'passkey_busy'))}">
<label>${esc(t(locale, 'passkeys_name'))}<input name="name" maxlength="${esc(String(PASSKEY_NAME_MAX_CHARS))}" placeholder="${esc(t(locale, 'passkeys_name_placeholder'))}"></label>
<button type="button" data-passkey-start>${esc(t(locale, 'passkeys_add'))}</button>
<p class="err" role="alert"></p>
</div>`
        : '';
    actions = `${limit}${add}`;
  }

  const signal = p.signal
    ? `\n<div hidden data-passkey-signal>${esc(JSON.stringify(p.signal))}</div>`
    : '';

  return layout(
    ctx,
    t(locale, 'passkeys_title'),
    `${PASSKEY_STYLE()}<h2>${esc(t(locale, 'passkeys_title'))}</h2>
<p><a href="${base}/account">${esc(t(locale, 'passkeys_back'))}</a></p>
<p>${esc(t(locale, 'passkeys_help'))}</p>
${p.notice ? agentNotice(t(locale, p.notice)) : ''}${p.error ? agentError(t(locale, p.error)) : ''}
<p hidden data-passkey-unsupported class="err">${esc(t(locale, 'passkeys_unsupported'))}</p>
${rows}
<p class="pk-muted">${esc(t(locale, 'passkeys_remove_note'))}</p>
${actions}${signal}
<script src="${base}/passkeys.js" defer></script>`,
  );
}

/**
 * The prompt for a second passkey, shown to a person without an address who has only one. The
 * account page and the welcome page both show it. A lost phone is handled by the person who
 * invited them, who makes a new sign-in link (docs/invitations-plan.md, phase 4).
 * @param {{ locale: import('../i18n.js').Locale }} ctx
 * @param {string} basePath
 */
export function secondPasskeyBlock(ctx, basePath) {
  const { locale } = ctx;
  return `<div class="agent-box">
<h3>${esc(t(locale, 'second_passkey_title'))}</h3>
<p class="agent-muted" style="margin-top:0">${esc(t(locale, 'second_passkey_body'))}</p>
<p><a href="${esc(basePath)}/account/passkeys">${esc(t(locale, 'passkeys_add'))}</a></p>
</div>`;
}
