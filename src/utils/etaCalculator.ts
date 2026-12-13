import type { ETARouteSegment, ETAResult, NormalizedTrafficSegment } from '../models/traffic';
import { ROAD_CLASS_SPEEDS } from '../models/traffic';
import type { ValhallaManeuver, ValhallaRoute, ManeuverType, RoadClass } from '../models/route';
import { decodePolyline } from './polyline';

/** How far a traffic coordinate may sit off the route before it is not ours. */
const MATCH_THRESHOLD_METERS = 50;

/**
 * How far a snapped reading carries along the route.
 *
 * Flow data is sampled every ~500 m, so one reading describes the road around
 * it — not just the 50 m next to the sample. Applying a reading only within
 * {@link MATCH_THRESHOLD_METERS} of its own coordinate left ~77 % of a route on
 * free flow (measured on the 19 km Long Island Parkway fixture: 23 % matched),
 * which is the dominant reason traffic ETAs came in far under Google's. This
 * window is a little over one sample spacing so a single missing sample does
 * not create a free-flow hole.
 */
const MAX_READING_GAP_METERS = 800;
const EARTH_RADIUS_METERS = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;
const DEFAULT_FREE_FLOW_MPH = ROAD_CLASS_SPEEDS.secondary; // 30

/**
 * Lowest plausible live speed, as a fraction of the segment's free-flow speed.
 * A matched reading below this is almost always bad data (a zero "no data"
 * sentinel leaking into a cell average, a cell-wide average applied to one
 * point, a stale ratio) rather than real traffic, and would otherwise multiply
 * that segment's travel time by 20× or more.
 */
const MIN_LIVE_SPEED_FRACTION = 0.05;

/**
 * Hard ceiling on how much live traffic may inflate the free-flow ETA.
 * A handful of implausible readings must never turn a one-hour trip into a
 * multi-hour one; anything beyond this is untrustworthy input, not a road.
 */
const MAX_ETA_INFLATION = 4;

/**
 * A posted limit outside this range is a bad reading (a 0 sentinel, or km/h
 * that skipped the mph conversion), not a road.
 */
const MIN_PLAUSIBLE_LIMIT_MPH = 5;
const MAX_PLAUSIBLE_LIMIT_MPH = 85;

/**
 * Shortest maneuver whose own `time` is treated as a per-edge speed signal.
 * Below this the step's turn/intersection penalty dominates whatever distance
 * it covers, so distance ÷ time would price the road at walking pace.
 */
const MIN_SPEED_SIGNAL_SECONDS = 3;
const MIN_SPEED_SIGNAL_METERS = 20;

/** A derived free-flow speed is capped here; a faster reading is bad data. */
const MAX_FREE_FLOW_MPH = 80;

/**
 * Below this, distance ÷ time for a maneuver is the step's turn/intersection
 * penalty rather than a road speed, so it must not become the free-flow
 * baseline (it would swamp the posted limit on a 20 m turning step).
 */
const MIN_SPEED_SIGNAL_MPH = 8;

/**
 * Infer the most-likely road class from a Valhalla maneuver type, refined by the
 * posted limit (or, failing that, the router's own speed for the stretch).
 *
 * The old version returned `secondary` for every non-highway maneuver, which
 * priced a residential street and a 45 mph arterial identically — the road
 * class table is now only a last resort, but when it is used it should at least
 * be the right class.
 */
function inferRoadClassFromManeuver(type: ManeuverType, referenceMph?: number): RoadClass {
  switch (type) {
    case 'enter_highway':
    case 'exit_highway':
      return 'motorway';
    case 'enter_roundabout':
    case 'exit_roundabout':
      return 'secondary';
    case 'ferry':
      return 'service';
    default:
      return referenceMph != null ? roadClassFromSpeed(referenceMph) : 'secondary';
  }
}

/** Band a speed (posted limit or the router's own) into a road class. */
function roadClassFromSpeed(mph: number): RoadClass {
  if (mph >= 55) return 'motorway';
  if (mph >= 45) return 'trunk';
  if (mph >= 35) return 'primary';
  if (mph >= 28) return 'secondary';
  if (mph >= 22) return 'tertiary';
  return 'residential';
}

