/**
 * Open Charge Map API integration for EV charging station data.
 * https://openchargemap.org/site/develop/api
 */

import { withTimeout } from '../search/abortUtils';

const API_BASE = 'https://api.openchargemap.io/v3/poi';

/**
 * Open Charge Map rejects unauthenticated requests with
 * "You must specify an API key using the key query parameter or x-api-key
 * header" (403).
 *
 * Expo only inlines `EXPO_PUBLIC_*` variables into the bundle; any other
 * `process.env.X` reference survives as a runtime read, and React Native
 * initialises `global.process.env = {}` — so a bare `OPEN_CHARGE_MAP_API_KEY`
 * is always `''` in the app and every lookup would 403 silently. The
 * public-prefixed name is the one the bundle can see; the legacy name is kept
 * as a fallback for Node/script callers that read the same `.env`.
 */
const API_KEY =
  process.env.EXPO_PUBLIC_OPEN_CHARGE_MAP_API_KEY ?? process.env.OPEN_CHARGE_MAP_API_KEY ?? '';

/** Upper bound for a station list request (ms). The EV pill waits on this, so
 * a stalled request must fail fast instead of leaving the search spinning. */
// A 500-result answer is ~440 KB; 8 s was tight enough that a slow radio made
// the EV layer look empty again with no trace of why.
const OCM_LIST_TIMEOUT_MS = 15_000;

/** True when this build can authenticate against Open Charge Map. */
export function hasOpenChargeMapKey(): boolean {
  return API_KEY.length > 0;
}

export interface ChargingConnection {
  type: string;
  powerKW: number | null;
  isFastCharge: boolean;
  /** Physical connectors of this type at the site (OCM `Quantity`). */
  quantity: number;
}

export interface ChargingStation {
  id: number;
  name: string;
  address: string;
  lat: number;
  lng: number;
  operator: string | null;
  network: string | null;
  connections: ChargingConnection[];
  pricing: string | null;
  accessType: 'public' | 'private' | 'members_only' | 'unknown';
  /** OCM `StatusType.IsOperational`; null when OCM has no status record. */
  isOperational: boolean | null;
  /** Total physical connectors across every connection type. */
  connectorCount: number;
  isOpen24Hours: boolean;
  lastUpdated: string | null;
  statusUrl: string | null;
}

interface OCMConnection {
  ConnectionTypeID: number | null;
  LevelID: number | null;
  PowerKW: number | null;
  Quantity: number | null;
}

interface OCMAddress {
  Title: string | null;
  AddressLine1: string | null;
  AddressLine2: string | null;
  Town: string | null;
  StateOrProvince: string | null;
  Postcode: string | null;
  Country: { Title: string } | null;
  Latitude: number;
  Longitude: number;
}

interface OCMOperator {
  Title: string | null;
}

interface OCMStatusType {
  Title: string | null;
  IsOperational: boolean | null;
}

interface OCMPoi {
  ID: number;
  AddressInfo: OCMAddress;
  OperatorInfo: OCMOperator | null;
  Connections: OCMConnection[] | null;
  StatusType: OCMStatusType | null;
  DateLastStatusUpdate: string | null;
  GeneralComments: string | null;
  UsageTypeID: number | null;
}

/** Map Open Charge Map connection type IDs to human-readable names */
const CONNECTION_TYPES: Record<number, string> = {
  1: 'NEMA 5-15 (Standard)',
  2: 'NEMA 5-20',
  3: 'NEMA 14-50',
  4: 'NEMA 6-50',
  5: 'NEMA 14-30',
  6: 'NEMA 10-50',
  7: 'NEMA 10-30',
  8: 'J1772 (Level 2)',
  9: 'CCS/SAE Combo',
  10: 'CHAdeMO',
  11: 'Tesla (NACS)',
  12: 'Tesla Supercharger',
  13: 'Tesla Destination',
  14: 'Type 2 (Mennekes)',
  15: 'Type 2 Tethered',
  16: 'Blue Commando (IEC 60309)',
  17: 'Schuko (Domestic)',
  18: 'Type 1 (J1772)',
  19: 'Type 1 Tethered',
  20: 'CCS2',
  25: 'Wireless',
};

/** Map Open Charge Map level IDs to power ranges */
const LEVEL_POWER: Record<number, { min: number; max: number; isFast: boolean }> = {
  1: { min: 1, max: 3.7, isFast: false }, // Level 1
  2: { min: 3.7, max: 22, isFast: false }, // Level 2
  3: { min: 22, max: 350, isFast: true }, // DC Fast
};

/**
 * Fetch EV charging stations near a location from Open Charge Map.
 * @param lat Latitude
 * @param lng Longitude
 * @param radiusKm Search radius in kilometers (default: 5)
 * @param maxResults Maximum number of results (default: 20)
 */
