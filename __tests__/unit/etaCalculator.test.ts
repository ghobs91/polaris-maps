import fs from 'fs';
import path from 'path';
import {
  calculateTrafficETA,
  computeRouteTrafficEta,
  extractRouteSegments,
  formatETA,
  remainingTrafficEtaSeconds,
  resolveManeuverFreeFlow,
  trafficMatchRatio,
} from '../../src/utils/etaCalculator';
import type { NormalizedTrafficSegment, ETARouteSegment } from '../../src/models/traffic';
import type { ValhallaManeuver, ValhallaRoute } from '../../src/models/route';

// --- Helper to create route segments ---
function makeRouteSegment(
  startLng: number,
  startLat: number,
  endLng: number,
  endLat: number,
  distanceMeters: number,
  freeFlowSpeedMph = 60,
): ETARouteSegment {
  return {
    startCoord: [startLng, startLat],
    endCoord: [endLng, endLat],
    distanceMeters,
    freeFlowSpeedMph,
  };
}

function makeTrafficSegment(
  id: string,
  coords: [number, number][],
  currentSpeedMph: number,
  freeFlowSpeedMph: number,
): NormalizedTrafficSegment {
  return {
    id,
    coordinates: coords,
    currentSpeedMph,
    freeFlowSpeedMph,
    congestionRatio: currentSpeedMph / freeFlowSpeedMph,
    confidence: 0.9,
    source: 'tomtom',
    timestamp: Math.floor(Date.now() / 1000),
  };
}

/** Build a minimal ValhallaManeuver for testing road-class speed assignment. */
function makeManeuver(
  type: ValhallaManeuver['type'],
  beginShapeIndex: number,
  endShapeIndex: number,
): ValhallaManeuver {
  return {
    type,
    instruction: '',
    distanceMeters: 0,
    durationSeconds: 0,
    beginShapeIndex,
    endShapeIndex,
    verbalPreTransition: '',
  };
}

/**
 * Encode a simple array of [lng, lat] coords into a Valhalla precision-6
 * polyline string. Minimal encoder for test use; does not handle edge cases.
 */
function encodePolyline(coords: [number, number][], precision = 6): string {
  const factor = Math.pow(10, precision);
  let prevLat = 0;
  let prevLng = 0;
  let result = '';

  for (const [lng, lat] of coords) {
    const dLat = Math.round(lat * factor) - prevLat;
    const dLng = Math.round(lng * factor) - prevLng;
    prevLat += dLat;
    prevLng += dLng;

    // Encode signed integer → unsigned zigzag encoding
    for (const val of [dLat, dLng]) {
      let v = val < 0 ? ~(val << 1) : val << 1;
      while (v >= 0x20) {
        result += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
        v >>= 5;
      }
      result += String.fromCharCode(v + 63);
    }
  }

  return result;
}

describe('formatETA', () => {
  it('formats seconds under 60 minutes as "X min"', () => {
    expect(formatETA(900)).toBe('15 min');
    expect(formatETA(60)).toBe('1 min');
    expect(formatETA(3540)).toBe('59 min');
  });

  it('formats seconds >= 60 minutes as "X hr Y min"', () => {
    expect(formatETA(3600)).toBe('1 hr 0 min');
    expect(formatETA(4320)).toBe('1 hr 12 min');
    expect(formatETA(7200)).toBe('2 hr 0 min');
  });

  it('rounds up partial minutes', () => {
    expect(formatETA(61)).toBe('2 min');
    expect(formatETA(3601)).toBe('1 hr 1 min');
  });

  it('handles zero seconds', () => {
    expect(formatETA(0)).toBe('0 min');
  });
});

