import { randomBytes } from 'node:crypto';
import { isAddressTaken, revokeUserSessions } from './accounts.js';
import { AGENT_EMAIL_SUFFIX, agentAddressOf, isReservedAgentEmail } from './agentRules.js';
import { AgentError, findOwnAgent } from './agents.js';
import { isValidEmail } from './emailAddress.js';
import {
  insertCodeRow,
  macCode,
  makeCodeMaterial,
  MAX_ATTEMPTS,
  reserveSendSlot,
  sameMac,
} from './codes.js';
import { dispatchAllBackchannelLogouts } from './oidc/backchannel.js';

export { agentAddressOf } from './agentRules.js';

/**
 * An agent's own email address (docs/agent-accounts-plan.md, "Optional email address", phase 4b).
 *
 * The owner asks for an address; a code goes to it; the owner types the code. Only then does the
 * address replace the placeholder in users.email. Until then the agent keeps its old address.
 *
 * Every function takes `deps` ({ pool, config, getProvider }) first, then the owner's id and the
 * agent's id. Every query is scoped to the owner and to account_type = 'agent' (findOwnAgent), so
 * another person's agent gets "not found".
 *
 * The address is never a sign-in address: an agent cannot sign in with it (src/accounts.js,
 * isAgentAddress), and the request answer never says whether an address is taken.
 */

const DAY_MS = 86_400_000;
/** How long a pending code lives, in the database's own clock (see the SQL below). */
const CODE_TTL = '10 minutes';

/**
 * A new address for an agent: shape, then domain. Returns the normalised address. Throws AgentError
 * for a malformed address (`invalid_email`) or one whose domain is not allowed (`email_domain`).
 * Both answers reveal nothing about accounts, so they may be specific.
 * @param {{ agents: { emailDomains?: string[] } }} config
 * @param {unknown} raw
 * @returns {string}
 */
export function checkAgentEmailShape(config, raw) {
  const email = String(raw ?? '')
    .trim()
    .toLowerCase();
  if (!isValidEmail(email)) {
    throw new AgentError(400, 'invalid_email', 'Check the email address.');
  }
  const domain = email.slice(email.lastIndexOf('@') + 1);
  const allowed = config.agents.emailDomains ?? [];
  if (isReservedAgentEmail(email) || (allowed.length > 0 && !allowed.includes(domain))) {
    throw new AgentError(400, 'email_domain', 'Addresses in this domain cannot be used.');
  }
  return email;
}

/**
 * @template T
 * @param {import('pg').Pool} pool
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function inTransaction(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Ask for a confirmation code for an address. The answer is the same whether or not the address
 * is taken: a taken address gets a request row whose code can never match, and no mail. Both
 * cases count against the sending limits (the same code rows), so the limit answer is the same too.
 *
 * `send` is what the caller must mail, after the response is ready: null when nothing is to be
 * sent. The mail itself is never logged with the address.
 * @param {{ pool: import('pg').Pool, config: any }} deps
 * @param {string} ownerId
 * @param {string} agentId
 * @param {unknown} raw the address as typed
 * @param {{ ip?: string | null }} [options]
 * @returns {Promise<{ outcome: 'pending' | 'limited', send: null | { email: string, code: string, agentName: string } }>}
 */
export async function requestAgentEmail(
  { pool, config },
  ownerId,
  agentId,
  raw,
  { ip = null } = {},
) {
  if (!config.agents.enabled)
    throw new AgentError(404, 'feature_disabled', 'Agent accounts are not enabled');
  const email = checkAgentEmailShape(config, raw);
  const secret = config.keyEncryptionSecret;
  return inTransaction(pool, async (client) => {
    // The agent row is locked, so two requests for one agent run one after the other.
    const agent = await findOwnAgent(client, ownerId, agentId, { lock: true });
    const refused = await reserveSendSlot(client, {
      limits: config.limits,
      email,
      ip,
      purpose: 'agent_email',
    });
    if (refused) return { outcome: 'limited', send: null };

    const taken = await isAddressTaken(client, email);
    const material = makeCodeMaterial();
    // A taken address stores a value no typed code can match, so the page cannot tell the cases apart.
    const stored = taken ? randomBytes(32).toString('base64url') : material.code;
    await client.query(
      `INSERT INTO agent_email_requests (agent_id, email, code_hash, expires_at, attempts, created_at)
       VALUES ($1, $2, $3, now() + $4::interval, 0, now())
       ON CONFLICT (agent_id) DO UPDATE
         SET email = EXCLUDED.email, code_hash = EXCLUDED.code_hash,
             expires_at = EXCLUDED.expires_at, attempts = 0, created_at = EXCLUDED.created_at`,
      [agentId, email, macCode(secret, stored), CODE_TTL],
    );
    await insertCodeRow(client, {
      secret,
      email,
      code: stored,
      linkToken: material.linkToken,
      purpose: 'agent_email',
      uid: `agent-email:${agentId}`,
      ip,
    });
    return {
      outcome: 'pending',
      send: taken ? null : { email, code: material.code, agentName: agent.display_name },
    };
  });
}

/**
 * Check the code the owner typed and, when it is right, make the address the agent's own. The
 * check counts an attempt; after MAX_ATTEMPTS the request is dead. Every failure gives the same
 * `invalid` outcome: a wrong code, an expired or used request, and an address that was taken in
 * the meantime (the unique constraint on users.email decides that last one).
 *
 * Two transactions: the first checks the code and counts the attempt; the back-channel logout
 * then runs (it reads the agent's sessions); the second makes the change, deletes the request and
 * revokes the sessions again, so a refresh in between cannot carry the old address on.
 * @param {{ pool: import('pg').Pool, config: any, getProvider?: () => any }} deps
 * @param {string} ownerId
 * @param {string} agentId
 * @param {unknown} rawCode
 * @returns {Promise<{ outcome: 'ok', email: string } | { outcome: 'invalid' }>}
 */