/**
 * The router's own uncongested speed for one maneuver, or null when its `time`
 * is too short — or too slow — to be a speed signal (or is missing).
 */
function maneuverSpeedFromRouter(maneuver: ValhallaManeuver): number | null {
  const seconds = maneuver.durationSeconds;
  const meters = maneuver.distanceMeters;
  if (!(seconds >= MIN_SPEED_SIGNAL_SECONDS) || !(meters >= MIN_SPEED_SIGNAL_METERS)) return null;
  const mph = meters / seconds / 0.44704;
  if (!Number.isFinite(mph) || mph < MIN_SPEED_SIGNAL_MPH) return null;
  return Math.min(mph, MAX_FREE_FLOW_MPH);
}

/** The posted limit Valhalla reports for a maneuver, or null when unusable. */
function maneuverSpeedLimit(maneuver: ValhallaManeuver): number | null {
  const limit = maneuver.speedLimitMph;
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return null;
  if (limit < MIN_PLAUSIBLE_LIMIT_MPH || limit > MAX_PLAUSIBLE_LIMIT_MPH) return null;
  return limit;
}

export interface ManeuverFreeFlow {
  /** Baseline (uncongested) speed for this maneuver's shape range, mph. */
  speed: number;
  roadClass: RoadClass;
}

/**
 * Resolve the free-flow baseline for one maneuver, in priority order:
 *
 *  1. **The router's own answer** — a self-hosted Valhalla has no live traffic
 *     feed, so its per-maneuver `time` for this stretch *is* the uncongested
 *     estimate, and it comes from real per-edge OSM speeds. This is what the
 *     directions sheet shows, so using it keeps the driving ETA from
 *     contradicting the preview it was started from.
 *  2. **The posted limit**, when the maneuver is too short for (1).
 *  3. **The road-class table**, when there is neither.
 *
 * Before this, only (3) existed, which priced every parkway maneuver at the
 * motorway default of 70 mph: an 11 mi Long Island parkway run at a real 44 mph
 * came out as 11 min in navigation while the preview (the router's own 14 min)
 * said 14.
 */
export function resolveManeuverFreeFlow(maneuver: ValhallaManeuver): ManeuverFreeFlow {
  const fromRouter = maneuverSpeedFromRouter(maneuver);
  const limit = maneuverSpeedLimit(maneuver);
  const roadClass = inferRoadClassFromManeuver(maneuver.type, limit ?? fromRouter ?? undefined);

  if (fromRouter != null) return { speed: fromRouter, roadClass };
  if (limit != null) return { speed: limit, roadClass };
  return { speed: ROAD_CLASS_SPEEDS[roadClass] ?? DEFAULT_FREE_FLOW_MPH, roadClass };
}

/**
 * Build a lookup from polyline shape index → free-flow speed (mph) and road
 * class using the route's maneuver list. Each maneuver's beginShapeIndex..
 * endShapeIndex range is assigned that maneuver's resolved free-flow speed.
 *
 * Returns a sparse array where index `i` holds { speed, roadClass }, or
 * undefined when no maneuver covers that index.
 */
function buildManeuverSpeedMap(
  maneuvers: ValhallaManeuver[],
  coordCount: number,
): ({ speed: number; roadClass: string } | undefined)[] {
  const map: ({ speed: number; roadClass: string } | undefined)[] = new Array(coordCount);
  for (const m of maneuvers) {
    const { speed, roadClass } = resolveManeuverFreeFlow(m);
    for (let i = m.beginShapeIndex; i < m.endShapeIndex && i < coordCount; i++) {
      map[i] = { speed, roadClass };
    }
  }
  return map;
}

/** Haversine distance between two [lng, lat] points in meters. */
function haversineMeters(a: [number, number], b: [number, number]): number {
  const dLat = (b[1] - a[1]) * DEG_TO_RAD;
  const dLng = (b[0] - a[0]) * DEG_TO_RAD;
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat + Math.cos(a[1] * DEG_TO_RAD) * Math.cos(b[1] * DEG_TO_RAD) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(h));
}

/** Metres per degree of latitude; longitude is scaled by cos(lat). */
const METERS_PER_DEGREE = 111_320;