describe('calculateTrafficETA', () => {
  it('computes ETA using traffic speeds for fully matched segments', () => {
    // 1 mile (1609m) at free-flow 60 mph = 60s; at current 30 mph = 120s
    const routeSegments: ETARouteSegment[] = [makeRouteSegment(4.84, 52.41, 4.85, 52.42, 1609, 60)];
    const trafficSegments: NormalizedTrafficSegment[] = [
      makeTrafficSegment('t:1', [[4.845, 52.415]], 30, 60),
    ];

    const result = calculateTrafficETA(routeSegments, trafficSegments);

    expect(result.segmentCount).toBe(1);
    expect(result.matchedSegmentCount).toBe(1);
    expect(result.freeFlowTotalSeconds).toBeCloseTo(60, 0);
    expect(result.totalSeconds).toBeCloseTo(120, 0);
  });

  it('falls back to free-flow speed for unmatched segments', () => {
    const routeSegments: ETARouteSegment[] = [makeRouteSegment(4.84, 52.41, 4.85, 52.42, 1609, 60)];
    // Traffic segment too far away
    const trafficSegments: NormalizedTrafficSegment[] = [
      makeTrafficSegment('t:1', [[10.0, 10.0]], 30, 60),
    ];

    const result = calculateTrafficETA(routeSegments, trafficSegments);

    expect(result.matchedSegmentCount).toBe(0);
    expect(result.totalSeconds).toBeCloseTo(result.freeFlowTotalSeconds, 0);
  });

  it('handles empty route segments', () => {
    const result = calculateTrafficETA([], []);
    expect(result.totalSeconds).toBe(0);
    expect(result.segmentCount).toBe(0);
    expect(result.formatted).toBe('0 min');
  });

  it('handles no traffic data (all fallback to free-flow)', () => {
    const routeSegments: ETARouteSegment[] = [
      makeRouteSegment(4.84, 52.41, 4.85, 52.42, 1609, 60),
      makeRouteSegment(4.85, 52.42, 4.86, 52.43, 805, 50),
    ];

    const result = calculateTrafficETA(routeSegments, []);

    expect(result.matchedSegmentCount).toBe(0);
    expect(result.totalSeconds).toBe(result.freeFlowTotalSeconds);
  });

  it('handles mixed matched and unmatched segments', () => {
    const routeSegments: ETARouteSegment[] = [
      makeRouteSegment(4.84, 52.41, 4.845, 52.415, 805, 60),
      makeRouteSegment(10.0, 10.0, 10.01, 10.01, 805, 60),
    ];
    const trafficSegments: NormalizedTrafficSegment[] = [
      makeTrafficSegment('t:1', [[4.8425, 52.4125]], 30, 60),
    ];

    const result = calculateTrafficETA(routeSegments, trafficSegments);

    expect(result.segmentCount).toBe(2);
    expect(result.matchedSegmentCount).toBe(1);
    // First matched at 30 mph: 805m / (30*0.447) ≈ 60s
    // Second unmatched at 60 mph: 805m / (60*0.447) ≈ 30s
    expect(result.totalSeconds).toBeGreaterThan(result.freeFlowTotalSeconds);
  });

  it('bounds a stopped-traffic reading instead of multiplying the ETA unbounded', () => {
    // A single 1 mph reading on a 60 mph road is 60× free flow. That is the
    // failure mode that produced multi-hour ETAs from one bad cell-average
    // reading, so the total is now capped at 4× free flow.
    const routeSegments: ETARouteSegment[] = [makeRouteSegment(4.84, 52.41, 4.85, 52.42, 1609, 60)];
    const trafficSegments: NormalizedTrafficSegment[] = [
      makeTrafficSegment('t:1', [[4.845, 52.415]], 1, 60),
    ];

    const result = calculateTrafficETA(routeSegments, trafficSegments);

    expect(result.freeFlowTotalSeconds).toBeCloseTo(60, 0);
    expect(result.totalSeconds).toBeCloseTo(result.freeFlowTotalSeconds * 4, 0);
  });

  it('floors an implausible live speed so it cannot consume the whole inflation cap', () => {
    // One segment with a near-zero reading, nine clean segments. Without the
    // per-segment floor the bad segment alone would exhaust the 4× cap and
    // hide the rest of the route.
    const routeSegments: ETARouteSegment[] = [
      makeRouteSegment(4.84, 52.41, 4.8401, 52.41, 1609, 60),
    ];
    for (let i = 0; i < 9; i++) {
      routeSegments.push(makeRouteSegment(5 + i * 0.01, 52.41, 5.01 + i * 0.01, 52.41, 1609, 60));
    }
    const trafficSegments: NormalizedTrafficSegment[] = [
      makeTrafficSegment('t:bad', [[4.84005, 52.41]], 0.1, 60),
    ];

    const result = calculateTrafficETA(routeSegments, trafficSegments);

    // 5% of 60 mph = 3 mph → 1200s for the bad segment, 60s for each clean one.
    expect(result.freeFlowTotalSeconds).toBeCloseTo(600, 0);
    expect(result.totalSeconds).toBeCloseTo(1200 + 9 * 60, -1);
    expect(result.totalSeconds).toBeLessThan(result.freeFlowTotalSeconds * 4);
  });

  it('uses traffic segment free-flow speed as baseline when matched', () => {
    // Route segment has freeFlowSpeedMph=30 (secondary default)
    const routeSegments: ETARouteSegment[] = [makeRouteSegment(4.84, 52.41, 4.85, 52.42, 1609, 30)];
    // Traffic segment has freeFlowSpeedMph=70 (motorway), currentSpeed=35 (congested)
    const trafficSegments: NormalizedTrafficSegment[] = [
      makeTrafficSegment('t:1', [[4.845, 52.415]], 35, 70),
    ];

    const result = calculateTrafficETA(routeSegments, trafficSegments);

    // Baseline should use traffic's freeFlowSpeedMph=70, not route's 30
    // 1609m / (70 * 0.44704) ≈ 51.4s
    expect(result.freeFlowTotalSeconds).toBeCloseTo(1609 / (70 * 0.44704), 0);
    // Current: 1609m / (35 * 0.44704) ≈ 102.8s
    expect(result.totalSeconds).toBeCloseTo(1609 / (35 * 0.44704), 0);
  });

  it('never prices a segment faster than its own free flow, however fast the reading', () => {
    // The reported bug: a 45 mph probe reading on a 27 mph road turned 2.9 mi of
    // free flow (10.6 min) into 3.9 min, because a live reading was applied as
    // an absolute speed. Traffic can add delay; it cannot invent a faster road.
    const routeSegments: ETARouteSegment[] = [makeRouteSegment(4.84, 52.41, 4.85, 52.42, 1609, 30)];
    const freeFlowOnly = calculateTrafficETA(routeSegments, []);
    const fastP2P = calculateTrafficETA(routeSegments, [
      makeTrafficSegment('p2p:1', [[4.845, 52.415]], 60, 0),
    ]);

    expect(fastP2P.freeFlowTotalSeconds).toBeCloseTo(freeFlowOnly.freeFlowTotalSeconds, 5);
    expect(fastP2P.totalSeconds).toBeCloseTo(freeFlowOnly.totalSeconds, 5);
    expect(fastP2P.totalSeconds).toBeGreaterThanOrEqual(fastP2P.freeFlowTotalSeconds);
  });

  it("a reading that only knows traffic keeps the route's own free-flow baseline", () => {
    // P2P rows carry a measured speed and no free flow (0). The route's own
    // baseline must stand: 60 mph, not a 30 mph default the peer never measured.
    const routeSegments: ETARouteSegment[] = [makeRouteSegment(4.84, 52.41, 4.85, 52.42, 1609, 60)];
    const result = calculateTrafficETA(routeSegments, [
      makeTrafficSegment('p2p:2', [[4.845, 52.415]], 20, 0),
    ]);

    expect(result.freeFlowTotalSeconds).toBeCloseTo(1609 / (60 * 0.44704), 0);
    expect(result.totalSeconds).toBeCloseTo(1609 / (20 * 0.44704), 0);
    expect(result.totalSeconds).toBeGreaterThan(result.freeFlowTotalSeconds * 2);
  });

  it('handles very short segments (<10m)', () => {
    const routeSegments: ETARouteSegment[] = [
      makeRouteSegment(4.84, 52.41, 4.84001, 52.41001, 5, 60),
    ];

    const result = calculateTrafficETA(routeSegments, []);

    expect(result.segmentCount).toBe(1);
    expect(result.totalSeconds).toBeGreaterThan(0);
  });

  it('produces correctly formatted output', () => {
    const routeSegments: ETARouteSegment[] = [
      makeRouteSegment(4.84, 52.41, 4.85, 52.42, 16090, 60),
    ];

    const result = calculateTrafficETA(routeSegments, []);

    expect(result.formatted).toMatch(/\d+ min/);
    expect(result.freeFlowFormatted).toMatch(/\d+ min/);
  });
});

