/**
 * App-wide configuration constants.
 *
 * All map tiles are sourced from OpenFreeMap (vector tiles backed by
 * OpenStreetMap data). No API keys or registration required.
 *
 * For offline use, tiles are first shared via Hyperdrive P2P. If not
 * available from peers, they are fetched on-demand from OpenFreeMap.
 */

/**
 * Identifying User-Agent for OpenFreeMap requests.
 *
 * Their offline-download policy requires a unique User-Agent naming the app;
 * unidentified bulk downloads may be blocked.
 */
export const OPENFREEMAP_USER_AGENT = 'PolarisMaps/1.0 (+https://app.polarismaps.app)';

/**
 * The public site: landing page, privacy policy, terms, support.
 *
 * `app.polarismaps.app` is the canonical host. The deployment also answers on
 * the apex, but the apex DNS is parked (measured 2026-12-02: TLS handshake
 * failure, A records at 207.207.210.107/.229), so every URL the app or the App
 * Store listing hands to a user must use the host that actually resolves. The
 * app host is also where universal links (`applinks:app.polarismaps.app`), the
 * AT Protocol OAuth client id and the Mapillary callback are bound — moving
 * these to the apex would break sign-in. If the apex is ever pointed at the
 * same deployment, add a redirect there rather than changing these constants.
 */
export const SITE_BASE_URL = 'https://app.polarismaps.app';

/** Store-facing legal pages. Trailing slash: Netlify 301s `/privacy` to it. */
export const PRIVACY_POLICY_URL = `${SITE_BASE_URL}/privacy/`;
export const TERMS_OF_SERVICE_URL = `${SITE_BASE_URL}/terms/`;

/** Support / contact page required by App Store Review Guideline 1.2. */
export const SUPPORT_URL = `${SITE_BASE_URL}/support/`;

/** Human mailbox behind the support page (also the data-request address). */
export const SUPPORT_EMAIL = 'support@polarismaps.app';

/** OpenFreeMap MapLibre style URL — global vector tiles, no download needed. */
export const OPENFREEMAP_STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';

/** OpenFreeMap TileJSON endpoint for the planet vector tile source. */
export const OPENFREEMAP_TILEJSON_URL = 'https://tiles.openfreemap.org/planet';

/**
 * OSRM base URL — tier 2 of the routing cascade, used only when the on-device
 * Valhalla engine cannot answer. Defaults to the public OSRM demo server; point
 * `EXPO_PUBLIC_OSRM_BASE_URL` at a self-hosted instance for production volume
 * (the demo server is rate-limited and driving-only, so other profiles fail
 * over to tier 3 on their own).
 */
export const OSRM_BASE_URL: string =
  process.env.EXPO_PUBLIC_OSRM_BASE_URL ?? 'https://router.project-osrm.org';

/** TomTom Traffic Flow API base URL (bounded cold-start bridge only). */
export const TOMTOM_FLOW_BASE_URL =
  'https://api.tomtom.com/traffic/services/4/flowSegmentData/absolute';

/** TomTom Traffic Flow raster tile base URL. */
export const TOMTOM_FLOW_TILES_BASE_URL = 'https://api.tomtom.com/traffic/map/4/tile/flow/absolute';

/**
 * TomTom API key — set EXPO_PUBLIC_TOMTOM_API_KEY in .env.
 *
 * TomTom is an optional, lowest-priority cold-start bridge so traffic works
 * before the P2P network and free open feeds are dense enough. It is never
 * required; when absent, higher tiers (P2P, open feeds) serve traffic.
 */
export const tomtomApiKey: string = process.env.EXPO_PUBLIC_TOMTOM_API_KEY ?? '';

/**
 * Google Routes API key — set EXPO_PUBLIC_GOOGLE_ROUTES_API_KEY in .env.
 *
 * Google's traffic model is the reference this app measures itself against:
 * it sees far more sources than TomTom, so when a key exists its traffic-aware
 * route ETA outranks every other provider (TomTom included) and calibrates the
 * magnitude of the local ETA.
 *
 * What a Google answer may be used for is deliberately narrow. Google publishes
 * no traffic flow we are allowed to render, cache beyond a short window, or
 * redistribute over the P2P mesh, so a Google ETA is kept in memory for one
 * refresh cycle, is never written to saved flow, and is never published as a
 * traffic segment. Without a key the app behaves exactly as before.
 */
