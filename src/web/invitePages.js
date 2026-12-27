import { t } from '../i18n.js';
import { esc, layout, secondPasskeyBlock } from './pages.js';
import { themeRootCss } from './theme.js';

/**
 * Pages of the leader's invitations (docs/invitations-plan.md, phase 2). Kept apart from pages.js,
 * which is already large. Every value goes through esc(); every text is translated.
 */

/** @typedef {{ config: import('../config.js').Config, locale: import('../i18n.js').Locale }} Ctx */

export function STYLE() {
  return `<style>${themeRootCss()}
.inv-box{border:1px solid var(--tn-border);border-radius:.4rem;padding:.8rem 1rem;margin:1rem 0}
.inv-box h3{margin:.2rem 0 .6rem}
.inv-muted{color:var(--tn-muted-2);font-size:.9rem}
.inv-check{display:flex;gap:.5rem;align-items:flex-start;margin:.4rem 0}
.inv-check input{width:auto;margin:.2rem 0 0}
.inv-notice{color:var(--tn-success-text);background:var(--tn-success-bg);padding:.5rem;border-radius:.3rem;font-size:.9rem}
.inv-error{color:var(--tn-danger-text);background:var(--tn-danger-bg);padding:.5rem;border-radius:.3rem;font-size:.9rem}
.inv-link{overflow-wrap:anywhere;font-family:ui-monospace,monospace;font-size:.9rem;width:100%}
.inv-qr{display:block;width:220px;height:220px;margin:.6rem 0}
.inv-danger{background:var(--tn-danger)}
/* Tables: words are never broken inside (the base style breaks any word that does not fit). The
   purpose is the one value that may break, so a long word without spaces cannot overflow. */
.inv-table th,.inv-table td{overflow-wrap:normal;word-break:normal}
.inv-table td.inv-wide{overflow-wrap:anywhere}
.inv-table td.inv-actions{text-align:right;white-space:nowrap}
.inv-table button{overflow-wrap:normal;white-space:nowrap}
.inv-table th.inv-nowrap,.inv-kv th{white-space:nowrap}
@media (max-width:600px){
.inv-table thead{display:none}
.inv-table,.inv-table tbody,.inv-table tr,.inv-table td,.inv-table th{display:block;width:100%}
.inv-table tr{border-bottom:1px solid var(--tn-border);padding:.5rem 0}
.inv-table td,.inv-table th{border:0;padding:.15rem 0;text-align:left;white-space:normal}
.inv-table td[data-label]::before{content:attr(data-label);display:block;font-weight:600;color:var(--tn-muted-2);font-size:.85rem}
.inv-table td.inv-actions{white-space:normal;padding-top:.4rem}
.inv-table td.inv-actions form{display:inline-block;margin:0 .4rem .4rem 0}
.inv-table button{white-space:normal}
.inv-kv th{display:block;font-weight:600;color:var(--tn-muted-2);font-size:.85rem;padding-top:.4rem}
}
</style>`;
}

/**
 * @param {Ctx} ctx
 * @param {unknown} date
 */
