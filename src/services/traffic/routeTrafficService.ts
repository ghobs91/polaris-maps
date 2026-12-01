import type { NormalizedTrafficSegment } from '../../models/traffic';
import { haversineMeters } from '../../utils/routeSnap';

/**
 * Default route color when no traffic data is available.
 *
 * A deeper blue than the old light cyan (`#2FD4F2`): the basemap paints most
 * carriageways white/light grey, so the route needs ~4.5:1 contrast against
 * white to stay legible at a glance instead of washing into the road.
 */
export const DEFAULT_ROUTE_COLOR = '#0B6ED6';

/** Display colors for the ETA number based on overall route traffic. */
export const ETA_COLOR_GREEN = '#4ADE80';
export const ETA_COLOR_ORANGE = '#FF9500';
export const ETA_COLOR_RED = '#FF3B30';

/**
 * Proximity threshold in degrees (~400 m at mid-latitudes).
 * Wider than half the sample spacing so every route midpoint falls within
 * range of a sampled point or the segment's own geometry extent.
 */
const MATCH_THRESHOLD_DEG = 0.004;

/** Map a congestion ratio (0–1) to a traffic color. */
export function congestionColor(ratio: number): string {
  if (ratio >= 0.75) return DEFAULT_ROUTE_COLOR; // free flow (same as default route color)
  if (ratio >= 0.5) return '#FFD600'; // yellow — slow
  if (ratio >= 0.25) return '#FF6D00'; // orange — congested
  return '#D50000'; // dark red — stopped / heavy delay
}

/** Squared Euclidean distance in degrees between two lng/lat scalars. */
function distSqXY(px: number, py: number, qx: number, qy: number): number {
  const dlng = px - qx;
  const dlat = py - qy;
  return dlng * dlng + dlat * dlat;
}

/** Squared Euclidean distance in degrees (avoids sqrt for comparisons). */
function distSq(a: [number, number], b: [number, number]): number {
  return distSqXY(a[0], a[1], b[0], b[1]);
}

/**
 * Compute the bearing (0–360°) from point a to point b.
 * Returns degrees clockwise from north.
 */
function bearingDeg(a: [number, number], b: [number, number]): number {
  const dlng = b[0] - a[0];
  const dlat = b[1] - a[1];
  const rad = Math.atan2(dlng, dlat);
  return ((rad * 180) / Math.PI + 360) % 360;
}

/**
 * Distance multiplier for segments whose direction differs significantly from
 * the route's. In dense urban grids, the closest segment by pure distance may
 * be on a parallel street with completely different traffic conditions.
 *
 * A heading more than 45° off counts as four times as far (2× in linear
 * distance terms), more than 20° as one and a half times.
 */
function bearingPenaltyFactor(routeBearing: number, segBearing: number): number {
  const bearingDiff = Math.abs(routeBearing - segBearing);
  const diff = Math.min(bearingDiff, 360 - bearingDiff);
  // Strong penalty when directions differ by > 45° — effectively pushes
  // the algorithm to prefer same-direction segments even if a cross-street
  // segment is physically closer.
  if (diff > 45) return 4;
  if (diff > 20) return 1.5;
  return 1;
}

/**
 * Effective distance that penalizes segments whose direction differs
 * significantly from the route's direction (see {@link bearingPenaltyFactor}).
 */
function penalizedDistSq(
  mid: [number, number],
  pt: [number, number],
  routeBearing: number,
  segBearing: number,
): number {
  return distSq(mid, pt) * bearingPenaltyFactor(routeBearing, segBearing);
}

/**
 * Minimum squared distance from a lng/lat point to the line a–b, in scalars.
 * This handles the case where a segment has sparse endpoints but the route
 * runs along the middle of it.
 */
