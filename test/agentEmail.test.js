import { describe, expect, it } from 'vitest';
import { createFindAccount } from '../src/accounts.js';
import { AGENT_EMAIL_SUFFIX, agentAddressOf, isReservedAgentEmail } from '../src/agentRules.js';
import { checkAgentEmailShape } from '../src/agentEmail.js';
import { refusal, FAILED_ATTEMPTS_PER_HOUR } from '../src/codes.js';
import { agentNameForMail, buildAgentEmailMail } from '../src/mail.js';
import { AgentError } from '../src/agents.js';

/**
 * Pure rules of the optional agent email address (docs/agent-accounts-plan.md, phase 4b): the
 * shape and domain check, which address counts as an agent's own, the mail text and its escaping,
 * the claims, and the daily cap an agent code shares with sign-in codes.
 */

/** @param {string[]} [emailDomains] */
const config = (emailDomains = []) => ({ agents: { emailDomains } });

describe('checkAgentEmailShape', () => {
  it('normalises a well-formed address and accepts any domain when none are listed', () => {
    expect(checkAgentEmailShape(config(), '  Bot+Parish@Example.ORG ')).toBe(
      'bot+parish@example.org',
    );
  });

  it('refuses a malformed address with a specific error', () => {
    for (const raw of ['', 'no-at-sign', 'a@b', 'two@@example.org', 'sp ace@example.org']) {
      expect(() => checkAgentEmailShape(config(), raw), raw).toThrow(AgentError);
      try {
        checkAgentEmailShape(config(), raw);
      } catch (err) {
        expect(/** @type {AgentError} */ (err).code).toBe('invalid_email');
      }
    }
  });

  it('matches the listed domains exactly, not their subdomains or suffixes', () => {
    const cfg = config(['example.org']);
    expect(checkAgentEmailShape(cfg, 'bot@example.org')).toBe('bot@example.org');
    for (const raw of ['bot@sub.example.org', 'bot@example.org.evil.net', 'bot@myexample.org']) {
      try {
        checkAgentEmailShape(cfg, raw);
        throw new Error('should have thrown');
      } catch (err) {
        expect(/** @type {AgentError} */ (err).code, raw).toBe('email_domain');
      }
    }
  });

  it('always refuses the internal placeholder domain', () => {
    try {
      checkAgentEmailShape(config(), `agent-1${AGENT_EMAIL_SUFFIX}`);
      throw new Error('should have thrown');
    } catch (err) {
      expect(/** @type {AgentError} */ (err).code).toBe('email_domain');
    }
  });
});

describe('agentAddressOf', () => {
  it('returns the confirmed address of an agent and nothing else', () => {
    expect(agentAddressOf({ account_type: 'agent', email: 'bot@example.org' })).toBe(
      'bot@example.org',
    );
    expect(
      agentAddressOf({ account_type: 'agent', email: `agent-1${AGENT_EMAIL_SUFFIX}` }),
    ).toBeNull();
    expect(agentAddressOf({ account_type: 'agent', email: '' })).toBeNull();
    expect(agentAddressOf({ account_type: 'person', email: 'anna@example.org' })).toBeNull();
    expect(agentAddressOf(undefined)).toBeNull();
    expect(isReservedAgentEmail(`X${AGENT_EMAIL_SUFFIX.toUpperCase()}`)).toBe(true);
  });
});

