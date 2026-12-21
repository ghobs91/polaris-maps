import { getDatabase } from '../database/init';
import type { DrivingSide } from '../../models/drivingSide';
import { pointInPolygonGeometry, pointInRing } from '../../utils/pointInPolygon';

export { pointInPolygonGeometry, pointInRing };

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
