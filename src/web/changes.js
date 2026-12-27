import { activeAdminById } from '../admin/auth.js';
import { audit } from '../audit.js';
import { isStaffUser } from './staff.js';
import { checkEntries } from '../mcp/checks.js';
import { reason, reasonText } from '../mcp/reasons.js';
import { removeDbMcpEntry, runDbMcpSelection } from '../mcp/commitRun.js';
import { createInvitation } from '../invitations.js';
import { movedLabelEntries } from '../mcp/identity.js';
import { userRefsOf, sentencesFor } from '../mcp/describe.js';
import { parseSelection, selectionValue } from '../mcp/entries.js';
import { clearDbMcpCommitList, getDbMcpState } from '../mcp/dbState.js';
import { getFixedTimeRemainingMs, isFixedTimeRunning } from '../client/mcpState.js';
import { t } from '../i18n.js';
import { esc, layout } from './pages.js';
import { sendAccountLogin } from './passkeys.js';
import { validCsrf } from './sealed.js';
import { rememberChangesReturn } from './changesReturn.js';
import { recallRun, rememberRun } from './runResults.js';
import { themeRootCss } from './theme.js';

/**
 * The admin API is needed to run anything. Where it is not wired, a run must fail loudly: an answer
 * that looks like a result would hide the fault.
 */
export function unavailableAdminApi() {
  return /** @type {(op?: unknown, args?: unknown) => Promise<never>} */ (
    async () => {
      throw new Error('Admin API not available');
    }
  );
}

/**
 * The Changes page (`<base>/account/changes`): the staged commit list, checked, with one Run for the
 * ticked entries (docs/cli-mcp.md, "Changes page"). Staff may see it; only an active administrator,
 * read fresh, may run. The account page shows only a summary and a link here.
 */

/**
 * Notices the page may show. A redirect names one of these keys; the text is translated on the page.
 */
const NOTICE_KEYS = new Set([
  'changes_removed',
  'changes_not_found',
  'changes_busy',
  'changes_nothing_selected',
]);

/**
 * The fixed keys the `mcp_notice` and `mcp_error` query values may take, and the message each one
 * shows. Any other value is ignored: a redirect never carries arbitrary text.
 * @type {Record<string, string>}
 */
export const MCP_NOTICE_TEXT = {
  lease_enabled: 'account_mcp_notice_lease_enabled',
  lease_cancelled: 'account_mcp_notice_lease_cancelled',
  cleared: 'account_mcp_notice_cleared',
};
/** @type {Record<string, string>} */
export const MCP_ERROR_TEXT = {
  click_run: 'account_mcp_error_click_run',
  busy: 'account_mcp_error_busy',
};

/**
 * Destructive by the API spec, or by the name rules the account page always used.
 * @param {any} item
 * @param {Map<string, any>} opsById
 */
function isDestructive(item, opsById) {
  const op = opsById.get(item.operationId);
  if (op) return op.destructive === true || op.method === 'delete';
  return (
    item.method === 'delete' || item.command?.includes('delete') || item.command?.includes('rotate')
  );
}

/**
 * Pseudonyms of the people an entry names, from the owner's directory: shown beside the sentence.
 * @param {import('pg').Pool} pool
 * @param {string} ownerId
 * @param {any[]} items
 * @returns {Promise<Map<string, string[]>>} user id -> pseudo: aliases
 */
