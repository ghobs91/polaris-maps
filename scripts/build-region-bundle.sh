#!/usr/bin/env bash
# build-region-bundle.sh — Produce geocoding + Overture bundles for a Geofabrik region.
#
# Usage: ./scripts/build-region-bundle.sh north-america/us/new-york
#        (the region's full Geofabrik path, as in scripts/regions.json's
#        `geofabrik` field — the extract lives in a directory named after it)
#
# Prerequisites: osmium + python3 osmium bindings, duckdb, node (>=22), gzip
# Output: geocoding-data.sqlite.gz, overture-places.sqlite.gz,
#         overture-transportation.sqlite.gz, overture-divisions.sqlite.gz, search.sqlite.gz,
#         transit.sqlite.gz, shards.json, shards/, manifest-entry.json

set -euo pipefail

SLUG="${1:?Usage: $0 <geofabrik-path>  (e.g. north-america/us/new-york)}"
REGION_ID="${SLUG//\//-}"
HUMAN_NAME="$(echo "$SLUG" | sed 's|.*/||; s/-/ /g' | awk '{for(i=1;i<=NF;i++) $i=toupper(substr($i,1,1)) tolower(substr($i,2))}1')"
VERSION="$(date +%Y-%m-%d)"
OVERTURE_RELEASE="${OVERTURE_RELEASE:-2026-12-16.0}"
WORK_DIR="$(mktemp -d)"

cleanup() { rm -rf "$WORK_DIR"; }
trap cleanup EXIT

echo "==> Working in $WORK_DIR"
echo "==> Region: $SLUG → id=$REGION_ID"

# ── 1. Download Geofabrik extract ────────────────────────────────────────────
# Geofabrik serves each extract from a directory named after it; the legacy
# flat form 404s for nested regions (see scripts/verify-geofabrik-paths.mjs).
PBF_URL="https://download.geofabrik.de/${SLUG}/${SLUG##*/}-latest.osm.pbf"
echo "==> Downloading $PBF_URL …"
curl -fSL -o "$WORK_DIR/input.osm.pbf" "$PBF_URL"

# ── 2. Filter to named/addressed features ────────────────────────────────────
echo "==> Filtering with osmium …"
osmium tags-filter "$WORK_DIR/input.osm.pbf" \
  n/name w/name n/addr:housenumber w/addr:housenumber \
  -o "$WORK_DIR/filtered.osm.pbf"

# ── 3. Build geocoding SQLite ────────────────────────────────────────────────
echo "==> Building geocoding-data.sqlite …"
node "$(dirname "$0")/osm-to-geocoding-sqlite.mjs" \
  "$WORK_DIR/filtered.osm.pbf" "$REGION_ID"
mv geocoding-data.sqlite "$WORK_DIR/geocoding-data.sqlite"

# ── 3b. Build on-device POI + transit indices ───────────────────────────────
# These are what keep Overpass/transit queries off the network for a downloaded
# region (see src/services/poi/localPoiIndex.ts). Run against the *unfiltered*
# extract: POIs are indexed by tag shape (including unnamed features like
# parking lots) and transit route relations need unnamed railway ways and their
# geometry. POIs are extracted by DuckDB, transit by osmium.
echo "==> Building search.sqlite + transit.sqlite …"
python3 "$(dirname "$0")/osm-to-search-sqlite.py" \
  "$WORK_DIR/input.osm.pbf" "$REGION_ID" "$WORK_DIR"

# ── 3c. Split POIs into content-addressed shards ────────────────────────────
echo "==> Building POI shards …"
node "$(dirname "$0")/build-search-shards.mjs" \
  "$WORK_DIR/search.sqlite" "$WORK_DIR"

