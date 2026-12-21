# Points of Interest (POI)

Multi-source POI system with Overture Maps, OpenStreetMap, Apple MapKit enrichment, crowd-sourced edits, reviews, attestation, and reputation.

## Overview

The POI service aggregates place data from multiple sources into a unified browsing experience:

1. **Local Overture** — pre-downloaded places stored in SQLite, queried by bounding box with FTS5 search
2. **On-device OSM index** — named OSM POIs shipped inside region packs (`search.sqlite`), queried locally by bbox + tag + name. This answers the viewport and category searches for any covered area with no network call.
3. **OSM Overpass** — fallback for areas with no local pack coverage, for nodes/ways with `amenity|shop|tourism|leisure` tags
4. **Overture-hosted PMTiles** — visible place features decoded client-side from Overture's published `places.pmtiles` archive. The current release is resolved from Overture's STAC catalog at runtime (releases rotate ~monthly and are retained ~60 days); tile requests are clamped to the archive header's `maxZoom`.
   - `base.pmtiles` infrastructure is used as a keyless fallback for EV charging stations and for transit stop name search (bus stops/platforms the Overpass stop query misses); one z13 tile per anchor, cached in memory.
5. **MapKit enrichment** — Apple's native MapKit fills missing phone, website, address, hours, and logo when a POI is selected (iOS only)
6. **Nominatim fallback** — last-resort geocoder when both local and Overpass return empty

Users can contribute back to the map through:

- **Edits** — field-level changes signed with Schnorr keypair, published to Gun.js for peer corroboration
- **Reviews** — 1–5 star ratings with text, published as signed Mangrove Reviews claims (see `src/services/mangrove/`)
- **Attestations** — cryptographic proof-of-presence (≤100m GPS proximity) confirming a POI exists
- **Reputation** — composite scoring from contributions, confirmations, and traffic probe accuracy

## Architecture

```
MapView (viewport change)
    ↓
Phase 1: poiService.ts → SQLite (instant local)
Phase 2: osmFetcher.ts → Overpass API + overtureFetcher.ts PMTiles fetch (parallel network)
Phase 3: osmFetcher.ts → Nominatim (fallback)
    ↓
Deduplication (30m spatial grid, O(n))
    ↓
poiSpatialFilter.ts (zoom-adaptive density filtering)
    ↓
POILayer.tsx (pill badge rendering)
    ↓ (on tap)
poiEnricher.ts → Apple MapKit native enrichment
    ↓
POI Detail Screen (reviews, edits, attestation)
    ↓
editService.ts / reviewService.ts / attestationService.ts
    ↓
Gun.js sync → other peers
```

## Files

