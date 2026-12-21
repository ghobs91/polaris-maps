import { getDatabase } from '../database/init';
import { encode as geohashEncode } from '../../utils/geohash';
import {
  OVERTURE_PLACES_PM_TILES_URL,
  OVERTURE_STAC_CATALOG_URL,
  overturePmtilesUrl,
} from '../../constants/config';
import { PMTiles } from 'pmtiles';
import { VectorTile } from '@mapbox/vector-tile';
import Pbf from 'pbf';
import type { Place, PlaceCategory } from '../../models/poi';
import type { OverturePlace, OverturePlaceCollection } from '../../types/overture';
import type { SQLiteBindValue, SQLiteDatabase } from 'expo-sqlite';
import { throwIfAborted, withSourceTimeout, withTimeout } from '../search/abortUtils';
import { invalidateSearchCacheForBbox } from '../search/searchCache';
import { canonicalYelpListingUrl } from './externalRatings/yelpProvider';
import { isFeatureEnabled } from '../config/remoteConfig';
import { mapOvertureCategoryNameByRule } from './overtureCategoryMap';

/**
 * Minimum Overture existence confidence for keeping a place.
 * Overture documents `confidence` as the primary filter and recommends
 * ~0.95 for strict use; 0.5 keeps the cache usable for POI search while
 * dropping the large low-confidence tail (duplicates / suspect records).
 * Region bundle builders apply the same threshold.
 */
export const OVERTURE_MIN_CONFIDENCE = 0.5;

/** Preferred place-tile zoom; clamped to the archive header's `maxZoom` at runtime. */
const TILE_ZOOM = 15;
const MAX_TILE_FEATURE_CACHE_ENTRIES = 256;
/** Upper bound for a single PMTiles tile request (ms). */
const TILE_FETCH_TIMEOUT_MS = 8_000;
/** Upper bound for the STAC catalog lookup that resolves the current release. */
const STAC_FETCH_TIMEOUT_MS = 4_000;

/**
 * Hard cap on PMTiles range requests per Overture fetch.
 *
 * A street-level name search used to span 0.08° (~9 km) and request ~99 tiles
 * at z14, and the user-location box added ~130 more — 200+ range requests for
 * one keystroke. Queued against the platform's per-host connection limit, that
 * dominated time-to-first-result on a cold start and starved Photon/Overpass.
 * When a box needs more tiles than this, only the ones nearest its centre are
 * fetched: the wide search radius still applies to local FTS, Photon and
 * Overpass, while this source contributes nearby place freshness.
 */
const MAX_TILES_PER_FETCH = 16;

/** Tiles fetched in parallel; keeps a search from saturating the connection pool. */
const TILE_FETCH_CONCURRENCY = 6;

/** Maximum features materialised from one tile (dense urban tiles hold 40k+). */
const MAX_FEATURES_PER_TILE = 4_000;

/**
 * Features decoded between yields to the event loop. Decoding is synchronous
 * CPU work; a dense tile otherwise blocks the JS thread long enough for a tap
 * (e.g. selecting a search result while the camera loads a new viewport) to
 * look like a freeze.
 */
const DECODE_YIELD_EVERY = 250;

/** Resolve after the current event-loop turn, letting input handlers run. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Overall wall-clock budget for the tile phase of one Overture fetch (ms).
 * Individual tiles are already bounded; this caps the *source* so a run of
 * slow batches cannot hold the final (non-loading) search emission open.
 */
const TILE_FETCH_BUDGET_MS = 8_000;

let pmtilesArchive: PMTiles | null = null;
let pmtilesArchiveUrl: string | null = null;
/** PMTiles URL resolved this session (STAC latest, override, or pinned fallback). */
let resolvedPmtilesUrl: string | null = null;
let resolvingPmtilesUrl: Promise<string | null> | null = null;
/** Tile zoom resolved from the archive header, memoised per archive URL. */
let resolvedTileZoom: number | null = null;
const tileFeatureCache = new Map<string, Promise<OverturePlace[]>>();

/** `yyyy-mm-dd.x` release tag, e.g. `2026-09-23.1`. */
const OVERTURE_RELEASE_RE = /^\d{4}-\d{2}-\d{2}\.\d+$/;

/**
 * Resolve the PMTiles archive URL for this session. An explicit
 * `EXPO_PUBLIC_OVERTURE_PLACES_PM_TILES_URL` override wins (pinning or
 * self-hosting). Otherwise read Overture's STAC catalog for the current release
 * and fall back to the pinned {@link OVERTURE_PLACES_PM_TILES_URL} when the
 * lookup fails. Overture retires releases after ~60 days, so a hard-coded path
 * silently 404s/410s; the STAC lookup keeps the archive current. One lookup per
 * session; the result is memoised.
 */
async function resolvePmtilesUrl(): Promise<string | null> {
  const override = process.env.EXPO_PUBLIC_OVERTURE_PLACES_PM_TILES_URL;
  if (override) return override;
  if (resolvedPmtilesUrl) return resolvedPmtilesUrl;
  if (!resolvingPmtilesUrl) {
    resolvingPmtilesUrl = (async () => {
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
              resolvedPmtilesUrl = overturePmtilesUrl(latest);
              return resolvedPmtilesUrl;
            }
          }
        } finally {
          cleanup();
        }
      } catch {
        // STAC unavailable (offline / timeout) — fall through to the pinned URL.
      }
      resolvedPmtilesUrl = OVERTURE_PLACES_PM_TILES_URL || null;
      return resolvedPmtilesUrl;
    })();
  }
  return resolvingPmtilesUrl;
}

async function getPmtilesArchive(): Promise<PMTiles | null> {
  const url = await resolvePmtilesUrl();
  if (!url) return null;
  if (!pmtilesArchive || pmtilesArchiveUrl !== url) {
    pmtilesArchive = new PMTiles(url);
    pmtilesArchiveUrl = url;
    // Cached decoded tiles and the header-derived zoom belong to the previous
    // archive URL.
    resolvedTileZoom = null;
    tileFeatureCache.clear();
  }
  return pmtilesArchive;
}

function rememberTileFeatures(
  key: string,
  promise: Promise<OverturePlace[]>,
): Promise<OverturePlace[]> {
  tileFeatureCache.set(key, promise);
  if (tileFeatureCache.size > MAX_TILE_FEATURE_CACHE_ENTRIES) {
    const oldestKey = tileFeatureCache.keys().next().value;
    if (oldestKey) tileFeatureCache.delete(oldestKey);
  }
  return promise;
}

function lngToTileX(lng: number, zoom: number): number {
  const n = Math.pow(2, zoom);
  return Math.floor(((lng + 180) / 360) * n);
}

function latToTileY(lat: number, zoom: number): number {
  const latRad = (lat * Math.PI) / 180;
  const n = Math.pow(2, zoom);
  return Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n);
}

function getTileCoordsForBounds(
  south: number,
  west: number,
  north: number,
  east: number,
  zoom: number,
): Array<{ z: number; x: number; y: number }> {
  const minX = lngToTileX(west, zoom);
  const maxX = lngToTileX(east, zoom);
  const minY = latToTileY(north, zoom);
  const maxY = latToTileY(south, zoom);
  const coords: Array<{ z: number; x: number; y: number }> = [];

  for (let x = minX; x <= maxX; x++) {
    for (let y = minY; y <= maxY; y++) {
      coords.push({ z: zoom, x, y });
    }
  }

  return coords;
}