export const googleRoutesApiKey: string = process.env.EXPO_PUBLIC_GOOGLE_ROUTES_API_KEY ?? '';

/** Debounce delay (ms) for viewport-triggered traffic fetches. */
export const TRAFFIC_FETCH_DEBOUNCE_MS = 800;

/** Periodic traffic refresh interval (ms) during active navigation. */
export const TRAFFIC_REFRESH_INTERVAL_MS = 60_000;

/**
 * Overture Maps data release pinned as the fallback / offline default. The
 * app discovers the live release from {@link OVERTURE_STAC_CATALOG_URL} at
 * runtime (releases are rotated and only retained ~60 days), so this only
 * needs to be fresh enough to be a valid fallback.
 */
export const OVERTURE_RELEASE = '2026-09-23.1';

/**
 * Overture's STAC catalog. Its `latest` field names the current release; Overture
 * recommends resolving the release here rather than hard-coding a date, because
 * public releases are retired after ~60 days.
 * See https://docs.overturemaps.org/getting-data/cloud-sources/
 */
export const OVERTURE_STAC_CATALOG_URL = 'https://stac.overturemaps.org/catalog.json';

/**
 * Overture-hosted PMTiles archive URL for a given release and theme.
 *
 * Warning: Overture publishes these tiles for data inspection only and does not
 * guarantee their layers, properties, or zoom levels across releases. The
 * `overtureFetcher` clamps tile requests to the archive header's `maxZoom` and
 * resolves the current release from STAC so a rotating release path can't
 * silently empty the map.
 * See https://docs.overturemaps.org/examples/overture-tiles/
 */
export function overturePmtilesUrl(release: string, theme = 'places'): string {
  return `https://overturemaps-extras-us-west-2.s3.us-west-2.amazonaws.com/tiles/${release}/${theme}.pmtiles`;
}

/**
 * Fallback PMTiles archive for places (the pinned {@link OVERTURE_RELEASE}
 * unless explicitly overridden). `overtureFetcher` prefers the STAC-resolved
 * release and treats this as the offline / failure fallback.
 */
export const OVERTURE_PLACES_PM_TILES_URL: string =
  process.env.EXPO_PUBLIC_OVERTURE_PLACES_PM_TILES_URL ?? overturePmtilesUrl(OVERTURE_RELEASE);

/** Overture GeoParquet S3 path for places. */
/**
 * Pack asset name for the scheduled transit timetable.
 *
 * Lives here rather than in `services/transit/transitTimetable` so the download
 * path can name the asset without pulling the SQLite/storage stack into its
 * module graph.
 */
export const TRANSIT_TIMETABLE_ASSET = 'transit-timetable.sqlite';

export const OVERTURE_PLACES_S3 = `s3://overturemaps-us-west-2/release/${OVERTURE_RELEASE}/theme=places/type=place/*`;

// ── Transit ─────────────────────────────────────────────────────────

/** MobilityData Mobility Database API base URL. */
export const MOBILITY_DB_API_URL = 'https://api.mobilitydatabase.org';

/** MobilityData API key — set EXPO_PUBLIC_MOBILITY_DB_API_KEY in .env */
export const mobilityDbRefreshToken: string =
  process.env.EXPO_PUBLIC_MOBILITY_DB_API_KEY ??
  process.env.MOBILITY_DATABASE_SERVICE_API_KEY ??
  '';

/** OpenTripPlanner GTFS GraphQL API base URL — set EXPO_PUBLIC_OTP_BASE_URL in .env */
export const OTP_BASE_URL: string = process.env.EXPO_PUBLIC_OTP_BASE_URL ?? '';

/** Transitous MOTIS 2 API base URL — set EXPO_PUBLIC_TRANSITOUS_BASE_URL in .env */
export const TRANSITOUS_BASE_URL: string =
  process.env.EXPO_PUBLIC_TRANSITOUS_BASE_URL ?? 'https://api.transitous.org/api';

