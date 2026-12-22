import { extractCoordsFromGoogleMapsUrl, isValidLatLng } from './coords';
import type { ImportCandidate } from './types';

export class ImportCancelledError extends Error {
  readonly code = 'IMPORT_CANCELLED';
  constructor() {
    super('Import cancelled');
    this.name = 'ImportCancelledError';
  }
}

export interface GeocodeResult {
  lat: number;
  lng: number;
}

export type GeocodeFn = (query: string) => Promise<GeocodeResult | null>;

export interface CoordinateResolverOptions {
  /** Override the on-device geocoder (tests / custom providers). */
  geocode?: GeocodeFn;
  /** Minimum delay between network/geocoder calls. Default 1000ms. */
  minIntervalMs?: number;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
  /** Optional shared cache keyed by normalized query. */
  cache?: Map<string, GeocodeResult | null>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function defaultGeocode(query: string): Promise<GeocodeResult | null> {
  // Imported lazily so parser-only tests and offline builds do not pull the DB
  // layer unless coordinate resolution actually needs the geocoder.
  const { searchAddress } = await import('../geocoding/geocodingService');
  const results = await searchAddress(query, 1);
  const entry = results[0]?.entry;
  if (!entry || !isValidLatLng(entry.lat, entry.lng)) return null;
  return { lat: entry.lat, lng: entry.lng };
}

export function buildGeocodeQuery(candidate: ImportCandidate): string | null {
  const address = candidate.address?.trim();
  const name = candidate.name?.trim();
  if (address) return address;
  if (name && name !== 'Unknown Place') return name;
  return null;
}

/**
 * Resolve missing / `[0, 0]` coordinates:
 *   1. parse `@lat,lng` / `!3d!4d` / query coords from the Maps URL;
 *   2. otherwise call the injected geocoder (default: local Polaris geocoder),
 *      strictly sequentially with rate limiting and query caching;
 *   3. leave anything still unresolved flagged `needsReview: true` — never drop.
 *
 * Aborts with `ImportCancelledError` when `signal` fires so the UI can stop
 * a long geocoding pass.
 */
export async function resolveCandidateCoordinates(
  candidates: readonly ImportCandidate[],
  options: CoordinateResolverOptions = {},
): Promise<ImportCandidate[]> {
  const geocode = options.geocode ?? defaultGeocode;
  const minIntervalMs = options.minIntervalMs ?? 1000;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const cache = options.cache ?? new Map<string, GeocodeResult | null>();
  const total = candidates.length;

  const throwIfCancelled = () => {
    if (options.signal?.aborted) throw new ImportCancelledError();
  };

  const out: ImportCandidate[] = [];
  let lastGeocodeAt = 0;
  let attemptedRemote = false;

  for (let index = 0; index < candidates.length; index++) {
    throwIfCancelled();
    const candidate = { ...candidates[index] };

    if (isValidLatLng(candidate.lat, candidate.lng)) {
      candidate.needsReview = false;
      out.push(candidate);
      options.onProgress?.(index + 1, total);
      continue;
    }

    const fromUrl = extractCoordsFromGoogleMapsUrl(candidate.googleMapsUrl);
    if (fromUrl) {
      candidate.lat = fromUrl.lat;
      candidate.lng = fromUrl.lng;
      candidate.needsReview = false;
      out.push(candidate);
      options.onProgress?.(index + 1, total);
      continue;
    }

    const query = buildGeocodeQuery(candidate);
    if (!query) {
      candidate.lat = undefined;
      candidate.lng = undefined;
      candidate.needsReview = true;
      out.push(candidate);
      options.onProgress?.(index + 1, total);
      continue;
    }

    const cacheKey = query.trim().toLowerCase();
    let result: GeocodeResult | null;
    if (cache.has(cacheKey)) {
      result = cache.get(cacheKey) ?? null;
    } else {
      if (attemptedRemote && minIntervalMs > 0) {
        const wait = lastGeocodeAt + minIntervalMs - now();
        if (wait > 0) await sleep(wait);
      }
      throwIfCancelled();
      attemptedRemote = true;
      lastGeocodeAt = now();
      try {
        result = await geocode(query);
      } catch {
        result = null;
      }
      throwIfCancelled();
      if (result && !isValidLatLng(result.lat, result.lng)) result = null;
      cache.set(cacheKey, result);
    }

    if (result) {
      candidate.lat = result.lat;
      candidate.lng = result.lng;
      candidate.needsReview = false;
    } else {
      candidate.lat = undefined;
      candidate.lng = undefined;
      candidate.needsReview = true;
    }
    out.push(candidate);
    options.onProgress?.(index + 1, total);
  }

  return out;
}

/** Resolve a single address/query with the same validation rules (manual pin). */
export async function geocodeQuery(
  query: string,
  options: { geocode?: GeocodeFn; signal?: AbortSignal } = {},
): Promise<GeocodeResult | null> {
  if (options.signal?.aborted) throw new ImportCancelledError();
  const geocode = options.geocode ?? defaultGeocode;
  const result = await geocode(query).catch(() => null);
  if (!result || !isValidLatLng(result.lat, result.lng)) return null;
  return result;
}
