/**
 * Translation between Polaris reviews and Mangrove review claims.
 *
 * A Mangrove review is a signed JWT whose payload carries the subject URI and
 * the opinion. Mangrove rates places 0-100 ("n stars out of 5 is 25 * (n - 1)");
 * Polaris rates them 1-5, so every boundary in this file converts explicitly.
 */

import type { PlaceReviewContext, Review } from '../../models/review';

import { signMangroveJwt, didKeyFromPem, type MangroveJwtPayload } from './p256Jwt';
import { MANGROVE_CLIENT_ID, fetchMangroveReviews, submitMangroveReview } from './mangroveClient';
import type { MangroveReview } from './mangroveClient';
import type { MangroveIdentity } from './mangroveIdentity';
import { mangroveSubjectForContext } from './mangroveSubject';

/** Mangrove's opinion length ceiling; longer text is rejected by the API. */
export const MANGROVE_OPINION_MAX_LENGTH = 1000;

export const MANGROVE_MAX_STARS = 5;

/** Prefix for claims that modify an existing review. */
const MARESI_PREFIX = 'urn:maresi:';

export interface MangroveReviewDraft {
  /** Polaris rating, 1-5 stars. */
  rating: number;
  opinion?: string;
  /** OSM ref such as `node/1234` or `way/1234/7`. */
  osmId?: string;
  /**
   * Where the review came from when it was not written here — the Google Maps
   * review URL for Takeout imports. Mangrove uses `original_url` to recognise
   * imported content and to attribute it to its source.
   */
  originalUrl?: string;
  /** Unix seconds; Mangrove rejects `iat` more than an hour in the future. */
  createdAt?: number;
}

export function starsToMangroveRating(stars: number): number {
  const clamped = Math.min(Math.max(Math.round(stars), 1), MANGROVE_MAX_STARS);
  return Math.round(25 * (clamped - 1));
}

/** Returns null when a Mangrove rating cannot be expressed in whole stars. */
export function mangroveRatingToStars(rating: number | null | undefined): number | null {
  if (typeof rating !== 'number' || !Number.isFinite(rating)) return null;
  return Math.min(Math.max(Math.round(rating / 25 + 1), 1), MANGROVE_MAX_STARS);
}

export function buildMangroveNewReviewPayload(
  subject: string,
  draft: MangroveReviewDraft,
): MangroveJwtPayload {
  return {
    iat: draft.createdAt ?? nowSeconds(),
    sub: subject,
    rating: starsToMangroveRating(draft.rating),
    ...opinionField(draft.opinion),
    metadata: buildMetadata(draft.osmId, draft.originalUrl),
  };
}

export function buildMangroveEditPayload(
  originalSignature: string,
  draft: MangroveReviewDraft,
): MangroveJwtPayload {
  return {
    iat: nowSeconds(),
    sub: maresiUri(originalSignature),
    rating: starsToMangroveRating(draft.rating),
    ...opinionField(draft.opinion),
    action: 'edit',
    metadata: buildMetadata(draft.osmId, draft.originalUrl),
  };
}

/** An opinion that trims to nothing is omitted rather than sent empty. */
function opinionField(opinion: string | undefined): { opinion?: string } {
  const normalized = normalizeOpinion(opinion ?? '');
  return normalized ? { opinion: normalized } : {};
}

export function buildMangroveDeletePayload(originalSignature: string): MangroveJwtPayload {
  return {
    iat: nowSeconds(),
    sub: maresiUri(originalSignature),
    action: 'delete',
  };
}

/** The reasons the app offers in its report sheet (Guideline 1.2). */
export type MangroveAbuseReason =
  | 'spam'
  | 'harassment'
  | 'hate'
  | 'sexual'
  | 'violence'
  | 'false_information'
  | 'other';

const ABUSE_REASON_LABELS: Record<MangroveAbuseReason, string> = {
  spam: 'Spam or advertising',
  harassment: 'Harassment or bullying',
  hate: 'Hate speech',
  sexual: 'Sexually explicit content',
  violence: 'Violence or dangerous content',
  false_information: 'False information',
  other: 'Other',
};

/**
 * A `report_abuse` claim pointing at the offending review.
 *
 * Mangrove treats the reported claim's `sub` (`urn:maresi:<signature>`) as the
 * report's subject and keeps the claim in the public dataset, where the place
 * owner and Mangrove's moderators can see it. `opinion` carries the human
 * readable reason, `metadata.reason` the stable machine value, so the app does
 * not have to parse prose back out.
 */
export function buildMangroveAbuseReportPayload(
  reportedSignature: string,
  reason: MangroveAbuseReason,
  note?: string,
): MangroveJwtPayload {
  const trimmedNote = note?.trim();
  const opinion = trimmedNote
    ? `${ABUSE_REASON_LABELS[reason]}: ${trimmedNote}`
    : ABUSE_REASON_LABELS[reason];

  return {
    iat: nowSeconds(),
    sub: maresiUri(reportedSignature),
    action: 'report_abuse',
    opinion: normalizeOpinion(opinion),
    metadata: { client_id: MANGROVE_CLIENT_ID, reason },
  };
}

export async function publishMangroveReview(
  payload: MangroveJwtPayload,
  identity: MangroveIdentity,
): Promise<string> {
  const jwt = signMangroveJwt(payload, identity.keypair);
  await submitMangroveReview(jwt);
  return jwt.split('.')[2] ?? '';
}

export async function deleteMangroveReview(
  originalSignature: string,
  identity: MangroveIdentity,
): Promise<void> {
  await publishMangroveReview(buildMangroveDeletePayload(originalSignature), identity);
}

