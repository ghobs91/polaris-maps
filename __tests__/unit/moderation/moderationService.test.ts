/**
 * Unit tests for report/block/filter actions (App Store Guideline 1.2).
 */

jest.mock('../../../src/services/storage/mmkv', () => {
  const store = new Map<string, string>();
  return {
    storage: {
      getString: (key: string) => store.get(key),
      set: (key: string, value: string) => store.set(key, value),
      delete: (key: string) => store.delete(key),
    },
    _testClear: () => store.clear(),
  };
});

const mockReportMangroveReview = jest.fn();
jest.mock('../../../src/services/mangrove/mangroveReviewService', () => ({
  reportMangroveReview: (...args: unknown[]) => mockReportMangroveReview(...args),
}));

const mockGetMangroveIdentity = jest.fn();
jest.mock('../../../src/services/mangrove/mangroveIdentity', () => ({
  getMangroveIdentity: () => mockGetMangroveIdentity(),
}));

import {
  BLOCKED_TEXT_ERROR,
  REPORT_REASONS,
  blockReviewAuthor,
  getBlockedAuthors,
  isReviewAuthorBlocked,
  isReviewTextMasked,
  reportReview,
  unblockReviewAuthor,
  visibleReviews,
} from '../../../src/services/moderation/moderationService';
import { useModerationStore } from '../../../src/stores/moderationStore';

const identity = { reviewerId: 'did:key:zTest' };

describe('moderationService', () => {
  beforeEach(() => {
    mockReportMangroveReview.mockReset().mockResolvedValue('report-signature');
    mockGetMangroveIdentity.mockReset().mockResolvedValue(identity);
    useModerationStore.setState({ blockedAuthors: [], reportedSignatures: {} });
  });

  it('offers the guideline reasons, including "something else"', () => {
    expect(REPORT_REASONS.map((reason) => reason.id)).toEqual([
      'spam',
      'harassment',
      'hate',
      'sexual',
      'violence',
      'false_information',
      'other',
    ]);
  });

  describe('reportReview', () => {
    it('publishes an abuse report signed with this device identity', async () => {
      const outcome = await reportReview(
        { signature: 'sig-1', authorPubkey: 'did:key:zOther', text: 'meh' },
        'hate',
        'slur in review',
      );

      expect(outcome).toBe('reported');
      expect(mockReportMangroveReview).toHaveBeenCalledWith(
        'sig-1',
        'hate',
        'slur in review',
        identity,
      );
      expect(useModerationStore.getState().isReported('sig-1')).toBe(true);
    });

    it('deduplicates a second report for the same review', async () => {
      await reportReview({ signature: 'sig-1', authorPubkey: 'did:key:zA' }, 'spam');
      const second = await reportReview({ signature: 'sig-1', authorPubkey: 'did:key:zA' }, 'spam');

      expect(second).toBe('already_reported');
      expect(mockReportMangroveReview).toHaveBeenCalledTimes(1);
    });

    it('refuses to report a review that was never published', async () => {
      await expect(
        reportReview({ signature: '', authorPubkey: 'did:key:zA' }, 'spam'),
      ).rejects.toThrow(/not been published/);
      expect(mockReportMangroveReview).not.toHaveBeenCalled();
    });

    it('does not record the report when publishing fails', async () => {
      mockReportMangroveReview.mockRejectedValueOnce(new Error('network down'));

      await expect(
        reportReview({ signature: 'sig-2', authorPubkey: 'did:key:zA' }, 'violence'),
      ).rejects.toThrow('network down');
      expect(useModerationStore.getState().isReported('sig-2')).toBe(false);
    });
  });

  describe('block', () => {
    const reviews = [
      { authorPubkey: 'did:key:zA', text: 'fine' },
      { authorPubkey: 'did:key:zB', text: 'rude' },
    ];

    it('hides every review by a blocked reviewer', () => {
      blockReviewAuthor('did:key:zB');

      expect(isReviewAuthorBlocked('did:key:zB')).toBe(true);
      expect(visibleReviews(reviews)).toEqual([{ authorPubkey: 'did:key:zA', text: 'fine' }]);
    });

    it('restores the reviews after unblocking', () => {
      blockReviewAuthor('did:key:zB');
      unblockReviewAuthor('did:key:zB');

      expect(getBlockedAuthors()).toEqual([]);
      expect(visibleReviews(reviews)).toHaveLength(2);
    });

    it('ignores blank and duplicate blocks', () => {
      blockReviewAuthor('   ');
      blockReviewAuthor('did:key:zB');
      blockReviewAuthor('did:key:zB');

      expect(getBlockedAuthors()).toEqual(['did:key:zB']);
    });
  });

  describe('text filter', () => {
    it('masks reviews that trip the filter', () => {
      expect(isReviewTextMasked({ text: 'what a sh1t place' })).toBe(true);
      expect(isReviewTextMasked({ text: 'Lovely park' })).toBe(false);
      expect(isReviewTextMasked({ text: null })).toBe(false);
    });

    it('explains a blocked submission', () => {
      expect(BLOCKED_TEXT_ERROR).toMatch(/community content filter/);
    });
  });
});