# ── 4. Extract bounding box from PBF metadata ───────────────────────────────
BBOX_JSON=$(osmium fileinfo -e -j "$WORK_DIR/input.osm.pbf" \
  | node -e "
    const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8'));
    const h=d.header?.boxes?.[0] ?? d.header?.option?.bounds;
    if(!h) { console.error('No bbox in PBF header'); process.exit(1); }
    // osmium returns [left,bottom,right,top] or object
    if(Array.isArray(h)) {
      console.log(JSON.stringify({west:h[0],south:h[1],east:h[2],north:h[3]}));
    } else {
      console.log(JSON.stringify({west:h.left,south:h.bottom,east:h.right,north:h.top}));
    }
")
WEST=$(echo "$BBOX_JSON" | node -pe "JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).west")
SOUTH=$(echo "$BBOX_JSON" | node -pe "JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).south")
EAST=$(echo "$BBOX_JSON" | node -pe "JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).east")
NORTH=$(echo "$BBOX_JSON" | node -pe "JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).north")

echo "==> Bounding box: W=$WEST S=$SOUTH E=$EAST N=$NORTH"

# ── 4b. Merge Overture addresses into the geocoding SQLite ──────────────────
# Overture addresses fill gaps in OSM's partial address coverage. Merged into
# the existing geocoding_data schema at build time, so the app importer and
# on-device search path work unchanged. OSM rows win on number+street within
# ~75 m, preventing duplicates.
echo "==> Merging Overture addresses into geocoding-data.sqlite …"
duckdb -c "
  INSTALL spatial; LOAD spatial;
  INSTALL sqlite; LOAD sqlite;
  SET s3_region='us-west-2';
  ATTACH '${WORK_DIR}/geocoding-data.sqlite' AS geo (TYPE SQLITE);
  CREATE TEMP TABLE existing AS
    SELECT lower(coalesce(housenumber,'')) AS hn,
           lower(coalesce(street,'')) AS st, lat, lng
    FROM geo.geocoding_data;
  INSERT INTO geo.geocoding_data
    (text,type,housenumber,street,city,state,postcode,country,lat,lng,region_id)
  SELECT
    CASE WHEN coalesce(a.postal_city,
           CASE WHEN len(a.address_levels) >= 2 THEN a.address_levels[-1].value END) IS NOT NULL
         THEN concat_ws(' ', a.number, a.street) || ', ' ||
              coalesce(a.postal_city,
                CASE WHEN len(a.address_levels) >= 2 THEN a.address_levels[-1].value END)
         ELSE concat_ws(' ', a.number, a.street) END,
    'address_overture',
    a.number, a.street,
    coalesce(a.postal_city,
      CASE WHEN len(a.address_levels) >= 2 THEN a.address_levels[-1].value END),
    CASE WHEN len(a.address_levels) >= 1 THEN a.address_levels[1].value ELSE NULL END,
    a.postcode, a.country,
    ST_Y(a.geometry), ST_X(a.geometry),
    '${REGION_ID}'
  FROM read_parquet(
    's3://overturemaps-us-west-2/release/${OVERTURE_RELEASE}/theme=addresses/type=address/*',
    hive_partitioning=1
  ) a
  WHERE a.bbox.xmin BETWEEN ${WEST} AND ${EAST}
    AND a.bbox.ymin BETWEEN ${SOUTH} AND ${NORTH}
    AND a.number IS NOT NULL AND a.street IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM existing e
      WHERE e.hn = lower(coalesce(a.number,''))
        AND e.st = lower(coalesce(a.street,''))
        AND abs(e.lat - ST_Y(a.geometry)) < 0.0007
        AND abs(e.lng - ST_X(a.geometry)) < 0.0007
    );
  DETACH geo;
"