describe('extractRouteSegments', () => {
  it('decodes a simple encoded polyline into route segments', () => {
    // We'll use a mock geometry that decodes to known points.
    const mockGeometry = 'ss~iqBknnwO??'; // 2 identical points → 1 segment
    const segments = extractRouteSegments(mockGeometry);
    // Should produce at least 0 segments (depends on decode result)
    expect(Array.isArray(segments)).toBe(true);
  });

  it('assigns motorway speed (70 mph) when highway maneuvers cover the segment', () => {
    // 3 points forming a ~100m segment (0.001° apart at lat 52)
    const coords: [number, number][] = [
      [4.84, 52.41],
      [4.841, 52.41],
      [4.842, 52.41],
    ];
    const geometry = encodePolyline(coords);

    const maneuvers: ValhallaManeuver[] = [
      makeManeuver('enter_highway', 0, 2), // covers indices 0,1 → segment 0
    ];

    const segments = extractRouteSegments(geometry, 30, maneuvers);
    expect(segments.length).toBeGreaterThanOrEqual(1);
    // First segment (index 0) should get highway speed and road class
    expect(segments[0].freeFlowSpeedMph).toBe(70);
    expect(segments[0].roadClass).toBe('motorway');
  });

  it('assigns different speeds to segments covered by different maneuver types', () => {
    // 4 points → 3 segments
    const coords: [number, number][] = [
      [4.84, 52.41],
      [4.841, 52.41],
      [4.842, 52.41],
      [4.843, 52.41],
    ];
    const geometry = encodePolyline(coords);

    const maneuvers: ValhallaManeuver[] = [
      // beginShapeIndex..endShapeIndex cover polyline *coordinate* indices.
      // 0..1 → index 0 only → segment 0 (coords[0]→coords[1])
      makeManeuver('enter_highway', 0, 1),
      // 1..2 → index 1 only → segment 1 (coords[1]→coords[2])
      makeManeuver('enter_roundabout', 1, 2),
      // index 2 → segment 2 uncovered → falls back to default speed (25)
    ];

    const segments = extractRouteSegments(geometry, 25, maneuvers);
    expect(segments.length).toBe(3);
    expect(segments[0].freeFlowSpeedMph).toBe(70); // motorway
    expect(segments[0].roadClass).toBe('motorway');
    expect(segments[1].freeFlowSpeedMph).toBe(30); // secondary from roundabout
    expect(segments[1].roadClass).toBe('secondary');
    expect(segments[2].freeFlowSpeedMph).toBe(25); // uncovered → default speed
    expect(segments[2].roadClass).toBeUndefined();
  });

  it('assigns ferry maneuver speed (12 mph) to ferry segments', () => {
    const coords: [number, number][] = [
      [4.84, 52.41],
      [4.841, 52.41],
    ];
    const geometry = encodePolyline(coords);

    const maneuvers: ValhallaManeuver[] = [makeManeuver('ferry', 0, 1)];

    const segments = extractRouteSegments(geometry, 30, maneuvers);
    expect(segments.length).toBe(1);
    expect(segments[0].freeFlowSpeedMph).toBe(12);
  });

  it('falls back to default speed when no maneuvers match', () => {
    const coords: [number, number][] = [
      [4.84, 52.41],
      [4.841, 52.41],
    ];
    const geometry = encodePolyline(coords);

    // Maneuver covers indices 5-10, which are beyond our polyline (1 segment = index 0)
    const maneuvers: ValhallaManeuver[] = [makeManeuver('enter_highway', 5, 10)];

    const segments = extractRouteSegments(geometry, 30, maneuvers);
    expect(segments.length).toBe(1);
    expect(segments[0].freeFlowSpeedMph).toBe(30); // falls back to default
  });

  it('returns empty array for geometry with fewer than 2 points', () => {
    // Single-point polyline (only first coord)
    const coords: [number, number][] = [[4.84, 52.41]];
    const geometry = encodePolyline(coords);

    const result = extractRouteSegments(geometry, 30, [makeManeuver('continue', 0, 1)]);
    expect(result).toEqual([]);
  });
});

