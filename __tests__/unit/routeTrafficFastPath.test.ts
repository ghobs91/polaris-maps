/**
 * The spatial-grid rewrite of `buildRouteTrafficGeoJSON` must return exactly
 * what the original full-scan implementation returned. The original algorithm
 * is kept here as an oracle and both are run over the same deterministic
 * fixtures (dense grids, sparse polylines, unsorted feed order, exact distance
 * ties, out-of-threshold data, junk coordinates).
 */
import {
  buildRouteTrafficGeoJSON,
  congestionColor,
  DEFAULT_ROUTE_COLOR,
} from '../../src/services/traffic/routeTrafficService';
import type { NormalizedTrafficSegment } from '../../src/models/traffic';

const MATCH_THRESHOLD_DEG = 0.004;

// ---------------------------------------------------------------------------
// Oracle — verbatim copy of the pre-grid implementation.
// ---------------------------------------------------------------------------
function oracleDistSq(a: [number, number], b: [number, number]): number {
  const dlng = a[0] - b[0];
  const dlat = a[1] - b[1];
  return dlng * dlng + dlat * dlat;
}

function oracleBearingDeg(a: [number, number], b: [number, number]): number {
  const dlng = b[0] - a[0];
  const dlat = b[1] - a[1];
  const rad = Math.atan2(dlng, dlat);
  return ((rad * 180) / Math.PI + 360) % 360;
}

function oraclePenalizedDistSq(
  mid: [number, number],
  pt: [number, number],
  routeBearing: number,
  segBearing: number,
): number {
  const dSq = oracleDistSq(mid, pt);
  const bearingDiff = Math.abs(routeBearing - segBearing);
  const diff = Math.min(bearingDiff, 360 - bearingDiff);
  if (diff > 45) return dSq * 4;
  if (diff > 20) return dSq * 1.5;
  return dSq;
}

function oraclePointToSegDistSq(
  p: [number, number],
  a: [number, number],
  b: [number, number],
): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return oracleDistSq(p, a);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  const projX = a[0] + t * dx;
  const projY = a[1] + t * dy;
  const dpx = p[0] - projX;
  const dpy = p[1] - projY;
  return dpx * dpx + dpy * dpy;
}

type Collection = {
  type: 'FeatureCollection';
  features: Array<{
    type: 'Feature';
    properties: { color: string };
    geometry: { type: 'LineString'; coordinates: [number, number][] };
  }>;
};