function pointToSegDistSqXY(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return distSqXY(px, py, ax, ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  const dpx = px - projX;
  const dpy = py - projY;
  return dpx * dpx + dpy * dpy;
}

/** Tuple form of {@link pointToSegDistSqXY}. */
function pointToSegDistSq(p: [number, number], a: [number, number], b: [number, number]): number {
  return pointToSegDistSqXY(p[0], p[1], a[0], a[1], b[0], b[1]);
}

export type TrafficFeatureCollection = {
  type: 'FeatureCollection';
  features: Array<{
    type: 'Feature';
    properties: { color: string };
    geometry: { type: 'LineString'; coordinates: [number, number][] };
  }>;
};

/** Cell edge for the segment lookup grid: one match threshold (~400 m). */
const CELL_SIZE_DEG = MATCH_THRESHOLD_DEG;

/** Expand every segment bbox by slightly more than the threshold (cell edges). */
const CELL_PAD_DEG = MATCH_THRESHOLD_DEG * 1.01;

/**
 * A segment whose padded bounding box covers more grid cells than this is
 * scanned for every route point instead of being bucketed. Sparse segments are
 * rare; this keeps the grid bounded when they are not.
 */
const MAX_CELLS_PER_SEGMENT = 256;

const NO_SEGMENTS: readonly number[] = [];

interface SegmentGrid {
  /** Cell key → ascending segment indices whose geometry reaches the cell. */
  buckets: Map<string, number[]>;
  /** Ascending indices of oversized segments, considered for every point. */
  sparse: number[];
}

/** Grid cell key. Route points and segment bboxes quantise identically. */
function cellKey(cx: number, cy: number): string {
  return `${cx},${cy}`;
}

/**
 * Index traffic segments into a ~threshold-sized grid so a route point only
 * has to look at segments that could possibly be within the match threshold.
 *
 * Each segment is registered in every cell its bounding box overlaps after the
 * box is expanded by (just over) the threshold, so the cell holding a route
 * midpoint lists a superset of its possible matches. Distance checks still run
 * per candidate — the grid narrows the set, it never decides a match on its
 * own, so results are identical to scanning every segment.
 */
function buildSegmentGrid(segments: NormalizedTrafficSegment[]): SegmentGrid {
  const buckets = new Map<string, number[]>();
  const sparse: number[] = [];

  for (let s = 0; s < segments.length; s++) {
    const points = segments[s].coordinates;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    let hasFinitePoint = false;
    for (let j = 0; j < points.length; j++) {
      const x = points[j][0];
      const y = points[j][1];
      // A non-finite vertex can never satisfy `d < bestDistSq`, so it neither
      // contributes to the bbox nor needs to be visited.
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      hasFinitePoint = true;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    if (!hasFinitePoint) continue;

    const cx0 = Math.floor((minX - CELL_PAD_DEG) / CELL_SIZE_DEG);
    const cx1 = Math.floor((maxX + CELL_PAD_DEG) / CELL_SIZE_DEG);
    const cy0 = Math.floor((minY - CELL_PAD_DEG) / CELL_SIZE_DEG);
    const cy1 = Math.floor((maxY + CELL_PAD_DEG) / CELL_SIZE_DEG);
    if ((cx1 - cx0 + 1) * (cy1 - cy0 + 1) > MAX_CELLS_PER_SEGMENT) {
      sparse.push(s);
      continue;
    }
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const key = cellKey(cx, cy);
        const bucket = buckets.get(key);
        if (bucket) bucket.push(s);
        else buckets.set(key, [s]);
      }
    }
  }

  return { buckets, sparse };
}

/** Merge two ascending index lists into one ascending list. */
function mergeAscending(a: readonly number[], b: readonly number[]): readonly number[] {
  if (b.length === 0) return a;
  if (a.length === 0) return b;
  const merged: number[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] < b[j]) merged.push(a[i++]);
    else merged.push(b[j++]);
  }
  while (i < a.length) merged.push(a[i++]);
  while (j < b.length) merged.push(b[j++]);
  return merged;
}

/**
 * Build a GeoJSON FeatureCollection of color-coded line segments by matching
 * every route coordinate pair to nearby {@link NormalizedTrafficSegment}s.
 *
 * Consecutive pairs with the same color are merged into a single feature to
 * reduce the number of GeoJSON features while keeping precise coloring.
 *
 * Candidates come from a spatial grid built once per call, so the work per
 * route point is proportional to the traffic segments actually nearby instead
 * of to the whole feed; the nearest segment (and its congestion ratio) is
 * exactly what a full scan would return.
 */