describe('resolveManeuverFreeFlow', () => {
  /** Maneuver with real distance/time, as an actual Valhalla leg reports them. */
  function timedManeuver(
    type: ValhallaManeuver['type'],
    meters: number,
    seconds: number,
    speedLimitMph?: number,
  ): ValhallaManeuver {
    return {
      ...makeManeuver(type, 0, 10),
      distanceMeters: meters,
      durationSeconds: seconds,
      speedLimitMph,
    };
  }

  it("uses the router's own per-edge speed over the road-class table", () => {
    // 4.88 mi in 379 s = 46.4 mph on a parkway the table calls motorway (70).
    const maneuver = timedManeuver('enter_highway', 7853, 379);
    const { speed, roadClass } = resolveManeuverFreeFlow(maneuver);

    expect(speed).toBeCloseTo(46.4, 1);
    expect(speed).toBeLessThan(70);
    expect(roadClass).toBe('motorway');
  });

  it('prices a slow local stretch at its real speed instead of the 30 mph default', () => {
    // 0.21 mi in 71.7 s = 10.5 mph — a mall ring road, not a 30 mph arterial.
    const { speed } = resolveManeuverFreeFlow(timedManeuver('turn_right', 338, 71.7));
    expect(speed).toBeCloseTo(10.5, 1);
  });

  it('falls back to the posted limit when the maneuver is too short to be a speed signal', () => {
    // A 20 m step whose 30 s is almost all intersection penalty.
    const { speed, roadClass } = resolveManeuverFreeFlow(timedManeuver('turn_left', 20, 30, 45));
    expect(speed).toBe(45);
    expect(roadClass).toBe('trunk');
  });

  it('falls back to the road-class table with neither a usable time nor a limit', () => {
    expect(resolveManeuverFreeFlow(makeManeuver('enter_highway', 0, 5)).speed).toBe(70);
    expect(resolveManeuverFreeFlow(makeManeuver('enter_roundabout', 0, 5)).speed).toBe(30);
    expect(resolveManeuverFreeFlow(makeManeuver('ferry', 0, 5)).speed).toBe(12);
  });

  it('classifies a non-highway maneuver from its speed instead of calling everything secondary', () => {
    // The old inference returned `secondary` (30 mph) for every non-highway
    // maneuver, so a residential street and a 44 mph arterial were identical.
    const residential = resolveManeuverFreeFlow(timedManeuver('continue', 200, 41)); // ~10.9 mph
    const arterial = resolveManeuverFreeFlow(timedManeuver('continue', 500, 25)); // ~44.7 mph

    expect(residential.roadClass).toBe('residential');
    expect(arterial.roadClass).toBe('primary');
  });

  it('ignores an implausible posted limit', () => {
    // A 0 sentinel and an unconverted km/h value are readings, not roads.
    expect(resolveManeuverFreeFlow(timedManeuver('turn_left', 10, 0, 0)).speed).toBe(30);
    expect(resolveManeuverFreeFlow(timedManeuver('turn_left', 10, 0, 130)).speed).toBe(30);
  });

  it('clamps a derived speed to a plausible free-flow range', () => {
    // 1 km in 5 s is 447 mph: a bad duration, not a road.
    expect(resolveManeuverFreeFlow(timedManeuver('continue', 1000, 5)).speed).toBe(80);
  });

  it('ignores a zero or negative duration rather than dividing by it', () => {
    const { speed } = resolveManeuverFreeFlow(timedManeuver('continue', 500, 0));
    expect(Number.isFinite(speed)).toBe(true);
    expect(speed).toBe(30);
  });
});

