/**
 * Region catalog service.
 *
 * Fetches the master region catalog from CDN and seeds the local regions table.
 * Caches the catalog JSON in MMKV for instant offline access on subsequent launches.
 */

import { storage } from '../storage/mmkv';
import { isOnline } from './connectivityService';
import { upsertRegion, getRegionById } from './regionRepository';
import { setRemoteRegionManifests } from './regionManifestResolver';
import { REGION_CATALOG_URL } from '../../constants/config';
import { logDiagnostic } from '../diagnostics/diagnosticsLog';
import type { RegionManifest } from './regionManifest';
import type { Region, RegionAsset, RegionDownloadStatus } from '../../models/region';

const MMKV_CATALOG_KEY = 'region_catalog_v1';

interface CatalogManifest {
  version: string;
  updated_at: string;
  regions: CatalogEntry[];
  /** Verified remote region-pack manifests, merged over the bundled set. */
  manifests?: RegionManifest[];
  /** Release tag the asset URLs were stamped from, when published. */
  assetTag?: string;
  /**
   * Origins serving `<base>/<assetTag>/<assetName>` — the pack CDN, as a list.
   * GitHub Releases is first; Cloudflare R2, Backblaze B2 and the Internet
   * Archive follow. The downloader rotates between them and verifies each
   * transfer against the catalog's checksum.
   */
  assetBaseUrls?: string[];
}

interface CatalogEntry {
  id: string;
  name: string;
  version: string;
  bounds: { minLat: number; maxLat: number; minLng: number; maxLng: number };
  geocodingUrl?: string;
  geocodingSizeBytes?: number;
  placesUrl?: string;
  placesSizeBytes?: number;
  /** Optional Overture transportation speed-limit bundle (see Region.transportationUrl). */
  transportationUrl?: string;
  transportationSizeBytes?: number;
  /** Optional Overture divisions country/norms bundle (see Region.divisionsUrl). */
  divisionsUrl?: string;
  divisionsSizeBytes?: number;
  /** Optional on-device POI index asset (see Region.searchIndexUrl). */
  searchIndexUrl?: string;
  searchIndexSizeBytes?: number;
  /** Optional on-device transit index asset (see Region.transitIndexUrl). */
  transitIndexUrl?: string;
  transitIndexSizeBytes?: number;
  /**
   * Per-asset pack manifest stamped by `scripts/update-region-asset-urls.mjs`.
   *
   * Load-bearing: `downloadRegion` picks the pack path over the capped
   * per-tile path from these, and auto-download needs their sizes. Dropping
   * them here silently sends every download to OpenFreeMap tiles.
   */
  assets?: RegionAsset[];
  /** Optional per-entry signed manifest with the region's canonical drive key. */
  manifest?: RegionManifest;
}

/**
 * Hosts that only ever appear in examples and documentation.
 *
 * A build that ships one of these cannot fetch a catalog, and it fails quietly
 * (the fetch is best-effort), which is exactly the sort of thing that reaches
 * users. Detect it explicitly instead.
 */
const PLACEHOLDER_HOSTS = ['example.com', 'example.net', 'example.org'];

/** True when a URL points at a documented placeholder (or is unusable). */
export function isPlaceholderUrl(url: string | null | undefined): boolean {
  if (!url) return true;
  try {
    const { hostname } = new URL(url);
    return PLACEHOLDER_HOSTS.some((host) => hostname === host || hostname.endsWith(`.${host}`));
  } catch {
    return true;
  }
}

/**
 * True when a real catalog origin is configured.
 *
 * Polaris hosts no CDN, so this is whatever community/third-party origin serves
 * the packs — but it must not be a placeholder.
 */
export function isRegionCatalogConfigured(url: string = REGION_CATALOG_URL): boolean {
  return !isPlaceholderUrl(url);
}

/**
 * Fetch the region catalog from CDN and seed local DB.
 *
 * - Seeds immediately from MMKV cache (so UI is instant on subsequent launches).
 * - Then fetches fresh catalog from network and updates MMKV + DB.
 * - Only creates region rows for regions that are NOT already downloaded (complete).
 */
