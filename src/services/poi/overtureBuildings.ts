import { PMTiles } from 'pmtiles';
import { VectorTile } from '@mapbox/vector-tile';
import Pbf from 'pbf';
import {
  OVERTURE_RELEASE,
  OVERTURE_STAC_CATALOG_URL,
  overturePmtilesUrl,
} from '../../constants/config';
import { polygonCentroid, pointInPolygonGeometry } from '../../utils/pointInPolygon';
import { throwIfAborted, withSourceTimeout, withTimeout } from '../search/abortUtils';
import { isFeatureEnabled } from '../config/remoteConfig';

/**
 * Online Overture buildings lookup (hosted `buildings.pmtiles` archive).
 *
 * Buildings are not shipped in region packs: a metro pack can hold millions
 * of footprints, so polygon geometry per region is far too large. Instead the
 * detail screen enriches a place with the Overture building containing its
 * coordinate (name, class, height, floors, roof metadata) using the same
 * PMTiles reader as places. When creating an OSM node for an Overture place the
 * supplied coordinate can be snapped to the containing building's centroid.
 */

const BUILDING_TILE_ZOOM = 14;
const MAX_TILE_FEATURE_CACHE_ENTRIES = 16;
const TILE_FETCH_TIMEOUT_MS = 8_000;
const STAC_FETCH_TIMEOUT_MS = 4_000;
const OVERTURE_RELEASE_RE = /^\d{4}-\d{2}-\d{2}\.\d+$/;

export interface OvertureBuildingInfo {
  id: string;
  name?: string;
  className?: string;
  subtype?: string;
  heightMeters?: number;
  floors?: number;
  roofShape?: string;
  roofColor?: string;
  facadeColor?: string;
  /** Area-weighted centroid of the building footprint. */
  centroid: { lat: number; lng: number };
}

interface RawBuilding {
  info: OvertureBuildingInfo;
  geometry: unknown;
  /** Footprint area used to prefer the most specific containing building. */
  area: number;
}

interface TileBuilding {
  info: OvertureBuildingInfo;
  geometry: unknown;
}

let buildingsPmtilesUrl: string | null = null;
let resolvingBuildingsPmtilesUrl: Promise<string | null> | null = null;
let pmtilesArchive: PMTiles | null = null;
let pmtilesArchiveUrl: string | null = null;
let resolvedTileZoom: number | null = null;
const tileBuildingCache = new Map<string, Promise<TileBuilding[]>>();

async function resolveBuildingsPmtilesUrl(): Promise<string | null> {
  const override = process.env.EXPO_PUBLIC_OVERTURE_BUILDINGS_PM_TILES_URL;
  if (override) return override;
  if (buildingsPmtilesUrl) return buildingsPmtilesUrl;
  if (!resolvingBuildingsPmtilesUrl) {
    resolvingBuildingsPmtilesUrl = (async () => {
      try {
        const { signal, cleanup } = withTimeout(undefined, STAC_FETCH_TIMEOUT_MS);
        try {
          const response = await fetch(OVERTURE_STAC_CATALOG_URL, {
            headers: { Accept: 'application/json' },
            signal,
          });
          if (response.ok) {
            const catalog: { latest?: unknown } = await response.json();
            const latest = catalog?.latest;
            if (typeof latest === 'string' && OVERTURE_RELEASE_RE.test(latest)) {
              buildingsPmtilesUrl = overturePmtilesUrl(latest, 'buildings');
              return buildingsPmtilesUrl;
            }
          }
        } finally {
          cleanup();
        }
      } catch {
        // STAC unavailable (offline / timeout) — fall through to the pinned URL.
      }
      buildingsPmtilesUrl = overturePmtilesUrl(OVERTURE_RELEASE, 'buildings');
      return buildingsPmtilesUrl;
    })();
  }
  return resolvingBuildingsPmtilesUrl;
}

async function getPmtilesArchive(): Promise<PMTiles | null> {
  const url = await resolveBuildingsPmtilesUrl();
  if (!url) return null;
  if (!pmtilesArchive || pmtilesArchiveUrl !== url) {
    pmtilesArchive = new PMTiles(url);
    pmtilesArchiveUrl = url;
    resolvedTileZoom = null;
    tileBuildingCache.clear();
  }
  return pmtilesArchive;
}