async function aliasesByUser(pool, ownerId, items, locale = 'en') {
  const ids = userRefsOf(items).filter((id) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
  );
  const subjectIds = items.flatMap(subjectRefsOf).map((value) => value.slice(8));
  /** @type {Map<string, string[]>} */
  const out = new Map();
  if (ids.length > 0) {
    const { rows } = await pool.query(
      `SELECT s.tunnus_user_id::text AS user_id, p.pseudonym
         FROM mcp_identity_subjects s
         JOIN mcp_pseudonyms p ON p.subject_id = s.id AND p.owner_user_id = s.owner_user_id
        WHERE s.owner_user_id = $1 AND s.tunnus_user_id = ANY($2::uuid[])
        ORDER BY p.pseudonym`,
      [ownerId, ids],
    );
    for (const row of rows) {
      const list = out.get(row.user_id) ?? [];
      list.push(`pseudo:${row.pseudonym}`);
      out.set(row.user_id, list);
    }
  }
  if (subjectIds.length > 0) {
    // An unlinked person of createUser: the owner's label for it, else the subject's label.
    const { rows } = await pool.query(
      `SELECT s.id::text AS subject_id, s.label, p.pseudonym
         FROM mcp_identity_subjects s
         LEFT JOIN mcp_pseudonyms p ON p.subject_id = s.id AND p.owner_user_id = s.owner_user_id
        WHERE s.owner_user_id = $1 AND s.id = ANY($2::uuid[])
        ORDER BY p.pseudonym`,
      [ownerId, subjectIds],
    );
    for (const row of rows) {
      const key = `subject:${row.subject_id}`;
      const list = out.get(key) ?? [];
      if (row.pseudonym) list.push(`pseudo:${row.pseudonym}`);
      else if (list.length === 0 && row.label) list.push(row.label);
      out.set(key, list);
    }
    for (const id of subjectIds) {
      const key = `subject:${id}`;
      if (!out.get(key)?.length) {
        out.set(key, [t(/** @type {any} */ (locale), 'mcp_part_person_without_account')]);
      }
    }
  }
  return out;
}

/**
 * The text of each `subject:<id>` value of the items for a sentence: the owner's label for it, else
 * the subject's label, else the translated text (aliasesByUser). Never the raw value.
 * @param {Map<string, string[]>} aliases
 * @param {any[]} items
 * @param {string} locale
 * @returns {Map<string, string>}
 */
function subjectNamesFor(aliases, items, locale) {
  /** @type {Map<string, string>} */
  const names = new Map();
  for (const ref of items.flatMap(subjectRefsOf)) {
    names.set(
      ref,
      aliases.get(ref)?.[0] ?? t(/** @type {any} */ (locale), 'mcp_part_person_without_account'),
    );
  }
  return names;
}

/**
 * The `subject:<id>` values of an entry (a createUser that links an unlinked identity).
 * @param {any} item
 * @returns {string[]}
 */
function subjectRefsOf(item) {
  const ref = item?.body?.ref;
  return typeof ref === 'string' && ref.startsWith('subject:') ? [ref] : [];
}

/**
 * Everything the page shows, read fresh.
 * @param {any} deps
 * @param {any} acct
 * @param {any} ctx
 * @param {{ ticked?: string[] | null }} [options]
 */
