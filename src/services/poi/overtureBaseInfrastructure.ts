import { PMTiles } from 'pmtiles';
import { VectorTile } from '@mapbox/vector-tile';
import Pbf from 'pbf';
import {
  OVERTURE_RELEASE,
  OVERTURE_STAC_CATALOG_URL,
  overturePmtilesUrl,
} from '../../constants/config';
import { polygonCentroid } from '../../utils/pointInPolygon';
import { throwIfAborted, withSourceTimeout, withTimeout } from '../search/abortUtils';
import { isFeatureEnabled } from '../config/remoteConfig';
import type { OsmPoi } from './osmFetcher';

/**
 * Online Overture `base` theme lookup (hosted `base.pmtiles` archive).
 *
 * Covers two gaps in the keyless/no-pack experience:
 *  - EV charging stations: Open Charge Map needs an API key, and local OSM POIs
 *    need a downloaded pack. Overture's infrastructure layer carries charging
 *    stations with operator/capacity/socket tags from the same tile.
 *  - Transit stops: the Overpass stop search only queries railway
 *    station/halt/stop, so bus stops and platforms are invisible when OTP/local
 *    route lines are unavailable. Overture's infrastructure layer includes
 *    them under `subtype=transit`.
 *
 * The infrastructure layer only exists at zoom 13 in Overture's archive (z9–12
 * carry land/water only). One z13 tile is 5–8 MB, so lookups fetch exactly the
 * single tile containing the anchor point and cache it in memory for the
 * session; callers only invoke this as a fallback when cheaper sources are
 * empty. Nothing is shipped offline — region packs keep their OSM index.
 */

const BASE_TILE_ZOOM = 13;
const MAX_TILE_FEATURE_CACHE_ENTRIES = 8;
const TILE_FETCH_TIMEOUT_MS = 10_000;
const STAC_FETCH_TIMEOUT_MS = 4_000;
const OVERTURE_RELEASE_RE = /^\d{4}-\d{2}-\d{2}\.\d+$/;

/** Overture maps `class` for transit infrastructure when `subtype=transit`. */
const TRANSIT_STOP_CLASSES = new Set([
  'bus_stop',
  'bus_station',
  'stop_position',
  'platform',
  'railway_station',
  'subway_station',
  'tram_stop',
  'light_rail_station',
  'monorail_station',
  'ferry_terminal',
  'aerialway_station',
]);

export interface OvertureBaseFeature {
  id: string;
  className: string;
  subtype?: string;
  name?: string;
  lat: number;
  lng: number;
  /** Parsed `source_tags` (OSM key/value pairs as strings). */
  tags: Record<string, string>;
  distanceMeters?: number;
}

export interface OvertureFeatureFilter {
  classes?: readonly string[];
  subtypes?: readonly string[];
  maxDistanceMeters?: number;
  limit?: number;
}

interface BaseLookupOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  limit?: number;
}

let basePmtilesUrl: string | null = null;
let resolvingBasePmtilesUrl: Promise<string | null> | null = null;
let pmtilesArchive: PMTiles | null = null;
let pmtilesArchiveUrl: string | null = null;
let resolvedTileZoom: number | null = null;
const tileFeatureCache = new Map<string, Promise<OvertureBaseFeature[]>>();

async function resolveBasePmtilesUrl(): Promise<string | null> {
  const override = process.env.EXPO_PUBLIC_OVERTURE_BASE_PM_TILES_URL;
  if (override) return override;
  if (basePmtilesUrl) return basePmtilesUrl;
  if (!resolvingBasePmtilesUrl) {
    resolvingBasePmtilesUrl = (async () => {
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
              basePmtilesUrl = overturePmtilesUrl(latest, 'base');
              return basePmtilesUrl;
            }
          }
        } finally {
          cleanup();
        }
      } catch {
        // STAC unavailable (offline / timeout) — fall through to the pinned URL.
      }
      basePmtilesUrl = overturePmtilesUrl(OVERTURE_RELEASE, 'base');
      return basePmtilesUrl;
    })();
  }
  return resolvingBasePmtilesUrl;
}

async function getPmtilesArchive(): Promise<PMTiles | null> {
  const url = await resolveBasePmtilesUrl();
  if (!url) return null;
  if (!pmtilesArchive || pmtilesArchiveUrl !== url) {
    pmtilesArchive = new PMTiles(url);
    pmtilesArchiveUrl = url;
    resolvedTileZoom = null;
    tileFeatureCache.clear();
  }
  return pmtilesArchive;
}

