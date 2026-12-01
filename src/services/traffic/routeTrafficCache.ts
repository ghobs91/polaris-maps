import type { NormalizedTrafficSegment } from '../../models/traffic';
import { decodePolyline } from '../../utils/polyline';
import {
  averageRouteTrafficColor,
  buildRouteTrafficGeoJSON,
  type TrafficFeatureCollection,
} from './routeTrafficService';

/**
 * One shared, memoised traffic computation for a route geometry.
 *
 * Matching traffic segments against a route is O(route points × traffic
 * segments) — tens to hundreds of milliseconds on a long route — and three
 * different surfaces need the same answer: the map layer wants the coloured
 * GeoJSON, the CarPlay bridge wants index ranges derived from it, and the ETA
 * readout wants the distance-weighted average colour. Each used to decode the
 * polyline and rescan the feed on its own.
 *
 * Everything here is keyed on `(geometry string, segments array identity)`:
 * the traffic store replaces `normalizedSegments` on every refresh, so identity
 * is a correct freshness test, and the decoded polyline is cached on the
 * geometry string alone because two refreshes share the same route geometry.
 *
 * The LRU is deliberately tiny — four routes (active + alternates) of GeoJSON,
 * which keeps the retained coordinate arrays bounded — and colour entries cost
 * nothing beyond the shared string.
 */

const MAX_COMPUTED_ENTRIES = 4;
const MAX_DECODED_ENTRIES = 8;

interface ComputedEntry {
  geometry: string;
  /** Identity key: the traffic store's current array. */
  segments: readonly NormalizedTrafficSegment[];
  coordinates: [number, number][];
  collection: TrafficFeatureCollection | null;
  color: string | null;
}

const computed: ComputedEntry[] = [];

interface DecodedEntry {
  geometry: string;
  coordinates: [number, number][];
}

const decoded: DecodedEntry[] = [];

/**
 * Decoded route polyline for `geometry`, memoised on the string itself so a
 * traffic refresh does not re-decode an unchanged route.
 */
export function getRouteCoordinates(geometry: string): [number, number][] {
  for (let i = 0; i < decoded.length; i++) {
    const entry = decoded[i];
    if (entry.geometry === geometry) {
      if (i > 0) {
        decoded.splice(i, 1);
        decoded.unshift(entry);
      }
      return entry.coordinates;
    }
  }
  const coordinates = decodePolyline(geometry);
  decoded.unshift({ geometry, coordinates });
  if (decoded.length > MAX_DECODED_ENTRIES) decoded.pop();
  return coordinates;
}

/** Drop the slot for a geometry string (used when the route is released). */
function dropCoordinates(geometry: string): void {
  for (let i = decoded.length - 1; i >= 0; i--) {
    if (decoded[i].geometry === geometry) decoded.splice(i, 1);
  }
}

function findEntry(
  geometry: string,
  segments: readonly NormalizedTrafficSegment[],
): { entry: ComputedEntry } {
  for (let i = 0; i < computed.length; i++) {
    const entry = computed[i];
    if (entry.geometry === geometry && entry.segments === segments) {
      if (i > 0) {
        computed.splice(i, 1);
        computed.unshift(entry);
      }
      return { entry };
    }
  }
  const entry: ComputedEntry = {
    geometry,
    segments,
    coordinates: getRouteCoordinates(geometry),
    collection: null,
    color: null,
  };
  computed.unshift(entry);
  if (computed.length > MAX_COMPUTED_ENTRIES) {
    const evicted = computed.pop();
    // Only drop the decoded route if no other retained entry still uses it.
    if (evicted && !computed.some((kept) => kept.geometry === evicted.geometry)) {
      dropCoordinates(evicted.geometry);
    }
  }
  return { entry };
}

export interface CachedRouteTrafficGeoJSON {
  collection: TrafficFeatureCollection;
  coordinates: [number, number][];
  /** True when this call reused an already-computed result. */
  cached: boolean;
}

/**
 * Coloured route GeoJSON plus the decoded coordinates it was built from.
 *
 * The caller gets `coordinates` for free so it does not need to decode the
 * polyline itself; the collection is shared, so treat it as read-only.
 */
export function getRouteTrafficGeoJSON(
  geometry: string,
  segments: readonly NormalizedTrafficSegment[],
): CachedRouteTrafficGeoJSON {
  const { entry } = findEntry(geometry, segments);
  // `cached` describes THIS result, not the entry: the slot may exist from the
  // colour-only path (or vice versa) and still need this computation.
  const cached = entry.collection !== null;
  if (entry.collection === null) {
    entry.collection = buildRouteTrafficGeoJSON(entry.coordinates, [...segments]);
  }
  return { collection: entry.collection, coordinates: entry.coordinates, cached };
}

export interface CachedRouteTrafficColor {
  color: string;
  /** True when this call reused an already-computed result. */
  cached: boolean;
}

/**
 * Distance-weighted average traffic colour for the route (the ETA readout
 * colour). Shares the geometry/segments key with the GeoJSON above, so a
 * screen that needs both only pays for one decode.
 */
export function getRouteTrafficColor(
  geometry: string,
  segments: readonly NormalizedTrafficSegment[],
): CachedRouteTrafficColor {
  const { entry } = findEntry(geometry, segments);
  // See `getRouteTrafficGeoJSON`: the entry may already exist for the GeoJSON
  // computation while its colour has never been asked for.
  const cached = entry.color !== null;
  if (entry.color === null) {
    entry.color = averageRouteTrafficColor(entry.coordinates, [...segments]);
  }
  return { color: entry.color, cached };
}

/** Drop every memoised route. Safe to call at any time. */
export function clearRouteTrafficCache(): void {
  computed.length = 0;
  decoded.length = 0;
}