export function buildRouteTrafficGeoJSON(
  routeCoords: [number, number][],
  segments: NormalizedTrafficSegment[],
): TrafficFeatureCollection {
  const empty: TrafficFeatureCollection = { type: 'FeatureCollection', features: [] };
  if (routeCoords.length < 2) return empty;

  const thresholdSq = MATCH_THRESHOLD_DEG * MATCH_THRESHOLD_DEG;
  const features: TrafficFeatureCollection['features'] = [];

  // Pre-compute each segment's bearing so we only calculate it once
  const segBearings = segments.map((seg) => {
    const coords = seg.coordinates;
    if (coords.length >= 2) {
      return bearingDeg(coords[0], coords[coords.length - 1]);
    }
    return -1; // single-point segment, no bearing
  });

  const grid = buildSegmentGrid(segments);

  // Consecutive route midpoints usually land in the same cell, so the last
  // cell's candidate list is reused instead of hitting the map again.
  let lastCellKey: string | null = null;
  let lastCandidates: readonly number[] = NO_SEGMENTS;
  // Cells whose bucket had to absorb the sparse list (rare path only).
  const mergedCells = new Map<string, readonly number[]>();

  const candidatesAt = (x: number, y: number): readonly number[] => {
    const key = cellKey(Math.floor(x / CELL_SIZE_DEG), Math.floor(y / CELL_SIZE_DEG));
    if (key === lastCellKey) return lastCandidates;
    let candidates: readonly number[] = grid.buckets.get(key) ?? NO_SEGMENTS;
    if (grid.sparse.length > 0) {
      const merged = mergedCells.get(key);
      if (merged) {
        candidates = merged;
      } else {
        candidates = mergeAscending(candidates, grid.sparse);
        mergedCells.set(key, candidates);
      }
    }
    lastCellKey = key;
    lastCandidates = candidates;
    return candidates;
  };

  let runColor: string | null = null;
  let runCoords: [number, number][] = [];

  const flushRun = () => {
    if (runColor && runCoords.length >= 2) {
      features.push({
        type: 'Feature' as const,
        properties: { color: runColor },
        geometry: { type: 'LineString' as const, coordinates: runCoords },
      });
    }
  };

  for (let i = 0; i < routeCoords.length - 1; i++) {
    const start = routeCoords[i];
    const end = routeCoords[i + 1];
    const midX = (start[0] + end[0]) / 2;
    const midY = (start[1] + end[1]) / 2;

    // Bearing of this route segment
    const routeBearing = bearingDeg(start, end);

    let bestDistSq = Infinity;
    let bestRatio = -1;

    const candidates = candidatesAt(midX, midY);
    for (let c = 0; c < candidates.length; c++) {
      const s = candidates[c];
      const points = segments[s].coordinates;
      const ratio = segments[s].congestionRatio;
      const segBearing = segBearings[s];
      // One multiplier for every vertex and piece of this candidate, so it is
      // computed once instead of per projection.
      const penalty = segBearing >= 0 ? bearingPenaltyFactor(routeBearing, segBearing) : 1;

      for (let j = 0; j < points.length; j++) {
        const d = distSqXY(midX, midY, points[j][0], points[j][1]) * penalty;
        if (d < bestDistSq) {
          bestDistSq = d;
          bestRatio = ratio;
        }
      }
      // Also check distance to line segments between consecutive coordinates
      for (let j = 0; j < points.length - 1; j++) {
        const d =
          pointToSegDistSqXY(
            midX,
            midY,
            points[j][0],
            points[j][1],
            points[j + 1][0],
            points[j + 1][1],
          ) * penalty;
        if (d < bestDistSq) {
          bestDistSq = d;
          bestRatio = ratio;
        }
      }
    }

    const color =
      bestDistSq <= thresholdSq && bestRatio >= 0
        ? congestionColor(bestRatio)
        : DEFAULT_ROUTE_COLOR;

    if (color === runColor) {
      // Extend current run
      runCoords.push(routeCoords[i + 1]);
    } else {
      // Flush previous run, start new one
      flushRun();
      runColor = color;
      runCoords = [routeCoords[i], routeCoords[i + 1]];
    }
  }
  flushRun();

  return { type: 'FeatureCollection', features };
}

/**
 * Split a built traffic collection at `completedMeters` along the route.
 *
 * Features are contiguous runs of the route, emitted in order, so this is one
 * linear walk over the points. Re-running {@link buildRouteTrafficGeoJSON} on
 * the two halves would re-match every route point against every traffic
 * segment — tens of milliseconds per call on a long route, far too slow to run
 * on each position update while driving.
 */