export async function fetchChargingStations(
  lat: number,
  lng: number,
  radiusKm: number = 5,
  maxResults: number = 20,
): Promise<ChargingStation[]> {
  const params = new URLSearchParams({
    output: 'json',
    latitude: String(lat),
    longitude: String(lng),
    distance: String(radiusKm),
    distanceunit: 'KM',
    maxresults: String(maxResults),
    compact: 'true',
    verbose: 'false',
  });

  if (API_KEY) {
    params.set('key', API_KEY);
  }

  const { signal, cleanup } = withTimeout(undefined, OCM_LIST_TIMEOUT_MS);
  try {
    const response = await fetch(`${API_BASE}?${params.toString()}`, {
      headers: {
        Accept: 'application/json',
      },
      signal,
    });

    if (!response.ok) {
      // Observable in the dev console: an EV pill that renders almost nothing
      // must say why (missing key, rate limit, …) instead of failing silently.
      if (__DEV__) {
        const detail = await response.text().catch(() => '');
        console.warn(
          `[ocm] ${response.status} ${response.statusText} ` +
            `(${lat.toFixed(4)},${lng.toFixed(4)} r=${radiusKm}km, key=${
              API_KEY ? 'yes' : 'MISSING'
            }) ${detail.slice(0, 120)}`,
        );
      }
      throw new Error(`Open Charge Map API error: ${response.status}`);
    }

    const data: OCMPoi[] = await response.json();
    if (__DEV__) {
      console.log(
        `[ocm] ${data.length} stations ` +
          `(${lat.toFixed(4)},${lng.toFixed(4)} r=${radiusKm}km, max=${maxResults})`,
      );
    }
    return data.map(parseOCMStation);
  } finally {
    cleanup();
  }
}

/** Great-circle-ish distance in km between two coordinates (small distances). */
export function distanceKmBetween(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = lat2 - lat1;
  const dLng = (lng2 - lng1) * Math.cos((lat1 * Math.PI) / 180);
  return Math.hypot(dLat, dLng) * 111.32;
}

/**
 * Nearest Open Charge Map station to a POI that carries no OCM id (an OSM or
 * Apple place). OCM's coordinates for a site are often tens of metres off ours,
 * so look 500 m around the point and accept the closest result only when it is
 * genuinely the same site — a 100 m / one-result lookup silently returned
 * nothing whenever OCM's marker was offset.
 */
export async function findChargingStationNear(
  lat: number,
  lng: number,
  maxDistanceKm: number = 0.15,
): Promise<ChargingStation | null> {
  const stations = await fetchChargingStations(lat, lng, 0.5, 1);
  const nearest = stations[0];
  if (!nearest) return null;
  const distance = distanceKmBetween(lat, lng, nearest.lat, nearest.lng);
  if (__DEV__) {
    console.log(`[ocm] nearest station ${nearest.id} at ${(distance * 1000).toFixed(0)}m`);
  }
  return distance <= maxDistanceKm ? nearest : null;
}

/**
 * Fetch a specific charging station by ID.
 */
export async function fetchChargingStationById(id: number): Promise<ChargingStation | null> {
  const params = new URLSearchParams({
    output: 'json',
    chargepointids: String(id),
    compact: 'true',
    verbose: 'false',
  });

  if (API_KEY) {
    params.set('key', API_KEY);
  }

  const { signal, cleanup } = withTimeout(undefined, OCM_LIST_TIMEOUT_MS);
  try {
    const response = await fetch(`${API_BASE}?${params.toString()}`, {
      headers: {
        Accept: 'application/json',
      },
      signal,
    });

    if (!response.ok) {
      if (__DEV__) {
        console.warn(`[ocm] detail ${response.status} for chargepoint ${id}`);
      }
      return null;
    }

    const data: OCMPoi[] = await response.json();
    if (data.length === 0) return null;

    return parseOCMStation(data[0]);
  } finally {
    cleanup();
  }
}

function parseOCMStation(poi: OCMPoi): ChargingStation {
  const addr = poi.AddressInfo;
  const addressParts = [
    addr.AddressLine1,
    addr.AddressLine2,
    addr.Town,
    addr.StateOrProvince,
    addr.Postcode,
  ].filter(Boolean);

  const connections: ChargingConnection[] = (poi.Connections ?? []).map((conn) => {
    const typeName = CONNECTION_TYPES[conn.ConnectionTypeID ?? 0] ?? 'Unknown';
    const levelInfo = LEVEL_POWER[conn.LevelID ?? 0] ?? { min: 0, max: 0, isFast: false };
    const powerKW = conn.PowerKW ?? levelInfo.max;

    return {
      type: typeName,
      powerKW,
      isFastCharge: levelInfo.isFast,
      quantity: Math.max(1, conn.Quantity ?? 1),
    };
  });
  const connectorCount = connections.reduce((sum, conn) => sum + conn.quantity, 0);

  // Determine access type from general comments or default to public
  const comments = (poi.GeneralComments ?? '').toLowerCase();
  let accessType: ChargingStation['accessType'] = 'public';
  if (comments.includes('private') || comments.includes('restricted')) {
    accessType = 'private';
  } else if (comments.includes('member') || comments.includes('membership')) {
    accessType = 'members_only';
  }

  // Extract pricing from comments if available
  let pricing: string | null = null;
  const pricingMatch = comments.match(/(?:price|cost|fee|rate)[s:]?\s*([^.,]+)/i);
  if (pricingMatch) {
    pricing = pricingMatch[1].trim();
  }

  return {
    id: poi.ID,
    name: addr.Title ?? 'EV Charging Station',
    address: addressParts.join(', '),
    lat: addr.Latitude,
    lng: addr.Longitude,
    operator: poi.OperatorInfo?.Title ?? null,
    network: null, // OCM doesn't provide network info directly
    connections,
    pricing,
    accessType,
    isOperational: poi.StatusType?.IsOperational ?? null,
    connectorCount,
    isOpen24Hours: true, // Default assumption; OCM doesn't provide hours
    lastUpdated: poi.DateLastStatusUpdate ?? null,
    statusUrl: `https://openchargemap.org/site/chargelocator/details?chargepointid=${poi.ID}`,
  };
}