/** Cell size of the snapping grid (~550 m), comfortably larger than the match tolerance. */
const SNAP_GRID_DEGREES = 0.005;

/** A long segment would enumerate too many grid cells; sample it instead. */
const MAX_GRID_CELLS_PER_SEGMENT = 1024;

/** The route's distance axis: where each segment starts, and how long the route is. */
interface RouteGeometry {
  /** Distance in metres at the start of each route segment. */
  segmentOffsets: number[];
  totalMeters: number;
}

/** Build the route's distance axis from the segments' own (router-derived) lengths. */
function buildRouteGeometry(routeSegments: ETARouteSegment[]): RouteGeometry {
  const segmentOffsets: number[] = [];
  let offset = 0;
  for (const seg of routeSegments) {
    segmentOffsets.push(offset);
    offset += seg.distanceMeters;
  }
  return { segmentOffsets, totalMeters: offset };
}

function snapGridKey(lng: number, lat: number): string {
  return `${Math.floor(lng / SNAP_GRID_DEGREES)}:${Math.floor(lat / SNAP_GRID_DEGREES)}`;
}

/**
 * Index route segments by every grid cell their bounding box touches, so a
 * traffic coordinate can be tested against the handful of candidate segments
 * near it instead of the whole route.
 */
function buildSegmentIndex(routeSegments: ETARouteSegment[]): Map<string, number[]> {
  const index = new Map<string, number[]>();

  for (let i = 0; i < routeSegments.length; i++) {
    const { startCoord, endCoord, distanceMeters } = routeSegments[i];
    const lngCells =
      Math.floor(Math.max(startCoord[0], endCoord[0]) / SNAP_GRID_DEGREES) -
      Math.floor(Math.min(startCoord[0], endCoord[0]) / SNAP_GRID_DEGREES) +
      1;
    const latCells =
      Math.floor(Math.max(startCoord[1], endCoord[1]) / SNAP_GRID_DEGREES) -
      Math.floor(Math.min(startCoord[1], endCoord[1]) / SNAP_GRID_DEGREES) +
      1;

    if (lngCells * latCells > MAX_GRID_CELLS_PER_SEGMENT) {
      // Degenerate geometry (a segment that claims to span a continent): walk
      // the reported length instead of the coordinates.
      const steps = Math.min(256, Math.max(1, Math.ceil(distanceMeters / 100)));
      for (let step = 0; step <= steps; step++) {
        const t = step / steps;
        const key = snapGridKey(
          startCoord[0] + (endCoord[0] - startCoord[0]) * t,
          startCoord[1] + (endCoord[1] - startCoord[1]) * t,
        );
        const bucket = index.get(key);
        if (bucket) bucket.push(i);
        else index.set(key, [i]);
      }
      continue;
    }

    for (
      let lngCell = Math.floor(Math.min(startCoord[0], endCoord[0]) / SNAP_GRID_DEGREES);
      lngCell <= Math.floor(Math.max(startCoord[0], endCoord[0]) / SNAP_GRID_DEGREES);
      lngCell++
    ) {
      for (
        let latCell = Math.floor(Math.min(startCoord[1], endCoord[1]) / SNAP_GRID_DEGREES);
        latCell <= Math.floor(Math.max(startCoord[1], endCoord[1]) / SNAP_GRID_DEGREES);
        latCell++
      ) {
        const key = `${lngCell}:${latCell}`;
        const bucket = index.get(key);
        if (bucket) bucket.push(i);
        else index.set(key, [i]);
      }
    }
  }

  return index;
}

/**
 * Distance from `point` to a route segment, and where along the segment it lands.
 * Works on a local equirectangular projection (metres), which is exact enough
 * at the tens-of-metres scale a route match is decided on.
 */
