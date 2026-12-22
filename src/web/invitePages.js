import { t } from '../i18n.js';
import { esc, layout } from './pages.js';

/**
 * Pages of the leader's invitations (docs/invitations-plan.md, phase 2). Kept apart from pages.js,
 * which is already large. Every value goes through esc(); every text is translated.
 */

/** @typedef {{ config: import('../config.js').Config, locale: import('../i18n.js').Locale }} Ctx */

const STYLE = `<style>
.inv-box{border:1px solid #cbd5e1;border-radius:.4rem;padding:.8rem 1rem;margin:1rem 0}
.inv-box h3{margin:.2rem 0 .6rem}
.inv-muted{color:#475569;font-size:.9rem}
.inv-check{display:flex;gap:.5rem;align-items:flex-start;margin:.4rem 0}
.inv-check input{width:auto;margin:.2rem 0 0}
.inv-notice{color:#0f5132;background:#d1e7dd;padding:.5rem;border-radius:.3rem;font-size:.9rem}
.inv-error{color:#842029;background:#f8d7da;padding:.5rem;border-radius:.3rem;font-size:.9rem}
.inv-link{overflow-wrap:anywhere;font-family:ui-monospace,monospace;font-size:.9rem;width:100%}
.inv-qr{display:block;width:220px;height:220px;margin:.6rem 0}
.inv-danger{background:#b00020}
</style>`;

/**
 * @param {Ctx} ctx
 * @param {unknown} date
 */
function dateOf(ctx, date) {
  if (!date) return '—';
  return new Date(/** @type {string} */ (date)).toLocaleDateString(ctx.locale, {
    day: 'numeric',
    month: 'numeric',
    year: 'numeric',
  });
}

/**
 * @param {Ctx} ctx
 * @param {string} state
 */
const stateLabel = (ctx, state) => t(ctx.locale, `invitations_state_${state}`);

/**
 * The verify block for a leader who has not confirmed recently. A person with an address confirms
 * by emailed code (the existing verify form, which returns here); one without uses a passkey.
 * @param {Ctx} ctx
 * @param {{ basePath: string, csrf: string, hasEmail: boolean, passkeysOn: boolean }} p
 */
export function invitationVerifyBlock(ctx, p) {
  const { locale } = ctx;
  if (!p.hasEmail) {
    const link = p.passkeysOn
      ? `<p><a href="${esc(p.basePath)}/account/passkeys">${esc(t(locale, 'invitations_verify_passkey'))}</a></p>`
      : '';
    return `<p>${esc(t(locale, 'invitations_verify_none'))}</p>${link}`;
  }
  return `<p>${esc(t(locale, 'invitations_verify_first'))}</p>
<form method="post" action="${esc(p.basePath)}/account/verify">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<input type="hidden" name="next" value="invitations">
<button>${esc(t(locale, 'send_email_code'))}</button></form>`;
}

/**
 * The page of the leader's invitations: the form to make one, and the list of their own.
 * @param {Ctx} ctx
 * @param {{
 *   basePath: string,
 *   csrf: string,
 *   formToken: string,
 *   groups: Array<{ id: number, name: string, description: string }>,
 *   invitations: Array<{ id: string, purpose: string, groups: string[], max_uses: number, use_count: number, expires_at: unknown, state: string }>,
 *   values: { purpose: string, groupIds: string[], maxUses: string, days: string },
 *   maxUsesLimit: number,
 *   defaultDays: number,
 *   maxDays: number,
 *   notice?: string,
 *   error?: string,
 * }} p
 */