async function resolveTileZoom(archive: PMTiles): Promise<number> {
  if (resolvedTileZoom !== null) return resolvedTileZoom;
  try {
    const header = await withSourceTimeout(archive.getHeader(), TILE_FETCH_TIMEOUT_MS);
    if (typeof header?.maxZoom === 'number' && header.maxZoom >= 0) {
      // Infrastructure is only present at z13; if the archive has a lower max
      // zoom the decode returns no features rather than an empty HTTP 404.
      resolvedTileZoom = Math.min(BASE_TILE_ZOOM, header.maxZoom);
      return resolvedTileZoom;
    }
  } catch {
    // Header unavailable — fall back to the preferred zoom.
  }
  return BASE_TILE_ZOOM;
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

function parseNameObject(raw: unknown): string | undefined {
  if (raw && typeof raw === 'object') {
    return firstString((raw as { primary?: unknown }).primary);
  }
  return undefined;
}

function parseBaseName(props: Record<string, unknown>): string | undefined {
  const direct = firstString(props['@name']);
  const raw = props.names;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      return parseNameObject(JSON.parse(raw)) ?? direct;
    } catch {
      return direct;
    }
  }
  return parseNameObject(raw) ?? direct;
}

function tagToString(value: unknown): string | undefined {
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  return undefined;
}

/** Parse MVT `source_tags` (JSON string or object) into string key/values. */
export function parseOvertureSourceTags(raw: unknown): Record<string, string> {
  let parsed: unknown = raw;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const tags: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const stringValue = tagToString(value);
    if (stringValue !== undefined) tags[key] = stringValue;
  }
  return tags;
}

function geometryPoint(geometry: unknown): { lat: number; lng: number } | null {
  if (!geometry || typeof geometry !== 'object') return null;
  const { type, coordinates } = geometry as { type?: string; coordinates?: unknown };
  const coordPair = (value: unknown): { lat: number; lng: number } | null => {
    if (!Array.isArray(value) || value.length < 2) return null;
    const lng = Number(value[0]);
    const lat = Number(value[1]);
    return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
  };
  if (type === 'Point') return coordPair(coordinates);
  if (type === 'MultiPoint') {
    return Array.isArray(coordinates) ? coordPair(coordinates[0]) : null;
  }
  if (type === 'LineString') {
    return Array.isArray(coordinates) ? coordPair(coordinates[0]) : null;
  }
  if (type === 'MultiLineString') {
    const firstLine = Array.isArray(coordinates) ? coordinates[0] : null;
    return Array.isArray(firstLine) ? coordPair(firstLine[0]) : null;
  }
  return polygonCentroid(geometry);
}

/** Build one base infrastructure record from decoded geometry and MVT props. */
export function baseInfrastructureFeatureFromParts(
  geometry: unknown,
  props: Record<string, unknown>,
): OvertureBaseFeature | null {
  if (!geometry) return null;
  const point = geometryPoint(geometry);
  if (!point) return null;
  const className = firstString(props.class);
  if (!className) return null;
  const tags = parseOvertureSourceTags(props.source_tags);
  const subtype = firstString(props.subtype) ?? tags.subtype;
  const name = parseBaseName(props) ?? tags.name;
  const feature: OvertureBaseFeature = {
    id: firstString(props.id) ?? firstString(props['@id']) ?? '',
    className,
    lat: point.lat,
    lng: point.lng,
    tags,
  };
  if (subtype) feature.subtype = subtype;
  if (name) feature.name = name;
  return feature;
}