| File                            | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `osmFetcher.ts`                 | Overpass API client — fetches nodes/ways by viewport, name regex, or tags. 5-min TTL bbox cache (max 20 entries). Also provides Nominatim fallback.                                                                                                                                                                                                                                                                                                                                                                                    |
| `poiService.ts`                 | Local SQLite queries — `getPlacesInBounds()`, `searchPlacesByCategory()`, `searchPlacesFts()` on the Overture places table, plus nearby/uuid lookup and insert/update helpers.                                                                                                                                                                                                                                                                                                                                                         |
| `addressPlaceResolver.ts`       | Resolves the known place nearest a tapped basemap house number (60 m radius) from the local `places` index, falling back to a reverse-geocoded map-selection card so the tap is never a dead end.                                                                                                                                                                                                                                                                                                                                      |
| `mapSelectionPoi.ts`            | Builds synthetic `OsmPoi` cards for a long-press / reverse-geocoded map selection (`polaris:selection_kind=map_long_press`), with deterministic negative ids.                                                                                                                                                                                                                                                                                                                                                                          |
| `openChargeMapService.ts`       | Open Charge Map EV charging-station client (`fetchChargingStations`, `findChargingStationNear`, `fetchChargingStationById`); used for EV charging POIs. Requires `EXPO_PUBLIC_OPEN_CHARGE_MAP_API_KEY` (or legacy `OPEN_CHARGE_MAP_API_KEY`), 15 s timeout.                                                                                                                                                                                                                                                                            |
| `osmMatchScorer.ts`             | Scores a candidate OSM element as a likely duplicate of a place about to be submitted — name similarity, primary-tag/category compatibility, distance, and strong identifiers (brand QID, phone, website) — deliberately biased toward recognizing duplicates.                                                                                                                                                                                                                                                                         |
| `contributionGate.ts`           | `assertPoiContributionEnabled()` — throws at the top of every write path (edits, reviews, attestations) when the user has disabled POI contributions in Settings.                                                                                                                                                                                                                                                                                                                                                                      |
| `shardedPoiSource.ts`           | Tier-1 consumer for per-cell shard bytes inside packs: selects cells intersecting the viewport, fetches via local pack read first then peers, verifies against the committed hash/Merkle root, and writes rows into the on-device index so the area becomes covered (one-time warm-up, not a per-pan dependency).                                                                                                                                                                                                                      |
| `shardQueryProtocol.ts`         | Transport-free Tier-2 shard query wire protocol (`SHARD_PROTOCOL_VERSION = 1`): normalizes queries, builds/verifies Merkle-proved answers (`buildShardAnswer`/`verifyShardAnswer`), responder factory, rate limiter, and timeout-backed client.                                                                                                                                                                                                                                                                                        |
| `hyperswarmShardClient.ts`      | App-side Hyperswarm binding for shard queries: joins `polaris/shard/<shardId>` topics, broadcasts the query to the Bare worklet, verifies every answer against the signed shard root, and rejects short answers when the committed row count is known.                                                                                                                                                                                                                                                                                 |
| `peerPoiQuery.ts`               | Peer POI search helper: picks matching shard descriptors for a viewport/predicate and queries other devices over the swarm. Rows answer the current query only — never imported and never treated as coverage.                                                                                                                                                                                                                                                                                                                         |
| `tripadvisorService.ts`         | Compatibility surface for the original TripAdvisor API, delegating to the shared implementations under `externalRatings/` so existing callers/tests stay unchanged. New code should import `externalRatings/` directly.                                                                                                                                                                                                                                                                                                                |
| `overtureBaseInfrastructure.ts` | Client-side Overture `base.pmtiles` reader (z13 infrastructure layer): `lookupOvertureChargingStationsNear`, `overtureChargingStationToOsmPoi`, `lookupOvertureTransitStopsNear`, `searchOvertureTransitStops`. One tile per anchor, in-memory LRU cache; fallback only (5–8 MB per z13 tile).                                                                                                                                                                                                                                         |
| `overtureFetcher.ts`            | Client-side Overture PMTiles reader. Resolves the current release from Overture's STAC catalog (`stac.overturemaps.org`), fetches visible vector tiles from the hosted `places.pmtiles` archive, and clamps the tile zoom to the archive header's `maxZoom`.                                                                                                                                                                                                                                                                           |
| `categorySearchService.ts`      | Category search orchestrator — resolves query to categories, queries local SQLite first, falls back to Overpass if <5 local results, deduplicates and ranks.                                                                                                                                                                                                                                                                                                                                                                           |
| `categoryResolver.ts`           | Maps natural-language category terms to `PlaceCategory` enum values with synonym support.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `poiEnricher.ts`                | Optional on-device enrichment from native Apple MapKit (iOS) — fills phone, website, formatted address, timezone, hours, logo. OSM fields take priority; only fills missing data. LRU cache (500 entries). Gracefully no-ops when the native module is unavailable.                                                                                                                                                                                                                                                                    |
| `websitePhotosService.ts`       | Primary place-media source — fetch + OpenGraph parse first (the tagged host plus its `www.`/apex siblings, with an identifying User-Agent), hidden on-device WebView fallback for JS-rendered sites, and a status flag so a failed fetch is never cached as "no photos".                                                                                                                                                                                                                                                               |
| `websiteActionsService.ts`      | Fetches the venue homepage and detects **order / reserve / menu** links (JSON-LD `hasMenu`/`potentialAction`, known platforms like DoorDash/OpenTable/Resy, then URL/text keywords) for one-tap action pills on the place card. In-memory cached, http(s)-only.                                                                                                                                                                                                                                                                        |
| `websiteHtmlService.ts`         | Shared single-flight HTML fetch for venue websites. `websiteActionsService` and `cuisineOriginService` await the same homepage GET instead of requesting it twice; bodies are not retained after the request settles, so memory stays flat.                                                                                                                                                                                                                                                                                            |
| `cuisineOriginService.ts`       | Derives a **cuisine-origin label** (e.g. 🇮🇱 Israeli, 🇱🇧 Lebanese) from the venue's about/story page. Follows about links, strips nav/footer/script copy, and matches a conservative country/demonym/city/dish lexicon; needs one strong signal so a passing mention never produces a pill. In-memory cached, http(s)-only, with a pure `detectCuisineOrigins` seam for a future LLM analyzer.                                                                                                                                          |
| `editService.ts`                | Submits field-level POI edits signed with user's keypair. Published to Gun.js for peer corroboration/dispute. Pending → resolved workflow.                                                                                                                                                                                                                                                                                                                                                                                             |
| `reviewService.ts`              | POI reviews: reads other people's reviews from Mangrove Reviews and merges them with this device's own rows in SQLite (kept so they survive offline, be edited or deleted, with photos, and an outbox for claims not yet published). Keyed by place UUID + author pubkey. Persists/loads `review_media` rows and exposes publish/report/hide actions.                                                                                                                                                                                  |
| `reviewRanking.ts`              | Pure review helpers: merged community rating (average + count), sort (newest/highest/lowest/most-helpful), filters (min rating, photos only), and unique helpful-vote counting.                                                                                                                                                                                                                                                                                                                                                        |
| `reviewMediaStatus.ts`          | Pure moderation state machine for review photos: `local → published \| reported \| hidden`, visibility filtering, and one-way publication so reported/hidden hashes are never re-published.                                                                                                                                                                                                                                                                                                                                            |
| `reviewMediaService.ts`         | Review photo storage pipeline: downscale to a bounded edge, thumbnail, strip EXIF/GPS via re-encode, content-address and write to the documents directory, local-first resolution, and opt-in content-addressed Gun publication with peer tombstones.                                                                                                                                                                                                                                                                                  |
| `placeMediaService.ts`          | Place media sourcing: the on-device website scraper is primary; openly-licensed Wikimedia Commons / Panoramax providers layer on as supplements with per-item license + attribution.                                                                                                                                                                                                                                                                                                                                                   |
| `placeMediaProviders.ts`        | Concrete supplements for `placeMediaService`: `createWikidataCommonsProvider` (P18/P154 via `wbgetentities` → Commons URLs) and `createPanoramaxProvider` (STAC bbox search), both best-effort with injectable `fetch`. Rendered by `PlaceMediaCarousel`. Mapillary and Panoramax 360° panoramas are excluded from the place-photo carousel and instead surfaced by the Street View 3D viewer (`src/services/imagery/streetViewService.ts`).                                                                                           |
| `attestationService.ts`         | Cryptographic proof-of-presence — verifies GPS proximity ≤100m, signs attestation with Schnorr keypair.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `reputationService.ts`          | Reads/writes user reputation scores from Gun.js with signature verification. Composite of POI contributions, confirmations, and traffic probe accuracy.                                                                                                                                                                                                                                                                                                                                                                                |
| `externalRatings/`              | On-device aggregate-rating providers (TripAdvisor + Yelp): shared core (JSON-LD parsing, challenge detection, validation, caching), provider adapters (`tripadvisorProvider.ts`, `yelpProvider.ts`), search-candidate matching (`search.ts`), rating combination (`combine.ts`), listing cache (`listingCache.ts`), persistent browse ledger (`ledgerFile.ts`), a bounded browse scheduler (`antiBot.ts`), and a dev lag probe (`devRatingsLagProbe.ts`). Resolved with no API or key; transient, device-local, aggregate number only. |

