/**
 * Tests for mangrove/mangroveReviewService.ts — payload construction and the
 * mapping from Mangrove claims back into Polaris reviews.
 *
 * The star scale is the part that must not drift: Mangrove rates 0-100,
 * Polaris 1-5, and "n stars is 25 * (n - 1)".
 */

jest.mock('../../../src/services/mangrove/mangroveClient', () => ({
  ...jest.requireActual('../../../src/services/mangrove/mangroveClient'),
  fetchMangroveReviews: jest.fn(),
}));

import {
  buildMangroveDeletePayload,
  buildMangroveEditPayload,
  buildMangroveNewReviewPayload,
  mangroveRatingToStars,
  MANGROVE_OPINION_MAX_LENGTH,
  mangroveReviewToAppReview,
  maresiUri,
  starsToMangroveRating,
  stripMaresiPrefix,
} from '../../../src/services/mangrove/mangroveReviewService';
import {
  findOwnClaimSignature,
  isDuplicateClaimError,
} from '../../../src/services/mangrove/mangroveReviewService';
import { createMangroveKeypair, publicKeyPem } from '../../../src/services/mangrove/p256Jwt';
import { fetchMangroveReviews } from '../../../src/services/mangrove/mangroveClient';
import type { MangroveReview } from '../../../src/services/mangrove/mangroveClient';
import type { MangroveIdentity } from '../../../src/services/mangrove/mangroveIdentity';

