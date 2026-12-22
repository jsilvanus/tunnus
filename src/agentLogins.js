import { createHmac, randomUUID } from 'node:crypto';
import { isAccountUsable, loadUser } from './accounts.js';
import { audit } from './audit.js';
import { clientAcceptsAgents, isHttpUrl } from './oidc/agentAccess.js';
import { deriveSubkey } from './oidc/keys.js';

/**
 * Browser approval of agent sign-ins (docs/agent-accounts-plan.md, phase 4). All SQL and rules for
 * the agent_logins table live here; the routes in interactions.js and account.js stay thin.
 *
 * Flow: the agent's browser asks for a request (POST /interaction/:uid/agent) and shows its code.
 * The owner types the code in their own signed-in browser (/account/agents/approve), which marks
 * the request approved. The agent's page then consumes the request (GET) and finishes the sign-in.
 *
 * The code is 8 characters from an alphabet without look-alikes. It is derived from the request id
 * with a server secret, so the agent's page can show it again on refresh; only its HMAC is stored.
 * Times are the database's clock (now()), so tests can move a request into the past with SQL.
 */

/** How long a request and its code live. */
export const AGENT_LOGIN_TTL_MS = 10 * 60 * 1000;
/** Wrong codes one owner may type per window before the owner's approvals are refused. */
export const WRONG_CODES_PER_OWNER = 10;
/** The window for WRONG_CODES_PER_OWNER, as a Postgres interval. */
const WRONG_CODE_WINDOW = '15 minutes';
/** Audit action for a wrong code. The owner's count reads these rows, so it survives restarts. */
export const WRONG_CODE_ACTION = 'user.agent_login_code_failed';

/** 30 characters: no 0/O, 1/I/L or U, so a code read aloud or copied by eye is not ambiguous. */
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 8;
/** The largest multiple of the alphabet length that fits in a byte (240 = 30 * 8). */
const BYTE_LIMIT = 240;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The code of a request, derived from its id. Bytes outside the unbiased range are skipped.
 * @param {string} secret KEY_ENCRYPTION_SECRET
 * @param {string} requestId
 * @returns {string} 8 characters, no separator
 */
export function deriveAgentCode(secret, requestId) {
  const key = deriveSubkey(secret, 'agent-login-code');
  const digest = createHmac('sha512', key).update(requestId).digest();
  let code = '';
  for (const byte of digest) {
    if (byte >= BYTE_LIMIT) continue;
    code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
    if (code.length === CODE_LENGTH) return code;
  }
  throw new Error('agent login code could not be derived');
}

/**
 * What the owner typed, in the form the code is compared in: case-insensitive, spaces and dashes
 * ignored.
 * @param {unknown} input
 * @returns {string}
 */
export function normaliseAgentCode(input) {
  return String(input ?? '')
    .toUpperCase()
    .replace(/[\s-]/g, '');
}

/**
 * The code as the agent's page shows it: two groups of four.
 * @param {string} code
 */
export function formatAgentCode(code) {
  return `${code.slice(0, 4)} ${code.slice(4)}`;
}

/**
 * @param {string} secret
 * @param {string} code a normalised code
 */
function codeHash(secret, code) {
  return createHmac('sha256', deriveSubkey(secret, 'agent-login-hash'))
    .update(normaliseAgentCode(code))
    .digest('hex');
}

/**
 * The state of a request row: used (the agent's sign-in consumed it), expired, approved by the
 * owner, or pending.
 * @param {{ consumed_at: unknown, live: boolean, approved_agent_id: unknown }} row
 * @returns {'used' | 'expired' | 'approved' | 'pending'}
 */
export function agentLoginState(row) {
  if (row.consumed_at) return 'used';
  if (!row.live) return 'expired';
  return row.approved_agent_id ? 'approved' : 'pending';
}

/**
 * The request of an interaction, with its state. Null when the interaction never asked.
 * @param {import('pg').Pool} pool
 * @param {string} uid
 */