### External ratings (TripAdvisor + Yelp)

Aggregate ratings are resolved on-device with a hidden WebView — no API, key, or
paid service. Resolution order per provider: explicit `polaris:tripadvisor` /
`polaris:yelp` tag → a listing linked from the POI website → a provider search
built from the place name + assembled address (`poiAddress.ts`). A search
candidate is accepted only when its name matches and an address or `geo` (≤50 m)
confirms it (`identity.ts`), so a chain's sibling branch is never shown.

When both providers return a rating, the card shows one combined aggregate
(`combine.ts`): the review-count-weighted mean rating and the summed review
count, with a clickable pill per contributing provider that opens its listing.

Bounded browse policy (`externalRatings/antiBot.ts`): one hidden WebView at a
time, per-host minimum interval + jitter, and a challenge/429 cool-down with
exponential backoff and silent give-up. Starting a new browsing chain (a fresh
place) is token-bucketed (burst, then one slot per interval) and capped per
local day, and the scheduled slot only counts a real page load — search → listing
is a continuation of the same chain. Cool-downs, hard blocks, token counts, and
daily counts persist across launches (`antiBot` + `ledgerFile`), so force-quitting
the app does not reset the budget. Challenge classification is calibrated:
anti-bot script tags appear inside valid pages too, so markers are fatal only
when no rating was extracted; collectors wait for the page to settle and then
re-read it at ~1 s intervals with jitter to absorb a DataDome interstitial that
auto-resolves; when the bounded attempts run out the collector posts its final
(empty/challenge/blocked) state once. A terminal block page (`You have been
blocked`, `captcha-delivery.com`, …) blocks the host for two hours and surfaces
an honest "temporarily blocking" row instead of "no ratings yet".