export function splitTrafficAtDistance(
  collection: TrafficFeatureCollection,
  completedMeters: number,
): { completed: TrafficFeatureCollection; remaining: TrafficFeatureCollection } {
  const empty: TrafficFeatureCollection = { type: 'FeatureCollection', features: [] };
  if (!(completedMeters > 0)) return { completed: empty, remaining: collection };

  const completedFeatures: TrafficFeatureCollection['features'] = [];
  const remainingFeatures: TrafficFeatureCollection['features'] = [];
  /** Route distance at the first point of the run being walked. */
  let travelled = 0;
  let splitDone = false;

  for (const feature of collection.features) {
    const coords = feature.geometry.coordinates;
    if (splitDone) {
      remainingFeatures.push(feature);
      continue;
    }

    const doneCoords: [number, number][] = [];
    let aheadCoords: [number, number][] | null = null;

    for (let i = 0; i < coords.length; i++) {
      if (i > 0) {
        const segMeters = haversineMeters(coords[i - 1], coords[i]);
        const segStart = travelled;
        travelled += segMeters;
        if (!splitDone && travelled >= completedMeters) {
          const t = segMeters > 0 ? (completedMeters - segStart) / segMeters : 0;
          const seam: [number, number] = [
            coords[i - 1][0] + (coords[i][0] - coords[i - 1][0]) * t,
            coords[i - 1][1] + (coords[i][1] - coords[i - 1][1]) * t,
          ];
          // The seam lands on a vertex when t is 0 or 1; don't duplicate it.
          if (t > 0) doneCoords.push(seam);
          aheadCoords = t < 1 ? [seam, coords[i]] : [coords[i]];
          splitDone = true;
          continue;
        }
      }
      if (aheadCoords) aheadCoords.push(coords[i]);
      else doneCoords.push(coords[i]);
    }

    if (doneCoords.length >= 2) {
      completedFeatures.push({
        ...feature,
        geometry: { ...feature.geometry, coordinates: doneCoords },
      });
    }
    if (aheadCoords && aheadCoords.length >= 2) {
      remainingFeatures.push({
        ...feature,
        geometry: { ...feature.geometry, coordinates: aheadCoords },
      });
    }
  }

  return {
    completed: { type: 'FeatureCollection', features: completedFeatures },
    remaining: { type: 'FeatureCollection', features: remainingFeatures },
  };
}

/**
 * Compute a distance-weighted average congestion ratio across route sections
 * that have matching traffic data, then map it to a single display color.
 *
 * Sections without nearby traffic data are **excluded** from the average so
 * they don't dilute the real congestion. If no segments match at all, the
 * function falls back to green (no data).
 *
 * Returns one of:
 * - {@link ETA_COLOR_GREEN} (overall free flow)
 * - {@link ETA_COLOR_ORANGE} (overall moderate congestion)
 * - {@link ETA_COLOR_RED} (overall heavy / stopped traffic)
 */
export function averageRouteTrafficColor(
  routeCoords: [number, number][],
  segments: NormalizedTrafficSegment[],
): string {
  if (routeCoords.length < 2) return ETA_COLOR_GREEN;

  const thresholdSq = MATCH_THRESHOLD_DEG * MATCH_THRESHOLD_DEG;

  // Pre-compute segment bearings
  const segBearings = segments.map((seg) => {
    const coords = seg.coordinates;
    if (coords.length >= 2) {
      return bearingDeg(coords[0], coords[coords.length - 1]);
    }
    return -1;
  });

  let totalWeightedRatio = 0;
  let totalWeight = 0;

  for (let i = 0; i < routeCoords.length - 1; i++) {
    const a = routeCoords[i];
    const b = routeCoords[i + 1];
    const mid: [number, number] = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    const routeBearing = bearingDeg(a, b);

    let bestDistSq = Infinity;
    let bestRatio = -1;

    for (let s = 0; s < segments.length; s++) {
      const seg = segments[s];
      const segBearing = segBearings[s];

      for (const pt of seg.coordinates) {
        const d =
          segBearing >= 0 ? penalizedDistSq(mid, pt, routeBearing, segBearing) : distSq(mid, pt);
        if (d < bestDistSq) {
          bestDistSq = d;
          bestRatio = seg.congestionRatio;
        }
      }
      for (let j = 0; j < seg.coordinates.length - 1; j++) {
        let d = pointToSegDistSq(mid, seg.coordinates[j], seg.coordinates[j + 1]);
        if (segBearing >= 0) {
          const bearingDiff = Math.abs(routeBearing - segBearing);
          const diff = Math.min(bearingDiff, 360 - bearingDiff);
          if (diff > 45) d *= 4;
          else if (diff > 20) d *= 1.5;
        }
        if (d < bestDistSq) {
          bestDistSq = d;
          bestRatio = seg.congestionRatio;
        }
      }
    }

    // Only include sections that actually matched traffic data in the average.
    // Sections without data are skipped so they don't dilute the real congestion.
    if (bestDistSq <= thresholdSq && bestRatio >= 0) {
      const dist = haversineMeters(a, b);
      totalWeightedRatio += bestRatio * dist;
      totalWeight += dist;
    }
  }

  // No traffic data matched at all — fall back to green (no data).
  if (totalWeight === 0) return ETA_COLOR_GREEN;

  const avgRatio = totalWeightedRatio / totalWeight;

  if (avgRatio >= 0.75) return ETA_COLOR_GREEN;
  if (avgRatio >= 0.25) return ETA_COLOR_ORANGE;
  return ETA_COLOR_RED;
}
