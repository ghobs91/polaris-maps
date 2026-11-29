/**
 * Tests for reviewService.ts — Mangrove-backed reviews with merged reads,
 * an offline outbox, media persistence and moderation actions.
 */

jest.mock('../../src/services/gun/init', () => {
  const mockPut = jest.fn();
  const mockGet: jest.Mock = jest.fn(() => ({
    get: mockGet,
    put: mockPut,
  }));
  return {
    getGun: jest.fn(() => ({ get: mockGet })),
    __mockGunPut: mockPut,
    __mockGunGet: mockGet,
  };
});

jest.mock('../../src/services/database/init', () => {
  const db = {
    getAllAsync: jest.fn().mockResolvedValue([]),
    getFirstAsync: jest.fn().mockResolvedValue(null),
    runAsync: jest.fn().mockResolvedValue(undefined),
  };
  return { getDatabase: jest.fn().mockResolvedValue(db), __mockDb: db };
});

jest.mock('../../src/services/identity/keypair', () => ({
  getOrCreateKeypair: jest.fn().mockResolvedValue({
    publicKey: 'a'.repeat(64),
    privateKey: new Uint8Array(32),
  }),
}));

jest.mock('../../src/services/poi/contributionGate', () => ({
  assertPoiContributionEnabled: jest.fn(),
}));

// Mock the media transport so the native image/file modules stay out of this suite.
jest.mock('../../src/services/poi/reviewMediaService', () => ({
  publishReviewMedia: jest.fn(),
  removeReviewMediaFiles: jest.fn(),
  tombstoneReviewMedia: jest.fn(),
}));

jest.mock('../../src/services/mangrove/mangroveIdentity', () => ({
  getMangroveIdentity: jest.fn().mockResolvedValue({
    keypair: { privateKey: new Uint8Array(32), publicKey: new Uint8Array(65) },
    kid: '-----BEGIN PUBLIC KEY-----test-----END PUBLIC KEY-----',
    reviewerId: 'did:key:zReviewer',
  }),
  resetMangroveIdentityCache: jest.fn(),
}));

jest.mock('../../src/services/mangrove/mangroveReviewService', () => {
  const actual = jest.requireActual('../../src/services/mangrove/mangroveReviewService');
  return {
    ...actual,
    publishMangroveReview: jest.fn(),
    deleteMangroveReview: jest.fn(),
    fetchMangroveReviewsForPlace: jest.fn(),
    findOwnClaimSignature: jest.fn(),
  };
});

import {
  createOrUpdateReview,
  deleteReview,
  getReviewMedia,
  getReviewsForPlace,
  publishPendingReviews,
  publishReviewMedia,
  reportReviewMedia,
  hideReviewMedia,
} from '../../src/services/poi/reviewService';
import {
  publishMangroveReview,
  deleteMangroveReview,
  fetchMangroveReviewsForPlace,
  findOwnClaimSignature,
} from '../../src/services/mangrove/mangroveReviewService';
import {
  publishReviewMedia as publishReviewMediaToPeers,
  removeReviewMediaFiles,
  tombstoneReviewMedia,
} from '../../src/services/poi/reviewMediaService';
import type { PlaceReviewContext, Review, ReviewMedia } from '../../src/models/review';

const mockPublishMangroveReview = publishMangroveReview as jest.MockedFunction<
  typeof publishMangroveReview
>;
const mockDeleteMangroveReview = deleteMangroveReview as jest.MockedFunction<
  typeof deleteMangroveReview
>;
const mockFetchMangroveReviewsForPlace = fetchMangroveReviewsForPlace as jest.MockedFunction<
  typeof fetchMangroveReviewsForPlace
>;
const mockFindOwnClaimSignature = findOwnClaimSignature as jest.MockedFunction<
  typeof findOwnClaimSignature
>;
const mockPublishReviewMediaToPeers = publishReviewMediaToPeers as jest.MockedFunction<
  typeof publishReviewMediaToPeers
>;
const mockRemoveReviewMediaFiles = removeReviewMediaFiles as jest.MockedFunction<
  typeof removeReviewMediaFiles
>;
const mockTombstoneReviewMedia = tombstoneReviewMedia as jest.MockedFunction<
  typeof tombstoneReviewMedia
>;

const { __mockDb: mockDb } = jest.requireMock('../../src/services/database/init') as {
  __mockDb: { getAllAsync: jest.Mock; getFirstAsync: jest.Mock; runAsync: jest.Mock };
};
const { __mockGunPut: mockGunPut } = jest.requireMock('../../src/services/gun/init') as {
  __mockGunPut: jest.Mock;
};