function projectOntoSegment(
  point: [number, number],
  segment: ETARouteSegment,
): { offRouteMeters: number; t: number } {
  const latRad = segment.startCoord[1] * DEG_TO_RAD;
  const metersPerDegLng = METERS_PER_DEGREE * Math.cos(latRad);
  const px = (point[0] - segment.startCoord[0]) * metersPerDegLng;
  const py = (point[1] - segment.startCoord[1]) * METERS_PER_DEGREE;
  const bx = (segment.endCoord[0] - segment.startCoord[0]) * metersPerDegLng;
  const by = (segment.endCoord[1] - segment.startCoord[1]) * METERS_PER_DEGREE;
  const lengthSq = bx * bx + by * by;
  const t = lengthSq > 0 ? Math.max(0, Math.min(1, (px * bx + py * by) / lengthSq)) : 0;
  const dx = px - t * bx;
  const dy = py - t * by;
  return { offRouteMeters: Math.sqrt(dx * dx + dy * dy), t };
}

/**
 * Where along the route a traffic coordinate belongs, or null when it is not on
 * this route. Projecting onto the segment (not onto its nearest vertex) is what
 * lets a reading land correctly on a long straight stretch whose polyline
 * vertices are hundreds of metres apart.
 */
function routeOffsetForPoint(
  point: [number, number],
  routeSegments: ETARouteSegment[],
  geometry: RouteGeometry,
  segmentIndex: Map<string, number[]>,
): number | null {
  const cellLng = Math.floor(point[0] / SNAP_GRID_DEGREES);
  const cellLat = Math.floor(point[1] / SNAP_GRID_DEGREES);
  let bestOffset: number | null = null;
  let bestOffRoute = MATCH_THRESHOLD_METERS;

  for (let lngCell = cellLng - 1; lngCell <= cellLng + 1; lngCell++) {
    for (let latCell = cellLat - 1; latCell <= cellLat + 1; latCell++) {
      const bucket = segmentIndex.get(`${lngCell}:${latCell}`);
      if (!bucket) continue;
      for (const segIndex of bucket) {
        const seg = routeSegments[segIndex];
        const { offRouteMeters, t } = projectOntoSegment(point, seg);
        if (offRouteMeters < bestOffRoute) {
          bestOffRoute = offRouteMeters;
          bestOffset = geometry.segmentOffsets[segIndex] + t * seg.distanceMeters;
        }
      }
    }
  }

  return bestOffset;
}

/** One traffic reading placed at a known distance along the route. */
export interface RouteReading {
  distanceMeters: number;
  currentSpeedMph: number;
  freeFlowSpeedMph: number;
  congestionRatio: number;
  confidence: number;
}

/** Readings closer than this along the route describe the same stretch of road. */
const READING_COALESCE_METERS = 25;

/**
 * Project every traffic coordinate onto the route and place it on the route's
 * distance axis. Coordinates that land on the same stretch of road are combined
 * (confidence-weighted) exactly like `mergeTrafficSources` combines co-located
 * segments, so a route is never charged twice for the same reading.
 */
function buildRouteReadings(
  routeSegments: ETARouteSegment[],
  geometry: RouteGeometry,
  trafficSegments: NormalizedTrafficSegment[],
): RouteReading[] {
  interface Accumulator {
    ratioWeighted: number;
    ratioWeight: number;
    speedWeighted: number;
    speedWeight: number;
    freeFlowSpeedMph: number;
  }

  const segmentIndex = buildSegmentIndex(routeSegments);
  const byBucket = new Map<number, Accumulator>();

  for (const seg of trafficSegments) {
    const weight = seg.confidence > 0 ? seg.confidence : 0.5;
    for (const coord of seg.coordinates) {
      const along = routeOffsetForPoint(coord, routeSegments, geometry, segmentIndex);
      if (along === null) continue;

      const bucket = Math.round(along / READING_COALESCE_METERS);
      let acc = byBucket.get(bucket);
      if (!acc) {
        acc = {
          ratioWeighted: 0,
          ratioWeight: 0,
          speedWeighted: 0,
          speedWeight: 0,
          freeFlowSpeedMph: 0,
        };
        byBucket.set(bucket, acc);
      }
      if (seg.congestionRatio > 0) {
        acc.ratioWeighted += seg.congestionRatio * weight;
        acc.ratioWeight += weight;
      }
      if (seg.currentSpeedMph > 0) {
        acc.speedWeighted += seg.currentSpeedMph * weight;
        acc.speedWeight += weight;
      }
      if (seg.freeFlowSpeedMph > acc.freeFlowSpeedMph) {
        acc.freeFlowSpeedMph = seg.freeFlowSpeedMph;
      }
    }
  }

  const readings: RouteReading[] = [];
  for (const [bucket, acc] of byBucket) {
    readings.push({
      distanceMeters: bucket * READING_COALESCE_METERS,
      currentSpeedMph: acc.speedWeight > 0 ? acc.speedWeighted / acc.speedWeight : 0,
      freeFlowSpeedMph: acc.freeFlowSpeedMph,
      congestionRatio: acc.ratioWeight > 0 ? acc.ratioWeighted / acc.ratioWeight : 0,
      confidence: Math.max(acc.ratioWeight, acc.speedWeight),
    });
  }
  readings.sort((a, b) => a.distanceMeters - b.distanceMeters);
  return readings;
}

