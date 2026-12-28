import { describe, expect, it } from 'vitest';
import { COOKIE_AGENT_RETURN, readAgentReturn } from '../src/web/agentReturn.js';
import { seal } from '../src/web/sealed.js';

// The cookie that carries the identity step to the account page (src/web/agentReturn.js). A
// tampered, expired or foreign cookie must give no return at all.

const config = { keyEncryptionSecret: 'a'.repeat(64) };
const UID = 'abcdefghijKLMNOP_-12';
const OWNER = '11111111-1111-4111-8111-111111111111';
const cookieOf = (/** @type {string} */ value) => ({ cookie: `${COOKIE_AGENT_RETURN}=${value}` });

describe('readAgentReturn', () => {
  it('reads a fresh cookie for the owner and the identity step', () => {
    const v = seal(config.keyEncryptionSecret, 'agent-return', {
      interaction: UID,
      owner: OWNER,
      exp: Date.now() + 60_000,
    });
    expect(readAgentReturn(config, { headers: cookieOf(v) })).toEqual({
      interaction: UID,
      owner: OWNER,
    });
  });

  it('gives nothing for an expired cookie', () => {
    const v = seal(config.keyEncryptionSecret, 'agent-return', {
      interaction: UID,
      owner: OWNER,
      exp: Date.now() - 1,
    });
    expect(readAgentReturn(config, { headers: cookieOf(v) })).toBeNull();
  });

  it('gives nothing for a tampered cookie', () => {
    const v = seal(config.keyEncryptionSecret, 'agent-return', {
      interaction: UID,
      owner: OWNER,
      exp: Date.now() + 60_000,
    });
    const flipped = v.slice(0, -2) + (v.slice(-2) === 'AA' ? 'BB' : 'AA');
    expect(readAgentReturn(config, { headers: cookieOf(flipped) })).toBeNull();
    expect(readAgentReturn(config, { headers: cookieOf('not-a-seal') })).toBeNull();
  });

  it('gives nothing for a cookie sealed for another purpose, or without an owner', () => {
    const other = seal(config.keyEncryptionSecret, 'account-return', {
      interaction: UID,
      owner: OWNER,
      exp: Date.now() + 60_000,
    });
    const noOwner = seal(config.keyEncryptionSecret, 'agent-return', {
      interaction: UID,
      exp: Date.now() + 60_000,
    });
    expect(readAgentReturn(config, { headers: cookieOf(other) })).toBeNull();
    expect(readAgentReturn(config, { headers: cookieOf(noOwner) })).toBeNull();
  });

  it('gives nothing without the cookie', () => {
    expect(readAgentReturn(config, { headers: {} })).toBeNull();
  });
});
