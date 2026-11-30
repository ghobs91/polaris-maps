/**
 * Mangrove Reviews as an aggregate rating source.
 *
 * Mangrove is a review network, not a listing site: there is no page to scrape
 * and no hidden browser to mount. Its `/subject/<uri>` endpoint answers with the
 * review-count-weighted mean (0-100) and the exact number of ratings for the
 * place's geo subject, which is exactly the shape the "Reviews" row already
 * shows for TripAdvisor and Yelp.
 *
 * The place subject is built from name + coordinates (see `mangroveSubject.ts`),
 * so a place without coordinates cannot contribute a rating.
 */

import { fetchMangroveReviews, fetchMangroveSubject } from './mangroveClient';
import { mangroveSubjectForContext } from './mangroveSubject';
import type { PlaceReviewContext } from '../../models/review';
import type { ExternalRatingSummary } from '../poi/externalRatings/types';

/**
 * Mangrove scores 1 star as 0 and 5 stars as 100, so a score maps back onto the
 * app's 0-5 display scale as `1 + rating / 25`.
 *
 * Unlike the per-review star conversion this keeps the fractional mean; the
 * aggregate row shows one decimal, and rounding a mean of 3.6 up to 4 would
 * overstate what the reviews say.
 */
export function mangroveScoreToDisplayRating(score: number | null | undefined): number | null {
  if (typeof score !== 'number' || !Number.isFinite(score)) return null;
  return Math.min(Math.max(1 + score / 25, 1), 5);
}

/** The listing URL a "Mangrove" pill opens: the subject's own JSON document. */
export function mangroveSubjectUrl(subject: string): string {
  return `https://api.mangrove.reviews/subject/${encodeURIComponent(subject)}`;
}

/**
 * Outcome of one aggregate lookup.
 *
 * `answered` separates "the network told us there are no ratings" from "we could
 * not ask". The row can then say "no ratings yet" for a place Mangrove really
 * knows about instead of a dead "couldn't load", while an offline service still
 * never invents a verdict.
 */
export interface MangrovePlaceRatingResult {
  summary: ExternalRatingSummary | null;
  answered: boolean;
}

/**
 * Mean of the per-review ratings, used when the service has reviews for the
 * subject but has not published a subject-level `rating` yet.
 *
 * `/subject` aggregates in a batch, so a place that was just reviewed reports
 * `count: 1, rating: null` until the next pass — measured against the live
 * service, with one rating-only and one two-issuer subject. Reading the claims
 * we already need keeps a brand-new review visible instead of showing "no
 * ratings yet" for a place that plainly has one.
 */
export function meanReviewRating(
  claims: Array<{ payload?: { rating?: number | null } }>,
): { score: number; count: number } | null {
  const scores: number[] = [];
  for (const claim of claims) {
    const score = claim.payload?.rating;
    if (typeof score === 'number' && Number.isFinite(score)) scores.push(score);
  }
  if (scores.length === 0) return null;
  const total = scores.reduce((sum, score) => sum + score, 0);
  return { score: total / scores.length, count: scores.length };
}

/**
 * Aggregate rating for a place.
 *
 * `summary` is null when the place has no coordinates, nobody has reviewed it
 * yet, or the service is unreachable — the same answer the other sources give a
 * place with no listing, so an unreachable Mangrove never turns the shared row
 * into an error state.
 */
export async function fetchMangrovePlaceRating(
  context: Pick<PlaceReviewContext, 'name' | 'lat' | 'lng'>,
): Promise<MangrovePlaceRatingResult> {
  const subject = mangroveSubjectForContext(context);
  if (!subject) return { summary: null, answered: false };

  let aggregate;
  try {
    aggregate = await fetchMangroveSubject(subject);
  } catch (error) {
    console.warn('Mangrove rating lookup failed:', error);
    return { summary: null, answered: false };
  }

  // A 404 for the subject (or a subject with no ratings) is an answer: nobody
  // has reviewed this place.
  if (!aggregate || aggregate.count === 0) return { summary: null, answered: true };

  let score = aggregate.rating;
  let reviewCount = aggregate.count;

  if (mangroveScoreToDisplayRating(score) === null) {
    // Reviews exist but the subject aggregate has not caught up; derive the mean
    // from the claims themselves.
    try {
      const computed = meanReviewRating(await fetchMangroveReviews({ sub: subject, limit: 100 }));
      if (!computed) return { summary: null, answered: true };
      score = computed.score;
      reviewCount = computed.count;
    } catch (error) {
      console.warn('Mangrove review mean fallback failed:', error);
      return { summary: null, answered: true };
    }
  }

  const rating = mangroveScoreToDisplayRating(score);
  if (rating === null) return { summary: null, answered: true };

  return {
    summary: {
      provider: 'mangrove',
      listingUrl: mangroveSubjectUrl(subject),
      listingName: context.name ?? subject,
      rating,
      reviewCount,
      observedAt: Date.now(),
    },
    answered: true,
  };
}
