import {
  fetchMangrovePlaceRating,
  mangroveScoreToDisplayRating,
  mangroveSubjectUrl,
} from '../../../src/services/mangrove/mangroveRatings';

jest.mock('../../../src/services/mangrove/mangroveClient', () => ({
  fetchMangroveSubject: jest.fn(),
  fetchMangroveReviews: jest.fn(),
}));

const { fetchMangroveSubject, fetchMangroveReviews } = jest.requireMock(
  '../../../src/services/mangrove/mangroveClient',
) as { fetchMangroveSubject: jest.Mock; fetchMangroveReviews: jest.Mock };

const PLACE = { name: 'Café Central', lat: 48.2106, lng: 16.3659 };

describe('mangroveScoreToDisplayRating', () => {
  it.each([
    [0, 1],
    [25, 2],
    [75, 4],
    [100, 5],
  ])('maps score %s to %s stars', (score, stars) => {
    expect(mangroveScoreToDisplayRating(score)).toBe(stars);
  });

  it('keeps the fractional mean instead of rounding to whole stars', () => {
    expect(mangroveScoreToDisplayRating(37.5)).toBeCloseTo(2.5, 5);
  });

  it('clamps out-of-range scores', () => {
    expect(mangroveScoreToDisplayRating(-40)).toBe(1);
    expect(mangroveScoreToDisplayRating(240)).toBe(5);
  });

  it('returns null when the score is missing', () => {
    expect(mangroveScoreToDisplayRating(null)).toBeNull();
    expect(mangroveScoreToDisplayRating(undefined)).toBeNull();
    expect(mangroveScoreToDisplayRating(Number.NaN)).toBeNull();
  });
});

describe('mangroveSubjectUrl', () => {
  it('encodes the subject as a single path segment', () => {
    expect(mangroveSubjectUrl('geo:48.2,16.3?q=Café&u=100')).toBe(
      'https://api.mangrove.reviews/subject/geo%3A48.2%2C16.3%3Fq%3DCaf%C3%A9%26u%3D100',
    );
  });
});

describe('fetchMangrovePlaceRating', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('reports the aggregate as a rating source', async () => {
    fetchMangroveSubject.mockResolvedValue({
      sub: 'geo:48.210600,16.365900?q=Caf%C3%A9%20Central&u=100',
      rating: 75,
      count: 12,
      opinion_count: 3,
      positive_count: 10,
      confirmed_count: 11,
    });

    const result = await fetchMangrovePlaceRating(PLACE);

    expect(fetchMangroveSubject).toHaveBeenCalledWith(
      'geo:48.210600,16.365900?q=Caf%C3%A9%20Central&u=100',
    );
    expect(result.answered).toBe(true);
    expect(result.summary?.provider).toBe('mangrove');
    expect(result.summary?.rating).toBe(4);
    expect(result.summary?.reviewCount).toBe(12);
    expect(result.summary?.listingName).toBe('Café Central');
    expect(result.summary?.listingUrl).toContain('/subject/geo%3A48.210600');
  });

  it('contributes nothing for a place with no ratings yet', async () => {
    fetchMangroveSubject.mockResolvedValue({
      sub: 'geo:48.210600,16.365900?q=x&u=100',
      rating: null,
      count: 0,
      opinion_count: 0,
      positive_count: 0,
      confirmed_count: 0,
    });

    // "Nobody has reviewed this place" is an answer, not a failure: the row can
    // offer the write-a-review CTA instead of claiming the lookup broke.
    await expect(fetchMangrovePlaceRating(PLACE)).resolves.toEqual({
      summary: null,
      answered: true,
    });
  });

  it('contributes nothing for a place without coordinates', async () => {
    await expect(fetchMangrovePlaceRating({ name: 'Somewhere' })).resolves.toEqual({
      summary: null,
      answered: false,
    });
    expect(fetchMangroveSubject).not.toHaveBeenCalled();
  });

  it('derives the mean from the claims when the subject aggregate lags', async () => {
    fetchMangroveSubject.mockResolvedValue({
      sub: 'geo:48.210600,16.365900?q=Caf%C3%A9%20Central&u=100',
      rating: null,
      count: 2,
      opinion_count: 1,
      positive_count: 1,
      confirmed_count: 0,
    });
    fetchMangroveReviews.mockResolvedValue([
      { payload: { rating: 75 } },
      { payload: { rating: 25 } },
      { payload: { rating: null, opinion: 'no stars given' } },
    ]);

    const result = await fetchMangrovePlaceRating(PLACE);

    expect(fetchMangroveReviews).toHaveBeenCalledWith(
      expect.objectContaining({ sub: 'geo:48.210600,16.365900?q=Caf%C3%A9%20Central&u=100' }),
    );
    // Mean of 75 and 25 is 50 → 3.0 stars; the star-less opinion does not move it.
    expect(result.summary?.rating).toBe(3);
    expect(result.summary?.reviewCount).toBe(2);
  });

  it('treats an unreachable service as "no rating" rather than an error', async () => {
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMangroveSubject.mockRejectedValue(new Error('offline'));

    await expect(fetchMangrovePlaceRating(PLACE)).resolves.toEqual({
      summary: null,
      answered: false,
    });
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