export function dateOf(ctx, date) {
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
 * @param {{ basePath: string, csrf: string, hasEmail: boolean, passkeysOn: boolean, intro?: string, next?: string }} p
 *   next: where the emailed code leads back to (only the values /account/verify accepts)
 */
export function invitationVerifyBlock(ctx, p) {
  const { locale } = ctx;
  const intro = p.intro ?? 'invitations_verify_first';
  if (!p.hasEmail) {
    const link = p.passkeysOn
      ? `<p><a href="${esc(p.basePath)}/account/passkeys">${esc(t(locale, 'invitations_verify_passkey'))}</a></p>`
      : '';
    return `<p>${esc(t(locale, 'invitations_verify_none'))}</p>${link}`;
  }
  return `<p>${esc(t(locale, intro))}</p>
<form method="post" action="${esc(p.basePath)}/account/verify">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<input type="hidden" name="next" value="${esc(p.next ?? 'invitations')}">
<button>${esc(t(locale, 'send_email_code'))}</button></form>`;
}

/**
 * Pending joins a leader may decide, each with Approve and Reject. Names only.
 * @param {Ctx} ctx
 * @param {{ basePath: string, csrf: string, items: Array<{ id: string, name: string, purpose: string, createdAt: unknown }>, showPurpose: boolean }} p
 */
export function pendingJoinsBlock(ctx, p) {
  const { locale } = ctx;
  const base = esc(p.basePath);
  if (p.items.length === 0)
    return `<p class="inv-muted">${esc(t(locale, 'invitations_waiting_none'))}</p>`;
  return `<div style="overflow-x:auto"><table class="inv-table" style="font-size:.95rem">
<thead><tr><th>${esc(t(locale, 'name'))}</th>${p.showPurpose ? `<th>${esc(t(locale, 'invitations_col_purpose'))}</th>` : ''}<th>${esc(t(locale, 'invitations_col_joined'))}</th><th></th></tr></thead>
<tbody>${p.items
    .map(
      (j) => `<tr>
<td data-label="${esc(t(locale, 'name'))}">${esc(j.name)}</td>
${p.showPurpose ? `<td class="inv-wide" data-label="${esc(t(locale, 'invitations_col_purpose'))}">${esc(j.purpose)}</td>` : ''}
<td data-label="${esc(t(locale, 'invitations_col_joined'))}">${esc(dateOf(ctx, j.createdAt))}</td>
<td class="inv-actions">
<form method="post" action="${base}/account/invitations/joins/${esc(j.id)}/approve" style="display:inline"><input type="hidden" name="csrf" value="${esc(p.csrf)}"><button>${esc(t(locale, 'invitations_approve'))}</button></form>
<form method="post" action="${base}/account/invitations/joins/${esc(j.id)}/reject" style="display:inline"><input type="hidden" name="csrf" value="${esc(p.csrf)}"><button class="alt">${esc(t(locale, 'invitations_reject'))}</button></form>
</td></tr>`,
    )
    .join('')}</tbody></table></div>`;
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
 *   pending: Array<{ id: string, name: string, purpose: string, createdAt: unknown }>,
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
    ? `<div style="overflow-x:auto"><table class="inv-table" style="font-size:.95rem">
<thead><tr><th>${esc(t(locale, 'invitations_col_purpose'))}</th><th>${esc(t(locale, 'invitations_col_groups'))}</th><th>${esc(t(locale, 'invitations_col_uses'))}</th><th>${esc(t(locale, 'invitations_col_expires'))}</th><th>${esc(t(locale, 'invitations_col_state'))}</th><th></th></tr></thead>
<tbody>${p.invitations
        .map(
          (i) => `<tr>
<td class="inv-wide" data-label="${esc(t(locale, 'invitations_col_purpose'))}">${esc(i.purpose)}</td>
<td data-label="${esc(t(locale, 'invitations_col_groups'))}">${i.groups.map((g) => esc(g)).join(', ')}</td>
<td data-label="${esc(t(locale, 'invitations_col_uses'))}">${esc(t(locale, 'invitations_uses', { count: String(i.use_count), max: String(i.max_uses) }))}</td>
<td data-label="${esc(t(locale, 'invitations_col_expires'))}">${esc(dateOf(ctx, i.expires_at))}</td>
<td data-label="${esc(t(locale, 'invitations_col_state'))}">${esc(stateLabel(ctx, i.state))}</td>
<td class="inv-actions"><a href="${base}/account/invitations/${esc(i.id)}">${esc(t(locale, 'invitations_open'))}</a></td>
</tr>`,
        )
        .join('')}</tbody></table></div>`
    : `<p class="inv-muted">${esc(t(locale, 'invitations_list_none'))}</p>`;

  return layout(
    ctx,
    t(locale, 'invitations_title'),
    `${STYLE()}
<h2>${esc(t(locale, 'invitations_title'))}</h2>
<p><a href="${base}/account">${esc(t(locale, 'invitations_back'))}</a></p>
<p><a href="${base}/account/invitations/people">${esc(t(locale, 'people_link_from_invitations'))}</a></p>
${p.notice ? `<p class="inv-notice">${esc(p.notice)}</p>` : ''}${p.error ? `<p class="inv-error">${esc(p.error)}</p>` : ''}
<div class="inv-box">
<h3>${esc(t(locale, 'invitations_new_title'))}</h3>
${form}
</div>
<div class="inv-box">
<h3>${esc(t(locale, 'invitations_waiting_title'))}</h3>
<p class="inv-muted" style="margin-top:0">${esc(t(locale, 'invitations_waiting_help'))}</p>
${p.pending.length ? `<p>${esc(t(locale, 'invitations_list_waiting', { count: String(p.pending.length) }))}</p>` : ''}
${pendingJoinsBlock(ctx, { basePath: p.basePath, csrf: p.csrf, items: p.pending, showPurpose: true })}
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
    `${STYLE()}
<h2>${esc(t(locale, 'invitations_result_title'))}</h2>
<p>${esc(t(locale, 'invitations_result_help', { purpose: p.purpose, groups: p.groups.join(', ') }))}</p>
<label>${esc(t(locale, 'invitations_result_link'))}<input id="inv-link" class="inv-link" readonly value="${esc(p.link)}"></label>
<p>
<button type="button" id="inv-copy">${esc(t(locale, 'invitations_result_copy'))}</button>
<span id="inv-copied" class="inv-muted" role="status"></span>
<button type="button" id="inv-share" hidden>${esc(t(locale, 'invitations_result_share'))}</button>
</p>
<img class="inv-qr" src="${esc(p.qr)}" alt="${esc(t(locale, 'invitations_result_qr'))}" width="220" height="220">
<p><a href="${esc(p.basePath)}/account/invitations">${esc(t(locale, 'invitations_result_back'))}</a></p>
${resultScript(ctx, p.link)}`,
  );
}

/**
 * Copy and share for the result page. Without script the link field alone still works. The share
 * button appears only where the browser offers navigator.share. The text is set from the
 * translations, never from the page.
 * @param {Ctx} ctx
 * @param {string} link
 */
export function resultScript(ctx, link) {
  const { locale } = ctx;
  const texts = JSON.stringify({
    copied: t(locale, 'invitations_result_copied'),
    copyFailed: t(locale, 'invitations_result_copy_failed'),
  });
  return `<script>
(function () {
  var link = document.getElementById('inv-link');
  var copy = document.getElementById('inv-copy');
  var share = document.getElementById('inv-share');
  var note = document.getElementById('inv-copied');
  var text = ${texts};
  var url = ${JSON.stringify(link)};
  function fallbackCopy() {
    link.focus();
    link.select();
    return document.execCommand && document.execCommand('copy');
  }
  copy.addEventListener('click', function () {
    var done = function () { note.textContent = text.copied; };
    var failed = function () { note.textContent = text.copyFailed; };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(done, function () { if (fallbackCopy()) done(); else failed(); });
    } else if (fallbackCopy()) {
      done();
    } else {
      failed();
    }
  });
  if (typeof navigator.share === 'function') {
    share.hidden = false;
    share.addEventListener('click', function () {
      navigator.share({ url: url }).catch(function () {});
    });
  }
})();
</script>`;
}

/**
 * One invitation, with its revoke button while it is still open.
 * @param {Ctx} ctx
 * @param {{
 *   basePath: string,
 *   csrf: string,
 *   invitation: { id: string, purpose: string, groups: string[], max_uses: number, use_count: number, expires_at: unknown, created_at: unknown, state: string },
 *   pending: Array<{ id: string, name: string, purpose: string, createdAt: unknown }>,
 *   members: Array<{ state: string, display_name: string, created_at: unknown }>,
 * }} p
 */
export function invitationDetailPage(ctx, p) {
  const { locale } = ctx;
  const i = p.invitation;
  const base = `${esc(p.basePath)}/account/invitations/${esc(i.id)}`;
  // Only a revoked invitation gets the revoked text; a used-up or expired one shows its state row.
  const revoke =
    i.state === 'open'
      ? `<div class="inv-box"><p class="inv-muted" style="margin-top:0">${esc(t(locale, 'invitations_detail_revoke_help'))}</p>
<form method="post" action="${base}/revoke"><input type="hidden" name="csrf" value="${esc(p.csrf)}">
<button class="inv-danger">${esc(t(locale, 'invitations_detail_revoke'))}</button></form></div>`
      : i.state === 'revoked'
        ? `<p class="inv-muted">${esc(t(locale, 'invitations_detail_revoked'))}</p>`
        : '';
  return layout(
    ctx,
    t(locale, 'invitations_detail_title'),
    `${STYLE()}
<h2>${esc(t(locale, 'invitations_detail_title'))}</h2>
<p><a href="${esc(p.basePath)}/account/invitations">${esc(t(locale, 'invitations_back'))}</a></p>
<table class="inv-table inv-kv">
<tr><th>${esc(t(locale, 'invitations_col_purpose'))}</th><td class="inv-wide">${esc(i.purpose)}</td></tr>
<tr><th>${esc(t(locale, 'invitations_col_groups'))}</th><td>${i.groups.map((g) => esc(g)).join(', ')}</td></tr>
<tr><th>${esc(t(locale, 'invitations_col_uses'))}</th><td>${esc(t(locale, 'invitations_uses', { count: String(i.use_count), max: String(i.max_uses) }))}</td></tr>
<tr><th>${esc(t(locale, 'invitations_col_expires'))}</th><td>${esc(dateOf(ctx, i.expires_at))}</td></tr>
<tr><th>${esc(t(locale, 'invitations_col_state'))}</th><td>${esc(stateLabel(ctx, i.state))}</td></tr>
</table>
${revoke}
<div class="inv-box">
<h3>${esc(t(locale, 'invitations_waiting_title'))}</h3>
${pendingJoinsBlock(ctx, { basePath: p.basePath, csrf: p.csrf, items: p.pending, showPurpose: false })}
</div>
<div class="inv-box">
<h3>${esc(t(locale, 'invitations_members_title'))}</h3>
${
  p.members.length
    ? `<ul>${p.members
        .map(
          (m) =>
            `<li>${esc(m.display_name)} · ${esc(dateOf(ctx, m.created_at))}${m.state === 'pending' ? ` · ${esc(t(locale, 'invitations_col_waiting'))}` : ''}</li>`,
        )
        .join('')}</ul>`
    : `<p class="inv-muted">${esc(t(locale, 'invitations_members_none'))}</p>`
}
</div>`,
  );
}

/**
 * The verify block as a page, when a fresh confirmation is needed before a link is made.
 * @param {Ctx} ctx
 * @param {{ basePath: string, csrf: string, hasEmail: boolean, passkeysOn: boolean, intro?: string }} p
 */
export function invitationVerifyPage(ctx, p) {
  return layout(
    ctx,
    t(ctx.locale, 'invitations_title'),
    `${STYLE()}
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
    `${STYLE()}
<h2>${esc(t(ctx.locale, 'error_title'))}</h2>
<p>${esc(t(ctx.locale, 'invitations_not_found_body'))}</p>
<p><a href="${esc(basePath)}/account/invitations">${esc(t(ctx.locale, 'invitations_back'))}</a></p>`,
  );
}