export async function confirmAgentEmail(deps, ownerId, agentId, rawCode) {
  const { pool, config } = deps;
  const code = String(rawCode ?? '').trim();
  const secret = config.keyEncryptionSecret;

  const checked = await inTransaction(pool, async (client) => {
    await findOwnAgent(client, ownerId, agentId, { lock: true });
    const { rows } = await client.query(
      `SELECT email, code_hash, attempts FROM agent_email_requests
        WHERE agent_id = $1 AND expires_at > now() FOR UPDATE`,
      [agentId],
    );
    const row = rows[0];
    if (!row || row.attempts >= MAX_ATTEMPTS) return null;
    await client.query(
      'UPDATE agent_email_requests SET attempts = attempts + 1 WHERE agent_id = $1',
      [agentId],
    );
    if (!sameMac(macCode(secret, code), row.code_hash)) return null;
    return { email: row.email, codeHash: row.code_hash };
  });
  if (!checked) return { outcome: 'invalid' };

  // Logout first: dispatching reads the agent's sessions, and the change must not be made without it.
  await endAgentSessions(deps, agentId, 'agent_email_changed');

  const done = await inTransaction(pool, async (client) => {
    await findOwnAgent(client, ownerId, agentId, { lock: true });
    const { rows } = await client.query(
      `SELECT email, code_hash FROM agent_email_requests
        WHERE agent_id = $1 AND expires_at > now() FOR UPDATE`,
      [agentId],
    );
    const row = rows[0];
    if (!row || row.email !== checked.email || !sameMac(row.code_hash, checked.codeHash)) {
      return false;
    }
    await client.query('SAVEPOINT agent_email');
    try {
      await client.query('UPDATE users SET email = $2 WHERE id = $1', [agentId, row.email]);
    } catch (err) {
      if (/** @type {any} */ (err)?.code !== '23505') throw err;
      // Taken by a person or another agent after the request: the same answer as a wrong code.
      await client.query('ROLLBACK TO SAVEPOINT agent_email');
      return false;
    }
    await client.query('DELETE FROM agent_email_requests WHERE agent_id = $1', [agentId]);
    await revokeUserSessions(client, agentId);
    return true;
  });
  return done ? { outcome: 'ok', email: checked.email } : { outcome: 'invalid' };
}

/**
 * Remove the agent's address. It goes back to the placeholder at once, a pending request is
 * dropped, and the agent's sessions end with back-channel logout. Nothing to do without an address.
 * @param {{ pool: import('pg').Pool, config: any, getProvider?: () => any }} deps
 * @param {string} ownerId
 * @param {string} agentId
 * @returns {Promise<{ removed: boolean }>}
 */
export async function removeAgentEmail(deps, ownerId, agentId) {
  const { pool } = deps;
  const agent = await findOwnAgent(pool, ownerId, agentId);
  if (!agentAddressOf({ account_type: 'agent', email: agent.email })) return { removed: false };
  await endAgentSessions(deps, agentId, 'agent_email_removed');
  await inTransaction(pool, async (client) => {
    await findOwnAgent(client, ownerId, agentId, { lock: true });
    const placeholder = `agent-${agentId}${AGENT_EMAIL_SUFFIX}`;
    await client.query('UPDATE users SET email = $2 WHERE id = $1', [agentId, placeholder]);
    await client.query('DELETE FROM agent_email_requests WHERE agent_id = $1', [agentId]);
    await revokeUserSessions(client, agentId);
  });
  return { removed: true };
}

/**
 * Drop a pending request (the owner cancels it). The confirmed address, if any, stays.
 * @param {import('pg').Pool} pool
 * @param {string} ownerId
 * @param {string} agentId
 */
export async function cancelAgentEmailRequest(pool, ownerId, agentId) {
  await findOwnAgent(pool, ownerId, agentId);
  await pool.query('DELETE FROM agent_email_requests WHERE agent_id = $1', [agentId]);
}

/**
 * What the owner's page shows: the confirmed address (or null) and the pending one (or null).
 * @param {import('pg').Pool} pool
 * @param {string} ownerId
 * @param {string} agentId
 * @returns {Promise<{ address: string | null, pending: string | null }>}
 */
export async function readAgentEmail(pool, ownerId, agentId) {
  const agent = await findOwnAgent(pool, ownerId, agentId);
  const { rows } = await pool.query(
    'SELECT email FROM agent_email_requests WHERE agent_id = $1 AND expires_at > now()',
    [agentId],
  );
  return {
    address: agentAddressOf({ account_type: 'agent', email: agent.email }),
    pending: rows[0]?.email ?? null,
  };
}

/**
 * Delete pending agent requests that expired more than a day ago (src/jobs/cleanup.js).
 * @param {import('pg').Pool} pool
 * @param {Date} now
 * @returns {Promise<number>}
 */
export async function deleteExpiredAgentEmailRequests(pool, now) {
  const { rowCount } = await pool.query('DELETE FROM agent_email_requests WHERE expires_at < $1', [
    new Date(now.getTime() - DAY_MS),
  ]);
  return rowCount ?? 0;
}

/**
 * End every session and token of an agent, with back-channel logout where a client has it.
 * @param {{ pool: import('pg').Pool, config: any, getProvider?: () => any }} deps
 * @param {string} agentId
 * @param {string} reason
 */
async function endAgentSessions({ pool, config, getProvider }, agentId, reason) {
  await dispatchAllBackchannelLogouts({ config, pool, getProvider, userId: agentId, reason });
}
