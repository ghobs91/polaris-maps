import type { OsmPoi } from '../services/poi/osmFetcher';

export interface ViewportBounds {
  minLat: number;
  minLng: number;
  maxLat: number;
  maxLng: number;
}

// Keep street-level rendering aligned with the Overture fetch threshold in
// MapView so dense storefront POIs are not fetched at z17 and then thinned out
// by the pre-street-level display path until z17.25.
export const STREET_LEVEL_POI_ZOOM = 17;

/**
 * Zoom-adaptive cap on total displayed POI markers.
 * At street level (zoom ≥ 17) we allow up to 420 markers: the icon-only badge
 * is compact, and the subset that renders a name pill is thinned separately by
 * {@link filterPoiLabelsForDisplay}.
 */
function maxTotalForZoom(zoom: number): number {
  if (zoom >= 17) return 420;
  if (zoom >= 16) return 400;
  if (zoom >= 15) return 300;
  if (zoom >= 14) return 180;
  return 100;
}

/**
 * Convert a (lat, lng) coordinate to absolute Web Mercator pixel coordinates
 * at the given MapLibre zoom level. Large absolute values, but differences
 * between two results give accurate screen-pixel distances.
 */
function toPixel(lat: number, lng: number, zoom: number): { x: number; y: number } {
  const scale = 256 * Math.pow(2, zoom);
  const x = ((lng + 180) / 360) * scale;
  const sinLat = Math.sin((lat * Math.PI) / 180);
  const y = (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) * scale;
  return { x, y };
}

/**
 * Approximate label dimensions in screen pixels. `LABEL_*` tracks the actual
 * truncated text footprint used in POILayer so label filtering matches what
 * users see.
 */
const LABEL_W = 104;
const LABEL_H = 30;

const METERS_PER_DEG_LAT = 111_320;

/**
 * Camera attitude for POI thinning. Bearing is MapLibre's degrees clockwise
 * from north; pitch is degrees above the horizon-facing plan view.
 */
export interface CameraTilt {
  pitch: number;
  bearing: number;
}

/**
 * Below this pitch the camera still reads as plan view, so plan-view spacing is
 * what the user sees and no foreshortening is applied.
 */
export const TILT_PITCH_THRESHOLD_DEG = 25;

/**
 * Floor on the depth compression, reached around 63°.
 *
 * Without a floor a 60°+ camera compresses the far field so hard that a single
 * exclusion column would clear the whole horizon band and the map would go
 * empty. 0.45 keeps roughly the far-field separation of a 63° camera, which the
 * browse pinch gesture can reach but the navigation camera's 55° does not.
 */
export const MIN_DEPTH_SCALE = 0.45;

/**
 * How much the pitched camera compresses screen distance along its depth axis.
 *
 * 1 means no pitch (plan view). At 55° a screen pixel along the view direction
 * covers 1/cos(55°) ≈ 1.74× the ground distance of a pixel across it, so POIs
 * spaced for plan view pile up on the horizon band — the density blow-up that
 * only appears once the map is tilted.
 */
export function depthScaleForPitch(pitch: number): number {
  if (!Number.isFinite(pitch) || pitch <= TILT_PITCH_THRESHOLD_DEG) return 1;
  const clamped = Math.min(85, pitch);
  return Math.max(MIN_DEPTH_SCALE, Math.cos((clamped * Math.PI) / 180));
}

/**
 * Floor on how much extra exclusion area a tilted camera earns, reached at the
 * same angle as {@link MIN_DEPTH_SCALE}.
 */
export const MAX_TILT_DENSITY = 2.2;

/**
 * Extra exclusion area a tilted camera needs on top of the depth compression.
 *
 * `depthScaleForPitch` only restores screen-space spacing along the view
 * direction, which keeps a tilted map pinning exactly as many labels *per
 * screen pixel* as a flat one. That is still too dense: the pitched trapezoid
 * covers several times more ground near the horizon, so the same per-pixel
 * spacing packs 2–3× the labels onto the screen (the horizon band of a 55°
 * camera, where the user reported the crowding). Scaling both axes by
 * `1 / depthScale` trades that expanded ground area back, so the label count per
 * screen stays close to the plan-view count instead of growing with tilt.
 */