const REVIEWER = 'did:key:zReviewer';
const LEGACY_PUBKEY = 'a'.repeat(64);
const CONTEXT: PlaceReviewContext = {
  poiUuid: 'place1',
  source: 'osm',
  osmId: 'node/42',
  name: 'Café Central',
  lat: 48.21,
  lng: 16.3659,
};
const NO_COORDS_CONTEXT: PlaceReviewContext = { poiUuid: 'place1', source: 'polaris' };

type Row = Record<string, unknown>;

let reviewRows: Row[] = [];
let mediaRows: Row[] = [];
let ownRow: Row | null = null;
let legacyRow: Row | null = null;
let pendingRows: Row[] = [];

function reviewRow(overrides: Row = {}): Row {
  return {
    id: `urn:maresi:sig1`,
    poi_uuid: 'place1',
    author_pubkey: REVIEWER,
    rating: 4,
    text: 'Nice!',
    signature: 'sig1',
    created_at: 1700000000,
    updated_at: 1700000000,
    source: 'mangrove',
    atproto_uri: null,
    author_handle: REVIEWER,
    publish_pending: 0,
    ...overrides,
  };
}

function mediaRow(reviewId: string, hash: string, status = 'local'): Row {
  return {
    review_id: reviewId,
    hash,
    width: 1600,
    height: 800,
    mime: 'image/jpeg',
    status,
    created_at: 1700000000,
  };
}

function remoteReview(overrides: Partial<Review> = {}): Review {
  return {
    id: 'place1:did:key:zOther',
    poiUuid: 'place1',
    authorPubkey: 'did:key:zOther',
    rating: 5,
    text: 'Remote review',
    signature: 'remote-sig',
    createdAt: 1700000200,
    updatedAt: 1700000200,
    source: 'mangrove',
    ...overrides,
  };
}

/** Wait for the un-awaited background sync to finish. */
const flushBackground = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  jest.clearAllMocks();
  reviewRows = [];
  mediaRows = [];
  ownRow = null;
  legacyRow = null;
  pendingRows = [];
  mockFetchMangroveReviewsForPlace.mockResolvedValue([]);
  mockPublishMangroveReview.mockResolvedValue('published-sig');
  mockDeleteMangroveReview.mockResolvedValue(undefined);

  mockDb.getAllAsync.mockImplementation(async (sql: string) => {
    if (sql.includes('publish_pending = 1')) return pendingRows;
    if (sql.includes('FROM review_media')) return mediaRows;
    if (sql.includes('FROM reviews')) return reviewRows;
    return [];
  });
  mockDb.getFirstAsync.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('AVG(NULLIF')) return { avg_r: 4, cnt: 1 };
    if (sql.includes('author_pubkey = ?')) {
      return params[1] === REVIEWER ? ownRow : legacyRow;
    }
    if (sql.includes('FROM reviews')) return reviewRows[0] ?? null;
    return null;
  });
  mockDb.runAsync.mockResolvedValue(undefined);
});