export function invitationsPage(ctx, p) {
  const { locale } = ctx;
  const base = esc(p.basePath);
  const groupBoxes = p.groups
    .map(
      (g) =>
        `<label class="inv-check"><input type="checkbox" name="groups" value="${esc(g.id)}"${p.values.groupIds.includes(String(g.id)) ? ' checked' : ''}><span><strong>${esc(g.name)}</strong>${g.description ? `<br><span class="inv-muted">${esc(g.description)}</span>` : ''}</span></label>`,
    )
    .join('\n');

  // Without a group that can be given there is nothing to make, so the form is replaced by the reason.
  const form = p.groups.length
    ? `<form method="post" action="${base}/account/invitations">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<input type="hidden" name="form" value="${esc(p.formToken)}">
<label>${esc(t(locale, 'invitations_purpose'))}<input name="purpose" maxlength="100" required value="${esc(p.values.purpose)}"></label>
<p class="inv-muted" style="margin-top:0">${esc(t(locale, 'invitations_purpose_hint'))}</p>
<fieldset class="inv-box"><legend>${esc(t(locale, 'invitations_groups'))}</legend>
${groupBoxes}
</fieldset>
<label>${esc(t(locale, 'invitations_max_uses'))}<input type="number" name="max_uses" min="1" max="${esc(p.maxUsesLimit)}" step="1" required value="${esc(p.values.maxUses)}"></label>
<p class="inv-muted" style="margin-top:0">${esc(t(locale, 'invitations_max_uses_hint'))}</p>
<label>${esc(t(locale, 'invitations_days'))}<input type="number" name="days" min="1" max="${esc(p.maxDays)}" step="1" required value="${esc(p.values.days)}"></label>
<button>${esc(t(locale, 'invitations_create'))}</button>
</form>`
    : `<p class="inv-muted">${esc(t(locale, 'invitations_groups_none'))}</p>`;

  const rows = p.invitations.length
    ? `<div style="overflow-x:auto"><table style="font-size:.95rem">
<thead><tr><th>${esc(t(locale, 'invitations_col_purpose'))}</th><th>${esc(t(locale, 'invitations_col_groups'))}</th><th>${esc(t(locale, 'invitations_col_uses'))}</th><th>${esc(t(locale, 'invitations_col_expires'))}</th><th>${esc(t(locale, 'invitations_col_state'))}</th><th></th></tr></thead>
<tbody>${p.invitations
        .map(
          (i) => `<tr>
<td>${esc(i.purpose)}</td>
<td>${i.groups.map((g) => esc(g)).join(', ')}</td>
<td>${esc(t(locale, 'invitations_uses', { count: String(i.use_count), max: String(i.max_uses) }))}</td>
<td>${esc(dateOf(ctx, i.expires_at))}</td>
<td>${esc(stateLabel(ctx, i.state))}</td>
<td style="text-align:right"><a href="${base}/account/invitations/${esc(i.id)}">${esc(t(locale, 'invitations_open'))}</a></td>
</tr>`,
        )
        .join('')}</tbody></table></div>`
    : `<p class="inv-muted">${esc(t(locale, 'invitations_list_none'))}</p>`;

  return layout(
    ctx,
    t(locale, 'invitations_title'),
    `${STYLE}
<h2>${esc(t(locale, 'invitations_title'))}</h2>
<p><a href="${base}/account">${esc(t(locale, 'invitations_back'))}</a></p>
${p.notice ? `<p class="inv-notice">${esc(p.notice)}</p>` : ''}${p.error ? `<p class="inv-error">${esc(p.error)}</p>` : ''}
<div class="inv-box">
<h3>${esc(t(locale, 'invitations_new_title'))}</h3>
${form}
</div>
<div class="inv-box">
<h3>${esc(t(locale, 'invitations_list_title'))}</h3>
${rows}
</div>`,
  );
}

/**
 * Shown once, right after an invitation is made. The link and a QR code of it.
 * @param {Ctx} ctx
 * @param {{ basePath: string, link: string, qr: string, purpose: string, groups: string[] }} p
 */