/** Distance window of the route to price (mid-drive the driven part is free). */
export interface TrafficEtaWindow {
  /** Metres already driven; only the remainder is charged. Defaults to 0. */
  fromMeters?: number;
  /** Metres along the route to stop at. Defaults to the end of the route. */
  toMeters?: number;
}

/**
 * Decode a Valhalla route geometry into ETARouteSegment[].
 * Each consecutive pair of decoded coordinates forms one segment.
 * Zero-distance segments are filtered out.
 *
 * When `maneuvers` are provided, each polyline index range covered by a
 * maneuver is assigned a free-flow speed derived from the inferred road class
 * (motorway=70, trunk=55, primary=45, secondary=30, etc.). Indices not covered
 * by any maneuver fall back to `defaultSpeedMph`.
 */
export function extractRouteSegments(
  geometry: string,
  defaultSpeedMph: number = DEFAULT_FREE_FLOW_MPH,
  maneuvers?: ValhallaManeuver[],
): ETARouteSegment[] {
  const coords = decodePolyline(geometry);
  if (coords.length < 2) return [];

  // Build maneuver speed map when maneuvers are available
  const speedMap =
    maneuvers && maneuvers.length > 0 ? buildManeuverSpeedMap(maneuvers, coords.length) : undefined;

  const segments: ETARouteSegment[] = [];
  for (let i = 0; i < coords.length - 1; i++) {
    const start = coords[i];
    const end = coords[i + 1];
    const dist = haversineMeters(start, end);
    if (dist > 0) {
      const entry = speedMap?.[i];
      segments.push({
        startCoord: start,
        endCoord: end,
        distanceMeters: dist,
        freeFlowSpeedMph: entry?.speed ?? defaultSpeedMph,
        roadClass: entry?.roadClass,
      });
    }
  }
  return segments;
}

/** Format seconds into a human-readable ETA string. */
export function formatETA(seconds: number): string {
  if (seconds <= 0) return '0 min';
  const totalMinutes = Math.ceil(seconds / 60);
  if (totalMinutes < 60) return `${totalMinutes} min`;
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return `${hours} hr ${mins} min`;
}

/**
 * Pure function: compute traffic-adjusted ETA for a route.
 *
 * Traffic coordinates are snapped onto the route once, turned into readings on
 * the route's own distance axis, and each route segment is charged the reading
 * nearest to it within {@link MAX_READING_GAP_METERS}. Flow is measured along
 * the road, not at isolated points, so propagation is what the data actually
 * says; matching only the 50 m around a sample discards most of the congestion.
 *
 * When a reading is matched, its freeFlowSpeedMph is also used for the
 * free-flow baseline calculation (more accurate than road-class defaults).
 *
 * Live readings are bounded for safety: a matched speed never falls below
 * {@link MIN_LIVE_SPEED_FRACTION} of the segment's free flow, and a whole-route
 * total never exceeds {@link MAX_ETA_INFLATION}× its free-flow total.
 *
 * The inflation cap applies to whole-route totals only. A window is often a
 * stretch selected *because* it is the slow part — the last two kilometres
 * before the jam clears run at well under a quarter of free flow, which is a
 * fact about the road, not a data problem.
 */