/**
 * The pages a person sees who opens an invitation link (docs/invitations-plan.md, phase 3). The
 * first page shows what the link gives and what is stored, and asks for the name and the age; a
 * second page makes the passkey; a join page is for a person who already has an account.
 */

/** @typedef {{ name: string, description: string }} GroupInfo */

/**
 * The retention sentence of the first page, from the configured days. Zero inactive days means
 * accounts are not disabled for lack of sign-ins.
 * @param {Ctx} ctx
 * @param {{ accountInactiveDays: number, accountDeleteDays: number, controller: string }} p
 */
function retentionText(ctx, p) {
  const controller = p.controller || '—';
  return p.accountInactiveDays > 0
    ? t(ctx.locale, 'invite_retention', {
        inactive: String(p.accountInactiveDays),
        delete: String(p.accountDeleteDays),
        controller,
      })
    : t(ctx.locale, 'invite_retention_never', { controller });
}

/**
 * The first page of an invitation: who invites, what it gives, what is stored, the name and the
 * age box, and the one link for a person who already has an account.
 * @param {Ctx} ctx
 * @param {{
 *   basePath: string,
 *   token: string,
 *   inviter: string | null,
 *   purpose: string,
 *   groups: GroupInfo[],
 *   minAge: number,
 *   maxUses: number,
 *   accountInactiveDays: number,
 *   accountDeleteDays: number,
 *   controller: string,
 *   privacyUrl: string,
 *   name?: string,
 *   error?: string,
 * }} p
 */
