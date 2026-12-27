import { t } from '../i18n.js';
import { esc, layout } from './pages.js';
import { dateOf, resultScript, STYLE } from './invitePages.js';

/**
 * Pages of account recovery and reactivation (docs/invitations-plan.md, phase 4). The public pages
 * of a recovery link (/recover/:token) and the leader's pages (the list of people, and the link
 * once made). Every value goes through esc(); every text is translated.
 */

/** @typedef {{ config: import('../config.js').Config, locale: import('../i18n.js').Locale }} Ctx */

/**
 * The first page of a recovery link: whose account it is, and that the old passkeys stop working.
 * Nothing is used here; the button goes on to the passkey page.
 * @param {Ctx} ctx
 * @param {{ basePath: string, token: string, name: string | null }} p
 */
export function recoverStartPage(ctx, p) {
  const { locale } = ctx;
  const base = `${esc(p.basePath)}/recover/${esc(p.token)}`;
  return layout(
    ctx,
    t(locale, 'recover_title'),
    `${STYLE()}
<h2>${esc(t(locale, 'recover_title'))}</h2>
<p>${esc(t(locale, 'recover_for', { name: p.name ?? '' }))}</p>
<p class="inv-muted">${esc(t(locale, 'recover_help'))}</p>
<form method="post" action="${base}">
<button>${esc(t(locale, 'invite_continue'))}</button>
</form>`,
  );
}

/**
 * The passkey page of a recovery. Same block and script as the invitation's passkey page; the
 * options and the answer go to the recovery routes.
 * @param {Ctx} ctx
 * @param {{ issuer: string, basePath: string, token: string, csrf: string, error?: string }} p
 */
export function recoverPasskeyPage(ctx, p) {
  const { locale } = ctx;
  const base = `${esc(p.basePath)}/recover/${esc(p.token)}`;
  const block = `<div hidden class="pk-block" data-passkey="create" data-options-url="${base}/passkey/options" data-action="${base}/passkey" data-csrf="${esc(p.csrf)}" data-msg-failed="${esc(t(locale, 'invite_passkey_failed'))}" data-msg-cancelled="${esc(t(locale, 'passkey_cancelled'))}" data-msg-exists="${esc(t(locale, 'passkey_exists'))}" data-msg-busy="${esc(t(locale, 'passkey_busy'))}">
<button type="button" data-passkey-start>${esc(t(locale, 'invite_passkey_create'))}</button>
<p class="inv-error" role="alert"></p>
</div>`;
  return layout(
    ctx,
    t(locale, 'recover_passkey_title'),
    `${STYLE()}
<h2>${esc(t(locale, 'recover_passkey_title'))}</h2>
<p>${esc(t(locale, 'recover_passkey_help'))}</p>
${p.error ? `<p class="inv-error">${esc(t(locale, p.error))}</p>` : ''}
<p hidden data-passkey-unsupported class="inv-error">${esc(t(locale, 'invite_passkey_unsupported'))}</p>
${block}
<p><a href="${base}">${esc(t(locale, 'recover_back'))}</a></p>
<script src="${esc(p.issuer)}/passkeys.js" defer></script>`,
  );
}

/**
 * The leader's list of people who may be recovered or reactivated. Names, groups, the join date
 * and the state. No address and no sign-in time. Each row has the one button that applies.
 * @param {Ctx} ctx
 * @param {{
 *   basePath: string,
 *   csrf: string,
 *   people: Array<{ id: string, name: string | null, groups: string[], createdAt: unknown, state: string, action: 'recover' | 'reactivate', note?: { key: string, date: Date } | null }>,
 *   notice?: string,
 *   error?: string,
 * }} p
 */