describe('agent claims for the address', () => {
  /** @param {string} email */
  const agentRow = (email) => ({
    id: 'agent-1',
    email,
    display_name: 'Mail bot',
    status: 'active',
    account_type: 'agent',
    owner_user_id: 'owner-1',
    owner_id: 'owner-1',
    owner_name: 'Owner One',
    owner_status: 'active',
    owner_activates_at: null,
    owner_disables_at: null,
    groups: [],
  });
  /** @param {Record<string, unknown>} row */
  const poolWith = (row) =>
    /** @type {any} */ ({
      query: async (/** @type {string} */ sql) => ({
        rows: sql.includes('agent_groups ag')
          ? [{ name: 'parish/staff', agents_allowed: null }]
          : [row],
      }),
    });
  const accepting = { oidc: { client: { clientId: 'rp', allow_agents: true }, params: {} } };
  /** @param {string} email @param {string} scope */
  const claimsFor = async (email, scope) => {
    const findAccount = createFindAccount(poolWith(agentRow(email)), 'https://auth.example.org', {
      agentsEnabled: true,
    });
    const account = await findAccount(/** @type {any} */ (accepting), 'agent-1');
    return account?.claims('id_token', scope);
  };

  it('adds email and email_verified only with a confirmed address and the email scope', async () => {
    expect(await claimsFor('bot@example.org', 'openid email profile')).toMatchObject({
      email: 'bot@example.org',
      email_verified: true,
    });
    expect(await claimsFor('bot@example.org', 'openid profile')).not.toHaveProperty('email');
  });

  it('never adds the placeholder, and never a key that is only undefined', async () => {
    const claims = await claimsFor(`agent-1${AGENT_EMAIL_SUFFIX}`, 'openid email profile');
    expect(claims).not.toHaveProperty('email');
    expect(claims).not.toHaveProperty('email_verified');
    expect(JSON.stringify(claims)).not.toContain('agents.invalid');
  });
});

describe('agent mail', () => {
  const cfg = {
    brand: { name: 'Service', copyright: '' },
    controller: { name: '', contact: '' },
    issuer: 'https://id.example.org',
  };

  it('escapes the agent name in the HTML body and keeps it to one line', () => {
    const mail = buildAgentEmailMail(/** @type {any} */ (cfg), {
      code: '123456',
      agentName: '<img src=x onerror="alert(1)">\r\n& Bot',
      locale: 'en',
    });
    expect(mail.html).not.toContain('<img');
    expect(mail.html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; Bot');
    expect(mail.text).not.toMatch(/[\r\n]\s*Bot/);
    expect(mail.text).toContain('123456');
    expect(mail.subject).toBe('Confirm the agent address');
  });

  it('shortens a long name and flattens line breaks', () => {
    const name = agentNameForMail(`a\nb\t${'x'.repeat(100)}`);
    expect(name.length).toBeLessThanOrEqual(60);
    expect(name).not.toMatch(/[\n\t]/);
  });

  it('uses the Finnish and Swedish texts for those locales', () => {
    const fi = buildAgentEmailMail(/** @type {any} */ (cfg), {
      code: '1',
      agentName: 'Botti',
      locale: 'fi',
    });
    expect(fi.subject).toBe('Vahvista agentin osoite');
    expect(fi.text).toContain('Botti');
    const sv = buildAgentEmailMail(/** @type {any} */ (cfg), {
      code: '1',
      agentName: 'Bot',
      locale: 'sv',
    });
    expect(sv.subject).toBe('Bekräfta agentens adress');
  });
});

describe('agent codes share the sending limits', () => {
  const limits = { perEmailPerHour: 5, perIpPerHour: 20, mailPerDay: 10 };
  const quiet = { by_email: 0, failed_by_email: 0, by_ip: 0, by_day: 0 };

  it('count against the daily cap at the sign-up level, not the login allowance', () => {
    const atCap = { ...quiet, by_day: 10 };
    expect(refusal(atCap, { limits, ip: null, purpose: 'agent_email' })).toBe('daily');
    expect(refusal(atCap, { limits, ip: null, purpose: 'signup' })).toBe('daily');
    expect(refusal(atCap, { limits, ip: null, purpose: 'login' })).toBeNull();
  });

  it('stop at the per-address and per-IP limits like sign-in codes', () => {
    expect(refusal({ ...quiet, by_email: 5 }, { limits, ip: null, purpose: 'agent_email' })).toBe(
      'email',
    );
    expect(
      refusal({ ...quiet, by_ip: 20 }, { limits, ip: '10.0.0.1', purpose: 'agent_email' }),
    ).toBe('ip');
    expect(
      refusal(
        { ...quiet, failed_by_email: FAILED_ATTEMPTS_PER_HOUR },
        { limits, ip: null, purpose: 'agent_email' },
      ),
    ).toBe('email');
  });
});