export function inviteStartPage(ctx, p) {
  const { locale } = ctx;
  const base = `${esc(p.basePath)}/invite/${esc(p.token)}`;
  const groups = p.groups
    .map(
      (g) =>
        `<li><strong>${esc(g.name)}</strong>${g.description && g.description !== g.name ? `<br><span class="inv-muted">${esc(g.description)}</span>` : ''}</li>`,
    )
    .join('');
  const age =
    p.minAge > 0
      ? `<label class="inv-check"><input type="checkbox" name="age_ok" value="yes" required><span>${esc(t(locale, 'invite_age_label', { age: String(p.minAge) }))}</span></label>`
      : '';
  return layout(
    ctx,
    t(locale, 'invite_title'),
    `${STYLE()}
<h2>${esc(t(locale, 'invite_title'))}</h2>
<p>${esc(p.inviter ? t(locale, 'invite_invited_by', { name: p.inviter }) : '')}</p>
<p>${esc(t(locale, 'invite_purpose', { purpose: p.purpose }))}</p>
${p.maxUses > 1 ? `<p class="inv-muted">${esc(t(locale, 'invite_approval'))}</p>` : ''}
<h3>${esc(t(locale, 'invite_groups_title'))}</h3>
<ul>${groups}</ul>
<h3>${esc(t(locale, 'invite_stored_title'))}</h3>
<p>${esc(t(locale, 'invite_stored_body'))}</p>
<p class="inv-muted">${esc(retentionText(ctx, p))}</p>
<p><a href="${esc(p.privacyUrl)}">${esc(t(locale, 'invite_privacy_link'))}</a></p>
${p.error ? `<p class="inv-error">${esc(t(locale, p.error))}</p>` : ''}
<form method="post" action="${base}">
<label>${esc(t(locale, 'invite_name_label'))}<input name="name" autocomplete="name" maxlength="100" required value="${esc(p.name ?? '')}"></label>
${age}
<p class="inv-muted">${esc(t(locale, 'invite_email_later'))}</p>
<button>${esc(t(locale, 'invite_continue'))}</button>
</form>
<h3>${esc(t(locale, 'invite_existing_title'))}</h3>
<form method="post" action="${base}/existing">
<button class="alt">${esc(t(locale, 'invite_existing_button'))}</button>
</form>`,
  );
}