export function tiltDensity(tilt?: CameraTilt): number {
  const depthScale = depthScaleForPitch(tilt?.pitch ?? 0);
  if (depthScale >= 1) return 1;
  return Math.min(MAX_TILT_DENSITY, 1 / depthScale);
}

/**
 * Map plan-view offsets into the pitched camera's screen axes.
 *
 * Returns null when the camera is flat enough that the work would be wasted.
 *
 * Offsets are expressed east/south (screen-right and screen-down at bearing 0),
 * the axes the mercator pixel space and the exclusion grids already use. The
 * camera's screen-right unit vector is `(cos h, sin h)` and its screen-down unit
 * vector is `(-sin h, cos h)` for bearing h, so the rotation alone would only
 * re-orient the grid; the useful part is the depth compression afterwards.
 *
 * Compressing depth *coordinates* is deliberate. It scales every depth
 * difference inside `hasOverlap`, which is exactly equivalent to widening the
 * depth gap by `1/depthScale` for each pair — without having to touch the
 * gap/cell arithmetic that the placement grid depends on.
 */
function cameraProjector(
  tilt?: CameraTilt,
): ((xEast: number, ySouth: number) => { x: number; y: number }) | null {
  const depthScale = depthScaleForPitch(tilt?.pitch ?? 0);
  if (depthScale >= 1) return null;
  const bearing = (((tilt?.bearing ?? 0) % 360) * Math.PI) / 180;
  const cos = Math.cos(bearing);
  const sin = Math.sin(bearing);
  return (xEast, ySouth) => ({
    x: xEast * cos + ySouth * sin,
    y: (-xEast * sin + ySouth * cos) * depthScale,
  });
}

function viewportMargin(bounds: ViewportBounds): { lat: number; lng: number } {
  return {
    lat: Math.max(0.00015, (bounds.maxLat - bounds.minLat) * 0.08),
    lng: Math.max(0.00015, (bounds.maxLng - bounds.minLng) * 0.08),
  };
}

function isWithinViewport(poi: OsmPoi, bounds: ViewportBounds): boolean {
  const margin = viewportMargin(bounds);
  return (
    poi.lat >= bounds.minLat - margin.lat &&
    poi.lat <= bounds.maxLat + margin.lat &&
    poi.lng >= bounds.minLng - margin.lng &&
    poi.lng <= bounds.maxLng + margin.lng
  );
}

function toLocalMeters(lat: number, lng: number, refLat: number): { x: number; y: number } {
  const metersPerDegLng = Math.max(1, METERS_PER_DEG_LAT * Math.cos((refLat * Math.PI) / 180));
  return {
    x: lng * metersPerDegLng,
    y: lat * METERS_PER_DEG_LAT,
  };
}

function streetLevelBuildingGapMeters(zoom: number): number {
  if (zoom >= 19) return 8;
  if (zoom >= 18) return 11;
  if (zoom >= STREET_LEVEL_POI_ZOOM) return 14;
  return 18;
}

function exclusionGaps(zoom: number): { gapX: number; gapY: number } {
  if (zoom >= STREET_LEVEL_POI_ZOOM) {
    return {
      gapX: 12,
      gapY: 10,
    };
  }
  // At zoom ≥ 17 (street level), shrink gaps to ~35% of default so dense
  // shopping centres render all storefronts. Scale linearly between z14–z17.
  const t = Math.min(1, Math.max(0, (zoom - 14) / 3)); // 0 at z14, 1 at z17+
  const scale = 1 - t * 0.65; // 1.0 → 0.35
  return {
    gapX: (LABEL_W + 4) * scale,
    gapY: (LABEL_H + 3) * scale,
  };
}

function labelExclusionGaps(zoom: number): { gapX: number; gapY: number } {
  if (zoom >= STREET_LEVEL_POI_ZOOM) {
    // Labels render as a name pill extending to the right of the icon (see
    // POILayer's PoiBadge). The pill reaches ~126px past the icon centre, so
    // two names on the same row must sit at least that far apart or one pill
    // would run under the other; nearer names are staggered vertically. gapY
    // clears the pill height so vertically adjacent pills cannot touch.
    return { gapX: 126, gapY: 24 };
  }

  const { gapX, gapY } = exclusionGaps(zoom);
  return {
    gapX: Math.max(gapX, 32),
    gapY: Math.max(gapY, 16),
  };
}