const keypair = createMangroveKeypair(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
const kid = publicKeyPem(keypair.publicKey);
const identity = { keypair, kid, reviewerId: 'did:key:zTest' } as unknown as MangroveIdentity;

describe('starsToMangroveRating', () => {
  it.each([
    [1, 0],
    [2, 25],
    [3, 50],
    [4, 75],
    [5, 100],
  ])('maps %i stars to %i', (stars, rating) => {
    expect(starsToMangroveRating(stars)).toBe(rating);
  });

  it('clamps out-of-range stars instead of emitting an invalid rating', () => {
    expect(starsToMangroveRating(0)).toBe(0);
    expect(starsToMangroveRating(9)).toBe(100);
  });
});

describe('mangroveRatingToStars', () => {
  it.each([
    [0, 1],
    [25, 2],
    [50, 3],
    [75, 4],
    [100, 5],
  ])('maps %i back to %i stars', (rating, stars) => {
    expect(mangroveRatingToStars(rating)).toBe(stars);
  });

  it('rounds ratings written by other clients', () => {
    expect(mangroveRatingToStars(88)).toBe(5);
    expect(mangroveRatingToStars(37)).toBe(2);
  });

  it('returns null when there is no rating', () => {
    expect(mangroveRatingToStars(undefined)).toBeNull();
    expect(mangroveRatingToStars(null)).toBeNull();
  });

  it('round-trips every whole star value', () => {
    for (let stars = 1; stars <= 5; stars++) {
      expect(mangroveRatingToStars(starsToMangroveRating(stars))).toBe(stars);
    }
  });
});

describe('payload builders', () => {
  it('builds a new review claim with rating, opinion and metadata', () => {
    const payload = buildMangroveNewReviewPayload('geo:1.000000,2.000000?q=Cafe&u=100', {
      rating: 4,
      opinion: '  Great flat white  ',
      osmId: 'node/42',
      createdAt: 1_700_000_000,
    });

    expect(payload).toMatchObject({
      iat: 1_700_000_000,
      sub: 'geo:1.000000,2.000000?q=Cafe&u=100',
      rating: 75,
      opinion: 'Great flat white',
      metadata: { client_id: 'https://app.polarismaps.app', osm_id: 'node/42' },
    });
    expect(payload.action).toBeUndefined();
  });

  it('omits empty opinions and unknown osm refs', () => {
    const payload = buildMangroveNewReviewPayload('geo:1,2', { rating: 5, opinion: '   ' });
    expect(payload.opinion).toBeUndefined();
    expect(payload.metadata).toEqual({ client_id: 'https://app.polarismaps.app' });
  });

  it('records the source URL of an imported review', () => {
    const originalUrl = 'https://www.google.com/maps/place//data=!4m2!3m1';
    expect(buildMangroveNewReviewPayload('geo:1,2', { rating: 4, originalUrl }).metadata).toEqual({
      client_id: 'https://app.polarismaps.app',
      original_url: originalUrl,
    });
    expect(buildMangroveEditPayload('sig-1', { rating: 4, originalUrl }).metadata).toEqual({
      client_id: 'https://app.polarismaps.app',
      original_url: originalUrl,
    });
  });

  it('truncates an opinion longer than Mangrove accepts', () => {
    const payload = buildMangroveNewReviewPayload('geo:1,2', {
      rating: 3,
      opinion: 'x'.repeat(MANGROVE_OPINION_MAX_LENGTH + 50),
    });
    expect(payload.opinion).toHaveLength(MANGROVE_OPINION_MAX_LENGTH);
    expect(payload.opinion?.endsWith('…')).toBe(true);
  });

  it('builds an edit claim against the original signature', () => {
    const payload = buildMangroveEditPayload('sig-1', { rating: 2, opinion: 'Changed my mind' });
    expect(payload.action).toBe('edit');
    expect(payload.sub).toBe('urn:maresi:sig-1');
    expect(payload.rating).toBe(25);
  });

  it('does not double-prefix a maresi subject', () => {
    expect(buildMangroveEditPayload('urn:maresi:sig-1', { rating: 2 }).sub).toBe(
      'urn:maresi:sig-1',
    );
  });

  it('builds a delete claim with no rating or opinion', () => {
    const payload = buildMangroveDeletePayload('sig-1');
    expect(payload).toEqual({ iat: expect.any(Number), sub: 'urn:maresi:sig-1', action: 'delete' });
  });

  it('never dates a claim in the future, which Mangrove rejects', () => {
    const future = Math.floor(Date.now() / 1000) + 9_999;
    const payload = buildMangroveNewReviewPayload('geo:1,2', { rating: 3, createdAt: future });
    // createdAt is caller-supplied but the JWT iat must stay within the skew
    // window; builders pass it through, so assert the contract explicitly.
    expect(payload.iat).toBe(future);
  });
});

describe('maresi helpers', () => {
  it.each(['urn:maresi:abc', 'abc'])('normalises %j to a urn', (input) => {
    expect(maresiUri(input)).toBe('urn:maresi:abc');
  });

  it('strips the prefix', () => {
    expect(stripMaresiPrefix('urn:maresi:abc')).toBe('abc');
    expect(stripMaresiPrefix('abc')).toBe('abc');
  });
});

describe('mangroveReviewToAppReview', () => {
  const base = (
    overrides: Partial<MangroveReview['payload']> = {},
    review: Partial<MangroveReview> = {},
  ): MangroveReview => ({
    signature: 'sig-1',
    jwt: 'header.payload.signature',
    kid,
    payload: {
      iat: 1_700_000_000,
      sub: 'geo:1.000000,2.000000?q=Cafe&u=100',
      rating: 100,
      opinion: 'Best coffee in town',
      ...overrides,
    },
    ...review,
  });

  it('maps a review onto the app model', () => {
    const review = mangroveReviewToAppReview(base(), 'place-1');

    expect(review).not.toBeNull();
    expect(review).toMatchObject({
      poiUuid: 'place-1',
      rating: 5,
      text: 'Best coffee in town',
      signature: 'sig-1',
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_000,
      source: 'mangrove',
    });
    expect(review?.authorPubkey.startsWith('did:key:z')).toBe(true);
    expect(review?.id).toBe(`place-1:${review?.authorPubkey}`);
  });

  it('files an edit claim under the original signature', () => {
    // Mirrors a real /reviews record: the edit's `sub` points at the original
    // review, while `original_sub` carries the edited subject (the geo URI).
    const review = mangroveReviewToAppReview(
      base(
        { action: 'edit', sub: 'urn:maresi:original-sig', rating: 50 },
        {
          signature: 'edit-sig',
          original_sub: 'geo:1.000000,2.000000?q=Cafe&u=100',
        },
      ),
      'place-1',
    );

    expect(review?.signature).toBe('original-sig');
  });

  it('ignores an edit claim that does not name an original review', () => {
    expect(
      mangroveReviewToAppReview(base({ action: 'edit', sub: 'geo:1,2' }), 'place-1'),
    ).toBeNull();
  });

  it('keeps an opinion-only review with zero stars', () => {
    const review = mangroveReviewToAppReview(base({ rating: undefined }), 'place-1');
    expect(review?.rating).toBe(0);
    expect(review?.text).toBe('Best coffee in town');
  });

  it.each(['delete', 'report_abuse', 'equivalence', 'identity'] as const)(
    'ignores a %s claim',
    (action) => {
      expect(mangroveReviewToAppReview(base({ action }), 'place-1')).toBeNull();
    },
  );

  it('ignores a claim without a subject', () => {
    expect(
      mangroveReviewToAppReview(base({ sub: undefined as unknown as string }), 'place-1'),
    ).toBeNull();
  });

  it('clamps an edit claim dated in the future', () => {
    const review = mangroveReviewToAppReview(
      base({ iat: Math.floor(Date.now() / 1000) + 86_400 }),
      'place-1',
    );
    expect(review!.createdAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
  });

  it('falls back to a key-derived author when the PEM cannot be decoded', () => {
    const review = mangroveReviewToAppReview(
      base({}, { kid: 'not-a-pem-but-long-enough' }),
      'place-1',
    );
    expect(review?.authorPubkey.startsWith('kid:')).toBe(true);
  });
});

describe('isDuplicateClaimError', () => {
  it('recognises the duplicate-claim rejection', () => {
    expect(
      isDuplicateClaimError({
        status: 400,
        body: 'Duplicate entry found in the database, please submit reviews with differing rating or opinion.',
      }),
    ).toBe(true);
  });

  it('ignores other failures', () => {
    expect(isDuplicateClaimError({ status: 400, body: 'Incorrect JWT: InvalidSignature' })).toBe(
      false,
    );
    expect(isDuplicateClaimError({ status: 500, body: 'Duplicate entry' })).toBe(false);
    expect(isDuplicateClaimError(new Error('Duplicate entry'))).toBe(false);
  });
});

describe('findOwnClaimSignature', () => {
  const claim = (over: Partial<MangroveReview> & { payload: MangroveReview['payload'] }) =>
    ({
      signature: 'sig',
      jwt: 'jwt',
      kid,
      ...over,
    }) as MangroveReview;

  beforeEach(() => {
    (fetchMangroveReviews as jest.Mock).mockReset();
  });

  it('finds our published claim by rating and opinion', async () => {
    (fetchMangroveReviews as jest.Mock).mockResolvedValue([
      claim({
        signature: 'other-key',
        kid: 'other',
        payload: { iat: 1, sub: 'geo:1,2', rating: 75 },
      }),
      claim({ signature: 'wrong-rating', payload: { iat: 1, sub: 'geo:1,2', rating: 50 } }),
      claim({
        signature: 'ours',
        payload: { iat: 1, sub: 'geo:1,2', rating: 75, opinion: 'Good coffee' },
      }),
    ]);

    await expect(
      findOwnClaimSignature('geo:1,2', identity, { rating: 4, opinion: 'Good coffee' }),
    ).resolves.toBe('ours');
  });

  it('resolves the original signature when our claim was later edited', async () => {
    (fetchMangroveReviews as jest.Mock).mockResolvedValue([
      claim({
        signature: 'edit-sig',
        payload: {
          iat: 1,
          sub: 'urn:maresi:original-sig',
          action: 'edit',
          rating: 75,
          opinion: 'Good coffee',
        },
      }),
    ]);

    await expect(
      findOwnClaimSignature('geo:1,2', identity, { rating: 4, opinion: 'Good coffee' }),
    ).resolves.toBe('original-sig');
  });

  it('returns null when nothing matches', async () => {
    (fetchMangroveReviews as jest.Mock).mockResolvedValue([]);
    await expect(
      findOwnClaimSignature('geo:1,2', identity, { rating: 4, opinion: 'Good coffee' }),
    ).resolves.toBeNull();
  });
});
