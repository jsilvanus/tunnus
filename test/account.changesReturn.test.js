import { describe, expect, it } from 'vitest';
import { afterSignInPath, changesPath, COOKIE_RETURN } from '../src/web/changesReturn.js';
import { seal } from '../src/web/sealed.js';

// The sign-in return path: only the fixed Changes page or the account page, never another target.

const config = /** @type {any} */ ({
  basePath: '/id',
  issuer: 'https://id.example.org/id',
  keyEncryptionSecret: 'test-secret-for-return-cookie-0123456789',
});

/** @returns {any} */
const fakeRes = () => ({ cookie() {}, clearCookie: () => {} });

describe('afterSignInPath', () => {
  it('goes to the account page when nothing was remembered', () => {
    expect(afterSignInPath(config, { headers: {} }, fakeRes())).toBe('/id/account');
  });

  it('goes to the Changes page when the sealed return value says so', () => {
    const value = seal(config.keyEncryptionSecret, 'account-return', {
      target: 'changes',
      exp: Date.now() + 60_000,
    });
    const req = { headers: { cookie: `${COOKIE_RETURN}=${value}` } };
    expect(afterSignInPath(config, req, fakeRes())).toBe(changesPath(config));
    expect(changesPath(config)).toBe('/id/account/changes');
  });

  it('ignores a forged or other value (no open redirect)', () => {
    const forged = req_(`${COOKIE_RETURN}=https://evil.example.org/`);
    expect(afterSignInPath(config, forged, fakeRes())).toBe('/id/account');
    const other = seal(config.keyEncryptionSecret, 'account-return', {
      target: 'https://evil.example.org',
      exp: Date.now() + 60_000,
    });
    expect(afterSignInPath(config, req_(`${COOKIE_RETURN}=${other}`), fakeRes())).toBe(
      '/id/account',
    );
  });
});

/** @param {string} cookie */
function req_(cookie) {
  return { headers: { cookie } };
}