# ── 5. Build Overture places SQLite via DuckDB ───────────────────────────────
echo "==> Building overture-places.sqlite with DuckDB …"
duckdb -c "
  INSTALL spatial; LOAD spatial;
  INSTALL sqlite; LOAD sqlite;
  SET s3_region='us-west-2';
  ATTACH '${WORK_DIR}/overture-places.sqlite' AS places_db (TYPE SQLITE);
  CREATE TABLE places_db.places AS
    SELECT
      id,
      names.primary AS name,
      basic_category,
      -- `category_primary` kept for bundle-schema compatibility; the removed
      -- `categories` column is replaced by `taxonomy.primary`.
      taxonomy.primary AS category_primary,
      taxonomy.primary AS taxonomy_primary,
      to_json(taxonomy.hierarchy) AS taxonomy_hierarchy,
      to_json(taxonomy.alternates) AS taxonomy_alternates,
      to_json(names.common) AS names_common,
      to_json(names.rules) AS names_rules,
      confidence,
      operating_status,
      ST_X(geometry) AS lng,
      ST_Y(geometry) AS lat,
      addresses[1].freeform AS addr_freeform,
      addresses[1].locality AS addr_locality,
      addresses[1].region AS addr_region,
      addresses[1].postcode AS addr_postcode,
      addresses[1].country AS addr_country,
      to_json(addresses) AS addresses,
      phones[1] AS phone,
      websites[1] AS website,
      to_json(phones) AS phones,
      to_json(websites) AS websites,
      to_json(emails) AS emails,
      to_json(socials) AS socials,
      to_json(sources) AS sources,
      version AS overture_version,
      brand.wikidata AS brand_wikidata,
      brand.names.primary AS brand_name
    FROM read_parquet(
      's3://overturemaps-us-west-2/release/${OVERTURE_RELEASE}/theme=places/type=place/*',
      hive_partitioning=1
    )
    WHERE bbox.xmin BETWEEN ${WEST} AND ${EAST}
      AND bbox.ymin BETWEEN ${SOUTH} AND ${NORTH}
      AND confidence >= 0.5;
  DETACH places_db;
"

# ── 5b. Build Overture transportation speed limits SQLite via DuckDB ─────────
# Only segments carrying speed limits are shipped: they are ~500 KB gzipped
# for a metro bbox, vs ~1.4 MB when access/surface/turn attributes are included,
# and only the speed-limit slice currently has a consumer
# (`services/speedLimits/overtureRoads.ts`).
echo "==> Building overture-transportation.sqlite with DuckDB …"
duckdb -c "
  INSTALL spatial; LOAD spatial;
  INSTALL sqlite; LOAD sqlite;
  SET s3_region='us-west-2';
  ATTACH '${WORK_DIR}/overture-transportation.sqlite' AS roads_db (TYPE SQLITE);
  CREATE TABLE roads_db.segments AS
    SELECT
      id,
      names.primary AS name,
      class AS road_class,
      subtype,
      to_json(speed_limits) AS speed_limits,
      version AS overture_version,
      bbox.ymin AS bbox_min_lat,
      bbox.xmin AS bbox_min_lon,
      bbox.ymax AS bbox_max_lat,
      bbox.xmax AS bbox_max_lon,
      ST_AsGeoJSON(geometry) AS geometry
    FROM read_parquet(
      's3://overturemaps-us-west-2/release/${OVERTURE_RELEASE}/theme=transportation/type=segment/*',
      hive_partitioning=1
    )
    WHERE bbox.xmin BETWEEN ${WEST} AND ${EAST}
      AND bbox.ymin BETWEEN ${SOUTH} AND ${NORTH}
      AND speed_limits IS NOT NULL
      AND len(speed_limits) > 0;
  DETACH roads_db;
"