/**
 * Publish an abuse report for an existing review. Returns the report's own
 * signature (third JWT segment), which is what the local dedupe store keys on.
 */
export async function reportMangroveReview(
  reportedSignature: string,
  reason: MangroveAbuseReason,
  note: string | undefined,
  identity: MangroveIdentity,
): Promise<string> {
  return publishMangroveReview(
    buildMangroveAbuseReportPayload(reportedSignature, reason, note),
    identity,
  );
}

/**
 * Read the public reviews for a place. Returns an empty list when the place
 * has no coordinates — Mangrove subjects are geographic.
 */
export async function fetchMangroveReviewsForPlace(
  context: PlaceReviewContext,
  limit = 50,
): Promise<Review[]> {
  const subject = mangroveSubjectForContext(context);
  if (!subject) return [];

  const remote = await fetchMangroveReviews({ sub: subject, limit });
  return remote
    .map((review) => mangroveReviewToAppReview(review, context.poiUuid))
    .filter((review): review is Review => review !== null);
}

/**
 * Map one Mangrove claim onto a Polaris review, or null when the claim is not
 * a review of this place (edits are folded into their original, deletions and
 * moderation actions carry no opinion).
 */
/**
 * Mangrove rejects a claim whose content it already stores:
 * `400 Duplicate entry found in the database, please submit reviews with
 * differing rating or opinion.` That happens when our POST succeeded but the
 * response never arrived, so the claim is published and only our bookkeeping is
 * missing. Callers must treat it as "already published", not as a failure.
 */
export function isDuplicateClaimError(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  const body = (error as { body?: unknown } | null)?.body;
  return status === 400 && typeof body === 'string' && /duplicate entry/i.test(body);
}

/**
 * Recover the signature of a claim that is already published, by looking for
 * our own review on the subject with the same rating and opinion. Used when the
 * service says the claim is a duplicate.
 */
export async function findOwnClaimSignature(
  subject: string,
  identity: MangroveIdentity,
  draft: MangroveReviewDraft,
): Promise<string | null> {
  const rating = starsToMangroveRating(draft.rating);
  const opinion = normalizeOpinion(draft.opinion ?? '');
  const claims = await fetchMangroveReviews({ sub: subject, limit: 100 });
  for (const claim of claims) {
    if (claim.kid !== identity.kid) continue;
    if (claim.payload?.rating !== rating) continue;
    if ((claim.payload?.opinion ?? '') !== opinion) continue;
    return canonicalSignature(claim);
  }
  return null;
}

export function mangroveReviewToAppReview(review: MangroveReview, poiUuid: string): Review | null {
  const payload = review.payload;
  if (!payload || typeof payload.sub !== 'string') return null;

  const action = payload.action;
  if (action && action !== 'edit') return null;
  // An `edit` claim has no subject of its own; `sub` names the original review
  // (`urn:maresi:<signature>`) and `original_sub` on the record is the subject
  // that was edited (the geo URI), not a signature.
  if (action === 'edit' && !payload.sub.startsWith(MARESI_PREFIX)) return null;

  const signature = canonicalSignature(review);
  const authorPubkey = reviewerIdFor(review.kid);
  const createdAt = toUnixSeconds(payload.iat);
  const rating = mangroveRatingToStars(payload.rating) ?? 0;

  return {
    id: `${poiUuid}:${authorPubkey}`,
    poiUuid,
    authorPubkey,
    rating,
    text: payload.opinion || undefined,
    signature,
    createdAt,
    updatedAt: createdAt,
    source: 'mangrove',
    authorHandle: review.did ?? authorPubkey,
  };
}

/** `urn:maresi:<signature>` for the review a claim modifies. */
export function maresiUri(signature: string): string {
  return signature.startsWith(MARESI_PREFIX) ? signature : `${MARESI_PREFIX}${signature}`;
}

export function stripMaresiPrefix(signature: string): string {
  return signature.startsWith(MARESI_PREFIX) ? signature.slice(MARESI_PREFIX.length) : signature;
}

/** The signature that identifies a review in Mangrove, without the URN prefix. */
function canonicalSignature(review: MangroveReview): string {
  const { sub, action } = review.payload ?? {};
  if (action === 'edit' && typeof sub === 'string' && sub.startsWith(MARESI_PREFIX)) {
    return stripMaresiPrefix(sub);
  }
  return review.signature;
}

function reviewerIdFor(kid: string): string {
  try {
    const didKey = didKeyFromPem(kid);
    if (didKey) return didKey;
  } catch {
    // Fall through to a kid-derived id for keys we cannot re-encode.
  }
  return `kid:${kid.replace(/\s+/g, '').slice(-32)}`;
}

function buildMetadata(osmId?: string, originalUrl?: string): MangroveJwtPayload['metadata'] {
  return {
    client_id: MANGROVE_CLIENT_ID,
    ...(osmId ? { osm_id: osmId } : {}),
    ...(originalUrl ? { original_url: originalUrl } : {}),
  };
}

function normalizeOpinion(opinion: string): string {
  const trimmed = opinion.trim();
  return trimmed.length > MANGROVE_OPINION_MAX_LENGTH
    ? `${trimmed.slice(0, MANGROVE_OPINION_MAX_LENGTH - 1)}…`
    : trimmed;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function toUnixSeconds(iat: number | undefined): number {
  const now = nowSeconds();
  if (typeof iat !== 'number' || !Number.isFinite(iat) || iat <= 0) return now;
  return Math.min(Math.floor(iat), now);
}
