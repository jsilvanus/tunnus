import { createHash, randomBytes } from 'node:crypto';
import { AgentAccountError } from '../agentRules.js';
import { audit } from '../audit.js';
import { BUSY, withStateRow } from './stateRow.js';

export const MCP_IDENTITY_MODES = Object.freeze(['open', 'pseudo_ref', 'ref_only']);
export const DEFAULT_MCP_REF_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * The value a person or an identifying string is shown as in a restricted identity mode when no
 * safe representation exists. It is the same for every such case, and a client cannot pass it back.
 */
export const REDACTED_MCP_USER = 'redacted';
export const MAX_SPOKEN_FORMS = 10;
export const MAX_PSEUDONYM_LENGTH = 100;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An address in free text: letters of any script, digits, and the local-part marks an address can
 * carry (dot, underscore, percent, plus, hyphen, apostrophes). Used for labels, audit text and errors.
 */
export const EMAIL_ADDRESS_PATTERN = /[\p{L}\p{N}._%+'\u2019-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/giu;

/** Audit target types whose id is not a person and may be shown in restricted answers. */
const SHOWN_TARGET_TYPES = ['group', 'group_rule', 'client', 'service', 'signing_key'];

/** @param {string} value */
function normalizeAlias(value) {
  return value.trim().normalize('NFKC').toLocaleLowerCase('en-US');
}

/** @param {string} key */
export function hashIdentitySession(key) {
  return createHash('sha256').update(String(key), 'utf8').digest('hex');
}

/**
 * An error with a machine-readable code, mapped by the router to the API error.
 * @param {string} code
 * @param {string} message
 */
function identityError(code, message) {
  const err = new Error(message);
  /** @type {any} */ (err).code = code;
  return err;
}

const UNKNOWN_REFERENCE = () =>
  identityError('unknown_reference', 'Unknown or expired user reference');

/** @param {{ ownerUserId: string, authKind: 'oauth' | 'admin_token', authClientKey: string }} scope */
function assertScope(scope) {
  if (
    !scope?.ownerUserId ||
    !['oauth', 'admin_token'].includes(scope.authKind) ||
    !scope.authClientKey
  ) {
    throw new Error('A verified MCP identity scope is required');
  }
}

/**
 * The mode of a credential that has no settings row. OAuth clients start restricted. An admin token
 * starts restricted when an MCP client uses it (`mcp`), and open for the API and the CLI.
 * @param {'oauth' | 'admin_token'} authKind
 * @param {{ mcp?: boolean }} [options]
 * @returns {'open' | 'ref_only'}
 */
export function defaultMcpIdentityMode(authKind, { mcp = false } = {}) {
  return authKind === 'oauth' || mcp ? 'ref_only' : 'open';
}

/**
 * Read the mode on every request. Without a row, the mode is `defaultMcpIdentityMode`.
 * Also removes this scope's expired identity sessions (and with them their references).
 * @param {import('pg').Pool} pool
 * @param {{ ownerUserId: string, authKind: 'oauth' | 'admin_token', authClientKey: string }} scope
 * @param {{ mcp?: boolean }} [options] `mcp`: the caller is an MCP client
 * @returns {Promise<'open' | 'pseudo_ref' | 'ref_only'>}
 */
export async function getMcpIdentitySettings(pool, scope, { mcp = false } = {}) {
  assertScope(scope);
  await pool.query(
    `DELETE FROM mcp_identity_refs
      WHERE owner_user_id = $1 AND auth_kind = $2 AND auth_client_key = $3
        AND (expires_at < now() - interval '30 days'
          OR revoked_at < now() - interval '30 days')`,
    [scope.ownerUserId, scope.authKind, scope.authClientKey],
  );
  await pool.query(
    `DELETE FROM mcp_identity_sessions
      WHERE owner_user_id = $1 AND auth_kind = $2 AND auth_client_key = $3 AND expires_at < now()`,
    [scope.ownerUserId, scope.authKind, scope.authClientKey],
  );
  const { rows } = await pool.query(
    `SELECT identity_mode FROM mcp_client_settings
      WHERE owner_user_id = $1 AND auth_kind = $2 AND auth_client_key = $3`,
    [scope.ownerUserId, scope.authKind, scope.authClientKey],
  );
  return rows[0]?.identity_mode ?? defaultMcpIdentityMode(scope.authKind, { mcp });
}

/**
 * Set a mode for one authenticated credential. The owner is always part of the key. The mode is
 * then chosen: it is no longer the default (see migration 036).
 * @param {import('pg').Pool} pool
 * @param {ReturnType<typeof scopeOf>} scope
 * @param {'open' | 'pseudo_ref' | 'ref_only'} mode
 */
export async function setMcpIdentityMode(pool, scope, mode) {
  assertScope(scope);
  if (!MCP_IDENTITY_MODES.includes(mode)) throw new Error('Invalid MCP identity mode');
  await pool.query(
    `INSERT INTO mcp_client_settings (owner_user_id, auth_kind, auth_client_key, identity_mode, chosen)
     VALUES ($1, $2, $3, $4, true)
     ON CONFLICT (owner_user_id, auth_kind, auth_client_key)
     DO UPDATE SET identity_mode = EXCLUDED.identity_mode, chosen = true, updated_at = now()`,
    [scope.ownerUserId, scope.authKind, scope.authClientKey, mode],
  );
}

/** @param {{ ownerUserId: string, authKind: 'oauth' | 'admin_token', authClientKey: string }} scope */
export function scopeOf(scope) {
  assertScope(scope);
  return scope;
}

/**
 * An identity subject is linked to a person. An agent is never linked (docs/agent-accounts-plan.md).
 * @param {import('pg').Pool} pool
 * @param {string} userId
 */
async function refuseAgentIdentity(pool, userId) {
  const { rows } = await pool.query('SELECT account_type FROM users WHERE id = $1', [userId]);
  if (rows[0]?.account_type === 'agent') {
    throw new AgentAccountError('An agent account cannot be linked to an identity');
  }
}

/**
 * Find or create the owner's subject for a Tunnus user.
 * @param {import('pg').Pool} pool
 * @param {ReturnType<typeof scopeOf>} scope
 * @param {string} userId
 */
export async function ensureMcpIdentitySubject(pool, scope, userId) {
  assertScope(scope);
  await refuseAgentIdentity(pool, userId);
  const { rows } = await pool.query(
    `INSERT INTO mcp_identity_subjects (owner_user_id, tunnus_user_id)
     VALUES ($1, $2)
     ON CONFLICT (owner_user_id, tunnus_user_id) WHERE tunnus_user_id IS NOT NULL
     DO UPDATE SET updated_at = now()
     RETURNING id, owner_user_id, tunnus_user_id, label, notes`,
    [scope.ownerUserId, userId],
  );
  return rows[0];
}

/**
 * The subject behind a `subject:<id>` value, which only the internal commit path passes on. The
 * subject must belong to the owner.
 * @param {import('pg').Pool} pool
 * @param {string} ownerUserId
 * @param {string} value
 */
export async function resolveStoredSubject(pool, ownerUserId, value) {
  const id = typeof value === 'string' && value.startsWith('subject:') ? value.slice(8) : '';
  if (!UUID_PATTERN.test(id)) throw UNKNOWN_REFERENCE();
  const { rows } = await pool.query(
    `SELECT id, owner_user_id, tunnus_user_id, label, notes
       FROM mcp_identity_subjects WHERE id = $1 AND owner_user_id = $2`,
    [id, ownerUserId],
  );
  if (!rows[0]) throw UNKNOWN_REFERENCE();
  return rows[0];
}

/**
 * True for the id of an existing person account (never an agent, never a malformed id).
 * @param {import('pg').Pool} pool
 * @param {unknown} userId
 */
async function isLinkablePerson(pool, userId) {
  if (typeof userId !== 'string' || !UUID_PATTERN.test(userId)) return false;
  const { rows } = await pool.query(
    "SELECT 1 FROM users WHERE id = $1 AND account_type = 'person'",
    [userId],
  );
  return rows.length > 0;
}

/** Marks a form that was supplied for one subject in two different spellings within one call. */
const AMBIGUOUS = Symbol('ambiguous');

/**
 * The per-request identity context. It holds the mode and the session of the caller. Each tool
 * call or request takes its own object from `begin()`: forms and pending work are not shared.
 * @param {import('pg').Pool} pool
 * @param {{ scope: { ownerUserId: string, authKind: 'oauth' | 'admin_token', authClientKey: string }, mode: 'open' | 'pseudo_ref' | 'ref_only', sessionKey?: string | null }} input
 */
export async function createIdentityContext(pool, { scope, mode, sessionKey = null }) {
  assertScope(scope);
  if (!MCP_IDENTITY_MODES.includes(mode)) throw new Error('Invalid MCP identity mode');
  const sessionHash =
    sessionKey === null || sessionKey === undefined ? null : hashIdentitySession(sessionKey);
  return {
    mode,
    sessionHash,
    /** @returns {IdentityCall} */
    begin: () => createCall(pool, scope, mode, sessionHash),
    /**
     * The owner's labels now: `pseudo:<label>` to the subject it points at. Owner-scoped.
     * @returns {Promise<Map<string, string>>}
     */
    currentLabels: () => currentLabelMap(pool, scope.ownerUserId),
  };
}

/**
 * No row lock is taken here. A run calls the admin API over another connection, and that call may
 * delete the owner's labels (cascade from deleteUser): a lock held by the run would wait for itself.
 * @param {import('pg').Pool | import('pg').PoolClient} db
 * @param {string} ownerUserId
 * @returns {Promise<Map<string, string>>}
 */
export async function currentLabelMap(db, ownerUserId) {
  const { rows } = await db.query(
    `SELECT p.pseudonym, s.id AS subject_id
       FROM mcp_pseudonyms p
       JOIN mcp_identity_subjects s ON s.id = p.subject_id AND s.owner_user_id = p.owner_user_id
      WHERE p.owner_user_id = $1`,
    [ownerUserId],
  );
  return new Map(rows.map((row) => [`pseudo:${row.pseudonym}`, String(row.subject_id)]));
}

/**
 * The staged entries (with an `identity` record) whose label no longer points at the subject it was
 * staged with. Such an entry does not run (`check_label_moved`). Reads the labels in the caller's
 * transaction, without a lock (see currentLabelMap). A move of a label is made by a page that takes
 * the owner's `mcp_state` row through withStateRow, so it waits for a run that holds that row: the
 * labels cannot change between the check and the run.
 * @param {import('pg').Pool | import('pg').PoolClient} db
 * @param {string} ownerUserId
 * @param {Array<{ id: string, identity?: { labels?: Record<string, string> } | null }>} items
 * @returns {Promise<Set<string>>} the ids of the moved entries
 */
export async function movedLabelEntries(db, ownerUserId, items) {
  /** @type {Array<{ id: string, labels: Record<string, string> }>} */
  const withLabels = [];
  for (const item of items) {
    const labels = item.identity?.labels ?? {};
    if (Object.keys(labels).length > 0) withLabels.push({ id: item.id, labels });
  }
  const moved = new Set();
  if (withLabels.length === 0) return moved;
  const current = await currentLabelMap(db, ownerUserId);
  for (const { id, labels } of withLabels) {
    for (const [label, subjectId] of Object.entries(labels)) {
      if (current.get(label) !== subjectId) {
        moved.add(id);
        break;
      }
    }
  }
  return moved;
}

/**
 * @typedef {{
 *   mode: 'open' | 'pseudo_ref' | 'ref_only',
 *   sessionHash: string | null,
 *   labels: Map<string, string>,
 *   lookups: { userId: string, pseudonymId: string }[],
 *   resolveUser: (value: string, options?: { allowUnlinked?: boolean, invitation?: boolean }) => Promise<string>,
 *   representUser: (userId: string, options?: { listing?: boolean }) => Promise<string>,
 *   representInvitation: (invitationId: string) => Promise<string>,
 * }} IdentityCall
 */

/**
 * @param {import('pg').Pool} pool
 * @param {{ ownerUserId: string, authKind: 'oauth' | 'admin_token', authClientKey: string }} scope
 * @param {'open' | 'pseudo_ref' | 'ref_only'} mode
 * @param {string | null} sessionHash
 * @returns {IdentityCall}
 */
function createCall(pool, scope, mode, sessionHash) {
  const owner = scope.ownerUserId;
  /** @type {Map<string, string | typeof AMBIGUOUS>} subject id -> form the caller supplied */
  const forms = new Map();
  /** @type {Map<string, string>} */
  const labels = new Map();
  /** @type {{ userId: string, pseudonymId: string }[]} */
  const lookups = [];
  /** @type {Promise<{ id: string, expires_at: Date }> | null} */
  let sessionPromise = null;
  /** @type {Map<string, Promise<string>>} */
  const pending = new Map();

  /** @param {string} subjectId @param {string} form */
  const noteForm = (subjectId, form) => {
    const previous = forms.get(subjectId);
    if (previous === undefined) forms.set(subjectId, form);
    else if (previous !== form) forms.set(subjectId, AMBIGUOUS);
  };

  const requireSessionHash = () => {
    if (sessionHash === null) {
      throw identityError(
        'identity_session_required',
        'This client keeps no session, so it cannot use references',
      );
    }
    return sessionHash;
  };

  /** The session row of this caller. An expired row of the same key is replaced (a new generation). */
  const ensureSession = () => {
    const hash = requireSessionHash();
    if (!sessionPromise) {
      sessionPromise = (async () => {
        const key = [owner, scope.authKind, scope.authClientKey, hash];
        await pool.query(
          `DELETE FROM mcp_identity_sessions
            WHERE owner_user_id = $1 AND auth_kind = $2 AND auth_client_key = $3
              AND session_hash = $4 AND expires_at <= now()`,
          key,
        );
        await pool.query(
          `INSERT INTO mcp_identity_sessions
             (owner_user_id, auth_kind, auth_client_key, session_hash, expires_at)
           VALUES ($1, $2, $3, $4, now() + ($5::bigint * interval '1 millisecond'))
           ON CONFLICT (owner_user_id, auth_kind, auth_client_key, session_hash) DO NOTHING`,
          [...key, DEFAULT_MCP_REF_TTL_MS],
        );
        const { rows } = await pool.query(
          `SELECT id, expires_at FROM mcp_identity_sessions
            WHERE owner_user_id = $1 AND auth_kind = $2 AND auth_client_key = $3
              AND session_hash = $4`,
          key,
        );
        return rows[0];
      })();
    }
    return sessionPromise;
  };

  /**
   * The live reference of this session for a subject, if it has one.
   * @param {string} handle
   * @returns {Promise<{ subject_id: string, tunnus_user_id: string | null } | null>}
   */
  const resolveRef = async (handle) => {
    const hash = requireSessionHash();
    const { rows } = await pool.query(
      `SELECT r.id, r.session_id, r.manual, s.id AS subject_id, s.tunnus_user_id,
              sess.session_hash, (sess.expires_at > now()) AS session_live
         FROM mcp_identity_refs r
         JOIN mcp_identity_subjects s ON s.id = r.subject_id AND s.owner_user_id = r.owner_user_id
         LEFT JOIN mcp_identity_sessions sess
           ON sess.id = r.session_id AND sess.owner_user_id = r.owner_user_id
          AND sess.auth_kind = r.auth_kind AND sess.auth_client_key = r.auth_client_key
        WHERE r.owner_user_id = $1 AND r.auth_kind = $2 AND r.auth_client_key = $3
          AND r.handle = $4 AND r.revoked_at IS NULL AND r.expires_at > now()`,
      [owner, scope.authKind, scope.authClientKey, handle],
    );
    const row = rows[0];
    if (!row) return null;
    if (row.session_id === null) {
      // A reference made by hand on the pseudonyms page belongs to no session until its first use.
      if (!row.manual) return null;
      const session = await ensureSession();
      const bound = await pool.query(
        `UPDATE mcp_identity_refs SET session_id = $2, updated_at = now()
          WHERE id = $1 AND session_id IS NULL RETURNING id`,
        [row.id, session.id],
      );
      if (!bound.rowCount) return null;
    } else if (row.session_hash !== hash || row.session_live !== true) {
      return null;
    }
    return { subject_id: row.subject_id, tunnus_user_id: row.tunnus_user_id };
  };

  /**
   * @param {string} value
   * @param {{ allowUnlinked?: boolean }} [options]
   * @returns {Promise<string>} the user id; `subject:<id>` for an unlinked subject when allowUnlinked
   */
  /** @type {(value: any, options?: { allowUnlinked?: boolean, invitation?: boolean }) => Promise<string>} */
  const resolveUser = async (value, options = {}) => {
    if (options.invitation === true) return resolveInvitation(value);
    if (typeof value !== 'string') throw UNKNOWN_REFERENCE();
    const allowUnlinked = options.allowUnlinked === true;
    if (value === 'self') {
      if (allowUnlinked) {
        throw identityError(
          'target_already_linked',
          'This identity is already linked to a Tunnus account',
        );
      }
      return owner;
    }
    /** @type {{ id: string, tunnus_user_id: string | null } | null} */
    let subject = null;
    /** @type {string | null} */
    let pseudonymId = null;
    if (value.startsWith('pseudo:') && mode !== 'ref_only') {
      const { rows } = await pool.query(
        `SELECT p.id AS pseudonym_id, s.id AS subject_id, s.tunnus_user_id
           FROM mcp_pseudonyms p
           JOIN mcp_identity_subjects s ON s.id = p.subject_id AND s.owner_user_id = p.owner_user_id
          WHERE p.owner_user_id = $1 AND p.pseudonym = $2`,
        [owner, value.slice(7)],
      );
      if (rows[0]) {
        subject = { id: rows[0].subject_id, tunnus_user_id: rows[0].tunnus_user_id };
        pseudonymId = rows[0].pseudonym_id;
        labels.set(value, subject.id);
      }
    } else if (value.startsWith('ref:')) {
      const found = await resolveRef(value.slice(4));
      if (found) subject = { id: found.subject_id, tunnus_user_id: found.tunnus_user_id };
    }
    if (!subject) throw UNKNOWN_REFERENCE();
    // A subject that is the owner is unknown: the owner is only ever `self`.
    if (subject.tunnus_user_id === owner) throw UNKNOWN_REFERENCE();
    noteForm(subject.id, value);
    if (allowUnlinked) {
      if (subject.tunnus_user_id) {
        throw identityError(
          'target_already_linked',
          'This identity is already linked to a Tunnus account',
        );
      }
      return `subject:${subject.id}`;
    }
    if (!subject.tunnus_user_id) {
      throw identityError('target_not_linked', 'This identity is not linked to a Tunnus account');
    }
    if (pseudonymId !== null) {
      lookups.push({ userId: subject.tunnus_user_id, pseudonymId });
    }
    return subject.tunnus_user_id;
  };

  /**
   * @param {string} subjectId
   * @returns {Promise<string>}
   */
  const referenceFor = async (subjectId) => {
    const session = await ensureSession();
    const find = () =>
      pool.query(
        `SELECT handle FROM mcp_identity_refs
          WHERE session_id = $1 AND subject_id = $2 AND revoked_at IS NULL AND NOT manual
            AND expires_at > now()
          LIMIT 1`,
        [session.id, subjectId],
      );
    const existing = await find();
    if (existing.rows[0]) return `ref:${existing.rows[0].handle}`;
    await pool.query(
      `INSERT INTO mcp_identity_refs
         (owner_user_id, auth_kind, auth_client_key, subject_id, handle, expires_at, session_id, manual)
       VALUES ($1, $2, $3, $4, $5, $6, $7, false)
       ON CONFLICT (session_id, subject_id)
         WHERE revoked_at IS NULL AND NOT manual AND session_id IS NOT NULL
         DO NOTHING`,
      [
        owner,
        scope.authKind,
        scope.authClientKey,
        subjectId,
        randomBytes(32).toString('base64url'),
        session.expires_at,
        session.id,
      ],
    );
    const { rows } = await find();
    if (!rows[0]) throw new Error('Could not create a reference');
    return `ref:${rows[0].handle}`;
  };

  /**
   * An invitation reference (`inv:`) of this session, as the invitation id. A raw id, or a reference
   * of another session, is unknown here.
   * @param {unknown} value
   * @returns {Promise<string>}
   */
  const resolveInvitation = async (value) => {
    if (typeof value !== 'string' || !value.startsWith('inv:')) throw UNKNOWN_REFERENCE();
    const session = await ensureSession();
    const { rows } = await pool.query(
      `SELECT r.invitation_id FROM mcp_invitation_refs r
        WHERE r.session_id = $1 AND r.handle = $2 AND r.expires_at > now()`,
      [session.id, value.slice(4)],
    );
    if (!rows[0]) throw UNKNOWN_REFERENCE();
    return rows[0].invitation_id;
  };

  /**
   * The reference of this session for an invitation (made once, then reused by this session).
   * @param {string} invitationId
   * @returns {Promise<string>}
   */
  const representInvitation = async (invitationId) => {
    const session = await ensureSession();
    const find = () =>
      pool.query(
        `SELECT handle FROM mcp_invitation_refs
          WHERE session_id = $1 AND invitation_id = $2 AND expires_at > now()`,
        [session.id, invitationId],
      );
    const existing = await find();
    if (existing.rows[0]) return `inv:${existing.rows[0].handle}`;
    await pool.query(
      `INSERT INTO mcp_invitation_refs (handle, session_id, invitation_id, expires_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (session_id, invitation_id) DO NOTHING`,
      [randomBytes(32).toString('base64url'), session.id, invitationId, session.expires_at],
    );
    const { rows } = await find();
    if (!rows[0]) throw new Error('Could not create a reference');
    return `inv:${rows[0].handle}`;
  };

  /** @param {string} userId @param {boolean} listing */
  const representOne = async (userId, listing) => {
    if (!(await isLinkablePerson(pool, userId))) return REDACTED_MCP_USER;
    const subject = await ensureMcpIdentitySubject(pool, scope, userId);
    if (!listing && forms.has(subject.id)) {
      const form = forms.get(subject.id);
      return form === AMBIGUOUS ? REDACTED_MCP_USER : /** @type {string} */ (form);
    }
    return referenceFor(subject.id);
  };

  /**
   * How one person is shown in this call: `self` for the owner, the form the caller used for this
   * person, or else a reference of this session. Listings always give references.
   * @param {string} userId
   * @param {{ listing?: boolean }} [options]
   */
  const representUser = (userId, options = {}) => {
    if (typeof userId === 'string' && userId.toLowerCase() === owner.toLowerCase()) {
      return Promise.resolve('self');
    }
    const listing = options.listing === true;
    const key = `${String(userId).toLowerCase()}|${listing ? 'list' : 'one'}`;
    if (!pending.has(key)) pending.set(key, representOne(String(userId), listing));
    return /** @type {Promise<string>} */ (pending.get(key));
  };

  return {
    mode,
    sessionHash,
    labels,
    lookups,
    resolveUser,
    representUser,
    representInvitation,
  };
}

/**
 * Write one audit event for a read that named a person by pseudonym. Throws when it cannot be written.
 * @param {import('pg').Pool} pool
 * @param {{ ownerUserId: string, userId: string | null, pseudonymId: string, operation: string, ip?: string | null }} input
 */
export async function recordPseudonymLookup(
  pool,
  { ownerUserId, userId, pseudonymId, operation, ip = null },
) {
  await audit(pool, {
    actorUserId: ownerUserId,
    action: 'mcp.pseudonym_lookup',
    targetType: 'user',
    targetId: userId ?? undefined,
    ip,
    details: { operation, pseudonym_id: pseudonymId },
  });
}

/**
 * The owner's labels for the people they name, alphabetically. The owner's own subject is left out.
 * `value` is the exact text to pass back.
 * @param {import('pg').Pool} pool
 * @param {string} ownerUserId
 * @returns {Promise<{ label: string, value: string, spoken_forms: string[] }[]>}
 */
export async function listPseudonyms(pool, ownerUserId) {
  const { rows } = await pool.query(
    `SELECT p.pseudonym, p.spoken_forms
       FROM mcp_pseudonyms p
       JOIN mcp_identity_subjects s ON s.id = p.subject_id AND s.owner_user_id = p.owner_user_id
      WHERE p.owner_user_id = $1 AND (s.tunnus_user_id IS NULL OR s.tunnus_user_id <> $1)`,
    [ownerUserId],
  );
  return rows
    .map((row) => ({
      label: row.pseudonym,
      value: `pseudo:${row.pseudonym}`,
      spoken_forms: [...row.spoken_forms],
    }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
}

/**
 * Hash that orders one listing: the first page draws the seed, every later page repeats it.
 * @param {string} seed hex
 * @param {string} userId
 */
export function listingHash(seed, userId) {
  return createHash('sha256')
    .update(seed + String(userId).toLowerCase(), 'utf8')
    .digest('hex');
}

/**
 * List owner-visible identity subjects, pseudonyms, and refs.
 * @param {import('pg').Pool} pool
 * @param {string} ownerUserId
 */
export async function listMcpIdentityDirectory(pool, ownerUserId) {
  const { rows } = await pool.query(
    `SELECT s.id AS subject_id, s.tunnus_user_id, s.label, s.notes, s.created_at, u.email, u.display_name,
            COALESCE(jsonb_agg(DISTINCT jsonb_build_object(
              'id', p.id, 'pseudonym', p.pseudonym, 'is_preferred', p.is_preferred,
              'spoken_forms', to_jsonb(p.spoken_forms)
            )) FILTER (WHERE p.id IS NOT NULL), '[]'::jsonb) AS pseudonyms,
            COALESCE(jsonb_agg(DISTINCT jsonb_build_object(
              'id', r.id, 'handle', r.handle, 'auth_kind', r.auth_kind,
              'auth_client_key', r.auth_client_key, 'created_at', r.created_at,
              'expires_at', r.expires_at, 'revoked_at', r.revoked_at
            )) FILTER (WHERE r.id IS NOT NULL), '[]'::jsonb) AS refs
       FROM mcp_identity_subjects s
       LEFT JOIN users u ON u.id = s.tunnus_user_id
       LEFT JOIN mcp_pseudonyms p ON p.subject_id = s.id
       LEFT JOIN mcp_identity_refs r ON r.subject_id = s.id
      WHERE s.owner_user_id = $1
      GROUP BY s.id, u.email, u.display_name
      ORDER BY s.created_at DESC`,
    [ownerUserId],
  );
  return rows;
}

/**
 * Create a temporary reference manually for a linked Tunnus user. It belongs to no session until used.
 * @param {import('pg').Pool} pool
 * @param {{ ownerUserId: string, authKind: 'oauth' | 'admin_token', authClientKey: string }} scope
 * @param {string} userId
 * @param {{ ttlMs?: number }} [options]
 */
export async function createMcpIdentityRef(pool, scope, userId, options = {}) {
  const subject = await ensureMcpIdentitySubject(pool, scope, userId);
  const handle = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + (options.ttlMs ?? DEFAULT_MCP_REF_TTL_MS));
  const { rows } = await pool.query(
    `INSERT INTO mcp_identity_refs
       (owner_user_id, auth_kind, auth_client_key, subject_id, handle, expires_at, manual)
     VALUES ($1, $2, $3, $4, $5, $6, true)
     RETURNING id, handle, expires_at`,
    [scope.ownerUserId, scope.authKind, scope.authClientKey, subject.id, handle, expiresAt],
  );
  return rows[0];
}

/**
 * Extend an active reference by 24 hours from now, and its session with it. Expired references
 * cannot be revived.
 * @param {import('pg').Pool} pool
 * @param {{ ownerUserId: string, refId: string }} input
 */
export async function extendMcpIdentityRef(pool, { ownerUserId, refId }) {
  const { rows } = await pool.query(
    `UPDATE mcp_identity_refs SET expires_at = GREATEST(expires_at, now()) + interval '24 hours', updated_at = now()
      WHERE id = $1 AND owner_user_id = $2 AND revoked_at IS NULL AND expires_at > now()
      RETURNING id, expires_at, session_id`,
    [refId, ownerUserId],
  );
  const row = rows[0];
  if (!row) return null;
  if (row.session_id) {
    await pool.query(
      `UPDATE mcp_identity_sessions SET expires_at = GREATEST(expires_at, $2::timestamptz)
        WHERE id = $1`,
      [row.session_id, row.expires_at],
    );
  }
  return { id: row.id, expires_at: row.expires_at };
}

/**
 * @param {import('pg').Pool} pool
 * @param {{ ownerUserId: string, refId: string }} input
 */
export async function revokeMcpIdentityRef(pool, { ownerUserId, refId }) {
  const { rowCount } = await pool.query(
    `UPDATE mcp_identity_refs SET revoked_at = now(), updated_at = now()
      WHERE id = $1 AND owner_user_id = $2 AND revoked_at IS NULL`,
    [refId, ownerUserId],
  );
  return Boolean(rowCount);
}

/**
 * Create an owner-only identity subject, linked to a Tunnus account or external.
 * @param {import('pg').Pool} pool
 * @param {{ ownerUserId: string, userId?: string | null, label?: string, notes?: string }} input
 */
export async function createMcpIdentitySubject(
  pool,
  { ownerUserId, userId = null, label = '', notes = '' },
) {
  const { rows } = await pool.query(
    `INSERT INTO mcp_identity_subjects (owner_user_id, tunnus_user_id, label, notes)
     VALUES ($1, $2, $3, $4)
     RETURNING id, owner_user_id, tunnus_user_id, label, notes`,
    [ownerUserId, userId, label.trim(), notes.trim()],
  );
  return rows[0];
}

/**
 * A label or spoken form as the owner types it: no control characters, no e-mail address, runs of
 * spaces collapsed. Returns the cleaned text.
 * @param {unknown} value
 * @param {string} what
 */
export function cleanPseudonymText(value, what) {
  if (typeof value !== 'string') throw new Error(`Invalid ${what}`);
  if (/\p{Cc}/u.test(value)) throw new Error(`The ${what} must not contain control characters`);
  const text = value.replace(/ {2,}/g, ' ').trim();
  if (!text || text.length > MAX_PSEUDONYM_LENGTH) {
    throw new Error(`The ${what} must be 1 to ${MAX_PSEUDONYM_LENGTH} characters`);
  }
  if (text.search(EMAIL_ADDRESS_PATTERN) !== -1) {
    throw new Error(`The ${what} must not contain an e-mail address`);
  }
  return text;
}

/**
 * The spoken forms as the owner gives them: each cleaned like a label, duplicates ignored (case
 * insensitively), at most MAX_SPOKEN_FORMS.
 * @param {unknown} spokenForms
 * @returns {string[]}
 */
export function cleanSpokenForms(spokenForms) {
  if (!Array.isArray(spokenForms)) throw new Error('Invalid spoken forms');
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {string[]} */
  const forms = [];
  for (const raw of spokenForms) {
    const form = cleanPseudonymText(raw, 'spoken form');
    const key = normalizeAlias(form);
    if (seen.has(key)) continue;
    seen.add(key);
    forms.push(form);
  }
  if (forms.length > MAX_SPOKEN_FORMS) {
    throw new Error(`At most ${MAX_SPOKEN_FORMS} spoken forms`);
  }
  return forms;
}

/**
 * The text field of the pseudonyms page: spoken forms separated by commas.
 * @param {unknown} text
 * @returns {string[]}
 */
export function splitSpokenFormText(text) {
  if (typeof text !== 'string') return [];
  return text
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Add a label to an owner-owned subject. Labels are unique per owner, ignoring case. The owner's
 * own subject takes no label: the assistant always sees the owner as `self`.
 * @param {import('pg').Pool} pool
 * @param {{ ownerUserId: string, subjectId: string, pseudonym: string, spokenForms?: string[] }} input
 */
export async function addMcpPseudonym(
  pool,
  { ownerUserId, subjectId, pseudonym, spokenForms = [] },
) {
  const value = cleanPseudonymText(pseudonym, 'pseudonym');
  const forms = cleanSpokenForms(spokenForms);
  const normalized = normalizeAlias(value);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const owned = await client.query(
      'SELECT id, tunnus_user_id FROM mcp_identity_subjects WHERE id = $1 AND owner_user_id = $2 FOR UPDATE',
      [subjectId, ownerUserId],
    );
    if (!owned.rows[0]) throw new Error('Identity subject not found');
    if (owned.rows[0].tunnus_user_id === ownerUserId) {
      throw new Error('You are always self: the assistant sees you as self, not by a label');
    }
    const { rows } = await client.query(
      `INSERT INTO mcp_pseudonyms (owner_user_id, subject_id, pseudonym, normalized_pseudonym, spoken_forms)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, pseudonym, spoken_forms`,
      [ownerUserId, subjectId, value, normalized, forms],
    );
    await client.query('COMMIT');
    return rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Change the spoken forms of one label of the owner. The label itself does not change.
 * @param {import('pg').Pool} pool
 * @param {{ ownerUserId: string, pseudonymId: string, spokenForms: string[] }} input
 */
export async function updateMcpPseudonymForms(pool, { ownerUserId, pseudonymId, spokenForms }) {
  const forms = cleanSpokenForms(spokenForms);
  const { rows } = await pool.query(
    `UPDATE mcp_pseudonyms SET spoken_forms = $3
      WHERE id = $1 AND owner_user_id = $2
      RETURNING id, pseudonym, spoken_forms`,
    [pseudonymId, ownerUserId, forms],
  );
  if (!rows[0]) throw new Error('Pseudonym not found');
  return rows[0];
}

/**
 * The owner's mcp_state row must exist before it can be locked (withStateRow locks no row otherwise).
 * @param {import('pg').Pool} pool
 * @param {string} ownerUserId
 */
async function ensureStateRow(pool, ownerUserId) {
  await pool.query(
    `INSERT INTO mcp_state (user_id, fixed_time_until, list_locked, commit_list)
     VALUES ($1, NULL, false, '[]'::jsonb) ON CONFLICT (user_id) DO NOTHING`,
    [ownerUserId],
  );
}

/**
 * Move one label of the owner to another Tunnus person. Only the label and its spoken forms move:
 * it gets a new id on that person's owner-directory subject, and the old row is deleted, in one
 * transaction. Notes, references and the other labels stay with the old person. Waits for a run
 * in progress (the owner's mcp_state row) and answers `busy` when it does not finish in time.
 * @param {import('pg').Pool} pool
 * @param {{ ownerUserId: string, pseudonymId: string, userId?: string, subjectId?: string, ip?: string | null, waitMs?: number }} input
 * @returns {Promise<{ ok: true, pseudonymId: string } | { ok: false, busy: true }>}
 */
export async function moveMcpPseudonym(
  pool,
  { ownerUserId, pseudonymId, userId, subjectId, ip = null, waitMs },
) {
  let target = typeof userId === 'string' ? userId : '';
  if (!target && typeof subjectId === 'string') {
    const { rows } = await pool.query(
      'SELECT tunnus_user_id FROM mcp_identity_subjects WHERE id = $1 AND owner_user_id = $2',
      [subjectId, ownerUserId],
    );
    if (!rows[0]) throw new Error('Identity subject not found');
    if (!rows[0].tunnus_user_id) throw new Error('Only a Tunnus person can take a label');
    target = rows[0].tunnus_user_id;
  }
  if (!target || !UUID_PATTERN.test(target)) throw new Error('Select a person');
  if (target.toLowerCase() === ownerUserId.toLowerCase()) {
    throw new Error('You are always self: a label cannot be moved to you');
  }
  await ensureStateRow(pool, ownerUserId);
  const outcome = await withStateRow(
    pool,
    ownerUserId,
    async (client) => {
      const { rows: people } = await client.query(
        'SELECT account_type, status FROM users WHERE id = $1',
        [target],
      );
      if (!people[0] || people[0].status !== 'active') {
        throw new Error('The person is not an active account');
      }
      if (people[0].account_type !== 'person') {
        throw new AgentAccountError('An agent account cannot be linked to an identity');
      }
      const { rows: current } = await client.query(
        `SELECT p.pseudonym, p.spoken_forms, s.tunnus_user_id
           FROM mcp_pseudonyms p
           JOIN mcp_identity_subjects s ON s.id = p.subject_id AND s.owner_user_id = p.owner_user_id
          WHERE p.id = $1 AND p.owner_user_id = $2
          FOR UPDATE OF p`,
        [pseudonymId, ownerUserId],
      );
      if (!current[0]) throw new Error('Pseudonym not found');
      if (current[0].tunnus_user_id === target) {
        throw new Error('The label already belongs to this person');
      }
      const { rows: subjectRows } = await client.query(
        `INSERT INTO mcp_identity_subjects (owner_user_id, tunnus_user_id)
         VALUES ($1, $2)
         ON CONFLICT (owner_user_id, tunnus_user_id) WHERE tunnus_user_id IS NOT NULL
         DO UPDATE SET updated_at = now()
         RETURNING id`,
        [ownerUserId, target],
      );
      // Delete first: the normalized label is unique per owner, so the new row cannot coexist with it.
      await client.query('DELETE FROM mcp_pseudonyms WHERE id = $1 AND owner_user_id = $2', [
        pseudonymId,
        ownerUserId,
      ]);
      const { rows } = await client.query(
        `INSERT INTO mcp_pseudonyms (owner_user_id, subject_id, pseudonym, normalized_pseudonym, spoken_forms)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [
          ownerUserId,
          subjectRows[0].id,
          current[0].pseudonym,
          normalizeAlias(current[0].pseudonym),
          current[0].spoken_forms,
        ],
      );
      const newId = String(rows[0].id);
      await audit(client, {
        actorUserId: ownerUserId,
        action: 'mcp.pseudonym_moved',
        targetType: 'user',
        targetId: target,
        ip,
        details: { pseudonym_id: newId },
      });
      return { ok: /** @type {const} */ (true), pseudonymId: newId };
    },
    { waitMs },
  );
  if (outcome === BUSY) return { ok: false, busy: true };
  return outcome;
}

/**
 * Link an external subject to an existing Tunnus user. A subject or user cannot be linked twice
 * within the same owner directory.
 * @param {import('pg').Pool} pool
 * @param {{ ownerUserId: string, subjectId: string, userId: string }} input
 */
export async function linkMcpIdentitySubject(pool, { ownerUserId, subjectId, userId }) {
  const { rows } = await pool.query(
    `UPDATE mcp_identity_subjects s
        SET tunnus_user_id = $3, updated_at = now()
      WHERE s.id = $1 AND s.owner_user_id = $2 AND s.tunnus_user_id IS NULL
        AND EXISTS (SELECT 1 FROM users u WHERE u.id = $3 AND u.account_type = 'person')
        AND NOT EXISTS (
          SELECT 1 FROM mcp_identity_subjects other
           WHERE other.owner_user_id = $2 AND other.tunnus_user_id = $3
        )
      RETURNING s.id, s.tunnus_user_id`,
    [subjectId, ownerUserId, userId],
  );
  return rows[0] ?? null;
}

/**
 * Create a manual reference for an existing owner-owned subject. It belongs to no session until used.
 * @param {import('pg').Pool} pool
 * @param {{ ownerUserId: string, authKind: 'oauth' | 'admin_token', authClientKey: string, subjectId: string }} input
 * @param {{ ttlMs?: number }} [options]
 */
export async function createMcpIdentityRefForSubject(pool, input, options = {}) {
  const scope = {
    ownerUserId: input.ownerUserId,
    authKind: input.authKind,
    authClientKey: input.authClientKey,
  };
  assertScope(scope);
  const owned = await pool.query(
    'SELECT id FROM mcp_identity_subjects WHERE id = $1 AND owner_user_id = $2',
    [input.subjectId, input.ownerUserId],
  );
  if (!owned.rows[0]) throw new Error('Identity subject not found');
  const handle = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + (options.ttlMs ?? DEFAULT_MCP_REF_TTL_MS));
  const { rows } = await pool.query(
    `INSERT INTO mcp_identity_refs
       (owner_user_id, auth_kind, auth_client_key, subject_id, handle, expires_at, manual)
     VALUES ($1, $2, $3, $4, $5, $6, true) RETURNING id, handle, expires_at`,
    [scope.ownerUserId, scope.authKind, scope.authClientKey, input.subjectId, handle, expiresAt],
  );
  return rows[0];
}

/**
 * Ensure an owner-directory subject exists for a linked account, without requiring an MCP client.
 * @param {import('pg').Pool} pool
 * @param {{ ownerUserId: string, userId: string }} input
 */
export async function ensureMcpIdentitySubjectForOwner(pool, { ownerUserId, userId }) {
  await refuseAgentIdentity(pool, userId);
  const { rows } = await pool.query(
    `INSERT INTO mcp_identity_subjects (owner_user_id, tunnus_user_id)
     VALUES ($1, $2)
     ON CONFLICT (owner_user_id, tunnus_user_id) WHERE tunnus_user_id IS NOT NULL
     DO UPDATE SET updated_at = now()
     RETURNING id, owner_user_id, tunnus_user_id, label, notes`,
    [ownerUserId, userId],
  );
  return rows[0];
}

/**
 * Delete one pseudonym belonging to an owner. Waits for a run in progress (the owner's mcp_state
 * row) and answers `busy` when it does not finish in time.
 * @param {import('pg').Pool} pool
 * @param {{ ownerUserId: string, pseudonymId: string, waitMs?: number }} input
 * @returns {Promise<{ ok: true, deleted: boolean } | { ok: false, busy: true }>}
 */
export async function deleteMcpPseudonym(pool, { ownerUserId, pseudonymId, waitMs }) {
  await ensureStateRow(pool, ownerUserId);
  const outcome = await withStateRow(
    pool,
    ownerUserId,
    async (client) => {
      const { rowCount } = await client.query(
        'DELETE FROM mcp_pseudonyms WHERE id = $1 AND owner_user_id = $2',
        [pseudonymId, ownerUserId],
      );
      return { ok: /** @type {const} */ (true), deleted: Boolean(rowCount) };
    },
    { waitMs },
  );
  if (outcome === BUSY) return { ok: false, busy: true };
  return outcome;
}

/**
 * Input side: the user references of a request body or parameter are resolved. A reference is
 * annotated `x-tunnus-user-reference` (true, or 'allow_unlinked'); in a oneOf or anyOf the annotated
 * branch applies only to values that match its pattern (so a plain e-mail address is not a reference).
 * @param {any} schema
 * @param {unknown} value
 * @returns {string | null}
 */
function referenceAnnotation(schema, value) {
  if (schema['x-tunnus-user-reference']) return String(schema['x-tunnus-user-reference']);
  for (const branch of [...(schema.oneOf ?? []), ...(schema.anyOf ?? [])]) {
    const annotation = branch?.['x-tunnus-user-reference'];
    if (!annotation) continue;
    if (!branch.pattern || (typeof value === 'string' && new RegExp(branch.pattern).test(value))) {
      return String(annotation);
    }
  }
  return null;
}

/**
 * True when a schema carries a user-reference annotation, directly or in a oneOf/anyOf branch.
 * @param {any} schema
 */
export function isReferenceSchema(schema) {
  if (!schema || typeof schema !== 'object') return false;
  if (schema['x-tunnus-user-reference']) return true;
  return [...(schema.oneOf ?? []), ...(schema.anyOf ?? [])].some(
    (branch) => branch?.['x-tunnus-user-reference'],
  );
}

/**
 * Every user-reference string of a value (by its schema) is replaced by `fn(string)`, in document
 * order. Other values are kept. Used for the restricted views of staged entries.
 * @param {any} value
 * @param {any} schema
 * @param {(value: string) => string} fn
 * @returns {any}
 */
export function mapReferences(value, schema, fn) {
  if (value === null || value === undefined || !schema || typeof schema !== 'object') return value;
  if (referenceAnnotation(schema, value) !== null) {
    return typeof value === 'string' ? fn(value) : value;
  }
  if (Array.isArray(value)) return value.map((item) => mapReferences(item, schema.items, fn));
  if (typeof value !== 'object') return value;
  const out = { ...value };
  for (const [key, childSchema] of Object.entries(schema.properties ?? {})) {
    if (Object.hasOwn(out, key)) out[key] = mapReferences(out[key], childSchema, fn);
  }
  return out;
}

/**
 * The same walk over an operation's parameters and body.
 * @param {any} op
 * @param {Record<string, any>} params
 * @param {any} body
 * @param {(value: string) => string} fn
 * @returns {{ params: Record<string, any>, body: any }}
 */
export function mapOperationReferences(op, params, body, fn) {
  const mapped = { ...params };
  for (const p of [...(op.pathParams ?? []), ...(op.queryParams ?? [])]) {
    if (!Object.hasOwn(mapped, p.name) || mapped[p.name] === undefined) continue;
    mapped[p.name] =
      p.userReference === true && typeof mapped[p.name] === 'string'
        ? fn(mapped[p.name])
        : mapReferences(mapped[p.name], p.schema, fn);
  }
  return {
    params: mapped,
    body: op.bodySchema ? mapReferences(body, op.bodySchema, fn) : body,
  };
}

/**
 * @param {any} value
 * @param {any} schema
 * @param {(value: string, options?: { allowUnlinked?: boolean }) => Promise<any>} convert
 * @returns {Promise<any>}
 */
export async function mapIdentitySchema(value, schema, convert) {
  if (value === null || value === undefined || !schema || typeof schema !== 'object') return value;
  const annotation = referenceAnnotation(schema, value);
  if (annotation !== null) {
    if (typeof value !== 'string') throw new Error('Invalid user reference');
    return convert(value, { allowUnlinked: annotation === 'allow_unlinked' });
  }
  if (Array.isArray(value)) {
    const mapped = await Promise.all(
      value.map((item) => mapIdentitySchema(item, schema.items, convert)),
    );
    // Two forms of one person convert to one id: a list of references keeps it once.
    if (isReferenceSchema(schema.items)) {
      return [...new Set(mapped)];
    }
    return mapped;
  }
  if (typeof value !== 'object') return value;
  const out = { ...value };
  for (const [key, childSchema] of Object.entries(schema.properties ?? {})) {
    if (Object.hasOwn(out, key)) out[key] = await mapIdentitySchema(out[key], childSchema, convert);
  }
  return out;
}

/**
 * @param {any} op
 * @param {Record<string, any>} params
 * @param {any} body
 * @param {(value: string, options?: { allowUnlinked?: boolean, invitation?: boolean }) => Promise<any>} resolve
 */
export async function mapOperationInput(op, params, body, resolve) {
  const mapped = { ...params };
  const allParams = op.parameters ?? [...(op.pathParams ?? []), ...(op.queryParams ?? [])];
  for (const p of allParams) {
    if (!Object.hasOwn(mapped, p.name)) continue;
    if (p.invitationReference === true) {
      if (Object.hasOwn(mapped, p.name))
        mapped[p.name] = await resolve(mapped[p.name], { invitation: true });
      continue;
    }
    if (p.userReference === true && typeof mapped[p.name] === 'string') {
      mapped[p.name] = await resolve(mapped[p.name], { allowUnlinked: false });
    } else {
      mapped[p.name] = await mapIdentitySchema(mapped[p.name], p.schema, resolve);
    }
  }
  const bodySchema = op.bodySchema ?? op.requestBodySchema;
  return {
    params: mapped,
    body: bodySchema ? await mapIdentitySchema(body, bodySchema, resolve) : body,
  };
}

/**
 * Fails closed: every identity-bearing field of a response schema must be annotated.
 * @param {any} schema
 * @param {string} [path]
 * @returns {void}
 */
export function assertIdentityAnnotations(schema, path = '') {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return;
  const record =
    schema['x-tunnus-user-record'] === true ||
    schema['x-tunnus-membership-record'] === true ||
    schema['x-tunnus-audit-record'] === true;
  for (const [key, child] of Object.entries(schema.properties ?? {})) {
    const childPath = path ? path + '.' + key : key;
    if (
      ['email', 'display_name', 'phone_number', 'title'].includes(key) &&
      !record &&
      child?.['x-tunnus-omit-in-restricted'] !== true
    ) {
      throw new Error('Unannotated identity-bearing response field: ' + childPath);
    }
    if (
      ['user_id', 'actor_user_id', 'created_by'].includes(key) &&
      child?.['x-tunnus-user-id'] !== true &&
      !child?.['x-tunnus-user-id-when']
    ) {
      throw new Error('Unannotated user identifier response field: ' + childPath);
    }
    assertIdentityAnnotations(child, childPath);
  }
  if (schema.items) assertIdentityAnnotations(schema.items, path + '[]');
  for (const key of ['oneOf', 'anyOf', 'allOf']) {
    for (const child of schema[key] ?? []) assertIdentityAnnotations(child, path);
  }
}

/**
 * A user record of a restricted answer, from its allow list. The shape follows the form shown.
 * @param {Record<string, any>} user
 * @param {string} form
 * @param {boolean} listing
 */
function userAllowList(user, form, listing) {
  const groups = [...(user.groups ?? [])];
  if (form.startsWith('pseudo:')) return { id: form, status: user.status, groups };
  /** @type {Record<string, unknown>} */
  const out = { id: form };
  if (form === 'self') out.is_self = true;
  out.account_type = user.account_type;
  out.status = user.status;
  out.is_admin = user.is_admin;
  out.has_signed_in = user.last_login_at !== null && user.last_login_at !== undefined;
  if (!listing) out.groups = groups;
  return out;
}

/**
 * @typedef {{
 *   represent: (userId: string, options: { listing: boolean }) => Promise<string>,
 *   representInvitation?: (invitationId: string) => Promise<string>,
 *   ownerUserId: string,
 *   listing: boolean,
 * }} Projector
 */

/**
 * @param {Record<string, any>} user
 * @param {Projector} projector
 */
async function projectUserRecord(user, projector) {
  const form = await projector.represent(String(user.id), { listing: projector.listing });
  return userAllowList(user, form, projector.listing);
}

/**
 * @param {Record<string, any>} membership
 * @param {Projector} projector
 */
async function projectMembershipRecord(membership, projector) {
  const form = await projector.represent(String(membership.user_id), {
    listing: projector.listing,
  });
  /** @type {Record<string, unknown>} */
  const out = { user_id: form };
  if (form === 'self') out.is_self = true;
  out.group_id = membership.group_id;
  out.group_name = membership.group_name;
  return out;
}

/**
 * Audit events in a restricted answer: no user ids (a person is never a stable mark), and only the
 * status and error of the details.
 * @param {Record<string, any>} event
 * @param {Projector} projector
 */
function projectAuditRecord(event, projector) {
  const actor = event.actor_user_id ? String(event.actor_user_id).toLowerCase() : null;
  /** @type {Record<string, unknown>} */
  const out = {
    id: String(event.id),
    at: new Date(event.at).toISOString(),
    action: event.action,
    target_type: event.target_type ?? null,
  };
  if (SHOWN_TARGET_TYPES.includes(event.target_type) && event.target_id != null) {
    out.target_id = String(event.target_id);
  }
  out.by_self = actor !== null && actor === projector.ownerUserId.toLowerCase();
  /** @type {Record<string, unknown>} */
  const details = {};
  if (event.details && typeof event.details === 'object') {
    const { status, error } = /** @type {Record<string, unknown>} */ (event.details);
    if (Number.isInteger(status)) details.status = status;
    if (typeof error === 'string') details.error = error;
  }
  out.details = details;
  return out;
}

/**
 * Walk a response by its schema. Records are rebuilt from allow lists; everything else keeps its shape.
 * @param {any} value
 * @param {any} schema
 * @param {Projector} projector
 * @returns {Promise<any>}
 */
async function walkRestricted(value, schema, projector) {
  if (value === null || value === undefined || !schema || typeof schema !== 'object') return value;
  if (schema['x-tunnus-user-record'] === true && typeof value === 'object') {
    return projectUserRecord(value, projector);
  }
  if (schema['x-tunnus-membership-record'] === true && typeof value === 'object') {
    return projectMembershipRecord(value, projector);
  }
  if (schema['x-tunnus-audit-record'] === true && typeof value === 'object') {
    return projectAuditRecord(value, projector);
  }
  if (Array.isArray(value)) {
    return Promise.all(value.map((item) => walkRestricted(item, schema.items, projector)));
  }
  if (typeof value === 'object') {
    const out = { ...value };
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (Object.hasOwn(out, key)) out[key] = await walkRestricted(out[key], child, projector);
    }
    return out;
  }
  return value;
}

/**
 * The e-mail backstop: an address left in any string of a restricted answer becomes `redacted`.
 * Values that start with `pseudo:` are labels and are left alone.
 * @param {any} value
 * @returns {any}
 */
export function scrubEmailAddresses(value) {
  if (typeof value === 'string') {
    if (value.startsWith('pseudo:')) return value;
    return value.replace(EMAIL_ADDRESS_PATTERN, REDACTED_MCP_USER);
  }
  if (Array.isArray(value)) return value.map(scrubEmailAddresses);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubEmailAddresses(v)]));
  }
  return value;
}

/**
 * Restricted answer for one operation: records from allow lists, then the e-mail backstop.
 * `listPseudonyms` is returned unchanged (its labels are the owner's own).
 * @param {any} op the client operation (responseSchema, operationId, listing)
 * @param {any} body
 * @param {{ represent: (userId: string, options: { listing: boolean }) => Promise<string>, representInvitation?: (invitationId: string) => Promise<string>, ownerUserId: string }} projector
 * @returns {Promise<any>}
 */
export async function projectOperationOutput(op, body, projector) {
  if (op?.operationId === 'listPseudonyms') return body;
  if (op?.operationId === 'listInvitations') {
    return projectInvitationList(body, {
      representInvitation: /** @type {(id: string) => Promise<string>} */ (
        projector.representInvitation
      ),
      ownerUserId: projector.ownerUserId,
    });
  }
  const schema = op?.responseSchema ?? null;
  if (schema) assertIdentityAnnotations(schema);
  const shaped =
    schema && op.operationId !== 'getMe'
      ? await walkRestricted(body, schema, {
          represent: projector.represent,
          ownerUserId: projector.ownerUserId,
          listing: op.listing === true,
        })
      : body;
  return scrubEmailAddresses(shaped);
}

/**
 * The restricted answer of listInvitations: no id, inviter, purpose or dates. Each invitation is a
 * reference of this session, listed in an order that differs per session. Days left are whole days.
 * Groups and uses can still make an invitation recognisable; they never lead to a person.
 * @param {any} body
 * @param {{ representInvitation: (invitationId: string) => Promise<string>, ownerUserId: string }} projector
 */
export async function projectInvitationList(body, projector) {
  const now = Date.now();
  const items = await Promise.all(
    (body?.items ?? []).map(async (/** @type {any} */ inv) => ({
      reference: await projector.representInvitation(inv.id),
      groups: inv.groups,
      uses_left: Math.max(0, inv.max_uses - inv.use_count),
      expires_in_days: Math.max(0, Math.floor((Date.parse(inv.expires_at) - now) / 86_400_000)),
      state: inv.state,
      by_self: String(inv.inviter_id).toLowerCase() === String(projector.ownerUserId).toLowerCase(),
    })),
  );
  const orderKey = (/** @type {string} */ reference) =>
    createHash('sha256').update(reference, 'utf8').digest('hex');
  items.sort((a, b) => (orderKey(a.reference) < orderKey(b.reference) ? -1 : 1));
  return { items, next_cursor: body?.next_cursor ?? null };
}

/** The stand-in of a user reference in an earlier entry, when the checks must not join it. */
export const MASKED_REFERENCE_PREFIX = 'ref:masked_';

/**
 * What a reference form means for the checks: `self`; a label with the subject it points at; a
 * handle of one session. Null for a form that means nothing usable.
 * @param {string} form
 * @param {{ session?: string | null, labels?: Record<string, string> } | null} identity
 * @returns {string | null}
 */
export function formMeaning(form, identity) {
  if (form === 'self') return 'self';
  if (!identity) return null;
  if (form.startsWith('pseudo:')) {
    const subject = identity.labels?.[form];
    return typeof subject === 'string' ? `${form}#${subject}` : null;
  }
  if (form.startsWith('ref:') && typeof identity.session === 'string') {
    return `${form}@${identity.session}`;
  }
  return null;
}

/**
 * The reference values of an entry's params and body, in document order.
 * @param {any} op
 * @param {Record<string, any>} params
 * @param {any} body
 * @returns {string[]}
 */
function referenceValuesOf(op, params, body) {
  /** @type {string[]} */
  const found = [];
  mapOperationReferences(op, params ?? {}, body, (value) => {
    found.push(value);
    return value;
  });
  return found;
}

/**
 * Checks do not join (docs/mcp-unlinkable-identities.md). Before a new entry is checked with the
 * earlier ones, each user reference of an earlier entry is replaced by `ref:masked_<n>` (n unique),
 * unless its own form is one the new entry uses, meaning the same: `self`, the same label with the
 * same subject, or the same handle of the same session. Entry count and order stay unchanged.
 * @param {Array<any>} list the staged entries, in order (their stored, resolved params and body)
 * @param {{ operationId: string, identity?: any }} newEntry the entry about to be staged
 * @param {(operationId: string) => any} opOf
 * @returns {Array<any>}
 */
export function maskEarlierEntries(list, newEntry, opOf) {
  const newOp = opOf(newEntry.operationId);
  const newKeys = new Set(
    newOp && newEntry.identity
      ? referenceValuesOf(newOp, newEntry.identity.params, newEntry.identity.body)
          .map((form) => formMeaning(form, newEntry.identity))
          .filter((key) => key !== null)
      : [],
  );
  let counter = 0;
  return list.map((entry) => {
    const op = opOf(entry.operationId);
    if (!op) return entry;
    const stored = referenceValuesOf(op, entry.params, entry.body);
    if (stored.length === 0) return entry;
    const forms = entry.identity
      ? referenceValuesOf(op, entry.identity.params, entry.identity.body)
      : [];
    const keep = stored.map((_, i) => {
      if (forms.length !== stored.length) return false;
      const meaning = formMeaning(forms[i], entry.identity);
      return meaning !== null && newKeys.has(meaning);
    });
    let index = 0;
    const masked = mapOperationReferences(op, entry.params ?? {}, entry.body, (value) => {
      const i = index++;
      if (keep[i]) return value;
      counter += 1;
      return `${MASKED_REFERENCE_PREFIX}${counter}`;
    });
    return { ...entry, params: masked.params, body: masked.body };
  });
}
