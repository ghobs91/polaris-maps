/**
 * Mangrove subject URIs for places.
 *
 * Mangrove identifies a reviewed thing by a subject URI. Places use the `geo:`
 * scheme (`geo:<lat>,<lon>?q=<name>&u=<radius>`), where `u` is the radius in
 * metres within which another review is considered the same place, on top of
 * each review's own radius. `q` is the place name; the service matches it
 * ignoring case, punctuation and accents.
 *
 * The same place must produce the same URI every time: rewriting the name or
 * drifting coordinates would orphan the reviews written earlier, so
 * coordinates are rounded and the radius is fixed for a given input.
 */

import type { PlaceReviewContext } from '../../models/review';

/** Matching radius for a place subject: one building block, not one city block. */
export const MANGROVE_DEFAULT_RADIUS_M = 100;

export interface MangroveSubjectInput {
  name?: string;
  lat?: number;
  lng?: number;
  /** Matching radius in metres (Mangrove caps this at 10 000). */
  radiusM?: number;
}

export function buildMangroveGeoSubject(input: MangroveSubjectInput): string {
  const { lat, lng, radiusM = MANGROVE_DEFAULT_RADIUS_M } = input;
  if (typeof lat !== 'number' || typeof lng !== 'number') {
    throw new Error('A Mangrove geo subject needs both a latitude and a longitude');
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new Error(`Invalid coordinates for a Mangrove subject: ${lat}, ${lng}`);
  }

  // 6 decimals is ~11 cm — enough to stay stable across re-geocodes.
  const coordinates = `${lat.toFixed(6)},${lng.toFixed(6)}`;
  const params: string[] = [];
  const name = input.name?.trim();
  if (name) params.push(`q=${encodeURIComponent(name)}`);
  if (radiusM > 0) params.push(`u=${Math.round(Math.min(radiusM, 10_000))}`);

  return params.length > 0 ? `geo:${coordinates}?${params.join('&')}` : `geo:${coordinates}`;
}

/**
 * Subject for a place context, or null when the place has no coordinates
 * (a subject cannot be built, so the review can only stay on this device).
 */
export function mangroveSubjectForContext(
  context: Pick<PlaceReviewContext, 'name' | 'lat' | 'lng'>,
): string | null {
  if (typeof context.lat !== 'number' || typeof context.lng !== 'number') return null;
  try {
    return buildMangroveGeoSubject({ name: context.name, lat: context.lat, lng: context.lng });
  } catch {
    return null;
  }
}

/**
 * Normalise an OSM id to Mangrove's `node/<id>[/<version>]` metadata form.
 * Bare numeric ids are ambiguous, so they are dropped rather than guessed.
 */
export function normalizeMangroveOsmId(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const match = /^(?:osm:)?(node|way|relation)[/:](\d+)(?:[/](\d+))?$/i.exec(raw.trim());
  if (!match) return undefined;
  const [, type, id, version] = match;
  return `${type.toLowerCase()}/${id}${version ? `/${version}` : ''}`;
}

/** Place context for a place whose only identifier is an `osm:`-prefixed uuid. */
export function placeOsmIdFromUuid(uuid: string): string | undefined {
  if (!uuid.startsWith('osm:')) return undefined;
  return normalizeMangroveOsmId(uuid);
}