export function calculateTrafficETA(
  routeSegments: ETARouteSegment[],
  trafficSegments: NormalizedTrafficSegment[],
  window: TrafficEtaWindow = {},
): ETAResult {
  if (routeSegments.length === 0) {
    return {
      totalSeconds: 0,
      freeFlowTotalSeconds: 0,
      segmentCount: 0,
      matchedSegmentCount: 0,
      formatted: formatETA(0),
      freeFlowFormatted: formatETA(0),
    };
  }

  const geometry = buildRouteGeometry(routeSegments);
  const readings = buildRouteReadings(routeSegments, geometry, trafficSegments);

  const fromMeters = window.fromMeters ?? 0;
  const toMeters = window.toMeters ?? geometry.totalMeters;

  let totalSeconds = 0;
  let freeFlowTotalSeconds = 0;
  let countedSegments = 0;
  let matchedCount = 0;
  // Readings and route segments are both sorted along the route, so a single
  // forward cursor finds the nearest reading for every segment in O(n + m).
  let cursor = 0;

  for (let i = 0; i < routeSegments.length; i++) {
    const seg = routeSegments[i];
    const segStart = geometry.segmentOffsets[i];
    const segEnd = segStart + seg.distanceMeters;
    if (segEnd <= fromMeters || segStart >= toMeters) continue;
    countedSegments++;

    const mid = segStart + seg.distanceMeters / 2;

    while (
      cursor + 1 < readings.length &&
      Math.abs(readings[cursor + 1].distanceMeters - mid) <=
        Math.abs(readings[cursor].distanceMeters - mid)
    ) {
      cursor++;
    }
    const nearest = readings.length > 0 ? readings[cursor] : null;
    const matched =
      nearest && Math.abs(nearest.distanceMeters - mid) <= MAX_READING_GAP_METERS ? nearest : null;

    // Determine the current speed to use for this segment:
    // - If the reading carries its own speed (Flow Segment API, tile band,
    //   probe), use it directly.
    // - If it only has a congestionRatio, derive speed from the route
    //   segment's free-flow speed × congestionRatio.
    // - Otherwise fall back to free-flow.
    // The baseline every price on this segment is measured against is the
    // router's own free-flow speed for it — the same speed the free-flow total
    // uses, so the two can never be compared against different roads. A reading
    // that carries a real free-flow speed (a provider measuring the road) may
    // raise it, which is how a motorway stops being priced at the router's
    // 30 mph default; a reading that only knows "traffic" cannot:
    // `convertP2PToNormalized` reports 0 so the router's speed stands.
    let baselineFreeFlow = seg.freeFlowSpeedMph > 0 ? seg.freeFlowSpeedMph : DEFAULT_FREE_FLOW_MPH;
    if (matched && matched.freeFlowSpeedMph > baselineFreeFlow) {
      baselineFreeFlow = matched.freeFlowSpeedMph;
    }

    let currentSpeedMph = 0;
    if (matched) {
      if (matched.currentSpeedMph > 0) {
        currentSpeedMph = matched.currentSpeedMph;
      } else if (matched.congestionRatio > 0) {
        currentSpeedMph = baselineFreeFlow * matched.congestionRatio;
      }
    }

    if (currentSpeedMph > 0) {
      // Traffic is delay: a reading may slow this segment, never speed it up.
      // Applied verbatim, a 45 mph probe reading on a 27 mph road priced 2.9 mi
      // at 3.9 min against 10.6 min of free flow — the reported "4 min for
      // 3 mi". The lower bound stays so one bad reading cannot multiply the
      // segment's time without limit either.
      currentSpeedMph = Math.min(
        Math.max(currentSpeedMph, baselineFreeFlow * MIN_LIVE_SPEED_FRACTION),
        baselineFreeFlow,
      );

      totalSeconds += seg.distanceMeters / (currentSpeedMph * 0.44704);
      freeFlowTotalSeconds += seg.distanceMeters / (baselineFreeFlow * 0.44704);
      matchedCount++;
    } else {
      const freeFlowSeconds = seg.distanceMeters / (baselineFreeFlow * 0.44704);
      totalSeconds += freeFlowSeconds;
      freeFlowTotalSeconds += freeFlowSeconds;
    }
  }

  // Cap route-wide inflation: free flow is the reference the live readings were
  // measured against, so a traffic ETA more than MAX_ETA_INFLATION times it is
  // a data problem rather than a traffic problem.
  const isWholeRoute = (window.fromMeters ?? 0) <= 0 && window.toMeters == null;
  if (isWholeRoute && freeFlowTotalSeconds > 0) {
    totalSeconds = Math.min(totalSeconds, freeFlowTotalSeconds * MAX_ETA_INFLATION);
  }

  return {
    totalSeconds,
    freeFlowTotalSeconds,
    segmentCount: countedSegments,
    matchedSegmentCount: matchedCount,
    formatted: formatETA(totalSeconds),
    freeFlowFormatted: formatETA(freeFlowTotalSeconds),
  };
}