async function resolveTileZoom(archive: PMTiles): Promise<number> {
  if (resolvedTileZoom !== null) return resolvedTileZoom;
  try {
    const header = await withSourceTimeout(archive.getHeader(), TILE_FETCH_TIMEOUT_MS);
    if (typeof header?.maxZoom === 'number' && header.maxZoom >= 0) {
      resolvedTileZoom = Math.min(BUILDING_TILE_ZOOM, header.maxZoom);
      return resolvedTileZoom;
    }
  } catch {
    // Header unavailable — fall back to the preferred zoom.
  }
  return BUILDING_TILE_ZOOM;
}

function lngLatToTile(lng: number, lat: number, zoom: number): { x: number; y: number } {
  const tileCount = 2 ** zoom;
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const radians = (clampedLat * Math.PI) / 180;
  const mercator = (1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2;
  return {
    x: ((Math.floor(((lng + 180) / 360) * tileCount) % tileCount) + tileCount) % tileCount,
    y: Math.max(0, Math.min(tileCount - 1, Math.floor(mercator * tileCount))),
  };
}

function firstString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function firstNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function parseBuildingName(props: Record<string, unknown>): string | undefined {
  const direct = firstString(props['@name']);
  const raw = props.names;
  if (raw && typeof raw === 'object') {
    return firstString((raw as { primary?: unknown }).primary) ?? direct;
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed = JSON.parse(raw) as { primary?: unknown };
      return firstString(parsed.primary) ?? direct;
    } catch {
      return direct;
    }
  }
  return direct;
}

/** Build one building record from decoded GeoJSON geometry and MVT properties. */
export function buildingTileFeatureFromParts(
  geometry: unknown,
  props: Record<string, unknown>,
): TileBuilding | null {
  if (!geometry) return null;
  const centroid = polygonCentroid(geometry);
  if (!centroid) return null;
  const info: OvertureBuildingInfo = {
    id: firstString(props.id) ?? firstString(props['@id']) ?? '',
    centroid,
  };
  const name = parseBuildingName(props);
  if (name) info.name = name;
  const className = firstString(props.class);
  if (className) info.className = className;
  const subtype = firstString(props.subtype);
  if (subtype) info.subtype = subtype;
  const heightMeters = firstNumber(props.height);
  if (heightMeters !== undefined) info.heightMeters = heightMeters;
  const floors = firstNumber(props.num_floors);
  if (floors !== undefined) info.floors = floors;
  const roofShape = firstString(props.roof_shape);
  if (roofShape) info.roofShape = roofShape;
  const roofColor = firstString(props.roof_color);
  if (roofColor) info.roofColor = roofColor;
  const facadeColor = firstString(props.facade_color);
  if (facadeColor) info.facadeColor = facadeColor;
  return { info, geometry };
}

/** Pick the smallest building footprint containing (lat, lng). */
export function selectContainingBuilding(
  buildings: readonly TileBuilding[],
  lat: number,
  lng: number,
): TileBuilding | null {
  let best: RawBuilding | null = null;
  for (const building of buildings) {
    if (!pointInPolygonGeometry(building.geometry, lat, lng)) continue;
    const area = polygonArea(building.geometry);
    if (!best || area < best.area)
      best = { info: building.info, geometry: building.geometry, area };
  }
  return best ? { info: best.info, geometry: best.geometry } : null;
}

/** Decode one MVT building layer into raw building records. Exported for tests. */
export function decodeOvertureBuildingLayer(
  tile: { data: ArrayBuffer | Uint8Array },
  z: number,
  x: number,
  y: number,
): TileBuilding[] {
  const bytes = tile.data instanceof Uint8Array ? tile.data : new Uint8Array(tile.data);
  const vectorTile = new VectorTile(new Pbf(bytes));
  const layer = vectorTile.layers.building;
  if (!layer) return [];
  const result: TileBuilding[] = [];
  for (let index = 0; index < layer.length; index++) {
    const feature = layer.feature(index);
    const geojson = feature.toGeoJSON(x, y, z) as GeoJSON.Feature;
    const geometry = geojson.geometry;
    if (!geometry) continue;
    const props = feature.properties as Record<string, unknown>;
    const building = buildingTileFeatureFromParts(geometry, props);
    if (building) result.push(building);
  }
  return result;
}

