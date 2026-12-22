import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  agentLoginState,
  clientLabelOf,
  deriveAgentCode,
  formatAgentCode,
  normaliseAgentCode,
} from '../src/agentLogins.js';

const SECRET = 'test-key-encryption-secret-0123456789';
const ALPHABET = /^[23456789ABCDEFGHJKMNPQRSTVWXYZ]{8}$/;

describe('agent sign-in codes', () => {
  it('are eight characters from an alphabet without look-alikes', () => {
    for (let i = 0; i < 200; i++) {
      const code = deriveAgentCode(SECRET, randomUUID());
      expect(code).toMatch(ALPHABET);
      expect(code).not.toMatch(/[01OILU]/);
    }
  });

  it('are derived from the request id and the secret, so a page can show the same code again', () => {
    const id = randomUUID();
    expect(deriveAgentCode(SECRET, id)).toBe(deriveAgentCode(SECRET, id));
    expect(deriveAgentCode(SECRET, id)).not.toBe(deriveAgentCode(SECRET, randomUUID()));
    expect(deriveAgentCode('another-secret-0123456789abcdef', id)).not.toBe(
      deriveAgentCode(SECRET, id),
    );
  });

  it('do not repeat across a few hundred requests', () => {
    const codes = new Set();
    for (let i = 0; i < 300; i++) codes.add(deriveAgentCode(SECRET, randomUUID()));
    expect(codes.size).toBe(300);
  });

  it('are read forgivingly: case, spaces and dashes do not matter', () => {
    expect(normaliseAgentCode('ab3d-ef 7k')).toBe('AB3DEF7K');
    expect(normaliseAgentCode('  AB3D\tEF7K ')).toBe('AB3DEF7K');
    expect(normaliseAgentCode(undefined)).toBe('');
  });

  it('are shown in two groups of four', () => {
    expect(formatAgentCode('AB3DEF7K')).toBe('AB3D EF7K');
  });
});

describe('agentLoginState', () => {
  it('reads the request row', () => {
    expect(agentLoginState({ consumed_at: new Date(), live: true, approved_agent_id: 'a' })).toBe(
      'used',
    );
    expect(agentLoginState({ consumed_at: null, live: false, approved_agent_id: 'a' })).toBe(
      'expired',
    );
    expect(agentLoginState({ consumed_at: null, live: true, approved_agent_id: 'a' })).toBe(
      'approved',
    );
    expect(agentLoginState({ consumed_at: null, live: true, approved_agent_id: null })).toBe(
      'pending',
    );
  });
});

describe('clientLabelOf', () => {
  it('shows the registered name, or the client id when there is none', () => {
    expect(clientLabelOf('reg-app', { clientName: 'Registered app' })).toEqual({
      name: 'Registered app',
      host: null,
    });
    expect(clientLabelOf('reg-app', undefined)).toEqual({ name: 'reg-app', host: null });
  });

  it('shows the host of a metadata-document client, because its name is its own word', () => {
    expect(
      clientLabelOf('https://apps.example.org/meta.json', { clientName: 'Trusted app' }),
    ).toEqual({ name: 'Trusted app', host: 'apps.example.org' });
  });
});
