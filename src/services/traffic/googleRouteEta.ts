import { googleRoutesApiKey } from '../../constants/config';
import { decodePolyline } from '../../utils/polyline';
import { TtlCache } from '../../utils/ttlCache';

const ROUTES_URL = 'https://routes.googleapis.com/directions/v2:computeRoutes';
/**
 * Cheapest two fields that answer the question. Asking for `routes.legs` or
 * `routes.polyline` would bill the same SKU and hand us data we are not allowed
 * to keep.
 */
const FIELD_MASK = 'routes.duration,routes.staticDuration';
/**
 * Google's terms bound how long its content may be held. The in-navigation
 * refresh is every 60 s, so one cycle of reuse removes the duplicate request
 * without the value ever outliving the answer that produced it. Nothing here is
 * persisted to disk.
 */
const ROLE_ETA_TTL_MS = 60_000;
const ROLE_ETA_CACHE_ENTRIES = 16;

export interface GoogleRouteEta {
  /** Duration including live traffic, in seconds. */
  travelTimeSeconds: number;
  /** How much of `travelTimeSeconds` is delay caused by current conditions. */
  trafficDelaySeconds: number;
}

const routeEtaCache = new TtlCache<string, GoogleRouteEta>(ROLE_ETA_TTL_MS, ROLE_ETA_CACHE_ENTRIES);

/** Is a Google Routes key configured? Without one this whole module is inert. */
export function isGoogleRoutesConfigured(): boolean {
  return googleRoutesApiKey.length > 0;
}

function cacheKeyFor(
  origin: { lat: number; lng: number },
  destination: { lat: number; lng: number },
): string {
  return `${origin.lat.toFixed(3)},${origin.lng.toFixed(3)}-${destination.lat.toFixed(3)},${destination.lng.toFixed(3)}`;
}

/** `"689s"` → 689. Returns 0 for anything that is not a duration string. */
function parseDurationSeconds(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, value);
  if (typeof value !== 'string') return 0;
  const match = /^(\d+(?:\.\d+)?)s$/.exec(value.trim());
  if (!match) return 0;
  return Math.max(0, Math.round(Number(match[1])));
}

/**
 * Ask Google's Routes API for a traffic-aware ETA between two points.
 *
 * `TRAFFIC_AWARE_OPTIMAL` is the only routing preference that routes on live
 * conditions rather than a statistical profile, which is the whole reason for
 * preferring this source. Returns null when unconfigured or on any failure, so
 * every caller keeps its previous behaviour.
 */
export async function fetchGoogleRouteEta(
  origin: { lat: number; lng: number },
  destination: { lat: number; lng: number },
): Promise<GoogleRouteEta | null> {
  if (!isGoogleRoutesConfigured()) return null;

  const cacheKey = cacheKeyFor(origin, destination);
  const cached = routeEtaCache.get(cacheKey);
  if (cached) return cached;

  const body = {
    origin: { location: { latLng: { latitude: origin.lat, longitude: origin.lng } } },
    destination: {
      location: { latLng: { latitude: destination.lat, longitude: destination.lng } },
    },
    travelMode: 'DRIVE',
    routingPreference: 'TRAFFIC_AWARE_OPTIMAL',
    computeAlternativeRoutes: false,
  };

  try {
    const res = await fetch(ROUTES_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': googleRoutesApiKey,
        'X-Goog-FieldMask': FIELD_MASK,
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) return null;

    const data: unknown = await res.json();
    const routes = (data as { routes?: unknown[] } | null)?.routes;
    const route = Array.isArray(routes) ? (routes[0] as Record<string, unknown> | undefined) : null;
    if (!route) return null;

    const travelTimeSeconds = parseDurationSeconds(route.duration);
    const staticSeconds = parseDurationSeconds(route.staticDuration);
    if (travelTimeSeconds <= 0) return null;

    const result: GoogleRouteEta = {
      travelTimeSeconds,
      // `staticDuration` already excludes traffic; a route faster than its own
      // free-flow time is a provider artefact, not a tailwind.
      trafficDelaySeconds: Math.max(0, travelTimeSeconds - staticSeconds),
    };
    routeEtaCache.set(cacheKey, result);
    return result;
  } catch {
    return null;
  }
}

/** Same request, with the endpoints taken from a Valhalla polyline. */
export async function fetchGoogleRouteEtaForGeometry(
  geometry: string,
): Promise<GoogleRouteEta | null> {
  const coords = decodePolyline(geometry);
  if (coords.length < 2) return null;
  const first = coords[0];
  const last = coords[coords.length - 1];
  return fetchGoogleRouteEta({ lat: first[1], lng: first[0] }, { lat: last[1], lng: last[0] });
}

/** Test-only: empty the in-memory cache. */
export function __resetGoogleRouteEtaCacheForTests(): void {
  routeEtaCache.clear();
}