function distanceMetersBetween(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const earthRadius = 6_371_000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * earthRadius * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Filter features by class/subtype/radius, sorted nearest-first with distance set. */
export function selectNearbyFeatures(
  features: readonly OvertureBaseFeature[],
  lat: number,
  lng: number,
  filter: OvertureFeatureFilter = {},
): OvertureBaseFeature[] {
  const classSet = filter.classes ? new Set(filter.classes) : null;
  const subtypeSet = filter.subtypes ? new Set(filter.subtypes) : null;
  const maxDistance = filter.maxDistanceMeters ?? Number.POSITIVE_INFINITY;
  const limit = filter.limit ?? Number.POSITIVE_INFINITY;
  const matched: OvertureBaseFeature[] = [];
  for (const feature of features) {
    if (classSet && !classSet.has(feature.className)) continue;
    if (subtypeSet && (!feature.subtype || !subtypeSet.has(feature.subtype))) continue;
    const distanceMeters = distanceMetersBetween(lat, lng, feature.lat, feature.lng);
    if (distanceMeters > maxDistance) continue;
    matched.push({ ...feature, distanceMeters });
  }
  matched.sort((a, b) => (a.distanceMeters ?? 0) - (b.distanceMeters ?? 0));
  return matched.slice(0, limit);
}

function isChargingFeature(feature: OvertureBaseFeature): boolean {
  return feature.className === 'charging_station' || feature.tags['amenity'] === 'charging_station';
}

export function isTransitStopFeature(feature: OvertureBaseFeature): boolean {
  return feature.subtype === 'transit' && TRANSIT_STOP_CLASSES.has(feature.className);
}

/** Decode one MVT infrastructure layer into base feature records. Exported for tests. */
export function decodeOvertureInfrastructureLayer(
  tile: { data: ArrayBuffer | Uint8Array },
  z: number,
  x: number,
  y: number,
): OvertureBaseFeature[] {
  const bytes = tile.data instanceof Uint8Array ? tile.data : new Uint8Array(tile.data);
  const vectorTile = new VectorTile(new Pbf(bytes));
  const layer = vectorTile.layers.infrastructure;
  if (!layer) return [];
  const result: OvertureBaseFeature[] = [];
  for (let index = 0; index < layer.length; index++) {
    const feature = layer.feature(index);
    const geojson = feature.toGeoJSON(x, y, z) as GeoJSON.Feature;
    const geometry = geojson.geometry;
    if (!geometry) continue;
    const props = feature.properties as Record<string, unknown>;
    const decoded = baseInfrastructureFeatureFromParts(geometry, props);
    if (decoded) result.push(decoded);
  }
  return result;
}

async function fetchTileFeatures(
  zoom: number,
  x: number,
  y: number,
  signal?: AbortSignal,
  timeoutMs: number = TILE_FETCH_TIMEOUT_MS,
): Promise<OvertureBaseFeature[]> {
  const key = `${zoom}/${x}/${y}`;
  const cached = tileFeatureCache.get(key);
  if (cached) return cached;

  const archive = await getPmtilesArchive();
  if (!archive) return [];

  const promise = (async () => {
    throwIfAborted(signal);
    const tile = await withSourceTimeout(archive.getZxy(zoom, x, y), timeoutMs);
    if (!tile || !tile.data) {
      tileFeatureCache.delete(key);
      return [];
    }
    return decodeOvertureInfrastructureLayer(tile, zoom, x, y);
  })();

  tileFeatureCache.set(key, promise);
  if (tileFeatureCache.size > MAX_TILE_FEATURE_CACHE_ENTRIES) {
    const oldestKey = tileFeatureCache.keys().next().value;
    if (oldestKey) tileFeatureCache.delete(oldestKey);
  }
  try {
    return await promise;
  } catch (error) {
    tileFeatureCache.delete(key);
    throw error;
  }
}

/**
 * Fetch all base infrastructure features in the z13 tile containing (lat, lng)
 * and return those matching the Overture feature filter, nearest first.
 */
export async function lookupOvertureBaseFeatures(
  lat: number,
  lng: number,
  filter: OvertureFeatureFilter = {},
  opts?: BaseLookupOptions,
): Promise<OvertureBaseFeature[]> {
  if (!isFeatureEnabled('overturePlaces')) return [];
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85.05112878) return [];
  throwIfAborted(opts?.signal);
  const archive = await getPmtilesArchive();
  if (!archive) return [];
  const zoom = await resolveTileZoom(archive);
  const { x, y } = lngLatToTile(lng, lat, zoom);
  const features = await fetchTileFeatures(zoom, x, y, opts?.signal, opts?.timeoutMs);
  return selectNearbyFeatures(features, lat, lng, {
    ...filter,
    limit: filter.limit ?? opts?.limit ?? 100,
  });
}

/** EV charging stations from Overture base infrastructure, nearest first. */
export async function lookupOvertureChargingStationsNear(
  lat: number,
  lng: number,
  opts?: BaseLookupOptions,
): Promise<OvertureBaseFeature[]> {
  if (!isFeatureEnabled('overturePlaces')) return [];
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85.05112878) return [];
  throwIfAborted(opts?.signal);
  const archive = await getPmtilesArchive();
  if (!archive) return [];
  const zoom = await resolveTileZoom(archive);
  const { x, y } = lngLatToTile(lng, lat, zoom);
  const features = await fetchTileFeatures(zoom, x, y, opts?.signal, opts?.timeoutMs);
  return selectNearbyFeatures(features.filter(isChargingFeature), lat, lng, {
    limit: opts?.limit ?? 100,
  });
}