describe('getReviewsForPlace', () => {
  it('returns local reviews without touching the network when no context is given', async () => {
    reviewRows = [reviewRow()];

    const result = await getReviewsForPlace('place1', 50, jest.fn());

    expect(result).toHaveLength(1);
    expect(result[0].source).toBe('mangrove');
    expect(mockFetchMangroveReviewsForPlace).not.toHaveBeenCalled();
  });

  it('attaches media rows to the matching review', async () => {
    reviewRows = [reviewRow()];
    mediaRows = [mediaRow('urn:maresi:sig1', 'hash1'), mediaRow('urn:maresi:sig1', 'hash2')];

    const result = await getReviewsForPlace('place1');

    expect(result[0].media?.map((m) => m.hash)).toEqual(['hash1', 'hash2']);
  });

  it('reports the local review and flags an unpublished one', async () => {
    reviewRows = [reviewRow({ publish_pending: 1, signature: '' })];

    const result = await getReviewsForPlace('place1');

    expect(result[0].pendingPublish).toBe(true);
  });

  it('returns local reviews immediately and merges Mangrove reviews in the background', async () => {
    reviewRows = [reviewRow({ created_at: 1700000100, updated_at: 1700000100 })];
    mediaRows = [mediaRow('urn:maresi:sig1', 'hash1')];
    mockFetchMangroveReviewsForPlace.mockResolvedValue([remoteReview()]);

    const onUpdate = jest.fn();
    const immediate = await getReviewsForPlace('place1', 50, onUpdate, CONTEXT);

    expect(immediate).toHaveLength(1);

    await flushBackground();
    expect(mockFetchMangroveReviewsForPlace).toHaveBeenCalledWith(CONTEXT, 50);
    expect(onUpdate).toHaveBeenCalledTimes(1);
    const merged = onUpdate.mock.calls[0][0] as Review[];
    expect(merged.map((r) => r.authorPubkey)).toEqual(['did:key:zOther', REVIEWER]);
    expect(merged[1].media?.map((m) => m.hash)).toEqual(['hash1']);
  });

  it('keeps one entry per reviewer and prefers the newer claim', async () => {
    reviewRows = [reviewRow({ text: 'Local text', updated_at: 1700000100 })];
    mockFetchMangroveReviewsForPlace.mockResolvedValue([
      remoteReview({ authorPubkey: REVIEWER, text: 'Remote newer', updatedAt: 1700000300 }),
      remoteReview({ authorPubkey: REVIEWER, text: 'Remote older', updatedAt: 1600000000 }),
    ]);

    const onUpdate = jest.fn();
    await getReviewsForPlace('place1', 50, onUpdate, CONTEXT);
    await flushBackground();

    const merged = onUpdate.mock.calls[0][0] as Review[];
    expect(merged).toHaveLength(1);
    expect(merged[0].text).toBe('Remote newer');
  });

  it('falls back to the local list and warns when the network fails', async () => {
    reviewRows = [reviewRow()];
    mockFetchMangroveReviewsForPlace.mockRejectedValue(new Error('offline'));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const onUpdate = jest.fn();
    await getReviewsForPlace('place1', 50, onUpdate, CONTEXT);
    await flushBackground();

    expect(warnSpy).toHaveBeenCalledWith('Mangrove review sync failed:', expect.any(Error));
    expect(onUpdate).toHaveBeenCalledWith([expect.objectContaining({ signature: 'sig1' })]);
    warnSpy.mockRestore();
  });

  it('retries the outbox before fetching, and reloads local rows when it published', async () => {
    pendingRows = [reviewRow({ publish_pending: 1, signature: '', text: 'Queued' })];
    reviewRows = [reviewRow({ publish_pending: 1, signature: '', text: 'Queued' })];

    const onUpdate = jest.fn();
    await getReviewsForPlace('place1', 50, onUpdate, CONTEXT);
    await flushBackground();

    expect(mockPublishMangroveReview).toHaveBeenCalledTimes(1);
    expect(mockFetchMangroveReviewsForPlace).toHaveBeenCalled();
    // Local rows are re-read after a successful publish, so the merged list
    // carries the accepted signature rather than the queued one: the immediate
    // read, the sync's own read, and one reload after the outbox flush.
    const reviewReads = mockDb.getAllAsync.mock.calls.filter(([sql]) =>
      String(sql).includes('ORDER BY created_at DESC'),
    );
    expect(reviewReads).toHaveLength(3);
    expect(onUpdate).toHaveBeenCalled();
  });
});

describe('getReviewMedia', () => {
  it('maps media rows into ReviewMedia metadata', async () => {
    mediaRows = [mediaRow('r1', 'hash1', 'published')];

    await expect(getReviewMedia('r1')).resolves.toEqual<ReviewMedia[]>([
      {
        hash: 'hash1',
        width: 1600,
        height: 800,
        mime: 'image/jpeg',
        status: 'published',
        createdAt: 1700000000,
      },
    ]);
  });
});