function polygonArea(geometry: unknown): number {
  let geom: unknown = geometry;
  if (!geom || typeof geom !== 'object') return 0;
  const { type, coordinates } = geom as { type?: string; coordinates?: unknown };
  const ringArea = (ring: unknown): number => {
    if (!Array.isArray(ring) || ring.length < 3) return 0;
    let twiceArea = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [x0, y0] = ring[j] as [number, number];
      const [x1, y1] = ring[i] as [number, number];
      if (![x0, y0, x1, y1].every(Number.isFinite)) return 0;
      twiceArea += x0 * y1 - x1 * y0;
    }
    return Math.abs(twiceArea) / 2;
  };
  if (type === 'Polygon' && Array.isArray(coordinates)) return ringArea(coordinates[0]);
  if (type === 'MultiPolygon' && Array.isArray(coordinates)) {
    return coordinates.reduce(
      (total, polygon) => total + (Array.isArray(polygon) ? ringArea(polygon[0]) : 0),
      0,
    );
  }
  return 0;
}

async function fetchTileBuildings(
  zoom: number,
  x: number,
  y: number,
  signal?: AbortSignal,
  timeoutMs: number = TILE_FETCH_TIMEOUT_MS,
): Promise<TileBuilding[]> {
  const key = `${zoom}/${x}/${y}`;
  const cached = tileBuildingCache.get(key);
  if (cached) return cached;

  const archive = await getPmtilesArchive();
  if (!archive) return [];

  const promise = (async () => {
    throwIfAborted(signal);
    const tile = await withSourceTimeout(archive.getZxy(zoom, x, y), timeoutMs);
    if (!tile) {
      tileBuildingCache.delete(key);
      return [];
    }
    if (!tile.data) return [];
    return decodeOvertureBuildingLayer(tile, zoom, x, y);
  })();

  tileBuildingCache.set(key, promise);
  if (tileBuildingCache.size > MAX_TILE_FEATURE_CACHE_ENTRIES) {
    const oldestKey = tileBuildingCache.keys().next().value;
    if (oldestKey) tileBuildingCache.delete(oldestKey);
  }
  try {
    return await promise;
  } catch (error) {
    tileBuildingCache.delete(key);
    throw error;
  }
}

/**
 * Look up the Overture building containing (lat, lng). Returns null when no
 * building contains the point, the archive is unavailable, or the lookup times
 * out. Errors propagate so callers can choose to ignore or report them.
 */
export async function lookupOvertureBuildingAt(
  lat: number,
  lng: number,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<OvertureBuildingInfo | null> {
  if (!isFeatureEnabled('overturePlaces')) return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85.05112878) return null;
  throwIfAborted(opts?.signal);
  const archive = await getPmtilesArchive();
  if (!archive) return null;
  const zoom = await resolveTileZoom(archive);
  const { x, y } = lngLatToTile(lng, lat, zoom);
  const buildings = await fetchTileBuildings(zoom, x, y, opts?.signal, opts?.timeoutMs);
  return selectContainingBuilding(buildings, lat, lng)?.info ?? null;
}

/**
 * Snap a coordinate to the centroid of the Overture building containing it.
 * Returns null when no building contains the point or the lookup fails.
 */
export async function snapToOvertureBuildingCentroid(
  lat: number,
  lng: number,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<{ lat: number; lng: number } | null> {
  try {
    const building = await lookupOvertureBuildingAt(lat, lng, opts);
    return building ? building.centroid : null;
  } catch {
    return null;
  }
}

export function resetOvertureBuildingsStateForTests(): void {
  buildingsPmtilesUrl = null;
  resolvingBuildingsPmtilesUrl = null;
  pmtilesArchive = null;
  pmtilesArchiveUrl = null;
  resolvedTileZoom = null;
  tileBuildingCache.clear();
}