/** Named transit stops (bus/tram/rail/subway/ferry/platform) from Overture base. */
export async function lookupOvertureTransitStopsNear(
  lat: number,
  lng: number,
  opts?: BaseLookupOptions,
): Promise<OvertureBaseFeature[]> {
  if (!isFeatureEnabled('overturePlaces')) return [];
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85.05112878) return [];
  throwIfAborted(opts?.signal);
  const archive = await getPmtilesArchive();
  if (!archive) return [];
  const zoom = await resolveTileZoom(archive);
  const { x, y } = lngLatToTile(lng, lat, zoom);
  const features = await fetchTileFeatures(zoom, x, y, opts?.signal, opts?.timeoutMs);
  return selectNearbyFeatures(features.filter(isTransitStopFeature), lat, lng, {
    // A dense z13 tile can hold ~1,500 bus stops/platforms (SF); returning
    // all of them lets name search reach a rail station outside the nearest
    // 100 bus stops. Charging stations are far fewer and keep a lower default.
    limit: opts?.limit ?? 2_000,
  });
}

function stableNegativeId(value: string): number {
  // FNV-1a 32-bit -> negative range unique to Overture base synthetic POIs.
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return -((hash % 2_000_000_000) + 1);
}

/**
 * Convert an Overture charging station into the app's OsmPoi card shape so
 * the existing POI sheet renders fee/capacity/operator/socket tags with no
 * OCM lookup (the station has no OCM id, and the fallback is keyless).
 */
export function overtureChargingStationToOsmPoi(feature: OvertureBaseFeature): OsmPoi {
  const name = feature.name ?? feature.tags.name ?? 'EV Charging Station';
  return {
    id: stableNegativeId(`overture-base:${feature.id || `${feature.lat},${feature.lng}`}`),
    lat: feature.lat,
    lng: feature.lng,
    name,
    type: 'amenity',
    subtype: 'charging_station',
    tags: {
      ...feature.tags,
      amenity: 'charging_station',
      name,
      'polaris:source': 'overture_base',
      'overture:id': feature.id,
    },
  };
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

/**
 * Match transit stops by name query. Substring match, prefix matches first, then
 * nearest. Exported pure heuristic for tests.
 */
export function selectTransitStopMatches(
  features: readonly OvertureBaseFeature[],
  query: string,
  limit = 15,
): Array<{ name: string; lat: number; lon: number; subtype: string }> {
  const needle = normalizeText(query.trim());
  if (!needle) return [];
  const matched: Array<{
    name: string;
    lat: number;
    lon: number;
    subtype: string;
    prefix: boolean;
    distance: number;
  }> = [];
  for (const feature of features) {
    const name = feature.name ?? feature.tags.name;
    if (!name) continue;
    const haystack = normalizeText(name);
    if (!haystack.includes(needle)) continue;
    matched.push({
      name,
      lat: feature.lat,
      lon: feature.lng,
      subtype: feature.className,
      prefix: haystack.startsWith(needle),
      distance: feature.distanceMeters ?? Number.POSITIVE_INFINITY,
    });
  }
  matched.sort((a, b) => {
    if (a.prefix !== b.prefix) return a.prefix ? -1 : 1;
    return a.distance - b.distance;
  });
  // A station often has both a stop_position and a platform node a few metres
  // apart with the same name; show it once.
  const deduped: typeof matched = [];
  const seen = new Set<string>();
  for (const item of matched) {
    const key = `${normalizeText(item.name)}:${item.lat.toFixed(3)}:${item.lon.toFixed(3)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped.slice(0, limit).map(({ name, lat, lon, subtype }) => ({
    name,
    lat,
    lon,
    subtype,
  }));
}

/**
 * Search Overture base transit stops near (nearLat, nearLon) by name. Used as
 * a fallback when local/OTP/Overpass stop search returns nothing — the tile
 * only covers the anchor's ~5 km z13 cell. Never throws.
 */
export async function searchOvertureTransitStops(
  query: string,
  nearLat: number,
  nearLon: number,
  opts?: BaseLookupOptions & { limit?: number },
): Promise<Array<{ name: string; lat: number; lon: number; subtype: string }>> {
  try {
    const features = await lookupOvertureTransitStopsNear(nearLat, nearLon, opts);
    return selectTransitStopMatches(features, query, opts?.limit ?? 15);
  } catch {
    return [];
  }
}

/** Number of cached z13 base tiles — diagnostics only. */
export function overtureBaseCacheSize(): number {
  return tileFeatureCache.size;
}

export function resetOvertureBaseInfrastructureStateForTests(): void {
  basePmtilesUrl = null;
  resolvingBasePmtilesUrl = null;
  pmtilesArchive = null;
  pmtilesArchiveUrl = null;
  resolvedTileZoom = null;
  tileFeatureCache.clear();
}
