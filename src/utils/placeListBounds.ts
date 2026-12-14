import type { SavedPlace } from '../models/placeList';

/**
 * `[minLng, minLat, maxLng, maxLat]`.
 *
 * Kept in lon/lat min-max order rather than MapLibre's `fitBounds` argument
 * order (NE corner, SW corner) so the value is unambiguous at the call site and
 * in tests; the caller reorders when it hands it to `fitBounds`.
 */
export type PlaceLngLatBounds = [number, number, number, number];

/**
 * Smallest span kept on each axis, in degrees (~220 m of latitude).
 *
 * A list with one place, or with every place on the same street, produces a
 * zero-area (or needle-thin) box. `fitBounds` answers a zero-area box by
 * zooming to max, which reads as "the map broke"; padding each axis to this
 * span keeps a single place framed like a neighbourhood.
 */
export const MIN_BOUNDS_SPAN_DEGREES = 0.002;

/**
 * Whether a saved place has a usable coordinate.
 *
 * Imported places (CSV/GeoJSON/KML) can arrive without a location and are
 * stored as `0,0`; drawing those would pin every such place off the coast of
 * Ghana. Only the exact `0,0` sentinel is rejected — `-0` is the same point as
 * `0`, and any other value is treated as a real coordinate.
 */
export function hasCoordinates(place: SavedPlace): boolean {
  return (
    Number.isFinite(place.lat) && Number.isFinite(place.lng) && (place.lat !== 0 || place.lng !== 0)
  );
}

/** The places that can be drawn on a map, in their original order. */
export function placesWithCoordinates(places: SavedPlace[]): SavedPlace[] {
  return places.filter(hasCoordinates);
}

/**
 * Bounding box covering every located place, expanded so neither axis is
 * degenerate. Returns `null` when no place has a coordinate, which callers use
 * to skip mounting a map at all.
 */
export function boundsForPlaces(places: SavedPlace[]): PlaceLngLatBounds | null {
  let minLng = Number.POSITIVE_INFINITY;
  let minLat = Number.POSITIVE_INFINITY;
  let maxLng = Number.NEGATIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  let count = 0;

  for (const place of places) {
    if (!hasCoordinates(place)) continue;
    count += 1;
    if (place.lng < minLng) minLng = place.lng;
    if (place.lng > maxLng) maxLng = place.lng;
    if (place.lat < minLat) minLat = place.lat;
    if (place.lat > maxLat) maxLat = place.lat;
  }

  if (count === 0) return null;

  const lngPair = expandAxis(minLng, maxLng);
  const latPair = expandAxis(minLat, maxLat);
  return [lngPair[0], latPair[0], lngPair[1], latPair[1]];
}

/** Expands a (low, high) pair around its midpoint until it spans the minimum. */
function expandAxis(low: number, high: number): [number, number] {
  if (high - low >= MIN_BOUNDS_SPAN_DEGREES) return [low, high];
  const half = MIN_BOUNDS_SPAN_DEGREES / 2;
  const mid = (low + high) / 2;
  return [mid - half, mid + half];
}