// Real geometry, real router durations: a 19 km Valhalla route. The regression
// this pins is the one drivers noticed — a stretch running at a fifth of free
// flow two thirds of the way along came out at 21 min against a true 32 min.
describe('traffic ETA on a real route', () => {
  const fixture = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, '..', 'fixtures', 'valhallaLongIslandParkwayRoute.json'),
      'utf8',
    ),
  ) as unknown as ValhallaRoute;

  const segments = extractRouteSegments(
    fixture.geometry,
    undefined,
    fixture.legs.flatMap((leg) => leg.maneuvers),
  );
  const totalMeters = segments.reduce((sum, seg) => sum + seg.distanceMeters, 0);
  let cursor = 0;
  const mids = segments.map((seg) => {
    const mid = cursor + seg.distanceMeters / 2;
    cursor += seg.distanceMeters;
    return mid;
  });

  // 3 km jam at 20 % of free flow, 62–78 % of the way along.
  const jamFrom = totalMeters * 0.62;
  const jamTo = totalMeters * 0.78;
  const ratioAt = (d: number) => (d >= jamFrom && d <= jamTo ? 0.2 : 1);

  // Truth: integrate the same profile with the router's own free-flow speeds.
  const truthSeconds = segments.reduce(
    (sum, seg, i) => sum + seg.distanceMeters / (seg.freeFlowSpeedMph * ratioAt(mids[i]) * 0.44704),
    0,
  );

  // Readings shaped like the tile sampler: one ratio-only point every ~400 m,
  // interpolated inside segments so long straight pieces are covered too.
  const readings: NormalizedTrafficSegment[] = [];
  let along = 0;
  for (const seg of segments) {
    const steps = Math.max(1, Math.ceil(seg.distanceMeters / 400));
    for (let k = 0; k < steps; k++) {
      const t = k / steps;
      readings.push({
        id: `read:${readings.length}`,
        coordinates: [
          [
            seg.startCoord[0] + (seg.endCoord[0] - seg.startCoord[0]) * t,
            seg.startCoord[1] + (seg.endCoord[1] - seg.startCoord[1]) * t,
          ],
        ],
        currentSpeedMph: 0,
        freeFlowSpeedMph: 0,
        congestionRatio: ratioAt(along + seg.distanceMeters * t),
        confidence: 0.9,
        source: 'tile',
        timestamp: 1_800_000_000,
      });
    }
    along += seg.distanceMeters;
  }

  const result = computeRouteTrafficEta(fixture, readings);

  it('reproduces the true driving time instead of the free-flow-biased one', () => {
    expect(truthSeconds / 60).toBeGreaterThan(27);
    expect(result.totalSeconds / truthSeconds).toBeGreaterThan(0.97);
    expect(result.totalSeconds / truthSeconds).toBeLessThan(1.05);
  });

  it('prices the whole route, not just the 50 m around each reading', () => {
    expect(trafficMatchRatio(result)).toBeGreaterThan(0.95);
    // The free-flow-baseline pipeline this replaced matched ~23 % of segments
    // and reported ~21 min for the same inputs.
    expect(result.totalSeconds).toBeGreaterThan(result.freeFlowTotalSeconds * 1.3);
  });

  it('counts down the jammed remainder while the driver is inside it', () => {
    const remaining = computeRouteTrafficEta(fixture, readings, { fromMeters: jamFrom + 1000 });
    const remainingTruth = segments.reduce((sum, seg, i) => {
      if (mids[i] < jamFrom + 1000) return sum;
      return sum + seg.distanceMeters / (seg.freeFlowSpeedMph * ratioAt(mids[i]) * 0.44704);
    }, 0);

    expect(remaining.totalSeconds / remainingTruth).toBeGreaterThan(0.95);
    expect(remaining.totalSeconds / remainingTruth).toBeLessThan(1.08);
    // Distance-fraction scaling would have shown ~7 min here.
    expect(remaining.totalSeconds / 60).toBeGreaterThan(10);
  });

  it('quotes that same remainder through the helper every surface calls', () => {
    const completedMeters = jamFrom + 1000;
    const remainingMeters = fixture.summary.distanceMeters - completedMeters;
    const viaHelper = remainingTrafficEtaSeconds(fixture, readings, remainingMeters);
    const viaWindow = computeRouteTrafficEta(fixture, readings, { fromMeters: completedMeters });

    expect(viaHelper).toBe(Math.round(viaWindow.totalSeconds));

    // Free-flow distance scaling — the phone's old figure — is far lower, so
    // this asserts the two surfaces cannot drift apart again.
    const proportional =
      (remainingMeters / fixture.summary.distanceMeters) * fixture.summary.durationSeconds;
    expect(viaHelper).toBeGreaterThan(proportional * 1.3);
  });
});