describe('createOrUpdateReview', () => {
  it('publishes a new claim and keeps its signature', async () => {
    const review = await createOrUpdateReview('place1', 4, 'Good spot', CONTEXT);

    expect(review.source).toBe('mangrove');
    expect(review.authorPubkey).toBe(REVIEWER);
    expect(review.signature).toBe('published-sig');
    expect(review.pendingPublish).toBe(false);
    expect(review.id).toBe('urn:maresi:published-sig');

    const payload = mockPublishMangroveReview.mock.calls[0][0];
    expect(payload.action).toBeUndefined();
    expect(payload.sub).toContain('geo:48.210000,16.365900');
    expect(payload.rating).toBe(75);
    expect(payload.metadata).toMatchObject({ osm_id: 'node/42' });
  });

  it('stores the row with publish_pending cleared', async () => {
    await createOrUpdateReview('place1', 4, 'Good spot', CONTEXT);

    const [sql, params] = mockDb.runAsync.mock.calls.find(([statement]) =>
      String(statement).includes('INSERT OR REPLACE INTO reviews'),
    )!;
    expect(sql).toContain('publish_pending');
    expect(params[0]).toBe('urn:maresi:published-sig');
    expect(params[11]).toBe(0);
  });

  it('keeps the review on this device when publishing fails', async () => {
    mockPublishMangroveReview.mockRejectedValue(new Error('offline'));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const review = await createOrUpdateReview('place1', 5, 'Great', CONTEXT);

    expect(review.pendingPublish).toBe(true);
    expect(review.signature).toBe('');
    expect(review.id).toBe(`place1:${REVIEWER}`);
    expect(warnSpy).toHaveBeenCalledWith(
      'Mangrove publish failed, keeping the review on this device:',
      expect.any(Error),
    );

    const [, params] = mockDb.runAsync.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT OR REPLACE INTO reviews'),
    )!;
    expect(params[11]).toBe(1);
    warnSpy.mockRestore();
  });

  it('does not publish when the place has no coordinates', async () => {
    const review = await createOrUpdateReview('place1', 4, 'No subject', NO_COORDS_CONTEXT);

    expect(mockPublishMangroveReview).not.toHaveBeenCalled();
    expect(review.pendingPublish).toBe(true);
    expect(review.signature).toBe('');
  });

  it('adopts the published signature when Mangrove calls the retry a duplicate', async () => {
    // The claim reached the service but the response was lost, so the retry is
    // rejected as a duplicate. The review is public; only our row is stale.
    pendingRows = [reviewRow({ publish_pending: 1, signature: '', text: 'Good spot' })];
    mockPublishMangroveReview.mockRejectedValue({
      status: 400,
      body: 'Duplicate entry found in the database, please submit reviews with differing rating or opinion.',
    });
    mockFindOwnClaimSignature.mockResolvedValueOnce('recovered-sig');

    const published = await publishPendingReviews(CONTEXT);

    expect(published).toBe(1);
    expect(mockFindOwnClaimSignature).toHaveBeenCalledWith(
      expect.stringContaining('geo:'),
      expect.anything(),
      expect.objectContaining({ rating: 4, opinion: 'Good spot' }),
    );
    const [, params] = mockDb.runAsync.mock.calls
      .filter(([sql]) => String(sql).includes('INSERT OR REPLACE INTO reviews'))
      .at(-1)!;
    expect(params[0]).toBe('urn:maresi:recovered-sig');
    expect(params[11]).toBe(0);
  });

  it('keeps the row queued when the duplicate claim cannot be found', async () => {
    pendingRows = [reviewRow({ publish_pending: 1, signature: '' })];
    mockPublishMangroveReview.mockRejectedValue({ status: 400, body: 'Duplicate entry' });
    mockFindOwnClaimSignature.mockResolvedValueOnce(null);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(publishPendingReviews(CONTEXT)).resolves.toBe(0);
    expect(
      mockDb.runAsync.mock.calls.some(([sql]) =>
        String(sql).includes('INSERT OR REPLACE INTO reviews'),
      ),
    ).toBe(false);
    warnSpy.mockRestore();
  });

  it('edits the existing claim instead of creating a second review', async () => {
    ownRow = reviewRow({ signature: 'original-sig', id: 'urn:maresi:original-sig' });

    const review = await createOrUpdateReview('place1', 2, 'Changed my mind', CONTEXT);

    const payload = mockPublishMangroveReview.mock.calls[0][0];
    expect(payload.action).toBe('edit');
    expect(payload.sub).toBe('urn:maresi:original-sig');
    // An edit must not replace the original signature: the row stays keyed to it.
    expect(review.signature).toBe('original-sig');
    expect(review.id).toBe('urn:maresi:original-sig');
  });

  it('re-keys media and helpful votes when the row id changes', async () => {
    mediaRows = [mediaRow(`place1:${REVIEWER}`, 'hash1')];
    ownRow = reviewRow({
      id: `place1:${REVIEWER}`,
      signature: '',
      publish_pending: 1,
      media: undefined,
    } as Row);

    await createOrUpdateReview('place1', 4, 'Back online', CONTEXT);

    expect(mockDb.runAsync).toHaveBeenCalledWith(
      expect.stringContaining('INSERT OR REPLACE INTO review_media'),
      ['urn:maresi:published-sig', `place1:${REVIEWER}`],
    );
    expect(mockDb.runAsync).toHaveBeenCalledWith(
      expect.stringContaining('INSERT OR REPLACE INTO review_helpful'),
      ['urn:maresi:published-sig', `place1:${REVIEWER}`],
    );
    expect(mockDb.runAsync).toHaveBeenCalledWith('DELETE FROM reviews WHERE id = ?', [
      `place1:${REVIEWER}`,
    ]);
  });

  it('persists attached media', async () => {
    const media: ReviewMedia[] = [
      {
        hash: 'hash1',
        width: 1600,
        height: 800,
        mime: 'image/jpeg',
        status: 'local',
        createdAt: 1700000000,
      },
    ];

    const review = await createOrUpdateReview('place1', 4, 'Good spot', CONTEXT, media);

    expect(review.media).toEqual(media);
    expect(mockDb.runAsync).toHaveBeenCalledWith(
      expect.stringContaining('INSERT OR REPLACE INTO review_media'),
      ['urn:maresi:published-sig', 'hash1', 1600, 800, 'image/jpeg', 'local', 1700000000],
    );
  });

  it('recomputes the average without counting opinion-only reviews', async () => {
    await createOrUpdateReview('place1', 4, 'Good spot', CONTEXT);

    expect(mockDb.getFirstAsync).toHaveBeenCalledWith(
      'SELECT AVG(NULLIF(rating, 0)) as avg_r, COUNT(*) as cnt FROM reviews WHERE poi_uuid = ?',
      ['place1'],
    );
    expect(mockGunPut).toHaveBeenCalledWith(
      expect.objectContaining({ avg_rating: 4, review_count: 1 }),
    );
  });

  it('validates rating is integer 1-5', async () => {
    await expect(createOrUpdateReview('place1', 0)).rejects.toThrow(
      'Rating must be an integer between 1 and 5',
    );
    await expect(createOrUpdateReview('place1', 6)).rejects.toThrow(
      'Rating must be an integer between 1 and 5',
    );
    await expect(createOrUpdateReview('place1', 3.5)).rejects.toThrow(
      'Rating must be an integer between 1 and 5',
    );
  });
});

