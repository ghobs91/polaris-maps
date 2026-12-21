/**
 * Lightweight point-in-polygon helpers shared by Overture lookups (divisions,
 * buildings) and other pure geometry code. Coordinates are GeoJSON order:
 * rings contain [lng, lat] pairs.
 */

export type Ring = [number, number][];

/** Normalize one ring from GeoJSON ([lng, lat] pairs), filtering invalid points. */
export function toRing(value: unknown): Ring {
  if (!Array.isArray(value)) return [];
  const ring: Ring = [];
  for (const point of value) {
    if (
      Array.isArray(point) &&
      typeof point[0] === 'number' &&
      typeof point[1] === 'number' &&
      Number.isFinite(point[0]) &&
      Number.isFinite(point[1])
    ) {
      ring.push([point[0], point[1]]);
    }
  }
  return ring;
}

/** Ray-casting point-in-polygon test for a single ring. */
export function pointInRing(lng: number, lat: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersects = yi > lat !== yj > lat && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

/** Point-in-polygon for a GeoJSON Polygon or MultiPolygon (outer ring minus holes). */
export function pointInPolygonGeometry(geometry: unknown, lat: number, lng: number): boolean {
  let geom: unknown = geometry;
  if (typeof geom === 'string') {
    try {
      geom = JSON.parse(geom);
    } catch {
      return false;
    }
  }
  if (!geom || typeof geom !== 'object') return false;
  const { type, coordinates } = geom as { type?: string; coordinates?: unknown };

  const inPolygon = (polygon: unknown): boolean => {
    if (!Array.isArray(polygon) || polygon.length === 0) return false;
    const outer = toRing(polygon[0]);
    if (outer.length < 3 || !pointInRing(lng, lat, outer)) return false;
    for (let i = 1; i < polygon.length; i++) {
      if (pointInRing(lng, lat, toRing(polygon[i]))) return false;
    }
    return true;
  };

  if (type === 'Polygon') return inPolygon(coordinates);
  if (type === 'MultiPolygon' && Array.isArray(coordinates)) {
    return coordinates.some(inPolygon);
  }
  return false;
}

/**
 * Area-weighted centroid of a GeoJSON Polygon or MultiPolygon (using the
 * outer rings). Returns null when no valid ring is available.
 */
export function polygonCentroid(geometry: unknown): { lat: number; lng: number } | null {
  let geom: unknown = geometry;
  if (typeof geom === 'string') {
    try {
      geom = JSON.parse(geom);
    } catch {
      return null;
    }
  }
  if (!geom || typeof geom !== 'object') return null;
  const { type, coordinates } = geom as { type?: string; coordinates?: unknown };

  const ringStats = (ring: Ring): { area: number; lng: number; lat: number } | null => {
    if (ring.length < 3) return null;
    let twiceArea = 0;
    let cx = 0;
    let cy = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [x0, y0] = ring[j];
      const [x1, y1] = ring[i];
      const cross = x0 * y1 - x1 * y0;
      twiceArea += cross;
      cx += (x0 + x1) * cross;
      cy += (y0 + y1) * cross;
    }
    if (Math.abs(twiceArea) < 1e-12) {
      // Degenerate ring: fall back to the vertex average.
      let sx = 0;
      let sy = 0;
      for (const [x, y] of ring) {
        sx += x;
        sy += y;
      }
      return { area: 0, lng: sx / ring.length, lat: sy / ring.length };
    }
    return {
      area: Math.abs(twiceArea) / 2,
      lng: cx / (3 * twiceArea),
      lat: cy / (3 * twiceArea),
    };
  };

  const polygons: unknown[] =
    type === 'Polygon'
      ? [coordinates]
      : type === 'MultiPolygon' && Array.isArray(coordinates)
        ? coordinates
        : [];
  let totalArea = 0;
  let weightedLng = 0;
  let weightedLat = 0;
  let fallback: { lat: number; lng: number } | null = null;
  for (const polygon of polygons) {
    if (!Array.isArray(polygon) || polygon.length === 0) continue;
    const outer = ringStats(toRing(polygon[0]));
    if (!outer) continue;
    if (outer.area === 0) {
      if (!fallback) fallback = { lat: outer.lat, lng: outer.lng };
      continue;
    }
    totalArea += outer.area;
    weightedLng += outer.lng * outer.area;
    weightedLat += outer.lat * outer.area;
  }
  if (totalArea > 0) return { lat: weightedLat / totalArea, lng: weightedLng / totalArea };
  return fallback;
}