export function peoplePage(ctx, p) {
  const { locale } = ctx;
  const base = esc(p.basePath);
  const rows = p.people.length
    ? `<div style="overflow-x:auto"><table class="inv-table" style="font-size:.95rem">
<thead><tr><th>${esc(t(locale, 'name'))}</th><th>${esc(t(locale, 'invitations_col_groups'))}</th><th>${esc(t(locale, 'invitations_col_joined'))}</th><th>${esc(t(locale, 'people_col_state'))}</th><th></th></tr></thead>
<tbody>${p.people
        .map((person) => {
          const id = esc(person.id);
          const button =
            person.action === 'reactivate'
              ? `<form method="post" action="${base}/account/invitations/people/${id}/reactivate" style="display:inline"><input type="hidden" name="csrf" value="${esc(p.csrf)}"><button>${esc(t(locale, 'people_reactivate_button'))}</button></form>`
              : `<form method="post" action="${base}/account/invitations/people/${id}/recovery" style="display:inline"><input type="hidden" name="csrf" value="${esc(p.csrf)}"><button>${esc(t(locale, 'people_recover_button'))}</button></form>`;
          return `<tr>
<td data-label="${esc(t(locale, 'name'))}">${esc(person.name ?? '—')}</td>
<td data-label="${esc(t(locale, 'invitations_col_groups'))}">${person.groups.map((g) => esc(g)).join(', ')}</td>
<td data-label="${esc(t(locale, 'invitations_col_joined'))}">${esc(dateOf(ctx, person.createdAt))}</td>
<td data-label="${esc(t(locale, 'people_col_state'))}">${esc(t(locale, person.state === 'inactive' ? 'people_state_inactive' : 'people_state_active'))}${
            person.note
              ? `<br><span class="inv-muted">${esc(t(locale, person.note.key, { date: dateOf(ctx, person.note.date) }))}</span>`
              : ''
          }</td>
<td class="inv-actions">${button}</td>
</tr>`;
        })
        .join('')}</tbody></table></div>`
    : `<p class="inv-muted">${esc(t(locale, 'people_none'))}</p>`;
  return layout(
    ctx,
    t(locale, 'people_title'),
    `${STYLE()}
<h2>${esc(t(locale, 'people_title'))}</h2>
<p><a href="${base}/account/invitations">${esc(t(locale, 'invitations_back'))}</a></p>
<p class="inv-muted">${esc(t(locale, 'people_help'))}</p>
${p.notice ? `<p class="inv-notice">${esc(t(locale, p.notice))}</p>` : ''}${p.error ? `<p class="inv-error">${esc(t(locale, p.error))}</p>` : ''}
<div class="inv-box">
${rows}
</div>`,
  );
}

/**
 * Shown once, right after a recovery link is made: the link, a QR code, and the warning that the
 * old passkeys stop working when it is used.
 * @param {Ctx} ctx
 * @param {{ basePath: string, link: string, qr: string, name: string | null, expiresAt: unknown }} p
 */
export function recoveryLinkPage(ctx, p) {
  const { locale } = ctx;
  return layout(
    ctx,
    t(locale, 'recovery_link_title'),
    `${STYLE()}
<h2>${esc(t(locale, 'recovery_link_title'))}</h2>
<p><strong>${esc(t(locale, 'recovery_link_for', { name: p.name ?? '—' }))}</strong></p>
<div class="inv-box"><p>${esc(t(locale, 'recovery_link_warning'))}</p></div>
<p class="inv-muted">${esc(t(locale, 'recovery_link_expires'))} ${esc(t(locale, 'recovery_link_replaces'))}</p>
<label>${esc(t(locale, 'invitations_result_link'))}<input id="inv-link" class="inv-link" readonly value="${esc(p.link)}"></label>
<p>
<button type="button" id="inv-copy">${esc(t(locale, 'invitations_result_copy'))}</button>
<span id="inv-copied" class="inv-muted" role="status"></span>
<button type="button" id="inv-share" hidden>${esc(t(locale, 'invitations_result_share'))}</button>
</p>
<img class="inv-qr" src="${esc(p.qr)}" alt="${esc(t(locale, 'invitations_result_qr'))}" width="220" height="220">
<p><a href="${esc(p.basePath)}/account/invitations/people">${esc(t(locale, 'recovery_link_back'))}</a></p>
${resultScript(ctx, p.link)}`,
  );
}
