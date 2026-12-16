/**
 * Navigation building tile loader.
 *
 * Native MapLibre feature queries return every building feature through the
 * React bridge, which blocks the JS/UI threads while navigating. Navigation
 * only needs footprints around the road ahead, so fetch and decode those
 * vector tiles directly in JS, then feed the same building ids into the
 * extrusion layer filter. Tiles are cached by URL; GPS updates mostly reuse
 * already-decoded nearby tiles.
 */

import { VectorTile } from '@mapbox/vector-tile';
import Pbf from 'pbf';
import type { BuildingFeature, LngLat, NavBuildingLayerSpec } from './navBuildingVisibility';

export interface NavBuildingTileCoord {
  x: number;
  y: number;
  z: number;
}

export interface NavBuildingTileQuery {
  routeCoordinates: readonly LngLat[];
  navPosition: LngLat;
  upcomingTurn?: LngLat | null;
  /** Limit route points considered to the visible approach/upcoming turn. */
  routeAheadMeters?: number;
  /** Foreground/background padding around the vehicle in metres. */
  positionPaddingMeters?: number;
}

export interface NavBuildingTileResult {
  buildings: BuildingFeature[];
  /** Unique vector tile URLs considered, cached or freshly fetched. */
  tileCount: number;
}

export const NAV_BUILDING_TILE_ZOOM = 14;
const DEFAULT_ROUTE_AHEAD_METERS = 700;
const DEFAULT_POSITION_PADDING_METERS = 560;
// Visible navigation viewport + enough ahead/behind for the pitched camera.
// At z14 this is at most 3 columns x 4 rows around the vehicle.
const VIEWPORT_PADDING_METERS = 1600;
const MAX_TILE_COUNT = 16;
const TILE_CACHE_LIMIT = 16;
const TILE_REQUEST_TIMEOUT_MS = 10_000;
const TILE_RETRY_DELAY_MS = 15_000;
const METERS_PER_DEGREE_LAT = 110540;
const METERS_PER_DEGREE_LNG_EQUATOR = 111320;

type TileSourceSpec = Pick<NavBuildingLayerSpec, 'tileUrls' | 'tileJsonUrl' | 'sourceMaxZoom'>;

interface ResolvedTileSource {
  tiles: string[];
  maxzoom?: number;
}

interface TileJson {
  tiles?: unknown;
  maxzoom?: unknown;
}

const tileSourceCache = new Map<string, Promise<ResolvedTileSource | null>>();
const tileFeaturesCache = new Map<string, Promise<BuildingFeature[]>>();
const tileFailureUntil = new Map<string, number>();

function isLngLat(value: unknown): value is LngLat {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    typeof value[0] === 'number' &&
    Number.isFinite(value[0]) &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[1])
  );
}

async function fetchWithTimeout(url: string): Promise<Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TILE_REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json, application/x-protobuf, */*' },
    });
  } finally {
    clearTimeout(timeout);
  }
}

async function resolveTileSource(spec: TileSourceSpec): Promise<ResolvedTileSource | null> {
  const directTiles = spec.tileUrls?.filter((tile) => typeof tile === 'string' && tile.length > 0);
  if (directTiles && directTiles.length > 0) {
    return {
      tiles: directTiles,
      ...(spec.sourceMaxZoom !== undefined ? { maxzoom: spec.sourceMaxZoom } : {}),
    };
  }
  if (!spec.tileJsonUrl) return null;

  const cacheKey = `${spec.tileJsonUrl}|${spec.sourceMaxZoom ?? ''}`;
  const cached = tileSourceCache.get(cacheKey);
  if (cached) return cached;

  const pending = (async (): Promise<ResolvedTileSource | null> => {
    try {
      const response = await fetchWithTimeout(spec.tileJsonUrl as string);
      if (!response.ok) return null;
      const tileJson = (await response.json()) as TileJson;
      const tiles = Array.isArray(tileJson.tiles)
        ? tileJson.tiles.filter(
            (tile): tile is string => typeof tile === 'string' && tile.length > 0,
          )
        : [];
      if (tiles.length === 0) return null;
      const maxzoom =
        spec.sourceMaxZoom ??
        (typeof tileJson.maxzoom === 'number' && Number.isFinite(tileJson.maxzoom)
          ? tileJson.maxzoom
          : undefined);
      return { tiles, ...(maxzoom !== undefined ? { maxzoom } : {}) };
    } catch {
      return null;
    }
  })();

  tileSourceCache.set(cacheKey, pending);
  void pending.then((resolved) => {
    if (!resolved) tileSourceCache.delete(cacheKey);
  });
  return pending;
}

function tileXForLng(lng: number, zoom: number): number {
  return Math.floor(((lng + 180) / 360) * 2 ** zoom);
}

function tileYForLat(lat: number, zoom: number): number {
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const radians = (clamped * Math.PI) / 180;
  const mercator = (1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2;
  return Math.floor(mercator * 2 ** zoom);
}

/** Web Mercator tile containing lng/lat at zoom. */
export function lngLatToTile(lng: number, lat: number, zoom: number): { x: number; y: number } {
  const tileCount = 2 ** zoom;
  return {
    x: ((tileXForLng(lng, zoom) % tileCount) + tileCount) % tileCount,
    y: Math.max(0, Math.min(tileCount - 1, tileYForLat(lat, zoom))),
  };
}

