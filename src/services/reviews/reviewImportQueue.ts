import { createOrUpdateReview } from '../poi/reviewService';
import type { ParsedGoogleReview } from './googleReviewsImport';
import { resolvePlaceForReview } from './reviewPlaceResolver';

/**
 * Background Google-reviews importer.
 *
 * Processes reviews strictly one at a time with a pause between Mangrove
 * publishes, so a bulk import does not hammer a community-run service. The loop
 * is a plain sequential async task — no native background module — so it
 * keeps working while the app is foregrounded and resumes trivially: every
 * write is an idempotent per-author upsert, so re-running after the app was
 * killed simply continues where it left off (already-imported places are
 * overwritten with identical content).
 */

export const REVIEW_IMPORT_PACING_MS = 500;

export interface ReviewImportProgress {
  total: number;
  completed: number;
  imported: number;
  unmatched: string[];
  failed: string[];
}

export type ReviewImportStatus = 'idle' | 'running' | 'done' | 'cancelled';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let runToken = 0;
let status: ReviewImportStatus = 'idle';
let progress: ReviewImportProgress = emptyProgress(0);
const listeners = new Set<
  (snapshot: { status: ReviewImportStatus; progress: ReviewImportProgress }) => void
>();

function emptyProgress(total: number): ReviewImportProgress {
  return { total, completed: 0, imported: 0, unmatched: [], failed: [] };
}

function emit(): void {
  const snapshot = {
    status,
    progress: { ...progress, unmatched: [...progress.unmatched], failed: [...progress.failed] },
  };
  for (const listener of listeners) listener(snapshot);
}

export function subscribeReviewImport(
  listener: (snapshot: { status: ReviewImportStatus; progress: ReviewImportProgress }) => void,
): () => void {
  listeners.add(listener);
  listener({ status, progress });
  return () => {
    listeners.delete(listener);
  };
}

export function getReviewImportSnapshot(): {
  status: ReviewImportStatus;
  progress: ReviewImportProgress;
} {
  return { status, progress };
}

/** Cancel the in-flight run after the current review finishes. */
export function cancelReviewImport(): void {
  runToken++;
  if (status === 'running') {
    status = 'cancelled';
    emit();
  }
}

/**
 * Import parsed Google reviews in the background, one by one.
 *
 * Reviews are published to Mangrove Reviews, which needs no account: the
 * device key signs them. Reviews whose place cannot be matched locally are
 * skipped and reported as unmatched — never fabricated. Individual failures
 * never abort the run; they are collected into `progress.failed`.
 *
 * A Takeout file can list the same review twice (edited or cross-listed
 * places). Those are collapsed by `google_maps_url` before publishing, so one
 * run never posts the same claim twice.
 */
export async function startReviewImport(
  reviews: ParsedGoogleReview[],
  options?: { pacingMs?: number },
): Promise<ReviewImportProgress> {
  const token = ++runToken;
  status = 'running';
  progress = emptyProgress(reviews.length);
  emit();

  const seenUrls = new Set<string>();

  for (const review of reviews) {
    if (token !== runToken) break;

    if (review.googleMapsUrl) {
      if (seenUrls.has(review.googleMapsUrl)) {
        progress.completed++;
        emit();
        continue;
      }
      seenUrls.add(review.googleMapsUrl);
    }

    try {
      const resolved = await resolvePlaceForReview(review.lat, review.lng, review.name);
      if (token !== runToken) break;
      if (!resolved) {
        progress.unmatched.push(review.name);
      } else {
        const importOptions = {
          ...(review.createdAt ? { createdAt: review.createdAt } : {}),
          // Mangrove records the source URL so imported content stays
          // attributable and recognisable as an import.
          ...(review.googleMapsUrl ? { originalUrl: review.googleMapsUrl } : {}),
        };
        await createOrUpdateReview(
          resolved.place.uuid,
          review.rating,
          review.text,
          resolved.context,
          undefined,
          Object.keys(importOptions).length > 0 ? importOptions : undefined,
        );
        progress.imported++;
      }
    } catch (err) {
      console.warn('[review-import] failed for', review.name, err);
      progress.failed.push(review.name);
    }

    progress.completed++;
    emit();

    // Pace publishes: fixed delay plus small jitter so retries across
    // users don't thunder back in lockstep. Skipped between items only —
    // never before the first, never after the last.
    if (progress.completed < progress.total && token === runToken) {
      const pacing = options?.pacingMs ?? REVIEW_IMPORT_PACING_MS;
      await sleep(pacing + Math.floor(Math.random() * 1000));
    }
  }

  if (token === runToken) {
    status = 'done';
    emit();
  }
  return progress;
}