describe('publishPendingReviews', () => {
  it('does nothing when the outbox is empty', async () => {
    await expect(publishPendingReviews(CONTEXT)).resolves.toBe(0);
    expect(mockPublishMangroveReview).not.toHaveBeenCalled();
  });

  it('publishes a queued review and clears the flag', async () => {
    pendingRows = [
      reviewRow({ id: `place1:${REVIEWER}`, signature: '', publish_pending: 1, text: 'Queued' }),
    ];

    await expect(publishPendingReviews(CONTEXT)).resolves.toBe(1);

    expect(mockPublishMangroveReview).toHaveBeenCalledTimes(1);
    const [sql, params] = mockDb.runAsync.mock.calls.find(([statement]) =>
      String(statement).includes('INSERT OR REPLACE INTO reviews'),
    )!;
    expect(sql).toContain('publish_pending');
    expect(params[0]).toBe('urn:maresi:published-sig');
    expect(params[11]).toBe(0);
  });

  it('retries an edit for a review that already has a signature', async () => {
    pendingRows = [reviewRow({ signature: 'original-sig', publish_pending: 1 })];

    await publishPendingReviews(CONTEXT);

    expect(mockPublishMangroveReview.mock.calls[0][0]).toMatchObject({
      action: 'edit',
      sub: 'urn:maresi:original-sig',
    });
  });

  it('leaves the row queued when the retry fails', async () => {
    pendingRows = [reviewRow({ signature: '', publish_pending: 1 })];
    mockPublishMangroveReview.mockRejectedValue(new Error('still offline'));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(publishPendingReviews(CONTEXT)).resolves.toBe(0);
    expect(
      mockDb.runAsync.mock.calls.some(([sql]) =>
        String(sql).includes('INSERT OR REPLACE INTO reviews'),
      ),
    ).toBe(false);
    warnSpy.mockRestore();
  });
});