/** Squared tile-distance from a coordinate, used to order tiles centre-first. */
function tileDistanceSq(
  tile: { x: number; y: number },
  lat: number,
  lng: number,
  zoom: number,
): number {
  const span = 360 / Math.pow(2, zoom);
  const centerLng = (tile.x + 0.5) * span - 180;
  const centerLat =
    (Math.atan(Math.sinh(Math.PI * (1 - (2 * (tile.y + 0.5)) / Math.pow(2, zoom)))) * 180) /
    Math.PI;
  const dLng = (centerLng - lng) * Math.cos((lat * Math.PI) / 180);
  return dLng * dLng + (centerLat - lat) * (centerLat - lat);
}

/**
 * Pick the tiles to fetch for a box, capped at `maxTiles`.
 *
 * Tiles are requested at the archive's best zoom (smallest payload per tile).
 * When the box overflows the cap, the tiles nearest its centre are kept, so a
 * search never fans out unbounded and always covers the places closest to the
 * user rather than an arbitrary corner of the box.
 */
export function selectTilesForBounds(
  south: number,
  west: number,
  north: number,
  east: number,
  zoom: number,
  maxTiles: number = MAX_TILES_PER_FETCH,
): { zoom: number; tiles: Array<{ z: number; x: number; y: number }> } {
  const tiles = getTileCoordsForBounds(south, west, north, east, zoom);
  if (tiles.length <= maxTiles) return { zoom, tiles };

  const lat = (south + north) / 2;
  const lng = (west + east) / 2;
  return {
    zoom,
    tiles: tiles
      .sort((a, b) => tileDistanceSq(a, lat, lng, zoom) - tileDistanceSq(b, lat, lng, zoom))
      .slice(0, maxTiles),
  };
}

function isFeatureWithinBounds(
  feature: OverturePlace,
  south: number,
  west: number,
  north: number,
  east: number,
) {
  const [lng, lat] = feature.geometry.coordinates;
  return lat >= south && lat <= north && lng >= west && lng <= east;
}

function parseJsonProperty<T>(value: unknown): T | undefined {
  if (value == null) return undefined;
  if (typeof value === 'object') return value as T;
  if (typeof value !== 'string' || value.length === 0) return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

function toOvertureFeature(rawFeature: GeoJSON.Feature): OverturePlace | null {
  if (rawFeature.geometry?.type !== 'Point') return null;
  const properties = rawFeature.properties ?? {};
  const coordinates = rawFeature.geometry.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length < 2) return null;

  const id = String(properties.id ?? rawFeature.id ?? '');
  if (!id) return null;

  return {
    type: 'Feature',
    id,
    geometry: {
      type: 'Point',
      coordinates: [Number(coordinates[0]), Number(coordinates[1])],
    },
    properties: {
      id,
      version:
        typeof properties.version === 'number'
          ? properties.version
          : typeof properties.version === 'string'
            ? Number(properties.version)
            : undefined,
      names: parseJsonProperty(properties.names),
      // `categories` was removed from the places schema in the v2.0.0
      // (September 2026) release; parsed only for older region packs.
      categories: parseJsonProperty(properties.categories),
      basic_category:
        typeof properties.basic_category === 'string' ? properties.basic_category : undefined,
      taxonomy: parseJsonProperty(properties.taxonomy),
      confidence:
        typeof properties.confidence === 'number'
          ? properties.confidence
          : typeof properties.confidence === 'string'
            ? Number(properties.confidence)
            : undefined,
      websites: parseJsonProperty(properties.websites),
      socials: parseJsonProperty(properties.socials),
      emails: parseJsonProperty(properties.emails),
      phones: parseJsonProperty(properties.phones),
      brand: parseJsonProperty(properties.brand),
      addresses: parseJsonProperty(properties.addresses),
      sources: parseJsonProperty(properties.sources),
      operating_status:
        typeof properties.operating_status === 'string'
          ? (properties.operating_status as any)
          : undefined,
    },
  };
}

async function fetchTileFeatures(z: number, x: number, y: number): Promise<OverturePlace[]> {
  const cacheKey = `${z}/${x}/${y}`;
  const cached = tileFeatureCache.get(cacheKey);
  if (cached) return cached;

  const archive = await getPmtilesArchive();
  if (!archive) return [];

  const promise = (async () => {
    // PMTiles fetches have no built-in timeout; bound them so a single slow
    // tile cannot hold the whole search open.
    const tile = await withSourceTimeout(archive.getZxy(z, x, y), TILE_FETCH_TIMEOUT_MS);
    if (!tile) {
      // Timed out (or no tile at this zoom) — do not remember this as "no
      // places", or a transient network stall would poison the tile for the
      // rest of the session.
      tileFeatureCache.delete(cacheKey);
      return [];
    }
    if (!tile.data) return [];

    const bytes = tile.data instanceof Uint8Array ? tile.data : new Uint8Array(tile.data);
    const vectorTile = new VectorTile(new Pbf(bytes));
    const layer = vectorTile.layers.place;
    if (!layer) return [];

    // Dense urban tiles hold tens of thousands of features. Sample evenly
    // across the tile instead of materialising every feature, keeping decode
    // cost and retained cache memory bounded.
    const step = Math.max(1, Math.ceil(layer.length / MAX_FEATURES_PER_TILE));
    const features: OverturePlace[] = [];
    let decoded = 0;
    for (let index = 0; index < layer.length; index += step) {
      const geojsonFeature = layer.feature(index).toGeoJSON(x, y, z) as GeoJSON.Feature;
      const overtureFeature = toOvertureFeature(geojsonFeature);
      if (overtureFeature) features.push(overtureFeature);
      if (features.length >= MAX_FEATURES_PER_TILE) break;
      // A handful of dense tiles decode for hundreds of milliseconds each. Yield
      // the JS thread periodically so touch/press handling still runs while a
      // viewport (or a newly selected place) loads its POIs.
      if (++decoded % DECODE_YIELD_EVERY === 0) await yieldToEventLoop();
    }
    return features;
  })();

  rememberTileFeatures(cacheKey, promise);

  try {
    return await promise;
  } catch (error) {
    tileFeatureCache.delete(cacheKey);
    throw error;
  }
}

export function resetOverturePmtilesStateForTests(): void {
  pmtilesArchive = null;
  pmtilesArchiveUrl = null;
  resolvedPmtilesUrl = null;
  resolvingPmtilesUrl = null;
  resolvedTileZoom = null;
  tileFeatureCache.clear();
}

export function overtureFeatureFromVectorTileGeoJSON(
  rawFeature: GeoJSON.Feature,
): OverturePlace | null {
  return toOvertureFeature(rawFeature);
}

/**
 * Resolve the tile zoom to request from Overture's archive. The published
 * `places.pmtiles` is capped at a lower zoom than {@link TILE_ZOOM} (currently
 * 14), and PMTiles `getZxy` returns `undefined` for `z > maxZoom` — so an
 * unclamped request silently yields no tiles. Clamping keeps points accurate
 * because features are filtered to the requested bbox after decoding.
 */