async function loadView(deps, acct, ctx, { ticked = null } = {}) {
  const { pool, spec, opsById, callAdminApi } = deps;
  const state = await getDbMcpState(pool, acct.user.id);
  const canRun = (await activeAdminById(pool, acct.user.id)).ok;
  /** @type {any} */
  const callApi = canRun
    ? (/** @type {any} */ op, /** @type {any} */ args) => callAdminApi(op, args, acct.user)
    : undefined;
  const list = state.commitList;
  const getUserOp = opsById.get('getUser');
  const aliases = await aliasesByUser(pool, acct.user.id, list, ctx.locale);
  const sentences = await sentencesFor(list, {
    locale: ctx.locale,
    mode: 'open',
    callApi,
    getUserOp,
    getGroupOp: opsById.get('getGroup'),
    subjects: subjectNamesFor(aliases, list, ctx.locale),
  });
  const checks = canRun
    ? await checkEntries(list, { spec, callApi })
    : list.map(() => /** @type {const} */ ({ ok: true, reasons: [], dependsOn: [] }));
  // An entry whose label moved to another person does not run: it is shown, and cannot be ticked.
  const moved = await movedLabelEntries(pool, acct.user.id, list);

  /** @type {Map<number, number[]>} */
  const neededBy = new Map();
  checks.forEach((check, j) => {
    for (const k of check.dependsOn) neededBy.set(k, [...(neededBy.get(k) ?? []), j + 1]);
  });

  const entries = list.map((/** @type {any} */ item, /** @type {number} */ i) => {
    const check = checks[i];
    const users = [...userRefsOf([item]), ...subjectRefsOf(item)];
    const names = users.flatMap((u) => aliases.get(u) ?? []);
    const isMoved = moved.has(item.id);
    const ok = check.ok && !isMoved;
    return {
      id: item.id,
      number: i + 1,
      sentence: sentences[i],
      value: selectionValue(item),
      ok,
      reasons: isMoved ? [...check.reasons, reason('check_label_moved')] : check.reasons,
      needs: check.dependsOn.map((k) => k + 1),
      neededBy: neededBy.get(i) ?? [],
      tick: ok && canRun && (ticked === null ? true : ticked.includes(item.id)),
      aliases: names,
      destructive: isDestructive(item, opsById),
      stagedBy: item.stagedBy?.label || item.stagedBy?.email || 'MCP client',
      stagedAt: item.stagedAt ?? '',
      json: JSON.stringify(
        { operationId: item.operationId, params: item.params ?? {}, body: item.body ?? null },
        null,
        2,
      ),
    };
  });

  return {
    canRun,
    listLocked: Boolean(state.listLocked),
    fixedTimeRunning: isFixedTimeRunning(state),
    remainingMinutes: Math.ceil(getFixedTimeRemainingMs(state) / 60000),
    entries,
    ids: list.map((/** @type {any} */ item) => item.id),
  };
}

/**
 * The routes. `callAdminApi(op, args, user)` runs one admin operation in-process (the same check as
 * before: an active administrator, read fresh).
 * @param {import('express').Router} router
 * @param {{
 *   config: any,
 *   hasFreshProof?: (req: any, acct: any) => boolean,
 *   pool: import('pg').Pool,
 *   form: import('express').RequestHandler,
 *   resolveAccount: (req: any, res: any) => Promise<any>,
 *   ctxOf: (req: any) => { config: any, locale: any },
 *   callAdminApi: (op: any, args: any, user: any) => Promise<any>,
 *   opsById: Map<string, any>,
 *   spec: any,
 * }} deps
 */