/**
 * Grid-based spatial index for O(1) amortised overlap checks.
 * Cells are sized to the exclusion gap so only a 3×3 neighbourhood
 * needs to be inspected per candidate.
 */
class PlacementGrid {
  private cells = new Map<number, Array<{ x: number; y: number }>>();

  constructor(
    private cellW: number,
    private cellH: number,
  ) {}

  private key(cx: number, cy: number): number {
    // Cantor-style pairing — avoids string allocation per lookup
    const a = cx >= 0 ? 2 * cx : -2 * cx - 1;
    const b = cy >= 0 ? 2 * cy : -2 * cy - 1;
    return ((a + b) * (a + b + 1)) / 2 + b;
  }

  insert(x: number, y: number): void {
    const cx = Math.floor(x / this.cellW);
    const cy = Math.floor(y / this.cellH);
    const k = this.key(cx, cy);
    const cell = this.cells.get(k);
    if (cell) cell.push({ x, y });
    else this.cells.set(k, [{ x, y }]);
  }

  hasOverlap(x: number, y: number, gapX: number, gapY: number): boolean {
    const cx = Math.floor(x / this.cellW);
    const cy = Math.floor(y / this.cellH);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const cell = this.cells.get(this.key(cx + dx, cy + dy));
        if (!cell) continue;
        for (const p of cell) {
          if (Math.abs(x - p.x) < gapX && Math.abs(y - p.y) < gapY) return true;
        }
      }
    }
    return false;
  }
}

function selectStreetLevelCandidates(
  entries: Array<{ poi: OsmPoi; x: number; y: number }>,
  bounds: ViewportBounds,
  zoom: number,
  tilt?: CameraTilt,
): Array<{ poi: OsmPoi; x: number; y: number }> {
  const refLat = (bounds.minLat + bounds.maxLat) / 2;
  const buildingGapMeters = streetLevelBuildingGapMeters(zoom) * tiltDensity(tilt);
  const buildingGrid = new PlacementGrid(buildingGapMeters, buildingGapMeters);
  const project = cameraProjector(tilt);
  const selected: Array<{ poi: OsmPoi; x: number; y: number }> = [];

  for (const entry of entries) {
    const { x: meterX, y: meterY } = toLocalMeters(entry.poi.lat, entry.poi.lng, refLat);
    // `toLocalMeters` counts latitude upwards; the grid's depth axis counts
    // downwards, so the sign flips on the way into camera space.
    const placed = project ? project(meterX, -meterY) : { x: meterX, y: -meterY };
    if (buildingGrid.hasOverlap(placed.x, placed.y, buildingGapMeters, buildingGapMeters)) continue;
    buildingGrid.insert(placed.x, placed.y);
    selected.push(entry);
  }

  return selected;
}

/**
 * Filters a raw POI list down to a non-overlapping, category-diverse subset
 * suitable for display as icon+label markers on the map.
 *
 * Algorithm:
 *  1. Convert every POI's lat/lng to absolute Mercator pixel coordinates.
 *  2. Group by subtype and interleave (round-robin) to build a diversity-first
 *     candidate order — so different category types appear before duplicates.
 *  3. Greedily select: skip any candidate whose pill bounding box overlaps an
 *     already-placed one.
 *  4. Stop at MAX_TOTAL.
 *
 * The pixel exclusion zone is naturally zoom-aware: at low zoom each pill
 * covers a much larger geographic area so fewer can fit; at street level
 * dense co-located businesses appear without overlap.
 */
/**
 * Viewport-only cull, with no pixel-exclusion thinning.
 *
 * Below street level the layer folds dense areas into count badges, so it needs
 * every POI inside the viewport: pixel-exclusion selection runs *before*
 * clustering, and at metro zoom one exclusion cell spans several kilometres,
 * which used to throw away ~99% of the markers (a 90 km view of 481 charging
 * stations collapsed to 2) before they could be counted into a cluster.
 */
export function filterPoisInViewport(pois: OsmPoi[], bounds: ViewportBounds): OsmPoi[] {
  return pois.filter((poi) => isWithinViewport(poi, bounds));
}

