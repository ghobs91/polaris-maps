/**
 * Session cache for place attributes.
 *
 * The map bottom sheet holds a full OSM tag map, but the place detail screen
 * loads its `Place` row from SQLite, which has no cuisine/price/amenity
 * columns — and the sheet clears the selected POI before navigating. Caching
 * the derived attributes at navigation time is what lets the detail screen show
 * the same score the sheet showed. Nothing here is persisted: tags are
 * re-derived on the next map open, so a stale entry can never outlive the
 * session.
 */

import type { PlaceMatchAttributes } from './placeMatchAttributes';

interface CacheEntry {
  attributes: PlaceMatchAttributes;
  observedAt: number;
}

/** Ten minutes is longer than any navigation loop, shorter than a stale map. */
export const PLACE_MATCH_CACHE_TTL_MS = 10 * 60 * 1000;

const MAX_ENTRIES = 200;

const cache = new Map<string, CacheEntry>();

export function cachePlaceMatchAttributes(placeId: string, attributes: PlaceMatchAttributes): void {
  if (!placeId) return;
  if (cache.has(placeId)) cache.delete(placeId);
  cache.set(placeId, { attributes, observedAt: Date.now() });
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

export function getCachedPlaceMatchAttributes(
  placeId: string,
  now: number = Date.now(),
): PlaceMatchAttributes | null {
  const entry = cache.get(placeId);
  if (!entry) return null;
  if (now - entry.observedAt > PLACE_MATCH_CACHE_TTL_MS) {
    cache.delete(placeId);
    return null;
  }
  return entry.attributes;
}

export function clearPlaceMatchAttributeCache(): void {
  cache.clear();
}
