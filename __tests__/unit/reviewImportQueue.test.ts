/**
 * Tests for the background reviews import queue.
 * Resolver and review writer are mocked; pacing is set to ~0 so the sequential
 * loop runs fast while still exercising ordering. No account is involved, so
 * there is no sign-in gate to satisfy.
 */

jest.mock('../../src/services/poi/reviewService', () => ({
  createOrUpdateReview: jest.fn(),
}));

jest.mock('../../src/services/reviews/reviewPlaceResolver', () => ({
  resolvePlaceForReview: jest.fn(),
}));

import { createOrUpdateReview } from '../../src/services/poi/reviewService';
import { resolvePlaceForReview } from '../../src/services/reviews/reviewPlaceResolver';
import {
  cancelReviewImport,
  startReviewImport,
} from '../../src/services/reviews/reviewImportQueue';
import type { ParsedGoogleReview } from '../../src/services/reviews/googleReviewsImport';

const mockCreate = createOrUpdateReview as jest.Mock;
const mockResolve = resolvePlaceForReview as jest.Mock;

function review(name: string): ParsedGoogleReview {
  return { name, lat: 40.7, lng: -73.6, rating: 5, text: 'Great' };
}

function resolved(uuid: string) {
  return {
    place: { uuid, source: 'osm', name: uuid, lat: 40.7, lng: -73.6 },
    context: { poiUuid: uuid, source: 'osm' as const },
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  cancelReviewImport();
});

describe('startReviewImport', () => {
  it('imports without any account, since reviews are self-signed', async () => {
    mockResolve.mockResolvedValueOnce(resolved('uuid-a'));
    mockCreate.mockResolvedValue({});

    const progress = await startReviewImport([review('A')], { pacingMs: 0 });

    expect(progress.imported).toBe(1);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('imports matched reviews one by one, preserving original timestamps', async () => {
    mockResolve.mockResolvedValueOnce(resolved('uuid-a')).mockResolvedValueOnce(resolved('uuid-b'));
    mockCreate.mockResolvedValue({});

    const progress = await startReviewImport(
      [{ ...review('A'), createdAt: 1700000000 }, review('B')],
      { pacingMs: 0 },
    );

    expect(progress.total).toBe(2);
    expect(progress.completed).toBe(2);
    expect(progress.imported).toBe(2);
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(mockCreate).toHaveBeenNthCalledWith(
      1,
      'uuid-a',
      5,
      'Great',
      expect.objectContaining({ poiUuid: 'uuid-a' }),
      undefined,
      { createdAt: 1700000000 },
    );
    expect(mockCreate).toHaveBeenNthCalledWith(
      2,
      'uuid-b',
      5,
      'Great',
      expect.objectContaining({ poiUuid: 'uuid-b' }),
      undefined,
      undefined,
    );
  });

  it('records the Google review URL so the import is attributable', async () => {
    mockResolve.mockResolvedValueOnce(resolved('uuid-a'));
    mockCreate.mockResolvedValue({});

    await startReviewImport(
      [{ ...review('A'), googleMapsUrl: 'https://www.google.com/maps/place//data=!4m2' }],
      { pacingMs: 0 },
    );

    expect(mockCreate).toHaveBeenCalledWith(
      'uuid-a',
      5,
      'Great',
      expect.objectContaining({ poiUuid: 'uuid-a' }),
      undefined,
      { originalUrl: 'https://www.google.com/maps/place//data=!4m2' },
    );
  });

  it('collapses duplicate reviews that share a Google review URL', async () => {
    mockResolve.mockResolvedValue(resolved('uuid-a'));
    mockCreate.mockResolvedValue({});
    const url = 'https://www.google.com/maps/place//data=!4m2';

    const progress = await startReviewImport(
      [
        { ...review('A'), googleMapsUrl: url },
        { ...review('A'), googleMapsUrl: url },
        { ...review('B'), googleMapsUrl: 'https://www.google.com/maps/place//data=!9z9' },
      ],
      { pacingMs: 0 },
    );

    expect(progress.total).toBe(3);
    expect(progress.completed).toBe(3);
    expect(progress.imported).toBe(2);
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it('skips unmatched places and keeps going after failures', async () => {
    mockResolve
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(resolved('uuid-b'))
      .mockResolvedValueOnce(resolved('uuid-c'));
    mockCreate.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('rate limited'));

    const progress = await startReviewImport([review('Missing'), review('Ok'), review('Boom')], {
      pacingMs: 0,
    });

    expect(progress.imported).toBe(1);
    expect(progress.unmatched).toEqual(['Missing']);
    expect(progress.failed).toEqual(['Boom']);
    expect(progress.completed).toBe(3);
  });
});
