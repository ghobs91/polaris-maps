/**
 * Mangrove aggregate rating for the place card's "Reviews" row.
 *
 * One lookup per place per session, cached in memory with a TTL: the row can be
 * re-rendered many times while the sheet animates and Mangrove is a shared
 * community service, so a re-open must not turn into a second request.
 *
 * The hook reports whether Mangrove *answered*, not just whether it had a rating.
 * That distinction is what lets the row say "no ratings yet" for a place the
 * network knows, instead of showing a dead error when only the scraped providers
 * failed. It never throws and never reports a failure state of its own: a place
 * without coordinates, with no reviews yet, or with the service offline simply
 * contributes nothing.
 */

import { useEffect, useRef, useState } from 'react';
import {
  fetchMangrovePlaceRating,
  type MangrovePlaceRatingResult,
} from '../services/mangrove/mangroveRatings';
import type { PlaceReviewContext } from '../models/review';
import type { ExternalRatingSummary } from '../services/poi/externalRatings/types';

/** Aggregates move slowly; five minutes keeps a multi-card session cheap. */
const CACHE_TTL_MS = 5 * 60 * 1000;

interface CacheEntry extends MangrovePlaceRatingResult {
  at: number;
}

const cache = new Map<string, CacheEntry>();

function cacheKey(context: { name?: string; lat?: number; lng?: number }): string | null {
  if (typeof context.lat !== 'number' || typeof context.lng !== 'number') return null;
  return `${(context.name ?? '').trim().toLowerCase()}|${context.lat.toFixed(4)},${context.lng.toFixed(4)}`;
}

/** Test seam: forget every cached lookup. */
export function clearMangroveRatingCache(): void {
  cache.clear();
}

export interface MangroveRatingState {
  /** The aggregate, when Mangrove reported at least one rating. */
  summary: ExternalRatingSummary | null;
  /** True once Mangrove answered for this place (including "no ratings"). */
  answered: boolean;
  /** True while the first lookup for this place is in flight. */
  loading: boolean;
}

const IDLE: MangroveRatingState = { summary: null, answered: false, loading: false };

export function useMangroveRating(
  context: Pick<PlaceReviewContext, 'name' | 'lat' | 'lng'> | null,
  enabled = true,
): MangroveRatingState {
  const key = context ? cacheKey(context) : null;
  const cached = key ? cache.get(key) : undefined;
  // Callers build `{name, lat, lng}` inline, so the object identity changes on
  // every render. The effect must depend on the place's primitives only —
  // otherwise each pass sets state and re-runs itself forever.
  const latest = useRef(context);
  latest.current = context;
  const [state, setState] = useState<MangroveRatingState>(() =>
    cached
      ? { summary: cached.summary, answered: cached.answered, loading: false }
      : { ...IDLE, loading: Boolean(key) && enabled },
  );

  useEffect(() => {
    const place = latest.current;
    if (!enabled || !place || !key) {
      setState((current) => (current === IDLE ? current : IDLE));
      return;
    }

    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
      setState({ summary: hit.summary, answered: hit.answered, loading: false });
      return;
    }

    let cancelled = false;
    setState({
      summary: hit?.summary ?? null,
      answered: hit?.answered ?? false,
      loading: !hit,
    });

    void fetchMangrovePlaceRating(place).then((result) => {
      cache.set(key, { ...result, at: Date.now() });
      if (!cancelled)
        setState({ summary: result.summary, answered: result.answered, loading: false });
    });

    return () => {
      cancelled = true;
    };
  }, [enabled, key]);

  return state;
}
