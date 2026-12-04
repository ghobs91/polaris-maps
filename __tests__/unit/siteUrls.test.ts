/**
 * The site answers on two hosts and they are not interchangeable:
 *
 *   - `app.polarismaps.app` is the canonical host for everything the app and
 *     the App Store listing link to: privacy policy, terms, support, landing
 *     page. It is also where universal links, the AT Protocol OAuth client id
 *     and the Mapillary callback are bound, by Apple entitlement and by
 *     third-party registration.
 *   - `polarismaps.app` (apex) resolves to a parked page today (measured
 *     2026-12-02: TLS handshake failure). Nothing user-facing may point there
 *     until the apex is pointed at the same Netlify deployment.
 *
 * These assertions exist because the site URL leaked into the app once as a
 * hardcoded `app.` string, and the fix is one careless find-and-replace away
 * from being undone in either direction.
 */

import {
  MAPILLARY_UPLOAD_REDIRECT_URI,
  PRIVACY_POLICY_URL,
  SITE_BASE_URL,
  SUPPORT_EMAIL,
  SUPPORT_URL,
  TERMS_OF_SERVICE_URL,
} from '../../src/constants/config';

describe('site URLs', () => {
  it('canonicalises the site at the app host, which is the host that resolves', () => {
    expect(SITE_BASE_URL).toBe('https://app.polarismaps.app');
    expect(new URL(SITE_BASE_URL).hostname).toBe('app.polarismaps.app');
  });

  it('links the legal pages with a trailing slash', () => {
    expect(PRIVACY_POLICY_URL).toBe('https://app.polarismaps.app/privacy/');
    expect(TERMS_OF_SERVICE_URL).toBe('https://app.polarismaps.app/terms/');
    expect(SUPPORT_URL).toBe('https://app.polarismaps.app/support/');
  });

  it.each([PRIVACY_POLICY_URL, TERMS_OF_SERVICE_URL, SUPPORT_URL])(
    '%s is absolute and secure',
    (url) => {
      const parsed = new URL(url);
      expect(parsed.protocol).toBe('https:');
      expect(parsed.hostname).toBe('app.polarismaps.app');
      expect(url.endsWith('/')).toBe(true);
    },
  );

  it('never points a user-facing URL at the parked apex', () => {
    for (const url of [SITE_BASE_URL, PRIVACY_POLICY_URL, TERMS_OF_SERVICE_URL, SUPPORT_URL]) {
      expect(new URL(url).hostname).not.toBe('polarismaps.app');
    }
  });

  it('exposes a mailbox on the site domain for support and data requests', () => {
    expect(SUPPORT_EMAIL).toMatch(/^[^@\s]+@polarismaps\.app$/);
  });

  it('keeps the Mapillary callback on the app host', () => {
    // Registered in the Mapillary developer console; changing the host there
    // would strand the OAuth callback of every build already installed.
    expect(new URL(MAPILLARY_UPLOAD_REDIRECT_URI).hostname).toBe('app.polarismaps.app');
  });
});
