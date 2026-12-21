import * as FileSystem from 'expo-file-system/legacy';
import * as SQLite from 'expo-sqlite';
import {
  importOverturePlacesFromGeoJSON,
  overtureFeatureToPlace,
  upsertPlacesInBatches,
} from '../poi/overtureFetcher';
import type { Place } from '../../models/poi';
import type { OverturePlace, OverturePlaceCollection } from '../../types/overture';

/**
 * Refuse to import extracts above this size. The GeoJSON importer reads the
 * whole document into memory (`readAsStringAsync` + `JSON.parse`), so an
 * oversized extract would risk OOM; use the prebuilt SQLite bundle instead.
 */
const MAX_OVERTURE_GEOJSON_BYTES = 64 * 1024 * 1024;

/** Rows read from the bundle SQLite per batch. */
const BUNDLE_BATCH_ROWS = 500;

/**
 * Import Overture Maps places bundled with a downloaded region.
 *
 * Looks for an `overture-places.geojson` file in the region directory
 * (produced by `scripts/generate-region-data.sh` step 5, or decompressed from
 * the catalog's `placesUrl` bundle) and upserts all valid features into the
 * local SQLite `places` table with source='overture'.
 *
 * Safe to call even if the file doesn't exist (returns 0).
 */
export async function importRegionOverturePlaces(regionDir: string): Promise<number> {
  const filePath = `${regionDir}overture-places.geojson`;

  const info = await FileSystem.getInfoAsync(filePath);
  if (!info.exists) return 0;

  const size = (info as { size?: number }).size;
  if (size != null && size > MAX_OVERTURE_GEOJSON_BYTES) {
    console.warn(
      `[regions] skipping Overture extract (${Math.round(size / 1_048_576)} MB ` +
        `> ${MAX_OVERTURE_GEOJSON_BYTES / 1_048_576} MB cap); ship a prebuilt SQLite bundle`,
    );
    return 0;
  }

  const raw = await FileSystem.readAsStringAsync(filePath);
  const geojson: OverturePlaceCollection = JSON.parse(raw);

  if (geojson.type !== 'FeatureCollection' || !Array.isArray(geojson.features)) {
    return 0;
  }

  return importOverturePlacesFromGeoJSON(geojson);
}

// ---------------------------------------------------------------------------
// Prebuilt SQLite bundle (memory-safe path for large regions)
// ---------------------------------------------------------------------------

/** One row of the bundle `places` table written by `build-region-bundle.sh`. */
interface OvertureBundleRow {
  id: string;
  name: string | null;
  basic_category: string | null;
  category_primary: string | null;
  taxonomy_primary: string | null;
  taxonomy_hierarchy: string | null;
  confidence: number | null;
  operating_status: string | null;
  lng: number;
  lat: number;
  addr_freeform: string | null;
  addr_locality: string | null;
  addr_region: string | null;
  addr_postcode: string | null;
  addr_country: string | null;
  phone: string | null;
  website: string | null;
  brand_wikidata: string | null;
  brand_name: string | null;
  // Optional enrichment columns (present in bundles built after the Overture
  // field-retention change; older bundles fall back to the flat columns).
  names_common?: string | null;
  names_rules?: string | null;
  taxonomy_alternates?: string | null;
  addresses?: string | null;
  phones?: string | null;
  websites?: string | null;
  emails?: string | null;
  socials?: string | null;
  sources?: string | null;
  overture_version?: number | null;
}

/** Legacy bundle columns, kept in sync with `build-region-bundle.sh`. */
const BUNDLE_COLUMNS_LEGACY = `id, name, basic_category, category_primary, taxonomy_primary,
  taxonomy_hierarchy, confidence, operating_status, lng, lat, addr_freeform,
  addr_locality, addr_region, addr_postcode, addr_country, phone, website,
  brand_wikidata, brand_name`;

/** Enriched bundle columns; preferred when the bundle has them. */
const BUNDLE_COLUMNS_ENRICHED = `${BUNDLE_COLUMNS_LEGACY},
  names_common, names_rules, taxonomy_alternates, addresses, phones, websites,
  emails, socials, sources, overture_version`;

