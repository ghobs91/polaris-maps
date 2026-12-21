import { getDatabase } from '../database/init';
import type { DrivingSide } from '../../models/drivingSide';

/**
 * Offline country lookup and driving-side norms from Overture divisions
 * (`overture_country_areas`, written by
 * `importRegionOvertureDivisionsFromPack`).
 *
 * Only country-level polygons are shipped (clipped to the region and
 * simplified), with `norms.driving_side` joined from the division feature. They
 * are enough to answer "which country / which side of the road is this point
 * in?" with no network, including for custom region packs whose id does not
 * carry an ISO country prefix.
 */

export interface CountryAreaMatch {
  country: string;
  name: string | null;
  drivingSide: DrivingSide | null;
}

interface CountryAreaRow {
  country: string;
  name: string | null;
  driving_side: string | null;
  geometry: string;
}

type Ring = [number, number][];

/** Normalize one ring from GeoJSON ([lng, lat] pairs), filtering invalid points. */
function toRing(value: unknown): Ring {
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

export function normalizeDrivingSide(value: string | null | undefined): DrivingSide | null {
  const v = (value ?? '').trim().toLowerCase();
  if (v === 'left' || v === 'l') return 'left';
  if (v === 'right' || v === 'r') return 'right';
  return null;
}

/**
 * Country area containing (lat, lng), searching the offline Overture country
 * polygons. Returns null when no pack covers the point or the table is absent.
 */
export async function findCountryAreaAt(
  lat: number,
  lng: number,
): Promise<CountryAreaMatch | null> {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  try {
    const db = await getDatabase();
    const rows = await db.getAllAsync<CountryAreaRow>(
      `SELECT country, name, driving_side, geometry
       FROM overture_country_areas
       WHERE bbox_min_lat <= ? AND bbox_max_lat >= ?
         AND bbox_min_lon <= ? AND bbox_max_lon >= ?
       ORDER BY (bbox_max_lat - bbox_min_lat) * (bbox_max_lon - bbox_min_lon) ASC
       LIMIT 20`,
      [lat, lat, lng, lng],
    );
    for (const row of rows) {
      if (!pointInPolygonGeometry(row.geometry, lat, lng)) continue;
      return {
        country: row.country.toUpperCase(),
        name: row.name,
        drivingSide: normalizeDrivingSide(row.driving_side),
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** Driving side at a position, or null when no Overture country pack covers it. */
export async function drivingSideForPosition(
  lat: number,
  lng: number,
): Promise<DrivingSide | null> {
  const match = await findCountryAreaAt(lat, lng);
  return match?.drivingSide ?? null;
}
