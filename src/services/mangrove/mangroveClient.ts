/**
 * HTTP client for the Mangrove Reviews service.
 *
 * Read and write both go through `https://api.mangrove.reviews` (overridable
 * with `EXPO_PUBLIC_MANGROVE_API_URL`, e.g. to point at a self-hosted
 * instance). No credentials are involved: a review is a self-contained ES256
 * JWT, and reads are anonymous.
 *
 * `client_id` identifies the originating app in the public dataset, so it is
 * the app host (the same host the AT Protocol OAuth client id is bound to —
 * universal links and the Mapillary callback hang off it too).
 */

import type { MangroveJwtPayload } from './p256Jwt';

export const MANGROVE_API_BASE_URL: string = (
  process.env.EXPO_PUBLIC_MANGROVE_API_URL ?? 'https://api.mangrove.reviews'
).replace(/\/+$/, '');

/** `metadata.client_id` sent with every review. */
export const MANGROVE_CLIENT_ID = 'https://app.polarismaps.app';

const REQUEST_TIMEOUT_MS = 12_000;
const RETRY_DELAY_MS = 400;

export interface MangroveReview {
  signature: string;
  jwt: string;
  /** Reviewer public key as a PEM string. */
  kid: string;
  payload: MangroveJwtPayload;
  /** DID bound to the key through an `identity` claim, when one exists. */
  did?: string;
  /** `urn:maresi:<signature>` of the review this record edits. */
  original_sub?: string;
}

export interface MangroveReviewQuery {
  sub: string;
  limit?: number;
  offset?: number;
  latestEditsOnly?: boolean;
  /** Include reviews written against the reserved test subjects. */
  examples?: boolean;
}

export class MangroveApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`Mangrove request failed with status ${status}${body ? `: ${body}` : ''}`);
    this.name = 'MangroveApiError';
  }
}

/**
 * Submit a signed review. The standard prefers `POST /submit` with the JWT as
 * a plain-text body; older deployments only expose `PUT /submit/<jwt>`, so a
 * 404/405 falls back to that form.
 */
export async function submitMangroveReview(jwt: string): Promise<void> {
  try {
    await requestJson(`${MANGROVE_API_BASE_URL}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Accept: 'text/plain' },
      body: jwt,
    });
  } catch (error) {
    if (!(error instanceof MangroveApiError) || ![404, 405].includes(error.status)) throw error;
    await requestJson(`${MANGROVE_API_BASE_URL}/submit/${encodeURIComponent(jwt)}`, {
      method: 'PUT',
      headers: { Accept: 'text/plain' },
    });
  }
}

export interface MangroveSubject {
  sub: string;
  /** Review-count-weighted mean on Mangrove's 0-100 scale; null when unrated. */
  rating: number | null;
  /** Number of ratings behind {@link rating}. */
  count: number;
  opinion_count: number;
  positive_count: number;
  confirmed_count: number;
}

/**
 * Aggregate rating + counts for one subject. A subject nobody has reviewed yet
 * answers 404, which is a factual "no ratings" rather than a failure.
 */
export async function fetchMangroveSubject(subject: string): Promise<MangroveSubject | null> {
  try {
    const body = await requestJson(
      `${MANGROVE_API_BASE_URL}/subject/${encodeURIComponent(subject)}`,
      { method: 'GET', headers: { Accept: 'application/json' } },
    );
    const record = body as Partial<MangroveSubject> | null;
    if (!record || typeof record.sub !== 'string') return null;
    return {
      sub: record.sub,
      rating: typeof record.rating === 'number' ? record.rating : null,
      count: Number.isFinite(record.count) ? Number(record.count) : 0,
      opinion_count: Number.isFinite(record.opinion_count) ? Number(record.opinion_count) : 0,
      positive_count: Number.isFinite(record.positive_count) ? Number(record.positive_count) : 0,
      confirmed_count: Number.isFinite(record.confirmed_count) ? Number(record.confirmed_count) : 0,
    };
  } catch (error) {
    if (error instanceof MangroveApiError && error.status === 404) return null;
    throw error;
  }
}

export async function fetchMangroveReviews(query: MangroveReviewQuery): Promise<MangroveReview[]> {
  const params = new URLSearchParams({ sub: query.sub });
  params.set('limit', String(query.limit ?? 50));
  if (query.offset !== undefined) params.set('offset', String(query.offset));
  params.set('latest_edits_only', String(query.latestEditsOnly ?? true));
  if (query.examples) params.set('examples', 'true');

  const body = await requestJson(`${MANGROVE_API_BASE_URL}/reviews?${params.toString()}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  const reviews = (body as { reviews?: unknown })?.reviews;
  return Array.isArray(reviews) ? (reviews as MangroveReview[]) : [];
}

async function requestJson(url: string, init: RequestInit): Promise<unknown> {
  let lastError: unknown;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await sleep(RETRY_DELAY_MS);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(url, { ...init, signal: controller.signal });
      const text = (await response.text()) ?? '';

      if (!response.ok) {
        const error = new MangroveApiError(response.status, text.trim());
        // Retry only transient failures; a 400 means the JWT itself is wrong.
        if (response.status === 429 || response.status >= 500) {
          lastError = error;
          continue;
        }
        throw error;
      }

      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    } catch (error) {
      if (error instanceof MangroveApiError && error.status < 500) throw error;
      lastError = error;
    } finally {
      clearTimeout(timeout);
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('Mangrove request failed after retrying');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
