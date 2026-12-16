import { describe, expect, it } from 'vitest';
import { ERROR_COPY_SCRIPT, errorPage, oidcErrorPage } from '../src/web/pages.js';

/** @returns {any} */
function makeConfig(overrides = {}) {
  return {
    issuer: 'https://kehitys.riihimaenseurakunta.fi/identity',
    basePath: '/identity',
    defaultLocale: 'fi',
    brand: {
      name: 'Tunnus',
      color: '#7e003e',
      logoUrl: '/identity/logo.png',
      copyright: '© Riihimäen seurakunta',
      tagline: '',
      privacyNoticeUrl: '',
      termsUrl: '',
      supportUrl: '',
      faviconUrl: '',
      ...overrides,
    },
  };
}

describe('error pages', () => {
  it('renders errorPage with logo aligned on the right', () => {
    const html = errorPage({ config: makeConfig(), locale: 'fi' });
    expect(html).toContain('brand-header--right');
    expect(html).toContain('src="/identity/logo.png"');
    expect(html).toContain('Jotain meni vikaan');
  });

  it('renders oidcErrorPage with branded theme, right-aligned logo, error details, and copy button', () => {
    const html = oidcErrorPage(
      { config: makeConfig(), locale: 'en' },
      {
        error: 'invalid_client',
        error_description: 'client is invalid',
        state: '_QuNFPbKocAQPFer-CS7uz_cU3gi4mPbuj94',
        iss: 'https://kehitys.riihimaenseurakunta.fi/identity',
      },
    );
    expect(html).toContain('brand-header--right');
    expect(html).toContain('src="/identity/logo.png"');
    expect(html).toContain('Something went wrong');
    expect(html).not.toContain('oops! something went wrong');
    expect(html).toContain('error: invalid_client');
    expect(html).toContain('error_description: client is invalid');
    expect(html).toContain('command="--copy"');
    expect(html).toContain('commandfor="oidc-error-details"');
    expect(html).toContain('role="status"');
    expect(html).toContain('Copy error');
    expect(html).toContain('src="/identity/error-copy.js"');
  });

  it('escapes HTML in OIDC error values', () => {
    const html = oidcErrorPage(
      { config: makeConfig(), locale: 'fi' },
      { error: 'invalid_request', error_description: '<script>alert(1)</script>' },
    );
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&#60;script&#62;alert(1)&#60;/script&#62;');
  });

  it('exports copy script with Invoker Commands and fallback support', () => {
    expect(ERROR_COPY_SCRIPT).toContain("addEventListener(\n    'command'");
    expect(ERROR_COPY_SCRIPT).toContain("'CommandEvent' in window");
    expect(ERROR_COPY_SCRIPT).toContain('navigator.clipboard');
  });
});