// A straight 5 km route (10 x 500 m) north along the same longitude. Providers
// sample traffic per ~500 m, so this is the shape the real pipeline sees.
const LAT0 = 10;
const LNG = 0;
const STEP_LAT = 500 / 111_320;

function makeStraightRoute(count = 10): ETARouteSegment[] {
  return Array.from({ length: count }, (_, i) =>
    makeRouteSegment(LNG, LAT0 + i * STEP_LAT, LNG, LAT0 + (i + 1) * STEP_LAT, 500, 60),
  );
}

/** One ratio-only reading (no speed) per 500 m segment, like a tile sample. */
function makeReadingsPerSegment(
  route: ETARouteSegment[],
  ratio: number,
): NormalizedTrafficSegment[] {
  return route.map((segment, i) => ({
    id: `read:${i}`,
    coordinates: [[LNG, (segment.startCoord[1] + segment.endCoord[1]) / 2]] as [number, number][],
    currentSpeedMph: 0,
    freeFlowSpeedMph: 0,
    congestionRatio: ratio,
    confidence: 0.9,
    source: 'tile',
    timestamp: 1_800_000_000,
  }));
}

// 500 m at 60 mph = 18.64 s; at 30 mph = 37.28 s.
describe('calculateTrafficETA — reading propagation along the route', () => {
  it('applies a reading to the stretch it was sampled for, not a 50 m bubble', () => {
    const route = makeStraightRoute();
    const result = calculateTrafficETA(route, makeReadingsPerSegment(route, 0.5));

    // Every segment sits within half a sample spacing of a reading, so the whole
    // route must be priced at the congested speed.
    expect(trafficMatchRatio(result)).toBe(1);
    expect(result.totalSeconds).toBeCloseTo(10 * 37.28, 0);
    expect(result.freeFlowTotalSeconds).toBeCloseTo(10 * 18.64, 0);
  });

  it('does not stretch one reading across a gap wider than 800 m', () => {
    const route = makeStraightRoute(6);
    const single: NormalizedTrafficSegment[] = [
      {
        id: 'read:0',
        coordinates: [[LNG, LAT0 + 0.5 * STEP_LAT]],
        currentSpeedMph: 12,
        freeFlowSpeedMph: 60,
        congestionRatio: 0.2,
        confidence: 0.9,
        source: 'tile',
        timestamp: 1_800_000_000,
      },
    ];

    const result = calculateTrafficETA(route, single);

    // Midpoints at 250 m and 750 m are within 800 m of the reading; 1250 m+
    // onward are not, and must fall back to free flow instead of inheriting it.
    expect(result.matchedSegmentCount).toBe(2);
    expect(trafficMatchRatio(result)).toBeCloseTo(2 / 6, 5);
    expect(result.totalSeconds).toBeCloseTo(2 * 93.2 + 4 * 18.64, 0);
  });

  it('prices only the road still ahead', () => {
    const route = makeStraightRoute();
    const readings = makeReadingsPerSegment(route, 0.5);
    // The last two segments are the congested ones.
    const onlyLastAreSlow = readings.map((r, i) => ({
      ...r,
      congestionRatio: i >= 8 ? 0.2 : 1,
    }));

    const whole = calculateTrafficETA(route, onlyLastAreSlow);
    const remaining = calculateTrafficETA(route, onlyLastAreSlow, { fromMeters: 4000 });

    // Whole route = 8 free-flow km + 2 jammed ones; the remainder is just the jam.
    expect(whole.totalSeconds).toBeCloseTo(8 * 18.64 + 2 * 93.2, 0);
    expect(remaining.totalSeconds).toBeCloseTo(2 * 93.2, 0);
    expect(remaining.freeFlowTotalSeconds).toBeCloseTo(2 * 18.64, 0);
    expect(remaining.segmentCount).toBe(2);
    expect(trafficMatchRatio(remaining)).toBe(1);
  });

  it('clamps a window outside the route instead of double counting', () => {
    const route = makeStraightRoute();
    const result = calculateTrafficETA(route, makeReadingsPerSegment(route, 0.5), {
      fromMeters: 99_999,
    });
    expect(result.totalSeconds).toBe(0);
    expect(result.segmentCount).toBe(0);
    expect(trafficMatchRatio(result)).toBe(0);
  });
});

