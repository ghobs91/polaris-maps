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

/** One line of the connector block: a plug type and how many of it there are. */
export interface ConnectorGroup {
  type: string;
  currentType: string | null;
  powerKW: number | null;
  quantity: number;
  amps: number | null;
  volts: number | null;
  isFastCharge: boolean;
  powerEstimated: boolean;
}

type GroupableConnection = {
  type: string;
  currentType: string | null;
  powerKW: number | null;
  quantity: number;
  amps: number | null;
  volts: number | null;
  isFastCharge: boolean;
  powerEstimated: boolean;
};

/**
 * Collapse a station's raw connections into one row per plug type, the way
 * Open Charge Map's "Connectors & power" panel does.
 *
 * A site often reports the same plug type several times (once per charge point);
 * listing four "Type 1 (J1772)" rows is noise, while "Type 1 (J1772) — 4
 * connectors" is the fact a driver wants. Amps and volts are kept only when every
 * connection in the group agrees, because a partial value would read as the
 * whole site's.
 */
export function groupChargingConnections(
  connections: readonly GroupableConnection[] | null | undefined,
): ConnectorGroup[] {
  const groups = new Map<string, ConnectorGroup>();
  for (const conn of connections ?? []) {
    const key = `${conn.type}|${conn.currentType ?? ''}|${conn.powerKW ?? ''}`;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        type: conn.type,
        currentType: conn.currentType,
        powerKW: conn.powerKW,
        quantity: Math.max(1, conn.quantity),
        amps: conn.amps,
        volts: conn.volts,
        isFastCharge: conn.isFastCharge,
        powerEstimated: conn.powerEstimated,
      });
      continue;
    }
    existing.quantity += Math.max(1, conn.quantity);
    if (existing.amps !== conn.amps) existing.amps = null;
    if (existing.volts !== conn.volts) existing.volts = null;
    existing.isFastCharge = existing.isFastCharge || conn.isFastCharge;
    existing.powerEstimated = existing.powerEstimated || conn.powerEstimated;
  }
  // Fast chargers first, then the most powerful, so the headline row on a
  // mixed site is the one that matters on a long trip.
  return [...groups.values()].sort(
    (a, b) =>
      Number(b.isFastCharge) - Number(a.isFastCharge) || (b.powerKW ?? 0) - (a.powerKW ?? 0),
  );
}
