/**
 * Car parks reach the UI under several spellings: raw OSM (`amenity=parking`),
 * the engine's place category (`parking`), Overture subtypes (`parking_lot`,
 * `parking_garage`, …), and MapKit's parking category.
 *
 * Matching only one spelling (as a `subtype === 'parking'` check would) hides
 * the booking shortcut for every lot that arrives under a different one.
 */
const PARKING_SUBTYPES = new Set([
  'parking',
  'parking_lot',
  'parking_garage',
  'parking_entrance',
  'parking_space',
  'park_ride',
  'garage',
  'MKPOICategoryParking',
]);

type ParkingCandidate =
  | {
      type?: string | null;
      subtype?: string | null;
      category?: string | null;
      tags?: Record<string, string> | null;
    }
  | null
  | undefined;

/** True when the POI is a parking lot or garage, whatever source produced it. */
export function isParkingPoi(poi: ParkingCandidate): boolean {
  if (!poi) return false;
  if (PARKING_SUBTYPES.has((poi.subtype ?? '').trim())) return true;
  if ((poi.category ?? '').trim() === 'parking') return true;
  const tags = poi.tags ?? {};
  return tags['amenity'] === 'parking';
}