function originalBuild(
  routeCoords: [number, number][],
  segments: NormalizedTrafficSegment[],
): Collection {
  const empty: Collection = { type: 'FeatureCollection', features: [] };
  if (routeCoords.length < 2) return empty;

  const thresholdSq = MATCH_THRESHOLD_DEG * MATCH_THRESHOLD_DEG;
  const features: Collection['features'] = [];

  const segBearings = segments.map((seg) => {
    const coords = seg.coordinates;
    if (coords.length >= 2) return oracleBearingDeg(coords[0], coords[coords.length - 1]);
    return -1;
  });

  let runColor: string | null = null;
  let runCoords: [number, number][] = [];

  const flushRun = () => {
    if (runColor && runCoords.length >= 2) {
      features.push({
        type: 'Feature',
        properties: { color: runColor },
        geometry: { type: 'LineString', coordinates: runCoords },
      });
    }
  };

  for (let i = 0; i < routeCoords.length - 1; i++) {
    const mid: [number, number] = [
      (routeCoords[i][0] + routeCoords[i + 1][0]) / 2,
      (routeCoords[i][1] + routeCoords[i + 1][1]) / 2,
    ];
    const routeBearing = oracleBearingDeg(routeCoords[i], routeCoords[i + 1]);

    let bestDistSq = Infinity;
    let bestRatio = -1;

    for (let s = 0; s < segments.length; s++) {
      const seg = segments[s];
      const segBearing = segBearings[s];

      for (const pt of seg.coordinates) {
        const d =
          segBearing >= 0
            ? oraclePenalizedDistSq(mid, pt, routeBearing, segBearing)
            : oracleDistSq(mid, pt);
        if (d < bestDistSq) {
          bestDistSq = d;
          bestRatio = seg.congestionRatio;
        }
      }
      for (let j = 0; j < seg.coordinates.length - 1; j++) {
        let d = oraclePointToSegDistSq(mid, seg.coordinates[j], seg.coordinates[j + 1]);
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

    const color =
      bestDistSq <= thresholdSq && bestRatio >= 0
        ? congestionColor(bestRatio)
        : DEFAULT_ROUTE_COLOR;

    if (color === runColor) {
      runCoords.push(routeCoords[i + 1]);
    } else {
      flushRun();
      runColor = color;
      runCoords = [routeCoords[i], routeCoords[i + 1]];
    }
  }
  flushRun();

  return { type: 'FeatureCollection', features };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
/** Deterministic PRNG so a failing case is reproducible. */
function makeRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function seg(
  id: string,
  coordinates: [number, number][],
  congestionRatio: number,
): NormalizedTrafficSegment {
  return {
    id,
    coordinates,
    congestionRatio,
    currentSpeedMph: 40,
    freeFlowSpeedMph: 60,
    confidence: 0.9,
    source: 'tomtom',
    timestamp: 1_700_000_000_000,
  };
}

/** A city-block route: 40 points stepping north-east around a grid. */
function cityRoute(): [number, number][] {
  const route: [number, number][] = [];
  let lng = -71.06;
  let lat = 42.36;
  for (let i = 0; i < 40; i++) {
    route.push([lng, lat]);
    if (i % 5 < 3) lat += 0.0012;
    else lng += 0.0015;
  }
  return route;
}

/** Mixed feed: single points, polylines, duplicates, far-away and junk data. */
function mixedSegments(): NormalizedTrafficSegment[] {
  const route = cityRoute();
  const segments: NormalizedTrafficSegment[] = [];
  // On-route single points, alternating congestion classes.
  const ratios = [0.9, 0.6, 0.3, 0.05];
  for (let i = 0; i < route.length; i += 3) {
    segments.push(seg(`pt-${i}`, [route[i]], ratios[i % ratios.length]));
  }
  // Unsorted: interleave a parallel-street polyline (bearing penalty case).
  segments.push(
    seg(
      'parallel',
      [
        [-71.0588, 42.3605],
        [-71.0588, 42.3665],
      ],
      0.1,
    ),
  );
  segments.push(seg('route-aligned', [route[10], route[20]], 0.4));
  // Exactly on a route midpoint → distance 0, tie by index with `dup`.
  segments.push(seg('zero', [[-71.06, 42.3612]], 0.2));
  segments.push(seg('dup', [[-71.06, 42.3612]], 0.95));
  // Far outside the threshold.
  segments.push(seg('far', [[-70.0, 41.0]], 0.0));
  // No coordinates at all, and non-finite coordinates.
  segments.push(seg('empty-geom', [], 0.5));
  segments.push(seg('nan', [[Number.NaN, Number.NaN]], 0.5));
  return segments;
}

describe('buildRouteTrafficGeoJSON — fast path matches the original scan', () => {
  it('produces identical features for a mixed city fixture', () => {
    const route = cityRoute();
    const segments = mixedSegments();
    expect(buildRouteTrafficGeoJSON(route, segments)).toEqual(originalBuild(route, segments));
  });

  it('produces identical features for 200 randomised fixtures', () => {
    const rand = makeRandom(20261130);
    for (let fixture = 0; fixture < 200; fixture++) {
      const pointCount = 2 + Math.floor(rand() * 30);
      const route: [number, number][] = [];
      let lng = -71.06 + (rand() - 0.5) * 0.02;
      let lat = 42.36 + (rand() - 0.5) * 0.02;
      for (let i = 0; i < pointCount; i++) {
        route.push([lng, lat]);
        lng += (rand() - 0.5) * 0.004;
        lat += (rand() - 0.5) * 0.004;
      }

      const segments: NormalizedTrafficSegment[] = [];
      const segCount = Math.floor(rand() * 12);
      for (let s = 0; s < segCount; s++) {
        const vertices = Math.floor(rand() * 3);
        const coordinates: [number, number][] = [];
        let slng = -71.06 + (rand() - 0.5) * 0.02;
        let slat = 42.36 + (rand() - 0.5) * 0.02;
        for (let v = 0; v < vertices; v++) {
          coordinates.push([slng, slat]);
          slng += (rand() - 0.5) * 0.005;
          slat += (rand() - 0.5) * 0.005;
        }
        segments.push(seg(`rnd-${s}`, coordinates, Number(rand().toFixed(3))));
      }

      const fast = buildRouteTrafficGeoJSON(route, segments);
      const slow = originalBuild(route, segments);
      if (JSON.stringify(fast) !== JSON.stringify(slow)) {
        throw new Error(`fixture ${fixture} diverged from the oracle`);
      }
    }
  });

  it('keeps the lowest segment index on an exact distance tie', () => {
    // Both segments sit exactly on the route midpoint; the first must win.
    const route: [number, number][] = [
      [-71.06, 42.36],
      [-71.06, 42.38],
    ];
    const midpoint: [number, number] = [-71.06, 42.37];
    const tie = [seg('a', [midpoint], 0.1), seg('b', [midpoint], 0.9)];
    const result = buildRouteTrafficGeoJSON(route, tie);
    expect(result.features[0].properties.color).toBe(congestionColor(0.1));
  });

  it('handles an empty route and an empty feed without throwing', () => {
    expect(buildRouteTrafficGeoJSON([], [])).toEqual({ type: 'FeatureCollection', features: [] });
    expect(buildRouteTrafficGeoJSON([[-71.06, 42.36]], [])).toEqual({
      type: 'FeatureCollection',
      features: [],
    });
    const route: [number, number][] = [
      [-71.06, 42.36],
      [-71.06, 42.38],
    ];
    expect(buildRouteTrafficGeoJSON(route, [])).toEqual(originalBuild(route, []));
  });

  it('handles unsorted segments and branded duplicated timestamps', () => {
    const route: [number, number][] = [
      [-71.06, 42.36],
      [-71.06, 42.37],
      [-71.06, 42.38],
    ];
    const unsorted = [
      seg('late', [[-71.06, 42.377]], 0.1),
      seg('early', [[-71.06, 42.363]], 0.9),
      seg('middle', [[-71.06, 42.37]], 0.5),
    ];
    expect(buildRouteTrafficGeoJSON(route, unsorted)).toEqual(originalBuild(route, unsorted));
  });

  it('matches the oracle when a segment spans many grid cells', () => {
    // A long diagonal line covers far more than MAX_CELLS_PER_SEGMENT cells, so
    // it takes the unbucketed fallback path; the result must still be exact.
    const route = cityRoute();
    const longLine = seg(
      'long',
      [
        [-72.0, 41.5],
        [-70.0, 43.0],
      ],
      0.15,
    );
    const segments = [longLine, ...mixedSegments()];
    expect(buildRouteTrafficGeoJSON(route, segments)).toEqual(originalBuild(route, segments));
  });
});