// ── Street-level imagery ────────────────────────────────────────────

/**
 * Mapillary client token — set EXPO_PUBLIC_MAPILLARY_TOKEN in .env.
 * Street-level imagery is an explicit exception to the no-corporate-cloud
 * rule: it is opt-in (feature hidden without a token), online-only, and
 * never used as a primary or cached source. Panoramax (open, no token) fills
 * the gaps where Mapillary has no coverage.
 */
export const MAPILLARY_TOKEN: string = process.env.EXPO_PUBLIC_MAPILLARY_TOKEN ?? '';

/**
 * Dedicated Mapillary app registration for uploads. Kept separate from the
 * read token above so the upload scope is not attached to the read credential.
 * The secret is embedded at build time (public-client limitation); treat it as
 * extractable and rotate it if abused.
 */
export const MAPILLARY_UPLOAD_CLIENT_ID: string = process.env.EXPO_PUBLIC_MAPILLARY_CLIENT_ID ?? '';
export const MAPILLARY_UPLOAD_CLIENT_SECRET: string =
  process.env.EXPO_PUBLIC_MAPILLARY_CLIENT_SECRET ?? '';
/**
 * Mapillary's app dashboard only stores `https://` callbacks — a custom scheme
 * is silently dropped on save. The registered value is therefore the static
 * bounce page on the app's site, which forwards the query string to
 * `MAPILLARY_APP_CALLBACK` for `openAuthSessionAsync` to intercept.
 */
export const MAPILLARY_UPLOAD_REDIRECT_URI = 'https://app.polarismaps.app/mapillary-callback';
/** The app-owned scheme the https bounce page hands the code back to. */
export const MAPILLARY_APP_CALLBACK = 'polaris-maps://mapillary-callback';
export const MAPILLARY_UPLOAD_SCOPE = 'upload';
export const MAPILLARY_GRAPH_URL = 'https://graph.mapillary.com';
export const MAPILLARY_UPLOAD_URL = 'https://rupload.facebook.com/mapillary_public_uploads';

export function isMapillaryUploadConfigured(): boolean {
  return (
    MAPILLARY_UPLOAD_CLIENT_ID.trim().length > 0 && MAPILLARY_UPLOAD_CLIENT_SECRET.trim().length > 0
  );
}

/** Panoramax STAC search endpoint (open street-level imagery, CC-BY-SA). */
export const PANORAMAX_SEARCH_URL = 'https://api.panoramax.xyz/api/search';

/**
 * Panoramax coverage vector tiles (STAC "geovisio" source). Layers:
 * `sequences` (LineString) and `pictures` (Point). No token required.
 */
export const PANORAMAX_TILES_URL = 'https://api.panoramax.xyz/api/map/{z}/{x}/{y}.mvt';

/**
 * Mapillary coverage vector tiles — only fetched when a token is configured.
 * `mly1_public` layers: `overview` (Point, z0–5), `sequence` (LineString, z6–14)
 * and `image` (Point, z14). Token is appended as `access_token`.
 */
export const MAPILLARY_TILES_URL_TEMPLATE =
  'https://tiles.mapillary.com/maps/vtp/mly1_public/2/{z}/{x}/{y}';

/** Build the Mapillary coverage tile URL with the configured token. */
export function mapillaryCoverageTileUrl(token: string): string {
  return `${MAPILLARY_TILES_URL_TEMPLATE}?access_token=${encodeURIComponent(token)}`;
}

/**
 * Google Street View — default-on source, no API key required.
 *
 * Queried through Google's internal ("streetlevel") endpoints, the same ones
 * the Map web client uses; the request/response shape was mapped from the
 * `sk-zk/streetlevel` project (MIT). Like Mapillary this is an explicit
 * exception to the no-corporate-cloud rule: it is online-only and never cached,
 * but unlike Mapillary it needs no token, so it is enabled by default and every
 * result carries the `© Google` copyright line for attribution.
 *
 * These internal endpoints are undocumented and can change without notice, so
 * the lookup is best-effort and falls back to Mapillary/Panoramax on failure.
 */
