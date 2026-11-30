/** Earth bounds — a decoded point outside these is corruption, not a place. */
const MAX_ABS_LAT = 90;
const MAX_ABS_LNG = 180;
/** A varint longer than this cannot come from a real polyline (5 bits/char). */
const MAX_VARINT_SHIFT = 30;

/**
 * Decode a Valhalla precision-6 encoded polyline into [lng, lat] pairs.
 *
 * Bounds-safe and total: a truncated tail, a malformed byte, a runaway varint
 * or a non-finite / out-of-range coordinate returns `[]` instead of throwing or
 * emitting garbage. Routes reach this from several unvalidated providers
 * (Valhalla, MapKit, OSRM — which can answer `geometry: ''`), and a throw here
 * kills a release build because it runs inside a native-event callback.
 *
 * Callers must treat `[]` (or fewer than 2 points) as "no route".
 */
export function decodePolyline(encoded: string, precision = 6): [number, number][] {
  const coords: [number, number][] = [];
  // `encoded` is typed as a string, but the value comes from unvalidated
  // provider JSON; guard at runtime rather than trusting the type.
  if (typeof encoded !== 'string' || encoded.length === 0) return coords;

  const factor = Math.pow(10, precision);
  let index = 0;
  let lat = 0;
  let lng = 0;

  /** Read one zig-zag varint, or null when the input ends/corrupts mid-value. */
  const readVarint = (): number | null => {
    let shift = 0;
    let result = 0;
    let byte: number;
    do {
      if (index >= encoded.length) return null;
      byte = encoded.charCodeAt(index++) - 63;
      if (byte < 0 || byte > 0x3f) return null;
      result |= (byte & 0x1f) << shift;
      shift += 5;
      if (shift > MAX_VARINT_SHIFT) return null;
    } while (byte >= 0x20);
    return result & 1 ? ~(result >> 1) : result >> 1;
  };

  while (index < encoded.length) {
    const deltaLat = readVarint();
    if (deltaLat === null) return [];
    const deltaLng = readVarint();
    if (deltaLng === null) return [];

    lat += deltaLat;
    lng += deltaLng;
    const outLat = lat / factor;
    const outLng = lng / factor;
    if (!Number.isFinite(outLat) || !Number.isFinite(outLng)) return [];
    if (Math.abs(outLat) > MAX_ABS_LAT || Math.abs(outLng) > MAX_ABS_LNG) return [];

    coords.push([outLng, outLat]);
  }

  return coords;
}

/** Encode [lng, lat] pairs into a Valhalla precision-6 encoded polyline. */
export function encodePolyline(coords: [number, number][], precision = 6): string {
  const factor = Math.pow(10, precision);
  let prevLat = 0;
  let prevLng = 0;
  let out = '';
  const enc = (v: number): string => {
    let val = v < 0 ? ~(v << 1) : v << 1;
    let chunk = '';
    while (val >= 0x20) {
      chunk += String.fromCharCode((0x20 | (val & 0x1f)) + 63);
      val >>= 5;
    }
    chunk += String.fromCharCode(val + 63);
    return chunk;
  };
  for (const [lng, lat] of coords) {
    const latE = Math.round(lat * factor);
    const lngE = Math.round(lng * factor);
    out += enc(latE - prevLat) + enc(lngE - prevLng);
    prevLat = latE;
    prevLng = lngE;
  }
  return out;
}
