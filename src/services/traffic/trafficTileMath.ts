import type { TileKey } from '../../models/trafficTile';

/**
 * Pure Web Mercator tile math for traffic tile coverage (no native imports).
 */

/** Web Mercator tile → its centre coordinate (lng, lat). */
export function tileCenter(key: TileKey): { lng: number; lat: number } {
  const n = Math.pow(2, key.z);
  const lng = ((key.x + 0.5) / n) * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * (key.y + 0.5)) / n)));
  return { lng, lat: (latRad * 180) / Math.PI };
}

/** Lowest zoom the traffic raster source asks for. */
export const MIN_TRAFFIC_TILE_ZOOM = 4;

/**
 * Highest zoom we ever hold a traffic tile for.
 *
 * Seeding stops here, so the raster source must be told the same limit:
 * MapLibre overzooms the z14 tiles beyond this instead of asking the local
 * server for z15+ tiles that were never seeded (which 404 and leave the
 * layer blank when zoomed in).
 */
export const MAX_TRAFFIC_TILE_ZOOM = 14;

/**
 * Seed zoom for a map zoom.
 *
 * Kept for callers that want the plain `floor(zoom)` level. MapLibre does NOT
 * ask for this level for the traffic raster — use
 * `trafficRasterCoverZoom` for anything that has to answer the source.
 */
export function clampTrafficZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return MAX_TRAFFIC_TILE_ZOOM;
  return Math.max(MIN_TRAFFIC_TILE_ZOOM, Math.min(MAX_TRAFFIC_TILE_ZOOM, Math.floor(zoom)));
}

/** Pixel size declared on the traffic `RasterSource` (`tileSize={256}`). */
export const TRAFFIC_RASTER_TILE_SIZE = 256;

/**
 * Zoom MapLibre actually requests tiles at for the traffic raster.
 *
 * MapLibre covers a raster source at
 * `round(zoom + log2(512 / tileSize))` — with the 256 px tiles TomTom serves
 * that is `round(zoom + 1)`, one level deeper than the map zoom. Measured on a
 * simulator: a z11.6 view requested z13 tiles, a z12.5 view requested z14.
 *
 * Seeding `floor(zoom)` instead (the old behaviour) always answered with a
 * 1-2 level coarser ancestor, which MapLibre magnifies and interpolates —
 * TomTom's 3 px strokes were then painted as ~4 device-px-per-texel soft
 * bands that bleed off the road instead of sitting on it.
 */
export function trafficRasterCoverZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return MAX_TRAFFIC_TILE_ZOOM;
  const cover = Math.round(zoom + Math.log2(512 / TRAFFIC_RASTER_TILE_SIZE));
  return Math.max(MIN_TRAFFIC_TILE_ZOOM, Math.min(MAX_TRAFFIC_TILE_ZOOM, cover));
}

/**
 * Compute the z/x/y tiles covering the visible viewport at the given zoom,
 * sorted center-first so seeding prioritizes what the user sees first.
 * Uses standard Web Mercator math (matches tilePixelSampler).
 */
export function tilesForViewport(
  centerLat: number,
  centerLng: number,
  zoom: number,
  screenWidth: number,
  screenHeight: number,
): TileKey[] {
  const z = trafficRasterCoverZoom(zoom);

  const n = Math.pow(2, z);
  const centerX = ((centerLng + 180) / 360) * n;
  const latRad = (centerLat * Math.PI) / 180;
  const centerY = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;

  // Visible span in tile units. A tile at zoom `z` covers
  // `TRAFFIC_RASTER_TILE_SIZE * 2^(zoom - z)` screen points, so the span has to
  // be scaled by that factor — the cover zoom is generally not the map zoom,
  // and computing it as `screenWidth / 256` over-fetches at coarse zooms and
  // under-fetches (leaving unpainted edges) at fine ones.
  const tileScreenPx =
    TRAFFIC_RASTER_TILE_SIZE * Math.pow(2, (Number.isFinite(zoom) ? zoom : z) - z);
  const tilesX = Math.ceil(screenWidth / tileScreenPx) + 1;
  const tilesY = Math.ceil(screenHeight / tileScreenPx) + 1;

  const minX = Math.max(0, Math.floor(centerX - tilesX / 2));
  const maxX = Math.min(n - 1, Math.ceil(centerX + tilesX / 2));
  const minY = Math.max(0, Math.floor(centerY - tilesY / 2));
  const maxY = Math.min(n - 1, Math.ceil(centerY + tilesY / 2));

  const cx = Math.floor(centerX);
  const cy = Math.floor(centerY);
  const byDistance: Array<{ key: TileKey; d: number }> = [];
  for (let x = minX; x <= maxX; x++) {
    for (let y = minY; y <= maxY; y++) {
      byDistance.push({
        key: { z, x, y },
        d: (x - cx) * (x - cx) + (y - cy) * (y - cy),
      });
    }
  }
  byDistance.sort((a, b) => a.d - b.d);
  return byDistance.map((t) => t.key);
}