export async function readAgentLogin(pool, uid) {
  const { rows } = await pool.query(
    `SELECT request_id, client_id, resources, created_at, expires_at > now() AS live,
            approved_agent_id, consumed_at
       FROM agent_logins WHERE interaction_uid = $1`,
    [uid],
  );
  const row = rows[0];
  if (!row) return null;
  return { ...row, state: agentLoginState(row) };
}

/**
 * Create the request of an interaction, or reuse its live one. A used or expired request is
 * replaced by a new one with a new code. Returns the code to show.
 * @param {import('pg').Pool} pool
 * @param {{ secret: string, uid: string, clientId: string, resources?: string[] }} p
 * @returns {Promise<{ code: string }>}
 */
export async function ensureAgentLogin(pool, { secret, uid, clientId, resources = [] }) {
  const requestId = randomUUID();
  const code = deriveAgentCode(secret, requestId);
  const { rows } = await pool.query(
    `INSERT INTO agent_logins (interaction_uid, request_id, code_hash, client_id, resources, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + $6 * interval '1 millisecond')
     ON CONFLICT (interaction_uid) DO UPDATE
        SET request_id = EXCLUDED.request_id,
            code_hash = EXCLUDED.code_hash,
            client_id = EXCLUDED.client_id,
            resources = EXCLUDED.resources,
            created_at = now(),
            expires_at = EXCLUDED.expires_at,
            approved_agent_id = NULL,
            approved_by = NULL,
            consumed_at = NULL
      WHERE agent_logins.consumed_at IS NOT NULL OR agent_logins.expires_at <= now()
     RETURNING request_id`,
    [uid, requestId, codeHash(secret, code), clientId, resources, AGENT_LOGIN_TTL_MS],
  );
  if (rows[0]) return { code };
  // The interaction has a live request already: show its code again.
  const live = await readAgentLogin(pool, uid);
  if (!live || live.state === 'expired' || live.state === 'used') {
    throw new Error('agent login request could not be created');
  }
  return { code: deriveAgentCode(secret, live.request_id) };
}

/**
 * Finish-time rules, checked right before the agent's sign-in is finished. Null when the sign-in may
 * go on; otherwise the reason: feature_off, client_refused or agent_unusable (the agent is paused,
 * expired, deleted, or its owner is not active).
 * @param {import('pg').Pool} pool
 * @param {{ agents: { enabled?: boolean, resourceUrls?: string[] }, agentId: string, client: any, resources?: string[] }} p
 * @returns {Promise<'feature_off' | 'client_refused' | 'agent_unusable' | null>}
 */
export async function agentSignInProblem(pool, { agents, agentId, client, resources = [] }) {
  if (!agents?.enabled) return 'feature_off';
  if (!clientAcceptsAgents({ client, resources, agents })) return 'client_refused';
  const user = await loadUser(pool, agentId);
  if (!user || user.account_type !== 'agent' || !isAccountUsable(user)) return 'agent_unusable';
  return null;
}

/**
 * Consume an approved, live request in one statement. Returns the approved agent's id, or null when
 * another request already consumed it, it expired, or it is not approved. Only one caller can win.
 * @param {import('pg').Pool} pool
 * @param {string} uid
 * @returns {Promise<string | null>}
 */
export async function consumeApprovedAgentLogin(pool, uid) {
  const { rows } = await pool.query(
    `UPDATE agent_logins SET consumed_at = now()
      WHERE interaction_uid = $1 AND consumed_at IS NULL
        AND approved_agent_id IS NOT NULL AND expires_at > now()
      RETURNING approved_agent_id`,
    [uid],
  );
  return rows[0]?.approved_agent_id ?? null;
}

/**
 * The name and address to show the owner for a client. A metadata-document client describes itself,
 * so its host is shown too.
 * @param {string} clientId
 * @param {any} client the oidc-provider client, when known
 * @returns {{ name: string, host: string | null }}
 */