/**
 * The passkey page of a new person. The passkey block is the one of the account pages; its script
 * is the same file, and its content security policy allows only that script and the options URL.
 * @param {Ctx} ctx
 * @param {{ issuer: string, basePath: string, token: string, csrf: string, error?: string }} p
 */
export function invitePasskeyPage(ctx, p) {
  const { locale } = ctx;
  const base = `${esc(p.basePath)}/invite/${esc(p.token)}`;
  const block = `<div hidden class="pk-block" data-passkey="create" data-options-url="${base}/passkey/options" data-action="${base}/passkey" data-csrf="${esc(p.csrf)}" data-msg-failed="${esc(t(locale, 'invite_passkey_failed'))}" data-msg-cancelled="${esc(t(locale, 'passkey_cancelled'))}" data-msg-exists="${esc(t(locale, 'passkey_exists'))}" data-msg-busy="${esc(t(locale, 'passkey_busy'))}">
<button type="button" data-passkey-start>${esc(t(locale, 'invite_passkey_create'))}</button>
<p class="inv-error" role="alert"></p>
</div>`;
  return layout(
    ctx,
    t(locale, 'invite_passkey_title'),
    `${STYLE()}
<h2>${esc(t(locale, 'invite_passkey_title'))}</h2>
<p>${esc(t(locale, 'invite_passkey_help'))}</p>
${p.error ? `<p class="inv-error">${esc(t(locale, p.error))}</p>` : ''}
<p hidden data-passkey-unsupported class="inv-error">${esc(t(locale, 'invite_passkey_unsupported'))}</p>
${block}
<p><a href="${base}">${esc(t(locale, 'invite_back_to_start'))}</a></p>
<script src="${esc(p.issuer)}/passkeys.js" defer></script>`,
  );
}

/**
 * The one page for every reason a link cannot be used. Its text never says which reason, and it
 * links nowhere: the visitor may have no account, and a link to one would show which pages exist.
 * @param {Ctx} ctx
 */