/**
 * Tile coordinates covering the vehicle foreground, the visible road ahead,
 * and the upcoming turn. Bounded to avoid downloading a whole route's tiles.
 */
export function getNavBuildingTileCoords(
  query: NavBuildingTileQuery,
  zoom = NAV_BUILDING_TILE_ZOOM,
): NavBuildingTileCoord[] {
  const { routeCoordinates, navPosition } = query;
  if (!isLngLat(navPosition)) return [];
  const routeAheadMeters = query.routeAheadMeters ?? DEFAULT_ROUTE_AHEAD_METERS;
  const padding = query.positionPaddingMeters ?? DEFAULT_POSITION_PADDING_METERS;
  const viewportPadding = Math.max(padding, VIEWPORT_PADDING_METERS);
  const originLng = navPosition[0];
  const originLat = navPosition[1];
  const metersPerLng = METERS_PER_DEGREE_LNG_EQUATOR * Math.cos((originLat * Math.PI) / 180);
  const latPadding = viewportPadding / METERS_PER_DEGREE_LAT;
  const lngPadding = viewportPadding / Math.max(1, metersPerLng);

  const bbox = {
    minLng: originLng - lngPadding,
    maxLng: originLng + lngPadding,
    minLat: originLat - latPadding,
    maxLat: originLat + latPadding,
  };
  const include = (point: LngLat) => {
    const dx = (point[0] - originLng) * metersPerLng;
    const dy = (point[1] - originLat) * METERS_PER_DEGREE_LAT;
    if (dx * dx + dy * dy > routeAheadMeters * routeAheadMeters) return;
    bbox.minLng = Math.min(bbox.minLng, point[0]);
    bbox.maxLng = Math.max(bbox.maxLng, point[0]);
    bbox.minLat = Math.min(bbox.minLat, point[1]);
    bbox.maxLat = Math.max(bbox.maxLat, point[1]);
  };
  for (const point of routeCoordinates) {
    if (isLngLat(point)) include(point);
  }
  if (isLngLat(query.upcomingTurn)) include(query.upcomingTurn);

  const tileCount = 2 ** zoom;
  const west = Math.max(0, tileXForLng(bbox.minLng, zoom));
  const east = Math.min(tileCount - 1, tileXForLng(bbox.maxLng, zoom));
  const north = Math.max(0, tileYForLat(bbox.maxLat, zoom));
  const south = Math.min(tileCount - 1, tileYForLat(bbox.minLat, zoom));
  const coords: NavBuildingTileCoord[] = [];
  for (let y = north; y <= south; y += 1) {
    for (let x = west; x <= east; x += 1) {
      coords.push({ x, y, z: zoom });
      if (coords.length >= MAX_TILE_COUNT) return coords;
    }
  }
  return coords;
}