export function clientLabelOf(clientId, client) {
  const name =
    typeof client?.clientName === 'string' && client.clientName ? client.clientName : clientId;
  const host = isHttpUrl(clientId) ? new URL(clientId).host : null;
  return { name, host };
}

/**
 * Lock the owner's wrong-code count, check it, and look up a live, unapproved request by code. A
 * wrong code is counted in the same transaction, so concurrent guesses cannot pass the limit.
 * @param {import('pg').Pool} pool
 * @param {{ secret: string, ownerId: string, code: string, ip: string | null }} p
 * @returns {Promise<{ ok: true, row: Record<string, any> } | { ok: false, reason: 'limited' | 'invalid' }>}
 */
export async function findOwnerAgentLogin(pool, { secret, ownerId, code, ip }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`agent-login:${ownerId}`]);
    const { rows: counted } = await client.query(
      `SELECT count(*)::int AS n FROM audit_events
        WHERE actor_user_id = $1 AND action = $2 AND at > now() - interval '${WRONG_CODE_WINDOW}'`,
      [ownerId, WRONG_CODE_ACTION],
    );
    if (counted[0].n >= WRONG_CODES_PER_OWNER) {
      await client.query('COMMIT');
      return { ok: false, reason: 'limited' };
    }
    const { rows } = await client.query(
      `SELECT *, EXTRACT(EPOCH FROM (now() - created_at))::float8 AS waited_seconds
         FROM agent_logins
        WHERE code_hash = $1 AND consumed_at IS NULL AND approved_agent_id IS NULL AND expires_at > now()`,
      [codeHash(secret, code)],
    );
    if (!rows[0]) {
      await audit(client, { actorUserId: ownerId, action: WRONG_CODE_ACTION, ip, details: {} });
    }
    await client.query('COMMIT');
    return rows[0] ? { ok: true, row: rows[0] } : { ok: false, reason: 'invalid' };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Approve a request for one of the owner's agents. The code is checked first (and counted when
 * wrong), then the agent must be the owner's and usable, then the client must still accept agents.
 * The approval itself is one conditional UPDATE, so it happens once.
 * @param {import('pg').Pool} pool
 * @param {{
 *   secret: string,
 *   agents: { enabled?: boolean, resourceUrls?: string[] },
 *   ownerId: string,
 *   code: string,
 *   agentId: string,
 *   ip: string | null,
 *   findClient: (clientId: string) => Promise<any>,
 * }} p
 * @returns {Promise<{ outcome: 'ok' } | { outcome: 'limited' | 'invalid' | 'agent_unusable' | 'client_refused' }>}
 */
export async function approveAgentLogin(
  pool,
  { secret, agents, ownerId, code, agentId, ip, findClient },
) {
  const found = await findOwnerAgentLogin(pool, { secret, ownerId, code, ip });
  if (!found.ok) return { outcome: found.reason };
  const row = found.row;

  if (!UUID.test(String(agentId))) return { outcome: 'agent_unusable' };
  const agent = await loadUser(pool, agentId);
  if (!agent || agent.account_type !== 'agent' || agent.owner?.id !== ownerId) {
    return { outcome: 'agent_unusable' };
  }
  if (!isAccountUsable(agent)) return { outcome: 'agent_unusable' };

  const client = await findClient(row.client_id);
  if (!clientAcceptsAgents({ client, resources: row.resources, agents })) {
    return { outcome: 'client_refused' };
  }

  const { rows } = await pool.query(
    `UPDATE agent_logins SET approved_agent_id = $2, approved_by = $3
      WHERE id = $1 AND consumed_at IS NULL AND approved_agent_id IS NULL AND expires_at > now()
      RETURNING id`,
    [row.id, agentId, ownerId],
  );
  if (!rows[0]) return { outcome: 'invalid' };
  await audit(pool, {
    actorUserId: ownerId,
    action: 'user.agent_login_approved',
    targetType: 'user',
    targetId: agentId,
    ip,
    details: { client_id: row.client_id },
  });
  return { outcome: 'ok' };
}