/**
 * Fraction of a route's segments that matched live traffic data. 0 means the
 * ETA is a pure free-flow estimate and must not be presented as traffic-aware.
 */
export function trafficMatchRatio(result: ETAResult): number {
  return result.segmentCount > 0 ? result.matchedSegmentCount / result.segmentCount : 0;
}

/**
 * The one way to turn a `ValhallaRoute` + a traffic set into an ETA.
 *
 * Both the in-navigation refresh (`useTrafficEta`) and the directions preview
 * go through this, so the preview header and the driving HUD cannot disagree
 * about the same route.
 */
export function computeRouteTrafficEta(
  route: ValhallaRoute,
  trafficSegments: NormalizedTrafficSegment[],
  window: TrafficEtaWindow = {},
): ETAResult {
  const maneuvers = route.legs.flatMap((leg) => leg.maneuvers);
  const segments = extractRouteSegments(route.geometry, undefined, maneuvers);
  return calculateTrafficETA(segments, trafficSegments, window);
}

/**
 * Traffic ETA for the part of the route still ahead of the driver.
 *
 * Scaling the whole-route figure by the remaining-distance fraction is only
 * correct when congestion is spread evenly. It is not: with a 3 km jam two
 * thirds of the way along the fixture route, linear scaling under-reported the
 * last stretch by up to 40 % — the number shrank while the driver approached the
 * jam instead of holding. Pricing the remaining road with the same readings
 * removes that error.
 */
export function computeRemainingTrafficEta(
  route: ValhallaRoute,
  trafficSegments: NormalizedTrafficSegment[],
  completedMeters: number,
): ETAResult {
  const totalMeters = geometryLengthMeters(route.geometry);
  const fromMeters = Math.min(Math.max(completedMeters, 0), totalMeters);
  return computeRouteTrafficEta(route, trafficSegments, { fromMeters, toMeters: totalMeters });
}

/**
 * Seconds left on the route, priced with the live readings.
 *
 * The single figure every live surface should show: `remainingMeters` is
 * measured against the router's own distance, and the road still ahead is
 * priced segment by segment. Returns the flat proportion of the provider's
 * duration when there are no readings to price it with, so callers never have
 * to decide between the two themselves — mixing the sources is what made the
 * phone's directions header and CarPlay disagree about the same drive.
 */
export function remainingTrafficEtaSeconds(
  route: ValhallaRoute,
  trafficSegments: NormalizedTrafficSegment[],
  remainingMeters: number,
): number {
  const totalMeters = route.summary.distanceMeters;
  const remaining = Number.isFinite(remainingMeters)
    ? Math.min(Math.max(remainingMeters, 0), totalMeters)
    : totalMeters;
  const proportional =
    totalMeters > 0 ? Math.round((remaining / totalMeters) * route.summary.durationSeconds) : 0;
  if (trafficSegments.length === 0) return proportional;
  const priced = computeRemainingTrafficEta(route, trafficSegments, totalMeters - remaining);
  return Number.isFinite(priced.totalSeconds) && priced.totalSeconds > 0
    ? Math.round(priced.totalSeconds)
    : proportional;
}

/** Length of a route geometry in metres (sum of its polyline segments). */
export function geometryLengthMeters(geometry: string): number {
  const coords = decodePolyline(geometry);
  let total = 0;
  for (let i = 1; i < coords.length; i++) total += haversineMeters(coords[i - 1], coords[i]);
  return total;
}