export function filterPoisForDisplay(
  pois: OsmPoi[],
  bounds: ViewportBounds,
  zoom: number,
  tilt?: CameraTilt,
): OsmPoi[] {
  if (pois.length === 0) return [];

  // POI fetching may use padded bounds to keep nearby businesses warm in the
  // cache, but display selection must only consider the actual visible viewport
  // (plus a tiny margin for edge markers). Otherwise off-screen POIs consume
  // street-level slots and visible storefronts disappear.
  const viewportPois = pois.filter((poi) => isWithinViewport(poi, bounds));
  if (viewportPois.length === 0) return [];

  // -- 1. Compute pixel positions -------------------------------------------
  // A pitched camera foreshortens depth, so positions are moved into camera
  // space first: the exclusion grid below then measures screen distance, not
  // ground distance. Without this the horizon band of a tilted map renders at
  // plan-view density and the pins pile up (see `depthScaleForPitch`).
  const project = cameraProjector(tilt);
  type Entry = { poi: OsmPoi; x: number; y: number };
  const entries: Entry[] = viewportPois.map((poi) => {
    const { x, y } = toPixel(poi.lat, poi.lng, zoom);
    if (!project) return { poi, x, y };
    const placed = project(x, y);
    return { poi, x: placed.x, y: placed.y };
  });

  // -- 2. Candidate ordering -------------------------------------------------
  let candidates: Entry[];
  if (zoom >= STREET_LEVEL_POI_ZOOM) {
    // At street level, Google/Apple-style rendering favours local completeness
    // over viewport-wide category diversity. Collapse only near-identical
    // storefront coordinates so adjacent buildings can all remain visible.
    candidates = selectStreetLevelCandidates(entries, bounds, zoom, tilt);
  } else {
    // Group by subtype so we interleave categories: restaurant, cafe,
    // pharmacy, restaurant (2nd), cafe (2nd), … rather than all restaurants
    // first.
    const groups = new Map<string, Entry[]>();
    for (const entry of entries) {
      const key = `${entry.poi.type}/${entry.poi.subtype}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(entry);
    }

    const groupArrays = [...groups.values()];
    const maxLen = Math.max(...groupArrays.map((g) => g.length));
    candidates = [];
    for (let i = 0; i < maxLen; i++) {
      for (const g of groupArrays) {
        if (i < g.length) candidates.push(g[i]);
      }
    }
  }

  // -- 3. Greedy pixel-exclusion selection (grid-accelerated) ---------------
  const maxTotal = maxTotalForZoom(zoom);
  const density = tiltDensity(tilt);
  const { gapX: planGapX, gapY: planGapY } = exclusionGaps(zoom);
  const gapX = planGapX * density;
  const gapY = planGapY * density;
  const grid = new PlacementGrid(gapX, gapY);
  const result: OsmPoi[] = [];

  for (const { poi, x, y } of candidates) {
    if (result.length >= maxTotal) break;
    if (grid.hasOverlap(x, y, gapX, gapY)) continue;
    grid.insert(x, y);
    result.push(poi);
  }

  return result;
}

/**
 * Selects the subset of already-visible POIs that should render text labels.
 * Icons can remain denser, but labels need a much wider exclusion zone to
 * avoid unreadable collisions in strip malls and downtown blocks.
 */
export function filterPoiLabelsForDisplay(
  pois: OsmPoi[],
  bounds: ViewportBounds,
  zoom: number,
  tilt?: CameraTilt,
): OsmPoi[] {
  if (pois.length === 0) return [];

  const project = cameraProjector(tilt);
  const entries = pois
    .filter((poi) => isWithinViewport(poi, bounds))
    .map((poi) => {
      const { x, y } = toPixel(poi.lat, poi.lng, zoom);
      if (!project) return { poi, x, y };
      const placed = project(x, y);
      return { poi, x: placed.x, y: placed.y };
    });
  if (entries.length === 0) return [];

  const density = tiltDensity(tilt);
  const { gapX: planGapX, gapY: planGapY } = labelExclusionGaps(zoom);
  const gapX = planGapX * density;
  const gapY = planGapY * density;
  const grid = new PlacementGrid(gapX, gapY);
  const result: OsmPoi[] = [];

  for (const { poi, x, y } of entries) {
    if (grid.hasOverlap(x, y, gapX, gapY)) continue;
    grid.insert(x, y);
    result.push(poi);
  }

  return result;
}