async function resolveTileZoom(archive: PMTiles): Promise<number> {
  if (resolvedTileZoom !== null) return resolvedTileZoom;
  try {
    const header = await withSourceTimeout(archive.getHeader(), TILE_FETCH_TIMEOUT_MS);
    if (typeof header?.maxZoom === 'number' && header.maxZoom >= 0) {
      resolvedTileZoom = Math.min(TILE_ZOOM, header.maxZoom);
      return resolvedTileZoom;
    }
  } catch {
    // Header unavailable — fall back to the preferred zoom. Per-tile fetches
    // below fail the same way and are handled individually.
  }
  return TILE_ZOOM;
}

/**
 * Fetch Overture Maps places for a bounding box from Overture-hosted PMTiles
 * and upsert them into the local SQLite cache. Returns the converted
 * Place objects.
 */
export async function fetchOverturePlaces(
  south: number,
  west: number,
  north: number,
  east: number,
  limit: number = 200,
  opts?: { signal?: AbortSignal },
): Promise<Place[]> {
  if (!isFeatureEnabled('overturePlaces')) return [];

  throwIfAborted(opts?.signal);

  const archive = await getPmtilesArchive();
  // The archive is the source's whole dataset: a failed STAC lookup or absent
  // URL is an infrastructure failure, not an empty region. Returning [] here
  // let one cold-start network blip negative-cache Overture as "answered with
  // zero places" for the next 60 s; a rejection keeps it retryable.
  if (!archive) throw new Error('Overture places archive unavailable');

  const zoom = await resolveTileZoom(archive);
  throwIfAborted(opts?.signal);

  const { tiles } = selectTilesForBounds(south, west, north, east, zoom);
  if (tiles.length === 0) return [];

  // Fetch in bounded batches so a search never opens one request per tile, and
  // stop starting new batches as soon as it is superseded or over budget. Tiles
  // already in flight still land in the tile cache for the next search.
  const deadline = Date.now() + TILE_FETCH_BUDGET_MS;
  const responses: OverturePlace[][] = [];
  let tilesAttempted = 0;
  let tileFetchFailures = 0;
  for (let i = 0; i < tiles.length; i += TILE_FETCH_CONCURRENCY) {
    throwIfAborted(opts?.signal);
    if (Date.now() >= deadline) break;
    const batch = tiles.slice(i, i + TILE_FETCH_CONCURRENCY);
    tilesAttempted += batch.length;
    const settled = await Promise.all(
      batch.map(({ z, x, y }) =>
        fetchTileFeatures(z, x, y).catch(() => {
          tileFetchFailures++;
          return [] as OverturePlace[];
        }),
      ),
    );
    responses.push(...settled);
  }
  // Every attempted tile request failed — an outage, not an empty area. Throw
  // so the failure stays uncached and the next keystroke retries the network.
  if (tilesAttempted > 0 && tileFetchFailures === tilesAttempted) {
    throw new Error(`Overture fetch failed: ${tileFetchFailures}/${tilesAttempted} tiles`);
  }
  // A superseded search skips the expensive SQLite upsert + FTS rebuild.
  throwIfAborted(opts?.signal);

  const featureMap = new Map<string, OverturePlace>();
  for (const features of responses) {
    if (!features.length) continue;
    for (const feature of features) {
      if (!isFeatureWithinBounds(feature, south, west, north, east)) continue;
      featureMap.set(feature.id, feature);
    }
  }

  if (featureMap.size === 0) return [];

  // Truncating in tile order biases the result set toward whichever corner was
  // iterated first; keep the places nearest the box centre instead so the
  // ranker sees the actual nearby candidates.
  const centerLat = (south + north) / 2;
  const centerLng = (west + east) / 2;
  const lngScale = Math.cos((centerLat * Math.PI) / 180);
  const places = [...featureMap.values()]
    .map(overtureFeatureToPlace)
    .filter((p): p is Place => p !== null)
    .sort((a, b) => {
      const aLat = a.lat - centerLat;
      const aLng = (a.lng - centerLng) * lngScale;
      const bLat = b.lat - centerLat;
      const bLng = (b.lng - centerLng) * lngScale;
      return aLat * aLat + aLng * aLng - (bLat * bLat + bLng * bLng);
    })
    .slice(0, limit);

  if (places.length > 0) {
    // The search-path upsert must not invalidate the cache entry the current
    // search is about to store (see upsertOverturePlaces).
    await upsertOverturePlaces(places, { invalidateSearchCache: false });
  }

  return places;
}

/**
 * Import Overture places from a pre-exported GeoJSON file (e.g. bundled
 * with a region download). Upserts into SQLite with source='overture'.
 */
export async function importOverturePlacesFromGeoJSON(
  geojson: OverturePlaceCollection,
): Promise<number> {
  const places = geojson.features.map(overtureFeatureToPlace).filter((p): p is Place => p !== null);

  if (places.length === 0) return 0;
  await upsertOverturePlaces(places);
  return places.length;
}

// ---------------------------------------------------------------------------
// Bulk place writes
// ---------------------------------------------------------------------------

/** `places` insert columns, shared by the Overture upsert paths. */
const PLACES_UPSERT_COLUMNS = `uuid, name, category, lat, lng, geohash8,
  address_street, address_city, address_state, address_postcode, address_country,
  addresses, phone, website, phones, websites, yelp, social_media, emails,
  alt_names, taxonomy, confidence, overture_version, sources,
  brand_name, brand_wikidata, hours, avg_rating, review_count,
  status, source, author_pubkey, signature, created_at, updated_at`;

/** Column count for the place upsert; kept in sync with the column list above. */
const PLACES_COLUMN_COUNT = 35;

/** Rows per multi-row INSERT; 35 columns keeps us under SQLite's 999-variable cap. */
const PLACES_INSERT_ROWS = 24;

/** Serialise a non-empty array/object as JSON, or null when absent/empty. */
function jsonOrNull(value: unknown): string | null {
  if (value == null) return null;
  if (Array.isArray(value) && value.length === 0) return null;
  return JSON.stringify(value);
}

/** Map a `Place` to its `PLACES_UPSERT_COLUMNS` bind values (order matters). */
function placeToInsertParams(p: Place): SQLiteBindValue[] {
  return [
    p.uuid,
    p.name,
    p.category,
    p.lat,
    p.lng,
    p.geohash8,
    p.addressStreet ?? null,
    p.addressCity ?? null,
    p.addressState ?? null,
    p.addressPostcode ?? null,
    p.addressCountry ?? null,
    jsonOrNull(p.addresses),
    p.phone ?? null,
    p.website ?? null,
    jsonOrNull(p.phones),
    jsonOrNull(p.websites),
    p.yelp ?? null,
    jsonOrNull(p.socials),
    jsonOrNull(p.emails),
    jsonOrNull(p.altNames),
    jsonOrNull(p.taxonomy),
    p.confidence ?? null,
    p.overtureVersion ?? null,
    jsonOrNull(p.sources),
    p.brandName ?? null,
    p.brandWikidata ?? null,
    p.hours ?? null,
    p.avgRating ?? null,
    p.reviewCount ?? 0,
    p.status,
    p.source,
    p.authorPubkey,
    p.signature,
    p.createdAt,
    p.updatedAt,
  ];
}