**Both providers are browser-only** (`supportsPlainFetch: false`). A plain
`fetch()` of a Yelp listing is answered by DataDome with a 403 every time, and
TripAdvisor's bot protection similarly rejects headerless app requests; a fetch
can never produce a rating and only contributes a bot request to the device's
reputation. Neither the listing path nor the search-selected path ever fetches
a provider page. The single provider page load happens in the browser engine,
with a real window-sized viewport (a 0×0 hidden WebView is a headless
fingerprint), persistent cookies/storage, and no UA or fingerprint override.

Speed without extra requests: the place website is fetched **once** per URL
(cached + single-flight in `core.fetchDiscoveryHtml`) and shared by both
providers' listing discovery; a confirmed place → listing URL is remembered for
7 days (`listingCache`) so re-opening a place skips the search page; a
resolved-to-nothing provider is remembered for the session
(`placeRatingSessionCache`); and the hidden WebView stays mounted across
stages/providers while the card is open, keeping the warmed cookie store. The
WebView rejects any navigation that leaves the provider allowlist or uses a
non-web scheme (`isAllowedExternalRatingUrl`).

A search card carrying an inline rating plus a confirmed identity (address/geo)
is displayed without loading the listing. Explicitly NOT done: CAPTCHA solving,
proxy/IP rotation, fingerprint spoofing, auth-wall bypass, or bulk harvesting.
Ratings themselves stay transient (in-memory TTL); only the aggregate number,
exact count, listing identity, source URL, and the browse ledger/listing map are
stored — no review text.

## Key Constants

| Constant                      | Value  | Description                                                                                               |
| ----------------------------- | ------ | --------------------------------------------------------------------------------------------------------- |
| `DEDUP_THRESHOLD_DEG`         | 0.0003 | ~30 m spatial grid threshold for duplicate detection in category search                                   |
| `LOCAL_SUFFICIENCY_THRESHOLD` | 5      | Trigger Overpass fallback if <5 local category results _and_ the pack did not index every requested shape |
| `OVERPASS_TIMEOUT_MS`         | 5,000  | Overpass API request timeout (`osmFetcher.ts`)                                                            |
| `NOMINATIM_TIMEOUT_MS`        | 3,000  | Nominatim fallback request timeout (`osmFetcher.ts`)                                                      |
| `ATTESTATION_RADIUS_METERS`   | 100    | Maximum GPS distance for proof-of-presence                                                                |
| `MAX_CACHE_SIZE`              | 500    | Max MapKit enrichment cache entries in `poiEnricher.ts`                                                   |

## Overpass replacement (local-first query)

Overpass is a query service over OpenStreetMap, but almost every query the app
issues is one of a handful of fixed shapes. Those are precomputed at pack build
time and answered on device; Overpass remains only as an escape hatch.

| Tier | Module                        | Answers                                                                                                                             | Network                         |
| ---- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| 0    | `localPoiIndex.ts`            | named POIs in a bbox, filtered by primary tag / arbitrary tags / name (FTS5)                                                        | none when the region is covered |
| 1    | `../regions/shardManifest.ts` | POI data for areas outside a downloaded pack, sharded and content-addressed so any seeding peer (or community archive) can serve it | peer fetch, hash-verified       |
| 2    | `verifiableShardIndex.ts`     | long-tail tag queries answered by another device, with Merkle inclusion proofs                                                      | peer only                       |

### Local index tables

- `osm_pois` — one row per indexed OSM POI, addressed by `(osm_type, osm_id)`
- `osm_pois_fts` — FTS5 over name/subtype (`unicode61`, prefix 2/3/4)
- `local_poi_coverage` — one row per imported region; separates "nothing here"
  from "no data here"
- `local_poi_shapes` — which tag shapes the pack actually indexed, and whether
  unnamed features are included

`local_poi_coverage` alone can only answer "is this box covered by a pack?".
That is not enough to retire a third-party request: a category with genuinely
zero matches looks identical to a tag the pack never indexed, so a sparse area
would still call Overpass to find out nothing. `local_poi_shapes` closes that
gap — the pack publishes the shapes it built (`key`, `value`, `named_only`,
`poi_count`; `value = '*'` means any value of that key), and
`hasLocalPoiShapeCoverage` answers "would this pack have found one?" per query.
When it says yes, an empty result is final.

Packs built before shape metadata existed have no rows there, so
`hasLocalPoiShapeCoverage` returns false and behaviour degrades to the
coverage-only rule rather than lying.