export function registerChangesRoutes(router, deps) {
  const { config, pool, form, resolveAccount, ctxOf, hasFreshProof } = deps;
  const base = config.basePath;
  const back = (/** @type {string} */ query) => `${base}/account/changes${query}`;

  /** Sign-in and CSRF, then staff. Returns the account, or null after the answer was sent. */
  /** @param {any} req @param {any} res */
  async function staffPost(req, res) {
    const acct = await resolveAccount(req, res);
    if (!acct) {
      res.redirect(302, `${base}/account`);
      return null;
    }
    if (!validCsrf(config.keyEncryptionSecret, acct.sid, req.body?.csrf)) {
      res.status(403).send('Invalid CSRF token');
      return null;
    }
    if (!isStaffUser(acct.user)) {
      res.status(403).send('Forbidden: admin only');
      return null;
    }
    return acct;
  }

  router.get('/account/changes', async (req, res) => {
    const ctx = ctxOf(req);
    const acct = await resolveAccount(req, res);
    if (!acct) {
      rememberChangesReturn(config, res);
      return void sendAccountLogin(res, config, ctx);
    }
    if (!isStaffUser(acct.user)) return void res.redirect(303, `${base}/account`);
    const ticked =
      typeof req.query.ticked === 'string'
        ? req.query.ticked.split(',').filter((x) => x.length > 0 && x.length <= 100)
        : null;
    const view = await loadView(deps, acct, ctx, { ticked });
    const notice = typeof req.query.notice === 'string' ? req.query.notice : '';
    const mcpNotice = typeof req.query.mcp_notice === 'string' ? req.query.mcp_notice : '';
    const mcpError = typeof req.query.mcp_error === 'string' ? req.query.mcp_error : '';
    res.set('Cache-Control', 'no-store');
    res.send(
      changesPage(ctx, {
        ...view,
        csrf: acct.csrf,
        basePath: base,
        notice: NOTICE_KEYS.has(notice) ? notice : undefined,
        mcpNotice: Object.hasOwn(MCP_NOTICE_TEXT, mcpNotice) ? mcpNotice : undefined,
        mcpError: Object.hasOwn(MCP_ERROR_TEXT, mcpError) ? mcpError : undefined,
        run: recallRun(acct.user.id, req.query.run),
      }),
    );
  });

  // The new-entries poll: only the ids, for staff with a session.
  router.get('/account/changes/ids', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const acct = await resolveAccount(req, res);
    if (!acct || !isStaffUser(acct.user)) return void res.status(403).json({ ids: [] });
    const state = await getDbMcpState(pool, acct.user.id);
    res.json({ ids: state.commitList.map((/** @type {any} */ item) => item.id) });
  });

  router.post('/account/changes/run', form, async (req, res) => {
    const acct = await staffPost(req, res);
    if (!acct) return;
    // Running is the admin API itself: an active is_admin, read fresh.
    if (!(await activeAdminById(pool, acct.user.id)).ok) {
      return void res.status(403).send('Forbidden: admin only');
    }
    const ctx = ctxOf(req);
    const raw = [req.body?.select]
      .flat()
      .filter((/** @type {unknown} */ v) => typeof v === 'string');
    const selections = raw.map((v) => parseSelection(v));
    const callApi = (/** @type {any} */ op, /** @type {any} */ args) =>
      deps.callAdminApi(op, args, acct.user);
    /** @type {any} */
    let run;
    if (selections.length === 0) {
      run = { status: 'empty', executed: [], failed: null, changed: [], checks: [], notRun: 0 };
    } else if (selections.some((s) => s === null)) {
      run = { status: 'changed', executed: [], failed: null, changed: [], checks: [], notRun: 0 };
    } else {
      run = await runDbMcpSelection(pool, {
        userId: acct.user.id,
        selections: /** @type {{ id: string, hash: string }[]} */ (selections),
        spec: deps.spec,
        callApi,
        opsById: deps.opsById,
        describeItems: async (items) =>
          sentencesFor(items, {
            locale: ctx.locale,
            mode: 'open',
            callApi,
            getUserOp: deps.opsById.get('getUser'),
            getGroupOp: deps.opsById.get('getGroup'),
            subjects: subjectNamesFor(
              await aliasesByUser(pool, acct.user.id, items, ctx.locale),
              items,
              ctx.locale,
            ),
          }),
        ip: req.ip ?? null,
        actorUserId: acct.user.id,
        // A staged invitation is made with the same fresh proof the invitations page asks for.
        createInvite: async (/** @type {string} */ userId, /** @type {any} */ body) => {
          if (!hasFreshProof?.(req, acct) && !acct.freshEmail) {
            throw new Error('fresh_proof_required');
          }
          const made = await createInvitation({ pool, config }, userId, {
            purpose: body?.purpose,
            groupIds: body?.groupIds,
            maxUses: body?.maxUses,
            days: body?.days,
            ip: req.ip ?? null,
          });
          return { url: `${config.issuer}/invite/${made.token}`, groups: made.groups };
        },
      });
    }
    // POST/redirect/GET: the result is shown by the page the redirect opens (see runResults.js).
    const token = rememberRun(acct.user.id, run);
    res.redirect(303, back(`?run=${token}`));
  });

  router.post('/account/changes/remove', form, async (req, res) => {
    const acct = await staffPost(req, res);
    if (!acct) return;
    const entryId = typeof req.body?.entry === 'string' ? req.body.entry : '';
    const out = await removeDbMcpEntry(pool, {
      userId: acct.user.id,
      entryId,
      ip: req.ip ?? null,
    });
    const notice = out.ok
      ? 'changes_removed'
      : out.reason === 'busy'
        ? 'changes_busy'
        : 'changes_not_found';
    res.redirect(303, back(`?notice=${notice}`));
  });

  // Run the old "commit" button (a page open before this change): nothing runs; the page says how.
  router.post('/account/mcp/commit', form, async (req, res) => {
    const acct = await staffPost(req, res);
    if (!acct) return;
    res.redirect(303, back('?mcp_error=click_run'));
  });

  /** @param {any} req @param {any} res */
  const clearList = async (req, res) => {
    const acct = await staffPost(req, res);
    if (!acct) return;
    const out = await clearDbMcpCommitList(pool, { userId: acct.user.id });
    if (out.busy) return void res.redirect(303, back('?notice=changes_busy'));
    await audit(pool, {
      action: 'mcp.list_cleared',
      actorUserId: acct.user.id,
      ip: req.ip ?? null,
    });
    res.redirect(303, back('?mcp_notice=cleared'));
  };
  router.post('/account/changes/clear', form, clearList);
  // The clear button of a page open before the Changes page existed.
  router.post('/account/mcp/clear', form, clearList);
}