describe('review media moderation', () => {
  beforeEach(() => {
    mediaRows = [mediaRow(`place1:${LEGACY_PUBKEY}`, 'hash1')];
  });

  it('reports a photo and tombstones its hash', async () => {
    await reportReviewMedia(`place1:${LEGACY_PUBKEY}`, 'hash1');

    expect(mockDb.runAsync).toHaveBeenCalledWith(
      'UPDATE review_media SET status = ? WHERE review_id = ? AND hash = ?',
      ['reported', `place1:${LEGACY_PUBKEY}`, 'hash1'],
    );
    expect(mockTombstoneReviewMedia).toHaveBeenCalledWith('hash1');
  });

  it('hides a photo and tombstones its hash', async () => {
    await hideReviewMedia(`place1:${LEGACY_PUBKEY}`, 'hash1');

    expect(mockDb.runAsync).toHaveBeenCalledWith(
      'UPDATE review_media SET status = ? WHERE review_id = ? AND hash = ?',
      ['hidden', `place1:${LEGACY_PUBKEY}`, 'hash1'],
    );
    expect(mockTombstoneReviewMedia).toHaveBeenCalledWith('hash1');
  });

  it('publishes a local photo through the media transport', async () => {
    mockPublishReviewMediaToPeers.mockResolvedValue(undefined as never);

    await publishReviewMedia(`place1:${LEGACY_PUBKEY}`, 'hash1');

    expect(mockPublishReviewMediaToPeers).toHaveBeenCalledWith(
      expect.objectContaining({ hash: 'hash1', status: 'local' }),
    );
    expect(mockDb.runAsync).toHaveBeenCalledWith(
      'UPDATE review_media SET status = ? WHERE review_id = ? AND hash = ?',
      ['published', `place1:${LEGACY_PUBKEY}`, 'hash1'],
    );
  });
});

describe('deleteReview', () => {
  it('retracts the Mangrove claim before removing the local row', async () => {
    ownRow = reviewRow({ signature: 'sig1', id: 'urn:maresi:sig1' });
    mediaRows = [mediaRow('urn:maresi:sig1', 'hash1')];

    await deleteReview('place1');

    expect(mockDeleteMangroveReview).toHaveBeenCalledWith('sig1', expect.any(Object));
    expect(mockRemoveReviewMediaFiles).toHaveBeenCalledWith('hash1');
    expect(mockDb.runAsync).toHaveBeenCalledWith(
      'DELETE FROM review_media WHERE review_id IN (?)',
      ['urn:maresi:sig1'],
    );
    expect(mockDb.runAsync).toHaveBeenCalledWith('DELETE FROM review_helpful WHERE review_id = ?', [
      'urn:maresi:sig1',
    ]);
    expect(mockDb.runAsync).toHaveBeenCalledWith('DELETE FROM reviews WHERE id = ?', [
      'urn:maresi:sig1',
    ]);
  });

  it('throws and keeps the row when the retraction cannot be delivered', async () => {
    ownRow = reviewRow({ signature: 'sig1', id: 'urn:maresi:sig1' });
    mockDeleteMangroveReview.mockRejectedValue(new Error('offline'));
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});

    await expect(deleteReview('place1')).rejects.toThrow(
      'Could not remove the review from Mangrove.',
    );
    expect(
      mockDb.runAsync.mock.calls.some(([sql]) => String(sql).includes('DELETE FROM reviews')),
    ).toBe(false);
    warnSpy.mockRestore();
  });

  it('skips the network for a review that was never published', async () => {
    ownRow = reviewRow({ signature: '', id: `place1:${REVIEWER}`, publish_pending: 1 });

    await deleteReview('place1');

    expect(mockDeleteMangroveReview).not.toHaveBeenCalled();
    expect(mockDb.runAsync).toHaveBeenCalledWith('DELETE FROM reviews WHERE id = ?', [
      `place1:${REVIEWER}`,
    ]);
  });

  it('removes a legacy anonymous review signed with the old key', async () => {
    legacyRow = { id: `place1:${LEGACY_PUBKEY}` };

    await deleteReview('place1');

    expect(mockDb.runAsync).toHaveBeenCalledWith('DELETE FROM reviews WHERE id = ?', [
      `place1:${LEGACY_PUBKEY}`,
    ]);
  });

  it('drops legacy ATProto rows without calling the PDS', async () => {
    reviewRows = [
      {
        id: 'at://did:plc:user/io.polaris.place.review/rec1',
        source: 'atproto',
      },
    ];

    await deleteReview('place1');

    expect(mockDb.runAsync).toHaveBeenCalledWith('DELETE FROM reviews WHERE id = ?', [
      'at://did:plc:user/io.polaris.place.review/rec1',
    ]);
  });
});