# ── 5c. Build Overture divisions country/norms SQLite via DuckDB ─────────────
# Country polygons clipped to the region, simplified, with norms.driving_side
# joined from the division feature. Small per-region asset used by
# `services/divisions/overtureDivisions.ts` for driving-side maneuver glyphs and
# the offline country fallback.
echo "==> Building overture-divisions.sqlite with DuckDB …"
duckdb -c "
  INSTALL spatial; LOAD spatial;
  INSTALL sqlite; LOAD sqlite;
  SET s3_region='us-west-2';
  ATTACH '${WORK_DIR}/overture-divisions.sqlite' AS div_db (TYPE SQLITE);
  CREATE TABLE div_db.country_areas (
    id TEXT PRIMARY KEY, country TEXT, name TEXT, driving_side TEXT,
    bbox_min_lat DOUBLE, bbox_min_lon DOUBLE, bbox_max_lat DOUBLE, bbox_max_lon DOUBLE,
    geometry TEXT
  );
  INSERT INTO div_db.country_areas
  WITH clipped AS (
    SELECT a.id, a.country, a.names.primary AS name, d.norms.driving_side,
           ST_Intersection(a.geometry, ST_MakeEnvelope(${WEST}, ${SOUTH}, ${EAST}, ${NORTH})) AS geom
    FROM read_parquet(
      's3://overturemaps-us-west-2/release/${OVERTURE_RELEASE}/theme=divisions/type=division_area/*',
      hive_partitioning=1
    ) a
    JOIN read_parquet(
      's3://overturemaps-us-west-2/release/${OVERTURE_RELEASE}/theme=divisions/type=division/*',
      hive_partitioning=1
    ) d ON d.id = a.division_id
    WHERE a.subtype='country' AND a.is_land=true
      AND a.bbox.xmax >= ${WEST} AND a.bbox.xmin <= ${EAST}
      AND a.bbox.ymax >= ${SOUTH} AND a.bbox.ymin <= ${NORTH}
      AND d.norms.driving_side IS NOT NULL
  )
  SELECT id, country, name, driving_side,
         ST_YMin(geom), ST_XMin(geom), ST_YMax(geom), ST_XMax(geom),
         ST_AsGeoJSON(ST_SimplifyPreserveTopology(geom, 0.002))
  FROM clipped WHERE NOT ST_IsEmpty(geom);
  DETACH div_db;
"

# ── 6. Optional transit timetable ───────────────────────────────────────────
# Scheduled connections for offline journey planning (Tier 0). Opt-in because a
# pack build does not necessarily have the region's GTFS zip to hand; without it
# the pack still works, the planner just falls through to a live source.
TIMETABLE_GZ=""
TIMETABLE_SIZE=0
if [ -n "${GTFS_ZIP:-}" ]; then
  echo "==> Building transit-timetable.sqlite from ${GTFS_ZIP} …"
  python3 "$(dirname "$0")/build-transit-timetable.py" \
    "$GTFS_ZIP" "$WORK_DIR" --region-id "$REGION_ID"
  gzip -9 -k "$WORK_DIR/transit-timetable.sqlite"
  TIMETABLE_GZ="$WORK_DIR/transit-timetable.sqlite.gz"
  TIMETABLE_SIZE=$(stat -f%z "$TIMETABLE_GZ" 2>/dev/null \
    || stat -c%s "$TIMETABLE_GZ")
else
  echo "==> Skipping transit timetable (set GTFS_ZIP to build one)"
fi

# ── 7. Gzip outputs ─────────────────────────────────────────────────────────
echo "==> Compressing outputs …"
gzip -9 -k "$WORK_DIR/geocoding-data.sqlite"
gzip -9 -k "$WORK_DIR/overture-places.sqlite"
gzip -9 -k "$WORK_DIR/overture-transportation.sqlite"
gzip -9 -k "$WORK_DIR/overture-divisions.sqlite"
gzip -9 -k "$WORK_DIR/search.sqlite"
gzip -9 -k "$WORK_DIR/transit.sqlite"

GEOCODING_SIZE=$(stat -f%z "$WORK_DIR/geocoding-data.sqlite.gz" 2>/dev/null \
  || stat -c%s "$WORK_DIR/geocoding-data.sqlite.gz")
PLACES_SIZE=$(stat -f%z "$WORK_DIR/overture-places.sqlite.gz" 2>/dev/null \
  || stat -c%s "$WORK_DIR/overture-places.sqlite.gz")
TRANSPORTATION_SIZE=$(stat -f%z "$WORK_DIR/overture-transportation.sqlite.gz" 2>/dev/null \
  || stat -c%s "$WORK_DIR/overture-transportation.sqlite.gz")
DIVISIONS_SIZE=$(stat -f%z "$WORK_DIR/overture-divisions.sqlite.gz" 2>/dev/null \
  || stat -c%s "$WORK_DIR/overture-divisions.sqlite.gz")
SEARCH_SIZE=$(stat -f%z "$WORK_DIR/search.sqlite.gz" 2>/dev/null \
  || stat -c%s "$WORK_DIR/search.sqlite.gz")
TRANSIT_SIZE=$(stat -f%z "$WORK_DIR/transit.sqlite.gz" 2>/dev/null \
  || stat -c%s "$WORK_DIR/transit.sqlite.gz")