describe('trafficMatchRatio', () => {
  it('is 0 for an empty route rather than NaN', () => {
    expect(trafficMatchRatio(calculateTrafficETA([], []))).toBe(0);
  });

  it('reports the matched fraction', () => {
    const routeSegments: ETARouteSegment[] = [
      makeRouteSegment(4.84, 52.41, 4.85, 52.42, 1609, 60),
      makeRouteSegment(10.0, 10.0, 10.01, 10.01, 1609, 60),
    ];
    const traffic: NormalizedTrafficSegment[] = [
      makeTrafficSegment('t:1', [[4.845, 52.415]], 30, 60),
    ];
    const result = calculateTrafficETA(routeSegments, traffic);

    expect(trafficMatchRatio(result)).toBe(0.5);
  });

  it('is 0 when no traffic data exists, so the ETA is not traffic-aware', () => {
    const routeSegments: ETARouteSegment[] = [makeRouteSegment(4.84, 52.41, 4.85, 52.42, 1609, 60)];
    expect(trafficMatchRatio(calculateTrafficETA(routeSegments, []))).toBe(0);
  });
});

describe('remainingTrafficEtaSeconds', () => {
  // Single ~1.6 km leg, 20 min free flow: slow enough that traffic and
  // free-flow remainders differ by a wide, unambiguous margin.
  function makeSingleLegRoute(): ValhallaRoute {
    return {
      summary: {
        distanceMeters: 1611,
        durationSeconds: 1200,
        hasToll: false,
        hasFerry: false,
      },
      legs: [{ maneuvers: [], distanceMeters: 1611, durationSeconds: 1200 }],
      geometry: encodePolyline([
        [4.84, 52.41],
        [4.84, 52.4245],
      ]),
      boundingBox: [4.84, 52.41, 4.84, 52.4245],
    } as ValhallaRoute;
  }

  it('falls back to the proportional free-flow remainder without readings', () => {
    const route = makeSingleLegRoute();
    expect(remainingTrafficEtaSeconds(route, [], 805.5)).toBe(600);
  });

  it('clamps a remaining distance beyond the route length', () => {
    const route = makeSingleLegRoute();
    expect(remainingTrafficEtaSeconds(route, [], 99999)).toBe(1200);
  });

  it('is 0 when nothing is left', () => {
    const route = makeSingleLegRoute();
    expect(remainingTrafficEtaSeconds(route, [], 0)).toBe(0);
  });
});