/**
 * The Changes page.
 * @param {{ locale: any, config: any }} ctx
 * @param {any} p
 */
export function changesPage(ctx, p) {
  const { locale } = ctx;
  const base = p.basePath;
  const tr = (/** @type {string} */ key, /** @type {Record<string, string>} */ vars = {}) =>
    t(locale, key, vars);
  const count = p.entries.length;

  // The direct-window badge says what it is: "Direct running: off", or "on, N min left".
  const windowChip = p.fixedTimeRunning
    ? `<span class="chip ok">${esc(tr('account_mcp_direct_on', { minutes: String(p.remainingMinutes) }))}</span>`
    : `<span class="chip">${esc(tr('account_mcp_direct_off'))}</span>`;
  const lock = p.listLocked
    ? `<span class="chip warn">🔒 ${esc(tr('account_mcp_locked'))}</span>`
    : `<span class="chip ok">🟢 ${esc(tr('account_mcp_unlocked'))}</span>`;

  const hidden = (/** @type {string} */ name, /** @type {string} */ value) =>
    `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;
  const csrf = hidden('csrf', p.csrf);

  const controls = p.canRun
    ? `<div class="controls">
<div class="ctl-row">${windowChip}
<form method="post" action="${esc(base)}/account/mcp/lease" class="inline">${csrf}
<input type="hidden" name="action" value="${p.fixedTimeRunning ? 'cancel' : 'enable'}">
<button class="alt small">${esc(tr(p.fixedTimeRunning ? 'account_mcp_cancel_lease' : 'account_mcp_enable_15m'))}</button></form>
</div>
<div class="ctl-row">${lock}
<form method="post" action="${esc(base)}/account/mcp/lock" class="inline">${csrf}
<input type="hidden" name="locked" value="${p.listLocked ? 'false' : 'true'}">
<button class="secondary small">${esc(tr(p.listLocked ? 'account_mcp_unlock_list' : 'account_mcp_lock_list'))}</button></form>
</div>
</div>`
    : `<p class="warn-box">${esc(tr('account_mcp_admin_required_to_run'))}</p>`;

  const runBar =
    p.canRun && count > 0
      ? `<form id="run" method="post" action="${esc(base)}/account/changes/run" class="run-bar">${csrf}
<button id="run-btn">${esc(tr('account_mcp_run'))} (<span id="run-count">0</span>)</button>
<span class="hint">${esc(tr('changes_select_hint'))}</span>
</form>
<form method="post" action="${esc(base)}/account/changes/clear" class="inline">${csrf}
<button class="secondary">${esc(tr('account_mcp_clear_list'))}</button></form>`
      : '';

  const notices = [
    p.notice ? tr(p.notice) : '',
    p.mcpNotice ? tr(MCP_NOTICE_TEXT[p.mcpNotice]) : '',
  ]
    .filter(Boolean)
    .map((text) => `<p class="notice ok-box">${esc(text)}</p>`)
    .join('');
  const errors = p.mcpError
    ? `<p class="notice err-box">${esc(tr(MCP_ERROR_TEXT[p.mcpError]))}</p>`
    : '';

  const runResult = p.run ? renderRunResult(tr, p.run) : '';

  const items = p.entries
    .map((/** @type {any} */ e) => {
      // A blocked entry names its conflict in its reasons ("is deleted by #5"), not as a need.
      const needs =
        e.ok && e.needs.length
          ? `<p class="needs">${esc(tr('changes_needs', { list: e.needs.map((/** @type {number} */ n) => `#${n}`).join(', ') }))}</p>`
          : '';
      const why =
        e.ok || !p.canRun
          ? ''
          : `<p class="why"><strong>${esc(tr('changes_cannot_run'))}</strong> ${esc(e.reasons.map((/** @type {any} */ r) => reasonText(r, tr)).join('; '))}</p>`;
      const aliases = e.aliases.length
        ? `<p class="aliases">${e.aliases.map((/** @type {string} */ a) => `<span class="alias">${esc(tr('changes_alias', { alias: a }))}</span>`).join(' ')}</p>`
        : '';
      const destructive = e.destructive
        ? ` <span class="chip danger">${esc(tr('account_mcp_destructive'))}</span>`
        : '';
      const box = p.canRun
        ? `<input type="checkbox" form="run" name="select" value="${esc(e.value)}" data-id="${esc(e.id)}" data-number="${e.number}" data-needed-by="${esc(e.neededBy.join(','))}"${e.tick ? ' checked' : ''}${e.ok ? '' : ' disabled'}>`
        : '';
      return `<li class="entry${e.ok ? '' : ' blocked'}" id="e-${esc(e.id)}">
<div class="pick">${box}<span class="num">#${e.number}</span></div>
<div class="body">
<p class="sentence">${esc(e.sentence)}${destructive}</p>
${aliases}
<p class="meta">${esc(tr('changes_staged_by', { who: e.stagedBy }))}${e.stagedAt ? ` · ${esc(e.stagedAt.slice(0, 16).replace('T', ' '))}` : ''}</p>
${needs}${why}
<p class="warn" hidden></p>
<details><summary>JSON</summary><pre class="json">${esc(e.json)}</pre></details>
<form method="post" action="${esc(base)}/account/changes/remove" class="remove">${csrf}${hidden('entry', e.id)}
<button class="secondary small">${esc(tr('changes_remove'))}</button></form>
</div>
</li>`;
    })
    .join('\n');

  const list =
    count === 0
      ? `<p class="muted">${esc(tr('account_mcp_empty_list'))}</p>`
      : `<ol class="entries">${items}</ol>`;

  const i18n = JSON.stringify({
    needed: tr('changes_warn_needed'),
    newCount: tr('changes_new_count'),
    show: tr('changes_show'),
  }).replace(/</g, '\\u003c');

  const script = `<script>
(function () {
  var msg = JSON.parse(document.getElementById('changes-i18n').textContent);
  var runCount = document.getElementById('run-count');
  var boxes = Array.prototype.slice.call(document.querySelectorAll('input[name="select"]'));
  function refresh() {
    var n = boxes.filter(function (b) { return b.checked && !b.disabled; }).length;
    if (runCount) runCount.textContent = String(n);
    boxes.forEach(function (b) {
      var li = b.closest('li');
      var warn = li && li.querySelector('.warn');
      if (!warn) return;
      var needed = (b.getAttribute('data-needed-by') || '').split(',').filter(Boolean);
      var open = !b.checked && needed.some(function (num) {
        var other = boxes.filter(function (o) { return o.getAttribute('data-number') === num; })[0];
        return other && other.checked;
      });
      warn.hidden = !open;
      warn.textContent = open ? msg.needed.replace('{list}', needed.map(function (x) { return '#' + x; }).join(', ')) : '';
    });
  }
  boxes.forEach(function (b) { b.addEventListener('change', refresh); });
  refresh();
  // One submit at a time: the button is disabled once the run is sent.
  var runForm = document.getElementById('run');
  if (runForm) runForm.addEventListener('submit', function () {
    var btn = document.getElementById('run-btn');
    if (btn) btn.disabled = true;
  });

  var known = {};
  boxes.forEach(function (b) { known[b.getAttribute('data-id')] = true; });
  var holder = document.getElementById('new-changes');
  var link = document.getElementById('show-new');
  function ticked() {
    return boxes.filter(function (b) { return b.checked && !b.disabled; }).map(function (b) { return b.getAttribute('data-id'); });
  }
  if (link) {
    link.addEventListener('click', function (ev) {
      ev.preventDefault();
      var url = new URL(window.location.href);
      url.searchParams.set('ticked', ticked().join(','));
      window.location.href = url.toString();
    });
  }
  function poll() {
    fetch(window.location.pathname.replace(/\\/changes$/, '/changes/ids'), { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (!data || !holder) return;
        var fresh = (data.ids || []).filter(function (id) { return !known[id]; });
        if (fresh.length === 0) return;
        holder.hidden = false;
        holder.querySelector('.count').textContent = msg.newCount.replace('{count}', String(fresh.length)) + ' - ';
      })
      .catch(function () {});
  }
  setInterval(poll, 5000);
})();
</script>`;

  const body = `<style>${themeRootCss()}
.changes{max-width:100%}
.chip{display:inline-block;padding:.2rem .4rem;border-radius:.25rem;font-size:.8rem;font-weight:600;background:var(--tn-surface-3);color:var(--tn-text-2);margin-inline-end:.4rem}
.chip.ok{background:var(--tn-success-bg);color:var(--tn-success-text)}.chip.warn{background:var(--tn-warning-bg);color:var(--tn-warning-text)}.chip.danger{background:var(--tn-danger-bg);color:var(--tn-danger-text)}
.controls{display:flex;flex-wrap:wrap;gap:.5rem 1.5rem;margin:.75rem 0}
.ctl-row{display:flex;flex-wrap:wrap;align-items:center;gap:.4rem}
form.inline{display:inline;margin:0}
button.small{padding:.3rem .6rem;font-size:.85rem}
.run-bar{display:flex;flex-wrap:wrap;align-items:center;gap:.5rem .75rem;margin:1rem 0 .5rem}
.run-bar .hint{color:var(--tn-muted-2);font-size:.85rem}
.warn-box,.notice{padding:.5rem;border-radius:.3rem;font-size:.9rem;overflow-wrap:anywhere}
.warn-box{color:var(--tn-warning-text);background:var(--tn-warning-bg)}
.ok-box{color:var(--tn-success-text);background:var(--tn-success-bg)}
.err-box{color:var(--tn-danger-text);background:var(--tn-danger-bg)}
.run-result{border:1px solid var(--tn-border);border-radius:.4rem;padding:.75rem;margin:1rem 0;overflow-wrap:anywhere}
.run-result ul{padding-inline-start:1.2rem;margin:.4rem 0}
.entries{list-style:none;padding:0;margin:0}
.entry{display:flex;gap:.6rem;border:1px solid var(--tn-border);border-radius:.4rem;padding:.6rem;margin:.6rem 0;min-width:0}
.entry.blocked{background:var(--tn-surface);opacity:.92}
.entry .pick{flex:none;display:flex;flex-direction:column;align-items:center;gap:.3rem;padding-top:.15rem}
.entry .pick input{width:1.2rem;height:1.2rem;margin:0}
.entry .num{font-size:.8rem;color:var(--tn-muted)}
.entry .body{min-width:0;flex:1}
.entry .sentence{margin:0;font-weight:600;overflow-wrap:anywhere}
.entry p{margin:.25rem 0;font-size:.9rem;overflow-wrap:anywhere}
.entry .meta,.muted{color:var(--tn-muted);font-size:.85rem}
.entry .needs{color:var(--tn-text-2)}
.entry .why{color:var(--tn-danger-text)}
.entry .warn{color:var(--tn-warning-text);background:var(--tn-warning-bg);padding:.3rem .4rem;border-radius:.25rem}
.entry .alias{display:inline-block;background:var(--tn-info-bg);color:var(--tn-info-text);padding:.1rem .4rem;border-radius:.25rem;font-size:.8rem}
.entry details{margin:.3rem 0}
.entry pre.json{white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;margin:.3rem 0;background:var(--tn-surface);padding:.4rem;border-radius:.25rem}
.entry form.remove{margin:.4rem 0 0}
#new-changes{background:var(--tn-info-bg);color:var(--tn-info-text);padding:.5rem;border-radius:.3rem;font-size:.9rem;margin:.75rem 0}
#new-changes a{color:inherit;font-weight:600}
@media (max-width:420px){.entry{flex-direction:column}.entry .pick{flex-direction:row;align-items:center}}
</style>
<div class="changes">
<p><a href="${esc(base)}/account">← ${esc(tr('account_title'))}</a></p>
<h2>${esc(tr('changes_title'))}</h2>
${notices}${errors}
${controls}
<p id="new-changes" hidden><span class="count"></span><a href="#" id="show-new">${esc(tr('changes_show'))}</a></p>
${runResult}
${runBar}
${list}
</div>
<script type="application/json" id="changes-i18n">${i18n}</script>
${script}`;

  return layout(ctx, tr('changes_title'), body);
}

/**
 * What a run did, in words. Every line names the change by its sentence.
 * @param {(key: string, vars?: Record<string, string>) => string} tr
 * @param {any} run
 */
function renderRunResult(tr, run) {
  const sentence = (/** @type {any} */ x) => esc(x?.prepared ?? '');
  /** @type {string} */
  let head;
  switch (run.status) {
    case 'ran':
      head = tr('changes_result_ran', { count: String(run.executed.length) });
      break;
    case 'partial':
      head = tr('changes_result_partial', { count: String(run.executed.length) });
      break;
    case 'failed':
      head = tr('changes_result_failed');
      break;
    case 'changed':
      head = tr('changes_result_changed');
      break;
    case 'checks':
      head = tr('changes_result_checks');
      break;
    case 'busy':
      head = tr('changes_result_busy');
      break;
    default:
      head = tr('changes_result_empty');
  }
  const executed = run.executed.length
    ? `<ul>${run.executed.map((/** @type {any} */ e) => `<li>${sentence(e)}</li>`).join('')}</ul>`
    : '';
  const failed = run.failed
    ? `<p class="err-box">${sentence(run.failed)} — ${esc(run.failed.error === 'fresh_proof_required' ? tr('changes_invite_stale_proof') : tr('changes_result_error', { error: run.failed.error }))}</p>`
    : '';
  const checks = run.checks.length
    ? `<ul>${run.checks
        .map(
          (/** @type {any} */ c) =>
            `<li>#${c.number} ${esc(c.prepared ?? '')}: ${esc(c.reasons.map((/** @type {any} */ r) => reasonText(r, tr)).join('; '))}</li>`,
        )
        .join('')}</ul>`
    : '';
  const links = (run.links ?? [])
    .map((/** @type {any} */ l) => `<p>${esc(tr('changes_invite_link', { url: l.url }))}</p>`)
    .join('');
  return `<div class="run-result"><p><strong>${esc(head)}</strong></p>${executed}${failed}${checks}${links}</div>`;
}
