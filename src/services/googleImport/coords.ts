/**
 * Coordinate helpers shared by parsers and the resolver.
 */

export interface LatLng {
  lat: number;
  lng: number;
}

export function isValidLatLng(lat: unknown, lng: unknown): lat is number {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180 &&
    !(lat === 0 && lng === 0)
  );
}

export function normalizeLatLng(lat: unknown, lng: unknown): LatLng | null {
  const latNum = typeof lat === 'string' ? Number(lat) : lat;
  const lngNum = typeof lng === 'string' ? Number(lng) : lng;
  if (!isValidLatLng(latNum, lngNum)) return null;
  return { lat: latNum as number, lng: lngNum as number };
}

/**
 * Extract coordinates from the common Google Maps URL shapes:
 *
 * - `.../@40.7128,-74.006,17z/data=...` (map view)
 * - `.../place/Name/@40.7128,-74.006,...` or `.../place/40.7128,-74.006`
 * - `...!3d40.7128!4d-74.006` (place data payload)
 * - `...?q=40.7128,-74.006`, `query=`, `ll=`, `center=`, `destination=`
 *
 * Returns null for short links (`maps.app.goo.gl/...`) and any [0, 0] pair so
 * the resolver can fall back to geocoding.
 */
export function extractCoordsFromGoogleMapsUrl(url?: string | null): LatLng | null {
  if (!url) return null;
  const decoded = safeDecode(url);
  const num = '(-?\\d{1,3}(?:\\.\\d+)?)';
  const patterns: RegExp[] = [
    new RegExp(`@${num},${num}`),
    new RegExp(`!3d${num}!4d${num}`),
    new RegExp(`[?&](?:q|query|ll|center|destination|daddr)=${num}(?:%2C|,)${num}`, 'i'),
    new RegExp(`/(?:place|search)/${num},${num}`),
  ];
  for (const pattern of patterns) {
    const match = decoded.match(pattern);
    if (!match) continue;
    const candidate = normalizeLatLng(match[1], match[2]);
    if (candidate) return candidate;
  }
  return null;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function normalizeSourceUrl(url?: string | null): string | undefined {
  const raw = url?.trim();
  if (!raw) return undefined;
  return raw
    .replace(/^http:\/\//i, 'https://')
    .replace(/[?&](utm_[^=&]+|entry|g_ep|hl)=[^&#]*/gi, '')
    .replace(/[?&]+$/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}
