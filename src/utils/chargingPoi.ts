import type { OsmPoi } from '../services/poi/osmFetcher';

/**
 * Charging stations reach the map under several subtype spellings: raw OSM tag
 * values (`amenity=charging_station`), the engine's place category
 * (`ev_charging`), Overture's `ev_charging_station`, and MapKit's EV charger
 * category. Pins produced by the EV pill are ours and carry an `ocm:id` tag.
 *
 * Matching only `charging_station` (as the POI card used to) silently hides the
 * charger details for every station that arrives under a different spelling.
 */
const CHARGING_SUBTYPES = new Set([
  'charging_station',
  'ev_charging',
  'ev_charging_station',
  'ev_charger',
  'MKPOICategoryEVCharger',
]);

type ChargingCandidate =
  | Pick<OsmPoi, 'type' | 'subtype' | 'tags'>
  | { subtype?: string | null; type?: string | null; tags?: Record<string, string> | null }
  | null
  | undefined;

/** True when the POI is an EV charging station, whatever source produced it. */
export function isChargingPoi(poi: ChargingCandidate): boolean {
  if (!poi) return false;
  const subtype = poi.subtype ?? '';
  if (CHARGING_SUBTYPES.has(subtype)) return true;
  const tags = poi.tags ?? {};
  if (tags['amenity'] === 'charging_station') return true;
  if (tags['ocm:id']) return true;
  return false;
}