export function invitationResultPage(ctx, p) {
  const { locale } = ctx;
  return layout(
    ctx,
    t(locale, 'invitations_result_title'),
    `${STYLE}
<h2>${esc(t(locale, 'invitations_result_title'))}</h2>
<p>${esc(t(locale, 'invitations_result_help', { purpose: p.purpose, groups: p.groups.join(', ') }))}</p>
<label>${esc(t(locale, 'invitations_result_link'))}<input class="inv-link" readonly value="${esc(p.link)}"></label>
<img class="inv-qr" src="${esc(p.qr)}" alt="${esc(t(locale, 'invitations_result_qr'))}" width="220" height="220">
<p><a href="${esc(p.basePath)}/account/invitations">${esc(t(locale, 'invitations_result_back'))}</a></p>`,
  );
}

/**
 * One invitation, with its revoke button while it is still open.
 * @param {Ctx} ctx
 * @param {{
 *   basePath: string,
 *   csrf: string,
 *   invitation: { id: string, purpose: string, groups: string[], max_uses: number, use_count: number, expires_at: unknown, created_at: unknown, state: string },
 * }} p
 */
export function invitationDetailPage(ctx, p) {
  const { locale } = ctx;
  const i = p.invitation;
  const base = `${esc(p.basePath)}/account/invitations/${esc(i.id)}`;
  const revoke =
    i.state === 'open'
      ? `<div class="inv-box"><p class="inv-muted" style="margin-top:0">${esc(t(locale, 'invitations_detail_revoke_help'))}</p>
<form method="post" action="${base}/revoke"><input type="hidden" name="csrf" value="${esc(p.csrf)}">
<button class="inv-danger">${esc(t(locale, 'invitations_detail_revoke'))}</button></form></div>`
      : `<p class="inv-muted">${esc(t(locale, 'invitations_detail_revoked'))}</p>`;
  return layout(
    ctx,
    t(locale, 'invitations_detail_title'),
    `${STYLE}
<h2>${esc(t(locale, 'invitations_detail_title'))}</h2>
<p><a href="${esc(p.basePath)}/account/invitations">${esc(t(locale, 'invitations_back'))}</a></p>
<table>
<tr><th>${esc(t(locale, 'invitations_col_purpose'))}</th><td>${esc(i.purpose)}</td></tr>
<tr><th>${esc(t(locale, 'invitations_col_groups'))}</th><td>${i.groups.map((g) => esc(g)).join(', ')}</td></tr>
<tr><th>${esc(t(locale, 'invitations_col_uses'))}</th><td>${esc(t(locale, 'invitations_uses', { count: String(i.use_count), max: String(i.max_uses) }))}</td></tr>
<tr><th>${esc(t(locale, 'invitations_col_expires'))}</th><td>${esc(dateOf(ctx, i.expires_at))}</td></tr>
<tr><th>${esc(t(locale, 'invitations_col_state'))}</th><td>${esc(stateLabel(ctx, i.state))}</td></tr>
</table>
${revoke}`,
  );
}

/**
 * The verify block as a page, when a fresh confirmation is needed before a link is made.
 * @param {Ctx} ctx
 * @param {{ basePath: string, csrf: string, hasEmail: boolean, passkeysOn: boolean }} p
 */
export function invitationVerifyPage(ctx, p) {
  return layout(
    ctx,
    t(ctx.locale, 'invitations_title'),
    `${STYLE}
<h2>${esc(t(ctx.locale, 'invitations_title'))}</h2>
${invitationVerifyBlock(ctx, p)}
<p><a href="${esc(p.basePath)}/account/invitations">${esc(t(ctx.locale, 'invitations_back'))}</a></p>`,
  );
}

/**
 * A short page for a missing or refused invitation.
 * @param {Ctx} ctx
 * @param {string} basePath
 */
export function invitationNotFoundPage(ctx, basePath) {
  return layout(
    ctx,
    t(ctx.locale, 'error_title'),
    `${STYLE}
<h2>${esc(t(ctx.locale, 'error_title'))}</h2>
<p>${esc(t(ctx.locale, 'invitations_not_found_body'))}</p>
<p><a href="${esc(basePath)}/account/invitations">${esc(t(ctx.locale, 'invitations_back'))}</a></p>`,
  );
}