/**
 * Serialize exclusive place writes.
 *
 * An exclusive transaction opens a *second* SQLite connection to the same file.
 * A search-driven Overture upsert and the viewport POI reload that selecting a
 * result triggers can therefore both BEGIN on different connections and block
 * on each other's write lock — the UI appears frozen while the lock wait ticks.
 * Queue the writes so only one exclusive transaction is open at a time.
 */
let placeWriteChain: Promise<unknown> = Promise.resolve();

async function withPlaceWriteTransaction(
  task: (txn: SQLiteDatabase) => Promise<void>,
): Promise<void> {
  const run = placeWriteChain.then(async () => {
    const db = await getDatabase();
    await db.withExclusiveTransactionAsync(task);
  });
  placeWriteChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * Upsert places from an async source (e.g. a region SQLite bundle) in bounded
 * chunks. Runs one short transaction per yielded batch so other database work
 * is never blocked for the whole import, and leaves the `places_fts` triggers
 * enabled so the index is maintained automatically. Returns rows written.
 */
export async function upsertPlacesInBatches(
  batches: AsyncIterable<readonly Place[]>,
): Promise<number> {
  const db = await getDatabase();
  const rowPlaceholders = `(${Array(PLACES_COLUMN_COUNT).fill('?').join(', ')})`;
  let written = 0;

  for await (const batch of batches) {
    if (batch.length === 0) continue;
    await withPlaceWriteTransaction(async (txn) => {
      for (let i = 0; i < batch.length; i += PLACES_INSERT_ROWS) {
        const chunk = batch.slice(i, i + PLACES_INSERT_ROWS);
        await txn.runAsync(
          `INSERT INTO places (${PLACES_UPSERT_COLUMNS})
           VALUES ${chunk.map(() => rowPlaceholders).join(', ')}
           ON CONFLICT(uuid) DO UPDATE SET
             name = excluded.name,
             category = excluded.category,
             lat = excluded.lat,
             lng = excluded.lng,
             geohash8 = excluded.geohash8,
             address_street = COALESCE(excluded.address_street, places.address_street),
             address_city = COALESCE(excluded.address_city, places.address_city),
             address_state = COALESCE(excluded.address_state, places.address_state),
             address_postcode = COALESCE(excluded.address_postcode, places.address_postcode),
             address_country = COALESCE(excluded.address_country, places.address_country),
             addresses = COALESCE(excluded.addresses, places.addresses),
             phone = COALESCE(excluded.phone, places.phone),
             website = COALESCE(excluded.website, places.website),
             phones = COALESCE(excluded.phones, places.phones),
             websites = COALESCE(excluded.websites, places.websites),
             yelp = COALESCE(excluded.yelp, places.yelp),
             social_media = COALESCE(excluded.social_media, places.social_media),
             emails = COALESCE(excluded.emails, places.emails),
             alt_names = COALESCE(excluded.alt_names, places.alt_names),
             taxonomy = COALESCE(excluded.taxonomy, places.taxonomy),
             confidence = COALESCE(excluded.confidence, places.confidence),
             overture_version = COALESCE(excluded.overture_version, places.overture_version),
             sources = COALESCE(excluded.sources, places.sources),
             brand_name = COALESCE(excluded.brand_name, places.brand_name),
             brand_wikidata = COALESCE(excluded.brand_wikidata, places.brand_wikidata),
             status = excluded.status,
             updated_at = excluded.updated_at`,
          chunk.flatMap(placeToInsertParams),
        );
      }
    });
    written += batch.length;
  }

  // Consistency guard: the triggers keep FTS in sync, but recover if the index
  // ever diverged (e.g. an interrupted earlier write).
  const [placesCount, ftsCount] = await Promise.all([
    db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM places'),
    db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM places_fts'),
  ]);
  if ((placesCount?.n ?? 0) !== (ftsCount?.n ?? 0)) {
    await db.execAsync(`INSERT INTO places_fts(places_fts) VALUES('rebuild')`);
  }

  return written;
}

// ---------------------------------------------------------------------------
// Overture category → Polaris PlaceCategory mapping
// ---------------------------------------------------------------------------

const CATEGORY_MAP: Record<string, PlaceCategory> = {
  // Food & drink
  restaurant: 'restaurant',
  asian_restaurant: 'restaurant',
  chinese_restaurant: 'restaurant',
  italian_restaurant: 'restaurant',
  mexican_restaurant: 'restaurant',
  japanese_restaurant: 'restaurant',
  indian_restaurant: 'restaurant',
  thai_restaurant: 'restaurant',
  french_restaurant: 'restaurant',
  american_restaurant: 'restaurant',
  pizza_restaurant: 'restaurant',
  seafood_restaurant: 'restaurant',
  steakhouse: 'restaurant',
  sushi_restaurant: 'restaurant',
  burger_restaurant: 'restaurant',
  barbecue_restaurant: 'restaurant',
  cafe: 'cafe',
  coffee_shop: 'cafe',
  tea_house: 'cafe',
  bar: 'bar',
  pub: 'bar',
  wine_bar: 'bar',
  cocktail_bar: 'bar',
  brewery: 'bar',
  bakery: 'bakery',
  fast_food_restaurant: 'fast_food',
  fast_food: 'fast_food',
  deli: 'deli',
  delicatessen: 'deli',
  sandwich_shop: 'deli',
  bagel_shop: 'deli',
  ice_cream_shop: 'cafe',

  // Shopping
  grocery_store: 'grocery',
  supermarket: 'supermarket',
  convenience_store: 'convenience',
  clothing_store: 'clothing',
  electronics_store: 'electronics',
  hardware_store: 'hardware',
  bookstore: 'bookstore',
  book_store: 'bookstore',
  florist: 'other',
  furniture_store: 'other',
  jewelry_store: 'other',
  pet_store: 'other',
  sporting_goods_store: 'other',
  toy_store: 'other',
  variety_store: 'other',
  department_store: 'other',
  discount_store: 'other',
  home_goods_store: 'other',
  office_supply_store: 'other',
  pawn_shop: 'other',
  thrift_store: 'other',
  vape_shop: 'other',
  tobacco_shop: 'other',
  liquor_store: 'other',
  candy_store: 'other',
  cheese_shop: 'other',
  chocolate_shop: 'other',
  coffee_store: 'cafe',
  craft_store: 'other',
  fabric_store: 'other',
  fishing_store: 'other',
  garden_center: 'other',
  gift_shop: 'other',
  gun_shop: 'other',
  hobby_shop: 'other',
  kitchen_store: 'other',
  luggage_store: 'other',
  mattress_store: 'other',
  music_store: 'other',
  outdoor_store: 'other',
  paint_store: 'other',
  party_store: 'other',
  perfume_store: 'other',
  pool_store: 'other',
  rug_store: 'other',
  sewing_shop: 'other',
  shoe_store: 'clothing',
  spa: 'hair_salon',
  supplement_store: 'other',
  surf_shop: 'other',
  tailor: 'other',
  tile_store: 'other',
  trophy_shop: 'other',
  uniform_store: 'clothing',
  vitamin_store: 'other',
  watch_store: 'other',
  wine_store: 'other',

  // Health
  pharmacy: 'pharmacy',
  drugstore: 'pharmacy',
  hospital: 'hospital',
  medical_center: 'hospital',
  clinic: 'clinic',
  doctor: 'clinic',
  dentist: 'dentist',
  chiropractor: 'clinic',
  optometrist: 'clinic',
  physical_therapist: 'clinic',
  psychologist: 'clinic',
  surgeon: 'clinic',
  urgent_care: 'clinic',
  veterinary_clinic: 'other',
  acupuncture: 'clinic',
  allergist: 'clinic',
  cardiologist: 'clinic',
  dermatologist: 'clinic',
  endocrinologist: 'clinic',
  gastroenterologist: 'clinic',
  general_practitioner: 'clinic',
  gynecologist: 'clinic',
  hematologist: 'clinic',
  immunologist: 'clinic',
  neurologist: 'clinic',
  oncologist: 'clinic',
  ophthalmologist: 'clinic',
  orthopedic_surgeon: 'clinic',
  otolaryngologist: 'clinic',
  pediatrician: 'clinic',
  podiatrist: 'clinic',
  psychiatrist: 'clinic',
  pulmonologist: 'clinic',
  radiologist: 'clinic',
  rheumatologist: 'clinic',
  urologist: 'clinic',

  // Finance
  bank: 'bank',
  atm: 'atm',
  post_office: 'post_office',
  accountant: 'other',
  financial_planner: 'other',
  insurance_agency: 'other',
  loan_agency: 'other',
  tax_preparation: 'other',
  investment_service: 'other',
  mortgage_broker: 'other',
  credit_union: 'bank',

  // Transport
  gas_station: 'gas_station',
  fuel_station: 'gas_station',
  ev_charging_station: 'ev_charging',
  parking: 'parking',
  parking_lot: 'parking',
  parking_garage: 'parking',
  airport: 'airport',
  bus_station: 'bus_station',
  bus_stop: 'bus_station',
  train_station: 'train_station',
  subway_station: 'train_station',
  car_dealer: 'other',
  car_rental: 'other',
  taxi_stand: 'other',
  bicycle_shop: 'other',
  motorcycle_dealer: 'other',
  truck_dealer: 'other',
  boat_dealer: 'other',
  rv_dealer: 'other',

  // Lodging
  hotel: 'hotel',
  motel: 'hotel',
  hostel: 'hostel',
  campground: 'campground',
  bed_and_breakfast: 'hotel',
  resort: 'hotel',
  apartment_building: 'other',
  condominium: 'other',

  // Education
  school: 'school',
  university: 'university',
  college: 'university',
  library: 'library',
  preschool: 'school',
  kindergarten: 'school',
  elementary_school: 'school',
  middle_school: 'school',
  high_school: 'school',
  language_school: 'school',
  driving_school: 'school',
  tutoring_service: 'school',
  music_school: 'school',
  art_school: 'school',
  dance_school: 'school',
  trade_school: 'school',
  vocational_school: 'school',

  // Recreation
  gym: 'gym',
  fitness_center: 'gym',
  park: 'park',
  playground: 'playground',
  swimming_pool: 'swimming_pool',
  movie_theater: 'cinema',
  cinema: 'cinema',
  museum: 'museum',
  theater: 'theater',
  performing_arts_theater: 'theater',
  sports_club: 'gym',
  yoga_studio: 'gym',
  pilates_studio: 'gym',
  martial_arts_school: 'gym',
  dance_studio: 'gym',
  bowling_alley: 'other',
  golf_course: 'other',
  tennis_club: 'other',
  skate_park: 'park',
  dog_park: 'park',
  community_center: 'other',
  recreation_center: 'other',
  arcade: 'other',
  amusement_park: 'other',
  aquarium: 'other',
  zoo: 'other',
  botanical_garden: 'park',
  nature_reserve: 'park',
  trail: 'park',
  beach: 'beach',
  mountain: 'mountain',
  viewpoint: 'viewpoint',
  observatory: 'other',
  planetarium: 'other',
  science_center: 'museum',
  art_gallery: 'museum',
  cultural_center: 'other',
  historical_landmark: 'other',
  monument: 'other',
  memorial: 'other',
  stadium: 'other',
  arena: 'other',
  racetrack: 'other',
  ski_resort: 'other',
  water_park: 'swimming_pool',

  // Services
  hair_salon: 'hair_salon',
  beauty_salon: 'hair_salon',
  barber_shop: 'hair_salon',
  laundry: 'laundry',
  laundromat: 'laundry',
  car_repair: 'car_repair',
  auto_repair: 'car_repair',
  car_wash: 'car_wash',
  nail_salon: 'hair_salon',
  spa_and_salon: 'hair_salon',
  day_spa: 'hair_salon',
  massage: 'hair_salon',
  tattoo_parlor: 'other',
  piercing_shop: 'other',
  tanning_salon: 'hair_salon',
  weight_loss_center: 'gym',
  counseling_service: 'other',
  employment_agency: 'other',
  event_planner: 'other',
  funeral_home: 'other',
  graphic_designer: 'other',
  interior_designer: 'other',
  lawyer: 'other',
  locksmith: 'other',
  moving_company: 'other',
  photographer: 'other',
  plumber: 'other',
  real_estate_agency: 'other',
  security_service: 'other',
  storage_facility: 'other',
  travel_agency: 'other',
  web_designer: 'other',
  wedding_planner: 'other',
  electrician: 'other',
  hvac_contractor: 'other',
  painter: 'other',
  roofer: 'other',
  carpenter: 'other',
  cleaning_service: 'other',
  pest_control: 'other',
  pool_service: 'other',
  tree_service: 'other',
  window_cleaning: 'other',

  // Public
  police_station: 'police',
  fire_station: 'fire_station',
  government_office: 'government',
  place_of_worship: 'place_of_worship',
  church: 'place_of_worship',
  mosque: 'place_of_worship',
  synagogue: 'place_of_worship',
  temple: 'place_of_worship',
  cemetery: 'cemetery',
  courthouse: 'government',
  city_hall: 'government',
  embassy: 'government',
  town_hall: 'government',
  public_bath: 'other',
  public_building: 'government',

  // Professional services
  advertising_agency: 'other',
  architectural_firm: 'other',
  consulting: 'other',
  engineering_firm: 'other',
  law_firm: 'other',
  marketing_agency: 'other',
  medical_office: 'clinic',
  notary: 'other',
  office: 'other',
  research_institute: 'other',
  software_company: 'other',
  translation_service: 'other',
  veterinary_service: 'other',

  // Food service
  catering: 'restaurant',
  food_court: 'restaurant',
  food_truck: 'fast_food',
  kitchen: 'restaurant',
  meal_delivery: 'restaurant',
  meal_takeaway: 'fast_food',
  restaurant_supply_store: 'other',

  // Other
  adult_entertainment: 'other',
  aquarium_shop: 'other',
  atm_lobby: 'atm',
  bail_bondsman: 'other',
  bank_equipment: 'other',
  bar_and_grill: 'bar',
  basement: 'other',
  beach_pavilion: 'other',
  bed_shop: 'other',
  beer_garden: 'bar',
  beer_store: 'other',
  bicycle_parking: 'parking',
  bicycle_rental: 'other',
  bistro: 'restaurant',
  blood_bank: 'hospital',
  boat_ramp: 'other',
  boat_storage: 'other',
  bookmaker: 'other',
  boot_camp: 'gym',
  brothel: 'other',
  buddhist_temple: 'place_of_worship',
  buffet: 'restaurant',
  building: 'other',
  butcher: 'other',
  cabin: 'other',
  cafe_ice_cream: 'cafe',
  camp_site: 'campground',
  car_sharing: 'other',
  caravan_site: 'campground',
  casino: 'other',
  castle: 'other',
  chalet: 'other',
  charity: 'other',
  childcare: 'other',
  childrens_cafe: 'cafe',
  church_cathedral: 'place_of_worship',
  clinic_urgent_care: 'clinic',
  clock: 'other',
  club: 'bar',
  coffee: 'cafe',
  college_arts: 'university',
  college_business: 'university',
  college_engineering: 'university',
  college_law: 'university',
  college_library: 'library',
  college_medical: 'university',
  college_public: 'university',
  college_science: 'university',
  commercial: 'other',
  communications_tower: 'other',
  community_centre: 'other',
  compact_disc: 'other',
  computer: 'other',
  confectionery: 'other',
  construction_company: 'other',
  consulate: 'government',
  convenience: 'convenience',
  copyshop: 'other',
  crafts: 'other',
  crematorium: 'other',
  cross: 'other',
  cycling: 'other',
  dairy: 'other',
  dance: 'gym',
  dangerous_area: 'other',
  day_care: 'other',
  defibrillator: 'other',
  dell: 'other',
  dentist_orthodontics: 'dentist',
  desert: 'other',
  disco: 'bar',
  dive_centre: 'other',
  doctors: 'clinic',
  dog_walking: 'other',
  drinking_water: 'other',
  driving_range: 'other',
  dry_cleaning: 'laundry',
  e_bike_rental: 'other',
  educational_institution: 'school',
  emergency_phone: 'other',
  energy_supplier: 'other',
  estate_agent: 'other',
  excrement_baskets: 'other',
  exhibition_centre: 'other',
  factory: 'other',
  ferry_terminal: 'other',
  fishing: 'other',
  flea_market: 'other',
  floating_home: 'other',
  fountain: 'other',
  free_flying: 'other',
  fuel: 'gas_station',
  gambling: 'other',
  garage: 'parking',
  garden: 'park',
  gas_canister: 'other',
  gate: 'other',
  generator: 'other',
  geothermal: 'other',
  gift: 'other',
  golf: 'other',
  goods: 'other',
  government: 'government',
  grave_yard: 'cemetery',
  grit_bin: 'other',
  guest_house: 'hotel',
  gymnasium: 'gym',
  hackerspace: 'other',
  hall: 'other',
  hamlet: 'other',
  hangar: 'other',
  health: 'clinic',
  hearing_aids: 'other',
  helipad: 'other',
  hifi: 'other',
  hinduist_temple: 'place_of_worship',
  historical: 'other',
  home_improvement: 'other',
  horse_riding: 'other',
  hospice: 'hospital',
  hotel_chain: 'hotel',
  house: 'other',
  houseboat: 'other',
  hunting_stand: 'other',
  hvac: 'other',
  ice_cream: 'cafe',
  ice_rink: 'other',
  internet_cafe: 'cafe',
  island: 'other',
  jainist_temple: 'place_of_worship',
  jetty: 'other',
  jewelry: 'other',
  jungle: 'other',
  karaoke: 'other',
  kissing: 'other',
  laboratory: 'other',
  lake: 'other',
  land: 'other',
  landfill: 'other',
  layer: 'other',
  leisure: 'other',
  level_crossing: 'other',
  library_public: 'library',
  life_ring: 'other',
  lift_gate: 'other',
  lighting: 'other',
  lighthouse: 'other',
  liquor: 'other',
  listing: 'other',
  lock: 'other',
  lodging: 'hotel',
  log: 'other',
  love_hotel: 'hotel',
  mall: 'other',
  manor: 'other',
  marina: 'other',
  marketplace: 'other',
  mast: 'other',
  meadow: 'other',
  medical: 'clinic',
  military: 'other',
  mine: 'other',
  miniature_golf: 'other',
  mobile_home: 'other',
  money_transfer: 'other',
  monastery: 'place_of_worship',
  motorway_junction: 'other',
  mountain_pass: 'other',
  museum_art: 'museum',
  museum_history: 'museum',
  museum_science: 'museum',
  music: 'other',
  music_venue: 'theater',
  musical_instrument: 'other',
  natural: 'other',
  newsagent: 'other',
  nightclub: 'bar',
  nursing_home: 'hospital',
  nutrition_supplements: 'other',
  nursing: 'hospital',
  oneway: 'other',
  orchard: 'other',
  outdoor: 'other',
  paint: 'other',
  palace: 'other',
  parking_entrance: 'parking',
  parking_space: 'parking',
  park_ride: 'parking',
  peak: 'mountain',
  pedestrian: 'other',
  perfumery: 'other',
  pet: 'other',
  pet_grooming: 'other',
  photo_booth: 'other',
  picnic_site: 'park',
  pier: 'other',
  pipeline: 'other',
  place: 'other',
  plant: 'other',
  plaque: 'other',
  platform: 'other',
  playroom: 'playground',
  pond: 'other',
  pool: 'swimming_pool',
  post_box: 'post_office',
  power_plant: 'other',
  power_substation: 'other',
  power_tower: 'other',
  prison: 'other',
  public_bookcase: 'library',
  quarry: 'other',
  railway: 'train_station',
  ranger_station: 'other',
  rapid: 'other',
  recycling: 'other',
  reef: 'other',
  refugee_camp: 'other',
  religious: 'place_of_worship',
  research: 'other',
  residential: 'other',
  retail: 'other',
  river: 'other',
  rock: 'other',
  roller_coaster: 'other',
  ruins: 'other',
  rural: 'other',
  saddle: 'other',
  salon: 'hair_salon',
  salt_pond: 'other',
  sand: 'other',
  sauna: 'hair_salon',
  scree: 'other',
  scrub: 'other',
  scuba_diving: 'other',
  second_hand: 'other',
  shelter: 'other',
  shoemaker: 'other',
  shop: 'other',
  shower: 'other',
  shrine: 'place_of_worship',
  sink: 'other',
  ski: 'other',
  skin_care: 'hair_salon',
  slaughterhouse: 'other',
  slipway: 'other',
  social_facility: 'other',
  spring: 'other',
  stage: 'other',
  station: 'train_station',
  statue: 'other',
  stone: 'other',
  storage_rental: 'other',
  store: 'other',
  street_lamp: 'other',
  studio: 'other',
  submerged: 'other',
  summit: 'mountain',
  swimming_area: 'swimming_pool',
  swing_gate: 'other',
  tailors: 'other',
  taoist_temple: 'place_of_worship',
  tavern: 'bar',
  tax_advisor: 'other',
  taxi: 'other',
  tea: 'cafe',
  telemarketing: 'other',
  telephone: 'other',
  telescope: 'other',
  tennis: 'other',
  terminal: 'other',
  theme_park: 'other',
  ticket_validator: 'other',
  tidal_channel: 'other',
  tobacco: 'other',
  toilets: 'other',
  toll_booth: 'other',
  tomb: 'cemetery',
  tower: 'other',
  townhall: 'government',
  toys: 'other',
  track: 'other',
  trade: 'other',
  traffic_signals: 'other',
  trail_riding_station: 'other',
  tram_stop: 'bus_station',
  tree: 'other',
  tunnel: 'other',
  urban: 'other',
  valley: 'other',
  vehicle_inspection: 'other',
  veterinary: 'other',
  video: 'other',
  video_games: 'other',
  village: 'other',
  village_green: 'park',
  vineyard: 'other',
  volcano: 'other',
  waste_basket: 'other',
  waste_disposal: 'other',
  waste_transfer_station: 'other',
  water: 'other',
  water_point: 'other',
  water_slide: 'swimming_pool',
  water_tower: 'other',
  waterfall: 'other',
  waterway: 'other',
  waypoint: 'other',
  weather_station: 'other',
  wetland: 'other',
  whale_watching: 'other',
  windmill: 'other',
  works: 'other',
  yoga: 'gym',
};

/**
 * Map an Overture `basic_category` / `taxonomy` to a Polaris PlaceCategory.
 * The `categories` property was removed from the places schema in the September
 * 2026 (v2.0.0) release, so `taxonomy` is preferred; `categories` is still read
 * as a legacy fallback for region packs built from older releases.
 * Falls back to 'other'.
 */
/** Resolve one Overture category id: OPC overrides/rules, then legacy labels. */
function lookupCategoryName(name?: string | null): PlaceCategory | undefined {
  if (!name) return undefined;
  return CATEGORY_MAP[name] ?? mapOvertureCategoryNameByRule(name);
}

export function mapOvertureCategory(feature: OverturePlace): PlaceCategory {
  const props = feature.properties;

  // Try basic_category first (simplest, most accurate)
  const basic = lookupCategoryName(props.basic_category);
  if (basic) return basic;

  // Try taxonomy.primary
  const primary = lookupCategoryName(props.taxonomy?.primary);
  if (primary) return primary;

  // Walk taxonomy hierarchy from specific to broad (always passes through the
  // OPC basic category, which the map covers).
  if (props.taxonomy?.hierarchy) {
    for (let i = props.taxonomy.hierarchy.length - 1; i >= 0; i--) {
      const mapped = lookupCategoryName(props.taxonomy.hierarchy[i]);
      if (mapped) return mapped;
    }
  }

  // Legacy (pre-v2.0.0 data / region packs) still carry `categories`.
  const legacy = lookupCategoryName(props.categories?.primary);
  if (legacy) return legacy;

  return 'other';
}

/**
 * Map Overture operating_status to Polaris PlaceStatus.
 */
function mapStatus(status?: string): 'open' | 'closed_temporarily' | 'closed_permanently' {
  switch (status) {
    case 'temporarily_closed':
      return 'closed_temporarily';
    case 'permanently_closed':
      return 'closed_permanently';
    default:
      return 'open';
  }
}

/**
 * First web link that is a canonical Yelp business listing, or undefined.
 * Overture exposes Yelp listings via its `socials`/`websites` arrays.
 */
export function extractYelpListingUrl(
  links: readonly (string | undefined)[] | undefined,
): string | undefined {
  for (const link of links ?? []) {
    if (!link) continue;
    const canonical = canonicalYelpListingUrl(link.trim());
    if (canonical) return canonical;
  }
  return undefined;
}

/**
 * Convert a single Overture GeoJSON feature to a Polaris Place.
 * Returns null if the feature lacks required fields.
 */
export function overtureFeatureToPlace(feature: OverturePlace): Place | null {
  const props = feature.properties;
  const name = props.names?.primary;
  if (!name) return null;

  const [lng, lat] = feature.geometry.coordinates;
  if (lat == null || lng == null) return null;

  // Skip low-confidence places (Overture recommends confidence as the primary
  // filter; the low tail is dominated by duplicates and suspect records).
  if (props.confidence != null && props.confidence < OVERTURE_MIN_CONFIDENCE) return null;

  const addr = props.addresses?.[0];
  const addresses = props.addresses?.length
    ? props.addresses.map((a) => ({
        freeform: a.freeform ?? undefined,
        locality: a.locality ?? undefined,
        region: a.region ?? undefined,
        postcode: a.postcode ?? undefined,
        country: a.country ?? undefined,
      }))
    : undefined;
  const phones = props.phones?.filter((p): p is string => typeof p === 'string' && p.length > 0);
  const websites = props.websites?.filter(
    (w): w is string => typeof w === 'string' && w.length > 0,
  );
  const taxonomyTaxonomy = props.taxonomy;
  const taxonomy =
    taxonomyTaxonomy || props.basic_category
      ? {
          primary: taxonomyTaxonomy?.primary,
          hierarchy: taxonomyTaxonomy?.hierarchy,
          alternates: taxonomyTaxonomy?.alternates ?? taxonomyTaxonomy?.alternate,
          basicCategory: props.basic_category,
        }
      : undefined;
  const altNames = extractOvertureAltNames(feature);
  const now = Math.floor(Date.now() / 1000);

  return {
    uuid: props.id ?? feature.id,
    name,
    category: mapOvertureCategory(feature),
    lat,
    lng,
    geohash8: geohashEncode(lat, lng, 8),
    addressStreet: addr?.freeform ?? undefined,
    addressCity: addr?.locality ?? undefined,
    addressState: addr?.region ?? undefined,
    addressPostcode: addr?.postcode ?? undefined,
    addressCountry: addr?.country ?? undefined,
    addresses,
    phone: phones?.[0] ?? undefined,
    website: websites?.[0] ?? undefined,
    phones: phones?.length ? phones : undefined,
    websites: websites?.length ? websites : undefined,
    yelp: extractYelpListingUrl([...(props.socials ?? []), ...(props.websites ?? [])]),
    socials: props.socials?.length ? props.socials : undefined,
    emails: props.emails?.length ? props.emails : undefined,
    altNames,
    taxonomy,
    confidence: props.confidence,
    overtureVersion: props.version,
    sources: props.sources?.length ? props.sources : undefined,
    hours: undefined, // Overture doesn't include opening hours
    brandWikidata: props.brand?.wikidata ?? undefined,
    brandName: props.brand?.names?.primary ?? undefined,
    avgRating: undefined,
    reviewCount: 0,
    status: mapStatus(props.operating_status),
    source: 'overture',
    authorPubkey: '',
    signature: '',
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Collect alternate names for search: localized `names.common` values,
 * structured `names.rules[].value`, and `taxonomy.alternates`. Duplicates of
 * the primary name (case-insensitive) are dropped so the search index does not
 * double-weight the same token.
 */
export function extractOvertureAltNames(feature: OverturePlace): string[] | undefined {
  const props = feature.properties;
  const primary = props.names?.primary?.trim().toLowerCase();
  const raw: Array<string | undefined> = [];
  if (props.names?.common) raw.push(...Object.values(props.names.common));
  for (const rule of props.names?.rules ?? []) {
    if (rule && typeof rule === 'object' && 'value' in rule) {
      raw.push((rule as { value?: string }).value);
    }
  }
  raw.push(...(props.taxonomy?.alternates ?? props.taxonomy?.alternate ?? []));

  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of raw) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (key === primary || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out.length > 0 ? out : undefined;
}

// ---------------------------------------------------------------------------
// SQLite upsert
// ---------------------------------------------------------------------------

async function upsertOverturePlaces(
  places: Place[],
  opts?: { invalidateSearchCache?: boolean },
): Promise<void> {
  const db = await getDatabase();
  // SQLite variable limit is 999. With 35 columns per row, max ~28 rows per statement.
  // Use chunks of 24 rows to stay safely under the limit.
  const CHUNK_SIZE = PLACES_INSERT_ROWS;
  const colCount = PLACES_COLUMN_COUNT;

  interface FtsRow {
    rowid: number;
    uuid: string;
    name: string;
    brand_name: string | null;
    category: string;
    address_city: string | null;
  }

  await withPlaceWriteTransaction(async (txn) => {
    // Temporarily disable FTS triggers during the bulk upsert. Instead of a
    // full `rebuild` afterwards (O(table size) on every search that fetches
    // Overture tiles), FTS rows are maintained explicitly for exactly the
    // written rowids below.
    await txn.runAsync('DROP TRIGGER IF EXISTS places_fts_insert');
    await txn.runAsync('DROP TRIGGER IF EXISTS places_fts_update');

    for (let i = 0; i < places.length; i += CHUNK_SIZE) {
      const chunk = places.slice(i, i + CHUNK_SIZE);

      // Existing rows are needed to delete their old FTS entries (updates
      // would otherwise leave duplicate index rows behind).
      const uuidPlaceholders = chunk.map(() => '?').join(', ');
      const existing = await txn.getAllAsync<FtsRow>(
        `SELECT rowid, uuid, name, brand_name, category, address_city
         FROM places WHERE uuid IN (${uuidPlaceholders})`,
        chunk.map((p) => p.uuid),
      );
      const existingByUuid = new Map(existing.map((row) => [row.uuid, row]));

      const rowPlaceholders = `(${Array(colCount).fill('?').join(', ')})`;
      const placeholders = chunk.map(() => rowPlaceholders).join(', ');
      const params = chunk.flatMap(placeToInsertParams);

      const written = await txn.getAllAsync<FtsRow>(
        `INSERT INTO places (${PLACES_UPSERT_COLUMNS}) VALUES ${placeholders}
        ON CONFLICT(uuid) DO UPDATE SET
          name = excluded.name,
          category = excluded.category,
          address_street = COALESCE(excluded.address_street, places.address_street),
          address_city = COALESCE(excluded.address_city, places.address_city),
          address_state = COALESCE(excluded.address_state, places.address_state),
          address_postcode = COALESCE(excluded.address_postcode, places.address_postcode),
          address_country = COALESCE(excluded.address_country, places.address_country),
          addresses = COALESCE(excluded.addresses, places.addresses),
          phone = COALESCE(excluded.phone, places.phone),
          website = COALESCE(excluded.website, places.website),
          phones = COALESCE(excluded.phones, places.phones),
          websites = COALESCE(excluded.websites, places.websites),
          yelp = COALESCE(excluded.yelp, places.yelp),
          social_media = COALESCE(excluded.social_media, places.social_media),
          emails = COALESCE(excluded.emails, places.emails),
          alt_names = COALESCE(excluded.alt_names, places.alt_names),
          taxonomy = COALESCE(excluded.taxonomy, places.taxonomy),
          confidence = COALESCE(excluded.confidence, places.confidence),
          overture_version = COALESCE(excluded.overture_version, places.overture_version),
          sources = COALESCE(excluded.sources, places.sources),
          brand_name = COALESCE(excluded.brand_name, places.brand_name),
          brand_wikidata = COALESCE(excluded.brand_wikidata, places.brand_wikidata),
          status = excluded.status,
          updated_at = excluded.updated_at
        RETURNING rowid, uuid, name, brand_name, category, address_city`,
        params,
      );

      for (const row of written) {
        const previous = existingByUuid.get(row.uuid);
        if (previous) {
          await txn.runAsync(
            `INSERT INTO places_fts(places_fts, rowid, name, brand_name, category, address_city)
             VALUES ('delete', ?, ?, ?, ?, ?)`,
            [
              previous.rowid,
              previous.name,
              previous.brand_name,
              previous.category,
              previous.address_city,
            ],
          );
        }
        await txn.runAsync(
          `INSERT INTO places_fts(rowid, name, brand_name, category, address_city)
           VALUES (?, ?, ?, ?, ?)`,
          [row.rowid, row.name, row.brand_name, row.category, row.address_city],
        );
      }
    }
  });

  // Re-create the triggers for single-row inserts/updates.
  await db.execAsync(`
    CREATE TRIGGER IF NOT EXISTS places_fts_insert AFTER INSERT ON places BEGIN
      INSERT INTO places_fts(rowid, name, brand_name, category, address_city)
        VALUES (NEW.rowid, NEW.name, NEW.brand_name, NEW.category, NEW.address_city);
    END;
    CREATE TRIGGER IF NOT EXISTS places_fts_update AFTER UPDATE ON places BEGIN
      INSERT INTO places_fts(places_fts, rowid, name, brand_name, category, address_city)
        VALUES ('delete', OLD.rowid, OLD.name, OLD.brand_name, OLD.category, OLD.address_city);
      INSERT INTO places_fts(rowid, name, brand_name, category, address_city)
        VALUES (NEW.rowid, NEW.name, NEW.brand_name, NEW.category, NEW.address_city);
    END
  `);

  // Consistency guard: if the external-content index ever diverges (e.g. an
  // interrupted migration), recover once with a full rebuild.
  const [placesCount, ftsCount] = await Promise.all([
    db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM places'),
    db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM places_fts'),
  ]);
  if ((placesCount?.n ?? 0) !== (ftsCount?.n ?? 0)) {
    await db.execAsync(`INSERT INTO places_fts(places_fts) VALUES('rebuild')`);
  }

  // Region imports invalidate overlapping network caches so the next search
  // sees the freshly imported data. The search path opts out: it runs while a
  // search is in flight, and this bbox overlaps the very cache entries that
  // search is about to store — including Photon/Overpass results — which made
  // every keystroke refetch the network.
  if ((opts?.invalidateSearchCache ?? true) && places.length > 0) {
    let south = places[0].lat;
    let north = places[0].lat;
    let west = places[0].lng;
    let east = places[0].lng;
    for (const place of places) {
      if (place.lat < south) south = place.lat;
      if (place.lat > north) north = place.lat;
      if (place.lng < west) west = place.lng;
      if (place.lng > east) east = place.lng;
    }
    invalidateSearchCacheForBbox({ south, north, west, east });
  }
}