/** Parse a JSON array/object column, returning the parsed value or undefined. */
function parseJson<T = unknown>(value: string | null | undefined): T | undefined {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

function parseJsonArray(value: string | null): string[] | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as string[]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Rebuild a minimal Overture feature from a flat bundle row so the shared
 * `overtureFeatureToPlace` mapping (category, status, confidence filter,
 * geohash) is reused rather than duplicated.
 */
function rowToOvertureFeature(row: OvertureBundleRow): OverturePlace {
  const properties: OverturePlace['properties'] = {
    id: row.id,
    confidence: row.confidence ?? undefined,
    operating_status:
      (row.operating_status as OverturePlace['properties']['operating_status']) ?? undefined,
    basic_category: row.basic_category ?? undefined,
    version: row.overture_version ?? undefined,
  };

  if (row.name) {
    const namesCommon = parseJson<Record<string, string>>(row.names_common);
    const namesRules = parseJson<NonNullable<OverturePlace['properties']['names']>['rules']>(
      row.names_rules,
    );
    properties.names = {
      primary: row.name,
      ...(namesCommon ? { common: namesCommon } : {}),
      ...(namesRules ? { rules: namesRules } : {}),
    };
  }
  if (row.category_primary) properties.categories = { primary: row.category_primary };
  const taxonomyAlternates = parseJsonArray(row.taxonomy_alternates ?? null);
  if (row.taxonomy_primary || row.taxonomy_hierarchy || taxonomyAlternates) {
    properties.taxonomy = {
      primary: row.taxonomy_primary ?? undefined,
      hierarchy: parseJsonArray(row.taxonomy_hierarchy),
      ...(taxonomyAlternates ? { alternates: taxonomyAlternates } : {}),
    };
  }
  const addresses = parseJson<NonNullable<OverturePlace['properties']['addresses']>>(row.addresses);
  if (addresses && addresses.length > 0) {
    properties.addresses = addresses;
  } else if (
    row.addr_freeform ||
    row.addr_locality ||
    row.addr_region ||
    row.addr_postcode ||
    row.addr_country
  ) {
    properties.addresses = [
      {
        freeform: row.addr_freeform ?? undefined,
        locality: row.addr_locality ?? undefined,
        region: row.addr_region ?? undefined,
        postcode: row.addr_postcode ?? undefined,
        country: row.addr_country ?? undefined,
      },
    ];
  }
  const phones = parseJsonArray(row.phones ?? null);
  const websites = parseJsonArray(row.websites ?? null);
  properties.phones = phones && phones.length > 0 ? phones : row.phone ? [row.phone] : undefined;
  properties.websites =
    websites && websites.length > 0 ? websites : row.website ? [row.website] : undefined;
  const emails = parseJsonArray(row.emails ?? null);
  if (emails && emails.length > 0) properties.emails = emails;
  const socials = parseJsonArray(row.socials ?? null);
  if (socials && socials.length > 0) properties.socials = socials;
  const sources = parseJson<NonNullable<OverturePlace['properties']['sources']>>(row.sources);
  if (sources && sources.length > 0) properties.sources = sources;
  if (row.brand_wikidata || row.brand_name) {
    properties.brand = {
      wikidata: row.brand_wikidata,
      names: row.brand_name ? { primary: row.brand_name } : undefined,
    };
  }

  return {
    type: 'Feature',
    id: row.id,
    geometry: { type: 'Point', coordinates: [row.lng, row.lat] },
    properties,
  };
}

/**
 * Import Overture places from a prebuilt SQLite bundle. Rows are paged and
 * mapped in bounded batches, so a region with hundreds of thousands of places
 * never needs the whole dataset in memory. Returns the number of places
 * written (after the shared validity/confidence filtering).
 */
export async function importRegionOverturePlacesFromSqlite(dbPath: string): Promise<number> {
  const src = await SQLite.openDatabaseAsync(dbPath, { enableChangeListener: false });
  try {
    const table = await src.getFirstAsync<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'places'",
    );
    if (!table) return 0;

    const countRow = await src.getFirstAsync<{ cnt: number }>('SELECT COUNT(*) AS cnt FROM places');
    const total = countRow?.cnt ?? 0;
    if (total === 0) return 0;

    // Prefer the enriched columns; older bundles keep working through the flat
    // column list (fall back on the first prepare error and stay there).
    let columns = BUNDLE_COLUMNS_ENRICHED;

    let offset = 0;
    async function* batches(): AsyncIterable<Place[]> {
      while (offset < total) {
        let rows: OvertureBundleRow[];
        try {
          rows = await src.getAllAsync<OvertureBundleRow>(
            `SELECT ${columns} FROM places LIMIT ? OFFSET ?`,
            [BUNDLE_BATCH_ROWS, offset],
          );
        } catch (err) {
          if (columns === BUNDLE_COLUMNS_LEGACY) throw err;
          columns = BUNDLE_COLUMNS_LEGACY;
          rows = await src.getAllAsync<OvertureBundleRow>(
            `SELECT ${columns} FROM places LIMIT ? OFFSET ?`,
            [BUNDLE_BATCH_ROWS, offset],
          );
        }
        if (rows.length === 0) break;
        offset += rows.length;

        const places = rows
          .map(rowToOvertureFeature)
          .map(overtureFeatureToPlace)
          .filter((p): p is Place => p !== null);
        if (places.length > 0) yield places;
      }
    }

    return await upsertPlacesInBatches(batches());
  } finally {
    await src.closeAsync();
  }
}