export const STREETLEVEL_PANO_SEARCH_URL =
  'https://maps.googleapis.com/$rpc/google.internal.maps.mapsjs.v1.MapsJsInternalService/SingleImageSearch';

/** Google Street View equirectangular image tiles (512×512 JPEG). */
export const STREETLEVEL_TILE_BASE_URL = 'https://streetviewpixels-pa.googleapis.com/v1/tile';

/** Google Street View flat preview crop (used for thumbnails / fallback). */
export const STREETLEVEL_THUMBNAIL_BASE_URL =
  'https://streetviewpixels-pa.googleapis.com/v1/thumbnail';

/**
 * The tile/thumbnail endpoints reject unrecognised user agents (a bare `curl`
 * UA is denied), so requests send a browser-like UA explicitly.
 */
export const STREETLEVEL_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/** OTP GraphQL endpoint path. */
export const OTP_GRAPHQL_PATH = '/otp/gtfs/v1';

/** Debounce delay (ms) for transit stop fetch when viewport changes. */
export const TRANSIT_FETCH_DEBOUNCE_MS = 500;

/** Cache TTL (ms) for transit feed discovery results. */
export const TRANSIT_FEED_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Largest GTFS zip the app will download at runtime.
 *
 * Consolidated country feeds are far past this: Germany's is 495 MiB, the
 * Netherlands' 159 MiB, Switzerland's 209 MiB. Fetching one buffers the whole
 * zip in memory before a single row is parsed, which terminates the app on a
 * phone — and it lands on a volunteer host. Feeds above the cap are skipped
 * and the caller falls through to the on-device timetable, a regional OTP
 * endpoint, or the DOT registry, all of which are bounded.
 *
 * A city feed is a few MB, so 32 MiB leaves room for a large metro without
 * admitting a national one.
 */
export const GTFS_MAX_FEED_BYTES = 32 * 1024 * 1024;

// ── Offline Region Data ─────────────────────────────────────────────

/**
 * GitHub repository publishing pre-built packs, routing graphs and the catalog
 * via Releases.
 *
 * `build-region-data.yml` uploads `<regionId>-routing.tar` and the pack assets
 * here; the app downloads and extracts them during region download so on-device
 * Valhalla works offline. Set to an empty string to disable GitHub Releases
 * routing downloads (P2P packs still work).
 */
export const REGION_DATA_REPO: string =
  process.env.EXPO_PUBLIC_REGION_DATA_REPO ?? 'ghobs91/polaris-maps';

/**
 * Release tag that carries the pack data, the catalog and the signed config.
 *
 * A fixed tag rather than `latest`: GitHub's `releases/latest` resolves to the
 * most recent release of *any* kind, so an iOS release published after a data
 * refresh would silently point every install at a release with no packs in it.
 * The pack workflow re-publishes this tag instead.
 */
export const REGION_DATA_TAG = 'map-data-latest';

/** Base URL for assets published on the pack release tag. */
export const REGION_DATA_BASE_URL = REGION_DATA_REPO
  ? `https://github.com/${REGION_DATA_REPO}/releases/download/${REGION_DATA_TAG}`
  : '';

/**
 * URL for the master region catalog manifest (JSON).
 *
 * Polaris runs no CDN, so this is a third-party origin — the pack release.
 * When it does not resolve, every install streams live third-party tiles
 * instead of downloading a pack, which is the load profile packs exist to
 * remove. `pnpm packs:verify` fails a release build in that case.
 */
export const REGION_CATALOG_URL =
  process.env.EXPO_PUBLIC_REGION_CATALOG_URL ??
  (REGION_DATA_BASE_URL ? `${REGION_DATA_BASE_URL}/catalog.json` : '');

/** URL for the global GeoNames SQLite database (gzipped). */
export const GEONAMES_DB_URL =
  process.env.EXPO_PUBLIC_GEONAMES_DB_URL ?? 'https://cdn.example.com/global/geonames.sqlite.gz';
