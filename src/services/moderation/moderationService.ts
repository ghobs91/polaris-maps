/**
 * Moderation actions for user-generated content (App Store Guideline 1.2).
 *
 * Three things are needed to satisfy the guideline, and each lives here:
 *  - **report** — publishes a `report_abuse` claim against a review, so the
 *    report reaches Mangrove's moderators instead of staying on the device;
 *  - **block** — hides every review by a reviewer the user never wants to see
 *    again (local-only, so nobody learns who blocked whom);
 *  - **filter** — masks text the on-device content filter classifies as
 *    objectionable, with an explicit reveal.
 *
 * Incidents and street-level imagery have no comment thread and no server-side
 * report channel; their "report" action opens the support page, where the
 * moderation contact is published.
 */

import type { Review } from '../../models/review';
import { useModerationStore } from '../../stores/moderationStore';
import { getMangroveIdentity } from '../mangrove/mangroveIdentity';
import { reportMangroveReview, type MangroveAbuseReason } from '../mangrove/mangroveReviewService';
import { containsObjectionableLanguage } from './contentFilter';

export interface ReportReasonOption {
  id: MangroveAbuseReason;
  label: string;
}

/** Order matters: the sheet lists these top to bottom. */
export const REPORT_REASONS: readonly ReportReasonOption[] = [
  { id: 'spam', label: 'Spam or advertising' },
  { id: 'harassment', label: 'Harassment or bullying' },
  { id: 'hate', label: 'Hate speech' },
  { id: 'sexual', label: 'Sexually explicit content' },
  { id: 'violence', label: 'Violence or dangerous content' },
  { id: 'false_information', label: 'False information' },
  { id: 'other', label: 'Something else' },
];

export type ReportOutcome = 'reported' | 'already_reported';

export interface ReportableReview {
  signature: string;
  authorPubkey: string;
  text?: string | null;
}

/**
 * Publish an abuse report for a review. Deduplicated per review on this
 * device; a second attempt short-circuits instead of publishing a second claim.
 */
export async function reportReview(
  review: ReportableReview,
  reason: MangroveAbuseReason,
  note?: string,
): Promise<ReportOutcome> {
  const signature = review.signature?.trim();
  if (!signature) {
    throw new Error('This review has not been published yet, so it cannot be reported.');
  }

  const moderation = useModerationStore.getState();
  if (moderation.isReported(signature)) return 'already_reported';

  const identity = await getMangroveIdentity();
  await reportMangroveReview(signature, reason, note, identity);
  moderation.markReported(signature);
  return 'reported';
}

/** Block a reviewer: their reviews disappear everywhere reviews are listed. */
export function blockReviewAuthor(authorId: string): void {
  useModerationStore.getState().blockAuthor(authorId);
}

export function unblockReviewAuthor(authorId: string): void {
  useModerationStore.getState().unblockAuthor(authorId);
}

export function isReviewAuthorBlocked(authorId: string): boolean {
  return useModerationStore.getState().isBlocked(authorId);
}

export function getBlockedAuthors(): string[] {
  return useModerationStore.getState().blockedAuthors;
}

/** Drops reviews written by blocked reviewers. */
export function visibleReviews<T extends { authorPubkey: string }>(reviews: readonly T[]): T[] {
  const blocked = new Set(useModerationStore.getState().blockedAuthors);
  if (blocked.size === 0) return reviews.slice();
  return reviews.filter((review) => !blocked.has(review.authorPubkey));
}

/** True when the review's own text trips the on-device content filter. */
export function isReviewTextMasked(review: Pick<Review, 'text'>): boolean {
  return containsObjectionableLanguage(review.text ?? '');
}

/**
 * Text used when someone tries to publish a review, list name or note that the
 * filter rejects. Returned instead of throwing so the caller can show it in the
 * form's error slot.
 */
export const BLOCKED_TEXT_ERROR =
  'That text was blocked by the community content filter. Please rephrase it.';