/** Decode a single OpenMapTiles vector tile into individual polygon features. */
export function decodeNavBuildingTile(
  bytes: Uint8Array,
  coord: NavBuildingTileCoord,
  sourceLayer = 'building',
): BuildingFeature[] {
  const tile = new VectorTile(new Pbf(bytes));
  const layer = tile.layers?.[sourceLayer];
  if (!layer) return [];
  const tileKey = `${coord.z}/${coord.x}/${coord.y}`;
  const buildings: BuildingFeature[] = [];
  for (let index = 0; index < layer.length; index += 1) {
    const feature = layer.feature(index);
    if (feature.id === undefined || feature.id === null) continue;
    const geojson = feature.toGeoJSON(coord.x, coord.y, coord.z) as {
      geometry?: { type?: string; coordinates?: unknown } | null;
      properties?: Record<string, unknown> | null;
    };
    const geometry = geojson.geometry;
    if (!geometry) continue;
    const polygons: unknown[] = [];
    if (geometry.type === 'Polygon') polygons.push(geometry.coordinates);
    else if (geometry.type === 'MultiPolygon' && Array.isArray(geometry.coordinates)) {
      for (const polygon of geometry.coordinates) polygons.push(polygon);
    }
    const properties = {
      render_height: feature.properties?.render_height,
      render_min_height: feature.properties?.render_min_height,
    };
    for (let polygonIndex = 0; polygonIndex < polygons.length; polygonIndex += 1) {
      buildings.push({
        id: `${tileKey}:${index}:${polygonIndex}`,
        groupId: feature.id,
        geometry: { type: 'Polygon', coordinates: polygons[polygonIndex] },
        properties,
      });
    }
  }
  return buildings;
}

async function loadDecodedTile(
  url: string,
  coord: NavBuildingTileCoord,
  sourceLayer: string,
): Promise<BuildingFeature[]> {
  const cached = tileFeaturesCache.get(url);
  if (cached) {
    // Refresh LRU insertion order.
    tileFeaturesCache.delete(url);
    tileFeaturesCache.set(url, cached);
    return cached;
  }
  const retryAt = tileFailureUntil.get(url);
  if (retryAt !== undefined && Date.now() < retryAt) return [];

  const pending = (async () => {
    try {
      const response = await fetchWithTimeout(url);
      if (!response.ok) throw new Error(`tile ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      return decodeNavBuildingTile(bytes, coord, sourceLayer);
    } catch {
      tileFailureUntil.set(url, Date.now() + TILE_RETRY_DELAY_MS);
      tileFeaturesCache.delete(url);
      return [];
    }
  })();

  tileFeaturesCache.set(url, pending);
  while (tileFeaturesCache.size > TILE_CACHE_LIMIT) {
    const oldest = tileFeaturesCache.keys().next().value as string | undefined;
    if (!oldest) break;
    tileFeaturesCache.delete(oldest);
  }
  return pending;
}

/**
 * Fetch/cache the vector tiles around the navigation route and return their
 * building features. Failures resolve to fewer/zero buildings, which leaves
 * the solid output unchanged rather than breaking navigation.
 */
export async function loadNavBuildingFeatures(
  query: NavBuildingTileQuery,
  spec: NavBuildingLayerSpec,
): Promise<NavBuildingTileResult> {
  const source = await resolveTileSource(spec);
  if (!source) return { buildings: [], tileCount: 0 };
  const fallbackZoom = Math.min(
    NAV_BUILDING_TILE_ZOOM,
    source.maxzoom !== undefined && Number.isFinite(source.maxzoom)
      ? Math.max(0, Math.floor(source.maxzoom))
      : NAV_BUILDING_TILE_ZOOM,
  );
  const coords = getNavBuildingTileCoords(query, fallbackZoom);
  if (coords.length === 0) return { buildings: [], tileCount: 0 };

  const templates = source.tiles;
  const urls = coords.map((coord) => {
    const template = templates[(coord.x + coord.y) % templates.length] ?? templates[0];
    return template
      .replace(/\{z\}/g, String(coord.z))
      .replace(/\{x\}/g, String(coord.x))
      .replace(/\{y\}/g, String(coord.y));
  });
  const uniqueUrls = Array.from(new Set(urls));
  const tileBuildings = await Promise.all(
    coords.map((coord, index) => loadDecodedTile(urls[index], coord, spec.sourceLayer)),
  );
  return {
    buildings: tileBuildings.flat(),
    tileCount: uniqueUrls.length,
  };
}

/** Test-only cache reset. */
export function resetNavBuildingTileCachesForTests(): void {
  tileSourceCache.clear();
  tileFeaturesCache.clear();
  tileFailureUntil.clear();
}