export async function fetchAndSeedCatalog(): Promise<void> {
  // 1. Seed from MMKV cache first (instant, offline-safe)
  const cached = storage.getString(MMKV_CATALOG_KEY);
  if (cached) {
    try {
      const manifest: CatalogManifest = JSON.parse(cached);
      await seedFromManifest(manifest);
    } catch {
      // Corrupted cache — ignore
    }
  }

  // 2. If online, fetch fresh catalog
  await refreshCatalog();
}

/**
 * Fetch the published catalog from the network and seed the local DB.
 *
 * Split out of `fetchAndSeedCatalog` so a download that failed checksum
 * verification can force a refresh mid-flight: published pack assets can be
 * replaced under an existing release URL, leaving a cached catalog with a
 * stale md5. Returns true only when a fresh catalog was fetched and seeded.
 *
 * `force` skips the connectivity gate for callers that just had a successful
 * HTTP transfer (the OS connectivity snapshot can lag behind the network).
 */
export async function refreshCatalog(options: { force?: boolean } = {}): Promise<boolean> {
  if (!options.force && !isOnline()) return false;

  if (!isRegionCatalogConfigured()) {
    // A cached catalog still works; a placeholder origin can never be fetched.
    logDiagnostic('regions', 'warn', 'region catalog origin is a placeholder', {
      url: REGION_CATALOG_URL,
    });
    return false;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);

    try {
      const res = await fetch(REGION_CATALOG_URL, {
        signal: controller.signal,
        headers: { Accept: 'application/json' },
      });

      if (!res.ok) {
        // A 404 here means no pack release is published at this origin, so every
        // install falls back to live third-party tiles — exactly the load profile
        // the region packs exist to remove. Say so instead of failing quietly.
        logDiagnostic('regions', 'warn', `region catalog fetch failed: HTTP ${res.status}`, {
          url: REGION_CATALOG_URL,
          hint:
            res.status === 404
              ? 'no region-pack release published at this origin; running on live tiles'
              : undefined,
        });
        return false;
      }

      const raw = await res.text();
      const manifest: CatalogManifest = JSON.parse(raw);

      // Cache the raw JSON in MMKV
      storage.set(MMKV_CATALOG_KEY, raw);

      await seedFromManifest(manifest);
      return true;
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    // Network error — keep using the cached version, but leave a trace: this
    // silently swallowing is how a stale catalog stayed invisible during
    // checksum-mismatch debugging.
    logDiagnostic('regions', 'warn', 'region catalog refresh failed', {
      url: REGION_CATALOG_URL,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/**
 * Returns array of region IDs from the cached MMKV manifest.
 */
export function getCatalogIds(): string[] {
  const cached = storage.getString(MMKV_CATALOG_KEY);
  if (!cached) return [];
  try {
    const manifest: CatalogManifest = JSON.parse(cached);
    return manifest.regions.map((r) => r.id);
  } catch {
    return [];
  }
}

export interface CatalogAssetOrigins {
  /** Release tag the catalog's asset URLs were stamped from (null when absent). */
  tag: string | null;
  /** Base URLs serving `<base>/<tag>/<assetName>`, primary first. */
  baseUrls: string[];
}

/**
 * Multi-origin publication metadata from the cached catalog.
 *
 * Lets the routing-graph downloader resolve a tarball against every mirror
 * (GitHub, R2, B2, Internet Archive) instead of hard-coding the GitHub
 * Releases path, and without a GitHub API round trip for the current tag.
 */
export function getCatalogAssetOrigins(): CatalogAssetOrigins {
  const cached = storage.getString(MMKV_CATALOG_KEY);
  if (!cached) return { tag: null, baseUrls: [] };
  try {
    const manifest = JSON.parse(cached) as CatalogManifest;
    const baseUrls = (manifest.assetBaseUrls ?? [])
      .filter((url): url is string => typeof url === 'string' && url.trim().length > 0)
      .map((url) => url.trim().replace(/\/+$/, ''));
    return { tag: manifest.assetTag ?? null, baseUrls };
  } catch {
    return { tag: null, baseUrls: [] };
  }
}

/**
 * A `downloading` row with no live download is debris from a killed session.
 *
 * `downloadManager` owns the only AbortControllers, and they do not survive a
 * JS reload. So any row still marked `downloading` when the catalog seeds is
 * orphaned by definition at that point — the download it described is gone.
 */
function orphanedDownloading(existing: Region | null): boolean {
  return existing?.downloadStatus === 'downloading';
}

async function seedFromManifest(manifest: CatalogManifest): Promise<void> {
  // Feed any signed manifests into the resolver (verified lazily on merge; the
  // bundled manifest always wins). Root-level entries plus per-region ones.
  const remoteManifests: RegionManifest[] = [
    ...(manifest.manifests ?? []),
    ...manifest.regions
      .map((entry) => entry.manifest)
      .filter((m): m is RegionManifest => m != null),
  ];
  setRemoteRegionManifests(remoteManifests);

  for (const entry of manifest.regions) {
    // Only seed if the region is not already fully downloaded
    const existing = await getRegionById(entry.id);
    if (existing?.downloadStatus === 'complete') continue;

    // The catalog is generated, so a field the generator forgets is a data bug
    // that must not take the whole catalog with it: one throw inside this loop
    // aborts every remaining region, leaving the install with no pack-backed
    // rows at all. That is silent (seeding is best-effort), and the symptoms
    // are indistinguishable from "no packs published" — auto-download skips
    // with `no-region` and the tree offers no covering pack. Skip the bad entry
    // and keep the rest.
    if (!entry.id || !entry.name || !entry.bounds) {
      logDiagnostic('regions', 'warn', 'skipping malformed catalog region', { id: entry.id });
      continue;
    }

    const region: Region = {
      id: entry.id,
      name: entry.name,
      bounds: entry.bounds,
      // NOT NULL in the regions table: a catalog that omits it would otherwise
      // fail the insert rather than seed the region without a version.
      version: entry.version ?? '1',
      // A row still marked `downloading` with no live download is a leftover
      // from a killed session (crash, force-quit, reload). Keeping it makes the
      // card show "Downloading…" forever with a Cancel button that has nothing
      // to abort. Reset it so the region reads as downloadable again.
      downloadStatus: orphanedDownloading(existing)
        ? 'none'
        : ((existing?.downloadStatus as RegionDownloadStatus) ?? 'none'),
      tilesSizeBytes: existing?.tilesSizeBytes ?? null,
      routingSizeBytes: existing?.routingSizeBytes ?? null,
      geocodingSizeBytes: entry.geocodingSizeBytes ?? null,
      downloadedAt: existing?.downloadedAt ?? null,
      lastUpdated: existing?.lastUpdated ?? null,
      driveKey: existing?.driveKey ?? null,
      geocodingUrl: entry.geocodingUrl ?? null,
      placesUrl: entry.placesUrl ?? null,
      placesSizeBytes: entry.placesSizeBytes ?? null,
      transportationUrl: entry.transportationUrl ?? null,
      transportationSizeBytes: entry.transportationSizeBytes ?? null,
      divisionsUrl: entry.divisionsUrl ?? null,
      divisionsSizeBytes: entry.divisionsSizeBytes ?? null,
      searchIndexUrl: entry.searchIndexUrl ?? null,
      searchIndexSizeBytes: entry.searchIndexSizeBytes ?? null,
      transitIndexUrl: entry.transitIndexUrl ?? null,
      transitIndexSizeBytes: entry.transitIndexSizeBytes ?? null,
      tileVersion: existing?.tileVersion ?? null,
      // Without this the row is persisted with no manifest, `downloadRegion`
      // falls back to the 50 MB-capped per-tile path, and auto-download skips
      // with `size-unknown` because there is nothing to size.
      assets: entry.assets,
    };

    try {
      await upsertRegion(region);
    } catch (error) {
      logDiagnostic('regions', 'warn', 'failed to seed catalog region', {
        id: entry.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