export function inviteInvalidPage(ctx) {
  return layout(
    ctx,
    t(ctx.locale, 'invite_invalid_title'),
    `${STYLE()}
<h2>${esc(t(ctx.locale, 'invite_invalid_title'))}</h2>
<p>${esc(t(ctx.locale, 'invite_invalid_body'))}</p>`,
  );
}

/**
 * The page of a signed-in person who may accept a link: what it gives, and accept or not now.
 * @param {Ctx} ctx
 * @param {{ basePath: string, csrf: string, inviter: string | null, purpose: string, groups: GroupInfo[], maxUses: number }} p
 */
export function joinPage(ctx, p) {
  const { locale } = ctx;
  const base = esc(p.basePath);
  // Raw names here: the whole sentence is escaped once, below. Escaping them first would show "&amp;".
  const groups = p.groups.map((g) => g.name).join(', ');
  return layout(
    ctx,
    t(locale, 'join_title'),
    `${STYLE()}
<h2>${esc(t(locale, 'join_title'))}</h2>
<p>${esc(t(locale, 'join_help', { groups, inviter: p.inviter ?? t(locale, 'join_inviter_unknown') }))}</p>
<p>${esc(t(locale, 'invite_purpose', { purpose: p.purpose }))}</p>
${p.maxUses > 1 ? `<p class="inv-muted">${esc(t(locale, 'invite_approval'))}</p>` : ''}
<form method="post" action="${base}/account/join" style="display:inline">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<button>${esc(t(locale, 'join_accept'))}</button>
</form>
<form method="post" action="${base}/account/join/decline" style="display:inline">
<input type="hidden" name="csrf" value="${esc(p.csrf)}">
<button class="alt">${esc(t(locale, 'join_not_now'))}</button>
</form>`,
  );
}

/**
 * After an accepted join.
 * @param {Ctx} ctx
 * @param {{ basePath: string, state: 'approved' | 'pending' | 'already' }} p
 */
export function joinDonePage(ctx, p) {
  const key =
    p.state === 'approved'
      ? 'join_done_approved'
      : p.state === 'pending'
        ? 'join_done_pending'
        : 'join_already';
  return layout(
    ctx,
    t(ctx.locale, 'join_title'),
    `${STYLE()}
<h2>${esc(t(ctx.locale, 'join_title'))}</h2>
<p>${esc(t(ctx.locale, key))}</p>
<p><a href="${esc(p.basePath)}/account">${esc(t(ctx.locale, 'welcome_to_account'))}</a></p>`,
  );
}

/**
 * The page after a new account is made: ready, or waiting for approval. It is the only page a
 * person waiting for approval may open besides the account page.
 * @param {Ctx} ctx
 * @param {{ basePath: string, pending: boolean, inviter: string | null, canAddEmail: boolean, secondPasskey?: boolean }} p
 */
export function welcomePage(ctx, p) {
  const { locale } = ctx;
  const base = esc(p.basePath);
  const inviter = p.inviter ?? t(locale, 'welcome_inviter_unknown');
  if (p.pending) {
    return layout(
      ctx,
      t(locale, 'welcome_pending_title'),
      `${STYLE()}
<h2>${esc(t(locale, 'welcome_pending_title'))}</h2>
<p>${esc(t(locale, 'welcome_pending_body', { inviter }))}</p>
<p><a href="${base}/account">${esc(t(locale, 'welcome_to_account'))}</a></p>`,
    );
  }
  return layout(
    ctx,
    t(locale, 'welcome_title'),
    `${STYLE()}
<h2>${esc(t(locale, 'welcome_title'))}</h2>
<h3>${esc(t(locale, 'welcome_next_title'))}</h3>
<p>${esc(t(locale, 'welcome_next_body'))}</p>
${p.secondPasskey ? secondPasskeyBlock(ctx, p.basePath) : ''}
${
  p.canAddEmail
    ? `<h3>${esc(t(locale, 'welcome_add_email'))}</h3>
<p class="inv-muted">${esc(t(locale, 'welcome_add_email_help'))}</p>
<p><a href="${base}/account/email">${esc(t(locale, 'welcome_add_email'))}</a></p>`
    : ''
}
<p><a href="${base}/account">${esc(t(locale, 'welcome_to_account'))}</a></p>`,
  );
}