# ── 8. Write manifest entry ─────────────────────────────────────────────────
cat > "$WORK_DIR/manifest-entry.json" <<EOF
{
  "id": "${REGION_ID}",
  "name": "${HUMAN_NAME}",
  "version": "${VERSION}",
  "bounds": { "minLat": ${SOUTH}, "maxLat": ${NORTH}, "minLng": ${WEST}, "maxLng": ${EAST} },
  "geocodingUrl": "https://cdn.example.com/regions/${REGION_ID}/geocoding-data.sqlite.gz",
  "geocodingSizeBytes": ${GEOCODING_SIZE},
  "placesUrl": "https://cdn.example.com/regions/${REGION_ID}/overture-places.sqlite.gz",
  "placesSizeBytes": ${PLACES_SIZE},
  "transportationUrl": "https://cdn.example.com/regions/${REGION_ID}/overture-transportation.sqlite.gz",
  "transportationSizeBytes": ${TRANSPORTATION_SIZE},
  "divisionsUrl": "https://cdn.example.com/regions/${REGION_ID}/overture-divisions.sqlite.gz",
  "divisionsSizeBytes": ${DIVISIONS_SIZE},
  "searchIndexUrl": "https://cdn.example.com/regions/${REGION_ID}/search.sqlite.gz",
  "searchIndexSizeBytes": ${SEARCH_SIZE},
  "transitIndexUrl": "https://cdn.example.com/regions/${REGION_ID}/transit.sqlite.gz",
  "transitIndexSizeBytes": ${TRANSIT_SIZE}
}
EOF

# ── 9. Copy outputs to current directory ─────────────────────────────────────
cp "$WORK_DIR/geocoding-data.sqlite.gz" .
cp "$WORK_DIR/overture-places.sqlite.gz" .
cp "$WORK_DIR/overture-transportation.sqlite.gz" .
cp "$WORK_DIR/overture-divisions.sqlite.gz" .
cp "$WORK_DIR/search.sqlite.gz" .
cp "$WORK_DIR/transit.sqlite.gz" .
if [ -n "$TIMETABLE_GZ" ]; then
  cp "$TIMETABLE_GZ" .
fi
cp -R "$WORK_DIR/shards" .
cp "$WORK_DIR/shards.json" .
cp "$WORK_DIR/manifest-entry.json" .

echo ""
echo "=== BUILD COMPLETE ==="
echo "  geocoding-data.sqlite.gz  (${GEOCODING_SIZE} bytes)"
echo "  overture-places.sqlite.gz  (${PLACES_SIZE} bytes)"
echo "  overture-transportation.sqlite.gz (${TRANSPORTATION_SIZE} bytes)"
echo "  overture-divisions.sqlite.gz (${DIVISIONS_SIZE} bytes)"
echo "  search.sqlite.gz           (${SEARCH_SIZE} bytes)"
echo "  transit.sqlite.gz          (${TRANSIT_SIZE} bytes)"
if [ -n "$TIMETABLE_GZ" ]; then
  echo "  transit-timetable.sqlite.gz (${TIMETABLE_SIZE} bytes)"
fi
echo "  shards.json + shards/      (content-addressed POI shards)"
echo "  manifest-entry.json"
echo ""
echo "Upload instructions:"
echo "  1. Upload geocoding-data.sqlite.gz → https://cdn.example.com/regions/${REGION_ID}/geocoding-data.sqlite.gz"
echo "  2. Upload overture-places.sqlite.gz → https://cdn.example.com/regions/${REGION_ID}/overture-places.sqlite.gz"
echo "  2b. Upload search.sqlite.gz, transit.sqlite.gz, shards.json and shards/"
echo "      alongside them. Polaris hosts none of this — use whatever community"
echo "      or third-party origin serves the rest of the pack."
echo "  3. Merge manifest-entry.json into the master regions-catalog.json:"
echo "     jq '.regions += [input]' regions-catalog.json manifest-entry.json > tmp.json && mv tmp.json regions-catalog.json"
echo "  4. Upload regions-catalog.json → https://cdn.example.com/regions/catalog.json"
