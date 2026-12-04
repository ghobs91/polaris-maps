/**
 * Abuse-report claims (Guideline 1.2): the report must be a well-formed
 * Mangrove claim pointing at the offending review, and it must verify with the
 * same key that wrote it.
 */

import {
  buildMangroveAbuseReportPayload,
  maresiUri,
  MANGROVE_OPINION_MAX_LENGTH,
} from '../../../src/services/mangrove/mangroveReviewService';
import {
  createMangroveKeypair,
  decodeMangroveJwt,
  signMangroveJwt,
  verifyMangroveJwt,
} from '../../../src/services/mangrove/p256Jwt';

const SIGNATURE = 'abc123signature';

describe('buildMangroveAbuseReportPayload', () => {
  it('reports the offending claim through urn:maresi', () => {
    const payload = buildMangroveAbuseReportPayload(SIGNATURE, 'hate');

    expect(payload.sub).toBe(maresiUri(SIGNATURE));
    expect(payload.action).toBe('report_abuse');
    expect(payload.opinion).toBe('Hate speech');
    expect(payload.metadata).toEqual({
      client_id: 'https://app.polarismaps.app',
      reason: 'hate',
    });
    expect(payload.iat).toBeGreaterThan(0);
  });

  it('includes the reporter note after the reason label', () => {
    const payload = buildMangroveAbuseReportPayload(SIGNATURE, 'spam', '  repeated ads  ');

    expect(payload.opinion).toBe('Spam or advertising: repeated ads');
  });

  it('clamps a long note to the opinion limit', () => {
    const payload = buildMangroveAbuseReportPayload(SIGNATURE, 'other', 'x'.repeat(2000));

    expect(payload.opinion?.length).toBeLessThanOrEqual(MANGROVE_OPINION_MAX_LENGTH);
    expect(payload.opinion?.endsWith('…')).toBe(true);
  });

  it('produces a claim that verifies against the signing key', () => {
    const keypair = createMangroveKeypair();
    const payload = buildMangroveAbuseReportPayload(SIGNATURE, 'harassment', 'targeted abuse');
    const jwt = signMangroveJwt(payload, keypair);

    expect(verifyMangroveJwt(jwt, keypair.publicKey)).toBe(true);
    const decoded = decodeMangroveJwt(jwt);
    expect(decoded.payload.action).toBe('report_abuse');
    expect(decoded.payload.sub).toBe(maresiUri(SIGNATURE));
  });
});
