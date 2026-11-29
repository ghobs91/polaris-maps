import { getGun } from '../gun/init';
import { getDatabase } from '../database/init';
import { getOrCreateKeypair } from '../identity/keypair';
import { assertPoiContributionEnabled } from './contributionGate';
import {
  publishReviewMedia as publishReviewMediaToPeers,
  removeReviewMediaFiles,
  tombstoneReviewMedia,
} from './reviewMediaService';
import { getMangroveIdentity } from '../mangrove/mangroveIdentity';
import {
  buildMangroveEditPayload,
  buildMangroveNewReviewPayload,
  deleteMangroveReview,
  fetchMangroveReviewsForPlace,
  findOwnClaimSignature,
  isDuplicateClaimError,
  maresiUri,
  publishMangroveReview,
  type MangroveReviewDraft,
} from '../mangrove/mangroveReviewService';
import {
  mangroveSubjectForContext,
  normalizeMangroveOsmId,
  placeOsmIdFromUuid,
} from '../mangrove/mangroveSubject';
import type { Review, ReviewMedia, PlaceReviewContext } from '../../models/review';

/**
 * Reviews are public Mangrove claims; the local table holds the reviews written
 * on this device (so they survive offline and can be edited or deleted) plus
 * legacy rows from the earlier anonymous/ATProto schemes. Reviews by other
 * people are read straight from the Mangrove network and merged in memory —
 * nothing else is cached, so there is no staleness to prune.
 */
export async function getReviewsForPlace(
  placeUuid: string,
  limit: number = 50,
  onUpdate?: (reviews: Review[]) => void,
  context?: PlaceReviewContext,
): Promise<Review[]> {
  const localReviews = await loadLocalReviews(placeUuid, limit);

  // Local reviews paint immediately; the network round-trip reports back
  // through `onUpdate`. A place without coordinates has no Mangrove subject,
  // so there is nothing to fetch.
  if (!onUpdate || !context) return localReviews;
  void syncWithMangrove(placeUuid, limit, context, onUpdate);
  return localReviews;
}

async function syncWithMangrove(
  placeUuid: string,
  limit: number,
  context: PlaceReviewContext,
  onUpdate: (reviews: Review[]) => void,
): Promise<void> {
  let localReviews = await loadLocalReviews(placeUuid, limit);
  try {
    // Retry anything that could not be published earlier (offline writes).
    const published = await publishPendingReviews(context);
    if (published > 0) localReviews = await loadLocalReviews(placeUuid, limit);

    const remoteReviews = await fetchMangroveReviewsForPlace(context, limit);
    onUpdate(mergeReviews(localReviews, remoteReviews, limit));
  } catch (err) {
    console.warn('Mangrove review sync failed:', err);
    onUpdate(localReviews);
  }
}

/**
 * Merge local and Mangrove reviews into one newest-first list, one entry per
 * reviewer and place. When both sides know a review, the newer claim wins but
 * the local copy keeps its photos.
 */
export function mergeReviews(
  localReviews: readonly Review[],
  remoteReviews: readonly Review[],
  limit: number,
): Review[] {
  const merged = new Map<string, Review>();
  for (const review of localReviews) merged.set(reviewKey(review), review);

  for (const review of remoteReviews) {
    const key = reviewKey(review);
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, review);
      continue;
    }
    const newer = review.updatedAt > existing.updatedAt ? review : existing;
    merged.set(key, {
      ...newer,
      media: existing.media ?? newer.media,
      text: newer.text ?? existing.text,
    });
  }

  return Array.from(merged.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, limit);
}

function reviewKey(review: Review): string {
  return `${review.poiUuid}:${review.authorPubkey}`;
}

async function loadLocalReviews(placeUuid: string, limit: number): Promise<Review[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<ReviewRow>(
    'SELECT * FROM reviews WHERE poi_uuid = ? ORDER BY created_at DESC LIMIT ?',
    [placeUuid, limit],
  );
  const reviews = rows.map(rowToReview);
  await attachMediaToReviews(reviews);
  return reviews;
}