Rows arrive from a region pack's `search.sqlite` (see
`importLocalPoiIndexFromPack`, invoked by `regions/packIndices.ts` after a
download) or from the app's own edits. The build rule lives in
`scripts/poi-index-shapes.json`; `__tests__/unit/poiIndexShapes.test.ts` fails
if a `PlaceCategory` can ask for a tag pair that file does not index.

`tags_json` is trimmed at build time to what the app reads
(`scripts/poi-tags.json`: explicit keys plus whole namespaces like `addr:*` and
`payment:*`, which are read as families). It is not the raw OSM tag map, so a
new tag read in app code needs a matching entry there —
`__tests__/unit/poiTagAllowlist.test.ts` scans the source for `tags['…']` and
fails otherwise, because the alternative failure is a silently empty field.

### Query behaviour

- `hasLocalPoiCoverage(bounds)` gates every consumer. A covered bbox is answered
  locally _even when the answer is empty_ — an honest empty result must not be
  turned into a third-party request.
- `hasLocalPoiShapeCoverage(bounds, keys, requireName)` decides whether that
  empty answer is authoritative. `categorySearchService` treats a shape-covered
  result as primary regardless of count, which is what stops "no pizza places
  within 5 km" from becoming an Overpass call inside a fully downloaded region.
- `buildLocalPoiQuery` is pure and covered by
  `__tests__/unit/localPoiIndex.test.ts` against real SQLite, including the
  `json_extract` path quoting for keys like `addr:street` and `fuel:diesel`.
- The OSM existence/edit match path (`queryOsmMatches` in `osmFetcher.ts`) is
  local-first too: it scans `queryLocalPoiCandidates` for the match radius, and
  when `hasLocalPoiShapeCoverage` proves the primary tag shape is indexed, an
  empty scan is final with no Overpass request. The seed ledger
  (`overtureSeedLedger.getSeededOsmNodeForOverturePlace`) short-circuits matches
  for Overture places this device already submitted.
- Any index failure (missing table, schema race, test environment) returns
  `null`/`false` and the caller falls back to the network, so a broken index can
  never make search worse than Overpass.

### No project-hosted infrastructure

Every layer above is designed so Polaris itself never runs a CDN, backend, or
origin: tier 0 is computed on the device, tier 1 bytes live inside the region
pack that peers already replicate, tier 2 is answered by other devices, and the
Overpass fallback goes to public community mirrors. Supplementary HTTP sources
are the community/third-party services the project has explicitly adopted (for
example Overture's published archives); if none of them is reachable the app
still works, just with less coverage.

### Peer answers over the swarm

`backend/shard-answer.mjs` runs inside the Hyperdrive worklet. A peer seeding a
pack already holds `shards/<cell>.jsonl`, so it reads those bytes, filters them,
and replies with Merkle inclusion proofs over a length-prefixed JSON frame
protocol on the shard's topic (`polaris/shard/<shardId>`). The app
(`hyperswarmShardClient` → `peerPoiQuery`) verifies every proof against the root
from the signed shard manifest and rejects a short answer when the committed row
count is known.

Peer rows answer the _current_ query only: they are never imported and never
recorded as coverage, because a filtered answer says nothing about the rest of
the cell. `__tests__/unit/shardAnswerContract.test.ts` runs the worklet module
under Node and compares its roots and proof layout with the app verifier.

### Overpass fallback policy

`overpassClient.ts` is deliberately conservative: mirrors are tried
sequentially (never hedged), a failing mirror enters exponential cooldown, only
one request is in flight app-wide, every request carries a contactable
`User-Agent`, and the signed remote config flag `overpassQuery` disables the
fallback entirely.

## Related Files

- [`src/utils/poiSpatialFilter.ts`](../../utils/poiSpatialFilter.ts) — Zoom-adaptive density filtering with placement grid
- [`src/utils/poiCategories.ts`](../../utils/poiCategories.ts) — Icon/color mappings for 60+ POI categories
- [`src/utils/placeToOsmPoi.ts`](../../utils/placeToOsmPoi.ts) — Overture Place → OsmPoi conversion (60+ categories)
- [`src/components/map/POILayer.tsx`](../../components/map/POILayer.tsx) — Map pill badge rendering
- [`src/stores/osmPoiStore.ts`](../../stores/osmPoiStore.ts) — Viewport POIs, selected POI, enrichment, category search
- [`src/stores/poiStore.ts`](../../stores/poiStore.ts) — Overture/local places, reviews, pending edits
- [`src/components/poi/PlaceMediaCarousel.tsx`](../../components/poi/PlaceMediaCarousel.tsx) — Single place-media carousel: on-device POI-website photos merged with open-licensed Wikimedia Commons media
- [`app/poi/`](../../../app/poi/) — POI detail, edit, OSM edit, and review screens