export async function getReviewByAuthor(
  placeUuid: string,
  authorPubkey: string,
): Promise<Review | null> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<ReviewRow>(
    'SELECT * FROM reviews WHERE poi_uuid = ? AND author_pubkey = ?',
    [placeUuid, authorPubkey],
  );
  if (!row) return null;
  const review = rowToReview(row);
  await attachMediaToReviews([review]);
  return review;
}

export async function getReviewMedia(reviewId: string): Promise<ReviewMedia[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<ReviewMediaRow>(
    'SELECT * FROM review_media WHERE review_id = ? ORDER BY created_at ASC',
    [reviewId],
  );
  return rows.map(mediaRowToReviewMedia);
}

/** Replace the stored media for a review (delete-then-insert). */
export async function saveReviewMedia(
  reviewId: string,
  media: readonly ReviewMedia[],
): Promise<void> {
  const db = await getDatabase();
  await db.runAsync('DELETE FROM review_media WHERE review_id = ?', [reviewId]);
  for (const item of media) {
    await db.runAsync(
      `INSERT OR REPLACE INTO review_media (
        review_id, hash, width, height, mime, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [reviewId, item.hash, item.width, item.height, item.mime, item.status, item.createdAt],
    );
  }
}

async function setReviewMediaStatus(
  reviewId: string,
  hash: string,
  status: ReviewMedia['status'],
): Promise<void> {
  const db = await getDatabase();
  await db.runAsync('UPDATE review_media SET status = ? WHERE review_id = ? AND hash = ?', [
    status,
    reviewId,
    hash,
  ]);
}

async function findReviewMedia(reviewId: string, hash: string): Promise<ReviewMedia | null> {
  const media = await getReviewMedia(reviewId);
  return media.find((item) => item.hash === hash) ?? null;
}

/** Publish one local photo to peers (opt-in) and record the new status. */
export async function publishReviewMedia(reviewId: string, hash: string): Promise<void> {
  const media = await findReviewMedia(reviewId, hash);
  if (!media) throw new Error(`Review media ${hash} not found`);
  await publishReviewMediaToPeers(media);
  await setReviewMediaStatus(reviewId, hash, 'published');
}

/** Report a photo: hide it locally and tombstone the hash for peers. */
export async function reportReviewMedia(reviewId: string, hash: string): Promise<void> {
  await setReviewMediaStatus(reviewId, hash, 'reported');
  tombstoneReviewMedia(hash);
}

/** Hide a photo without reporting it. */
export async function hideReviewMedia(reviewId: string, hash: string): Promise<void> {
  await setReviewMediaStatus(reviewId, hash, 'hidden');
  tombstoneReviewMedia(hash);
}

/** Delete stored media rows and their local files for the given reviews. */
async function deleteReviewMediaRows(reviewIds: readonly string[]): Promise<void> {
  if (reviewIds.length === 0) return;
  const db = await getDatabase();
  const placeholders = reviewIds.map(() => '?').join(', ');
  const rows = await db.getAllAsync<{ hash: string }>(
    `SELECT hash FROM review_media WHERE review_id IN (${placeholders})`,
    [...reviewIds],
  );
  await db.runAsync(`DELETE FROM review_media WHERE review_id IN (${placeholders})`, [
    ...reviewIds,
  ]);
  await Promise.all(rows.map((row) => removeReviewMediaFiles(row.hash)));
}

async function attachMediaToReviews(reviews: Review[]): Promise<void> {
  if (reviews.length === 0) return;
  const db = await getDatabase();
  const placeholders = reviews.map(() => '?').join(', ');
  const rows = await db.getAllAsync<ReviewMediaRow>(
    `SELECT * FROM review_media WHERE review_id IN (${placeholders}) ORDER BY created_at ASC`,
    reviews.map((review) => review.id),
  );
  const byReview = new Map<string, ReviewMedia[]>();
  for (const row of rows) {
    const list = byReview.get(row.review_id) ?? [];
    list.push(mediaRowToReviewMedia(row));
    byReview.set(row.review_id, list);
  }
  for (const review of reviews) {
    const media = byReview.get(review.id);
    if (media && media.length > 0) review.media = media;
  }
}

/**
 * Create or replace this device's review for a place.
 *
 * A review is published as a Mangrove claim whenever the place can be
 * addressed (coordinates are required). If the network is unreachable the
 * review is kept locally with `pendingPublish` set, and the next read retries
 * it. Editing an existing review submits an `edit` claim against the original
 * signature, so the public record keeps one canonical identity per place.
 */
export async function createOrUpdateReview(
  placeUuid: string,
  rating: number,
  text?: string,
  placeContext?: PlaceReviewContext,
  media?: ReviewMedia[],
  options?: { createdAt?: number; originalUrl?: string },
): Promise<Review> {
  assertPoiContributionEnabled();
  if (rating < 1 || rating > 5 || !Number.isInteger(rating)) {
    throw new Error('Rating must be an integer between 1 and 5');
  }

  const identity = await getMangroveIdentity();
  const context: PlaceReviewContext = placeContext ?? { poiUuid: placeUuid, source: 'polaris' };
  const existing = await getReviewByAuthor(placeUuid, identity.reviewerId);
  // Imported (e.g. Google Takeout) reviews keep their original timestamp so
  // timelines stay honest; freshly written reviews use the current time.
  const now = options?.createdAt ?? Math.floor(Date.now() / 1000);
  const opinion = text?.trim() ? text.trim() : existing?.text;
  const osmId = normalizeMangroveOsmId(context.osmId) ?? placeOsmIdFromUuid(placeUuid);
  const resolvedMedia = media ?? existing?.media;

  const draft: MangroveReviewDraft = { rating, opinion, osmId, originalUrl: options?.originalUrl };
  const subject = mangroveSubjectForContext(context);
  const review: Review = {
    id: existing?.signature ? maresiUri(existing.signature) : `${placeUuid}:${identity.reviewerId}`,
    poiUuid: placeUuid,
    authorPubkey: identity.reviewerId,
    authorHandle: identity.reviewerId,
    rating,
    text: opinion,
    signature: existing?.signature ?? '',
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    source: 'mangrove',
    pendingPublish: true,
    media: resolvedMedia && resolvedMedia.length > 0 ? resolvedMedia : undefined,
  };

  const payload = existing?.signature
    ? buildMangroveEditPayload(existing.signature, draft)
    : subject
      ? buildMangroveNewReviewPayload(subject, { ...draft, createdAt: now })
      : null;

  if (payload) {
    try {
      const signature = await publishMangroveReview(payload, identity);
      review.pendingPublish = false;
      if (!existing?.signature) review.signature = signature;
      review.id = maresiUri(review.signature);
    } catch (err) {
      console.warn('Mangrove publish failed, keeping the review on this device:', err);
    }
  }

  await storeOwnReview(review, existing);
  if (media && media.length > 0) await saveReviewMedia(review.id, media);

  await recomputeAvgRating(placeUuid);
  return review;
}

/**
 * Retry every local review whose claim was never accepted by Mangrove.
 * Called from the background sync; returns how many made it through.
 */
export async function publishPendingReviews(context: PlaceReviewContext): Promise<number> {
  const db = await getDatabase();
  const identity = await getMangroveIdentity();
  const rows = await db.getAllAsync<ReviewRow>(
    'SELECT * FROM reviews WHERE poi_uuid = ? AND author_pubkey = ? AND publish_pending = 1',
    [context.poiUuid, identity.reviewerId],
  );
  if (rows.length === 0) return 0;

  const subject = mangroveSubjectForContext(context);
  const osmId = normalizeMangroveOsmId(context.osmId) ?? placeOsmIdFromUuid(context.poiUuid);
  let published = 0;

  for (const row of rows) {
    const review = rowToReview(row);
    const draft: MangroveReviewDraft = {
      // A 0-star row means "opinion only"; `starsToMangroveRating` clamps it to
      // a 0 rating, which is exactly how Mangrove stores an unrated opinion.
      rating: review.rating,
      opinion: review.text,
      osmId,
    };
    const payload = review.signature
      ? buildMangroveEditPayload(review.signature, draft)
      : subject
        ? buildMangroveNewReviewPayload(subject, { ...draft, createdAt: review.createdAt })
        : null;
    if (!payload) continue;

    try {
      const signature = await publishMangroveReview(payload, identity);
      const nextSignature = review.signature || signature;
      await storeOwnReview(
        {
          ...review,
          signature: nextSignature,
          id: maresiUri(nextSignature),
          pendingPublish: false,
        },
        review,
      );
      published++;
    } catch (err) {
      // The claim may already be stored even though the response was lost.
      // Recover its signature instead of retrying forever.
      if (isDuplicateClaimError(err) && subject) {
        const recovered = await findOwnClaimSignature(subject, identity, draft).catch(() => null);
        if (recovered) {
          await storeOwnReview(
            {
              ...review,
              signature: review.signature || recovered,
              id: maresiUri(review.signature || recovered),
              pendingPublish: false,
            },
            review,
          );
          published++;
          continue;
        }
      }
      console.warn('Mangrove retry failed, keeping the review on this device:', err);
    }
  }

  return published;
}

/**
 * Delete this device's review for a place, retracting it from Mangrove first.
 * If the retraction cannot be delivered the local row is kept, so what the user
 * sees always matches what is public.
 */
export async function deleteReview(placeUuid: string): Promise<void> {
  assertPoiContributionEnabled();
  const db = await getDatabase();
  const identity = await getMangroveIdentity();

  const own = await db.getFirstAsync<{ id: string; signature: string }>(
    'SELECT id, signature FROM reviews WHERE poi_uuid = ? AND author_pubkey = ?',
    [placeUuid, identity.reviewerId],
  );
  if (own) {
    if (own.signature) {
      try {
        await deleteMangroveReview(own.signature, identity);
      } catch (err) {
        console.warn('Mangrove delete failed:', err);
        throw new Error(
          'Could not remove the review from Mangrove. Check your connection and try again.',
        );
      }
    }
    await removeOwnReview(placeUuid, identity.reviewerId, own.id);
  }

  // Legacy rows signed with the old anonymous key.
  const keypair = await getOrCreateKeypair();
  const legacy = await db.getFirstAsync<{ id: string }>(
    'SELECT id FROM reviews WHERE poi_uuid = ? AND author_pubkey = ?',
    [placeUuid, keypair.publicKey],
  );
  if (legacy) await removeOwnReview(placeUuid, keypair.publicKey, legacy.id);

  // Legacy ATProto rows live in the reviewer's PDS; only the local mirror goes.
  const atprotoRows = await db.getAllAsync<{ id: string }>(
    "SELECT id FROM reviews WHERE poi_uuid = ? AND source = 'atproto'",
    [placeUuid],
  );
  for (const row of atprotoRows) {
    await db.runAsync('DELETE FROM reviews WHERE id = ?', [row.id]);
  }

  await recomputeAvgRating(placeUuid);
}

async function removeOwnReview(
  placeUuid: string,
  authorPubkey: string,
  reviewId: string,
): Promise<void> {
  const db = await getDatabase();
  await deleteReviewMediaRows([reviewId]);
  await db.runAsync('DELETE FROM review_helpful WHERE review_id = ?', [reviewId]);
  await db.runAsync('DELETE FROM reviews WHERE id = ?', [reviewId]);
  const gun = getGun();
  (gun as any).get('polaris').get('reviews').get(placeUuid).get(authorPubkey).put(null);
}

/**
 * Write the local row, re-keying its children when the id changes (a review
 * moves from a temporary id to `urn:maresi:<signature>` once Mangrove accepts
 * it). `review_media`/`review_helpful` reference the id, so the parent row is
 * replaced rather than updated in place.
 */
async function storeOwnReview(review: Review, previous: Review | null): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    `INSERT OR REPLACE INTO reviews (
      id, poi_uuid, author_pubkey, rating, text, signature, created_at, updated_at,
      source, atproto_uri, author_handle, publish_pending
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      review.id,
      review.poiUuid,
      review.authorPubkey,
      review.rating,
      review.text ?? null,
      review.signature,
      review.createdAt,
      review.updatedAt,
      review.source,
      null,
      review.authorHandle ?? null,
      review.pendingPublish ? 1 : 0,
    ],
  );

  if (previous && previous.id !== review.id) {
    await db.runAsync(
      `INSERT OR REPLACE INTO review_media (review_id, hash, width, height, mime, status, created_at)
       SELECT ?, hash, width, height, mime, status, created_at
       FROM review_media WHERE review_id = ?`,
      [review.id, previous.id],
    );
    await db.runAsync('DELETE FROM review_media WHERE review_id = ?', [previous.id]);
    await db.runAsync(
      `INSERT OR REPLACE INTO review_helpful (review_id, voter_id, created_at)
       SELECT ?, voter_id, created_at FROM review_helpful WHERE review_id = ?`,
      [review.id, previous.id],
    );
    await db.runAsync('DELETE FROM review_helpful WHERE review_id = ?', [previous.id]);
    await db.runAsync('DELETE FROM reviews WHERE id = ?', [previous.id]);
  }
}

async function recomputeAvgRating(placeUuid: string): Promise<void> {
  const db = await getDatabase();
  // Opinion-only reviews (rating 0) must not drag the average down.
  const result = await db.getFirstAsync<{ avg_r: number | null; cnt: number }>(
    'SELECT AVG(NULLIF(rating, 0)) as avg_r, COUNT(*) as cnt FROM reviews WHERE poi_uuid = ?',
    [placeUuid],
  );

  if (result) {
    await db.runAsync(
      'UPDATE places SET avg_rating = ?, review_count = ?, updated_at = ? WHERE uuid = ?',
      [result.avg_r, result.cnt, Math.floor(Date.now() / 1000), placeUuid],
    );

    const gun = getGun();
    (gun as any).get('polaris').get('poi_meta').get(placeUuid).put({
      avg_rating: result.avg_r,
      review_count: result.cnt,
    });
  }
}

interface ReviewRow {
  id: string;
  poi_uuid: string;
  author_pubkey: string;
  rating: number;
  text: string | null;
  signature: string;
  created_at: number;
  updated_at: number;
  source: string | null;
  atproto_uri: string | null;
  author_handle: string | null;
  publish_pending: number | null;
}

function rowToReview(row: ReviewRow): Review {
  return {
    id: row.id,
    poiUuid: row.poi_uuid,
    authorPubkey: row.author_pubkey,
    rating: row.rating,
    text: row.text ?? undefined,
    signature: row.signature,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    source: (row.source as Review['source']) ?? 'mangrove',
    pendingPublish: row.publish_pending === 1,
    atprotoUri: row.atproto_uri ?? undefined,
    authorHandle: row.author_handle ?? undefined,
  };
}

interface ReviewMediaRow {
  review_id: string;
  hash: string;
  width: number;
  height: number;
  mime: string;
  status: string;
  created_at: number;
}

function mediaRowToReviewMedia(row: ReviewMediaRow): ReviewMedia {
  return {
    hash: row.hash,
    width: row.width,
    height: row.height,
    mime: row.mime,
    status: (row.status as ReviewMedia['status']) ?? 'local',
    createdAt: row.created_at,
  };
}
