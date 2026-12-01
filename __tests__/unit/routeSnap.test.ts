import {
  computeBearing,
  computeRemainingMeters,
  departureBearingDeg,
  haversineMeters,
  snapToRoute,
  isOffRoute,
  OFF_ROUTE_THRESHOLD_METERS,
  OFF_ROUTE_CONSECUTIVE_COUNT,
  routeBearingAt,
  routePointAt,
  haversineMetersLngLat,
} from '../../src/utils/routeSnap';

describe('routeSnap', () => {
  describe('computeBearing', () => {
    it('returns ~0° for a point due north', () => {
      const from: [number, number] = [-74.0, 40.0];
      const to: [number, number] = [-74.0, 41.0];
      const bearing = computeBearing(from, to);
      expect(bearing).toBeCloseTo(0, 0);
    });

    it('returns ~90° for a point due east', () => {
      const from: [number, number] = [-74.0, 40.0];
      const to: [number, number] = [-73.0, 40.0];
      const bearing = computeBearing(from, to);
      expect(bearing).toBeCloseTo(90, 0);
    });

    it('returns ~180° for a point due south', () => {
      const from: [number, number] = [-74.0, 41.0];
      const to: [number, number] = [-74.0, 40.0];
      const bearing = computeBearing(from, to);
      expect(bearing).toBeCloseTo(180, 0);
    });

    it('returns ~270° for a point due west', () => {
      const from: [number, number] = [-73.0, 40.0];
      const to: [number, number] = [-74.0, 40.0];
      const bearing = computeBearing(from, to);
      expect(bearing).toBeCloseTo(270, 0);
    });
  });

  describe('haversineMeters', () => {
    it('returns 0 for identical points', () => {
      const p: [number, number] = [-74.006, 40.7128];
      expect(haversineMeters(p, p)).toBe(0);
    });

    it('returns approximately correct distance for known points', () => {
      // New York to Newark is roughly 14.5 km
      const nyc: [number, number] = [-74.006, 40.7128];
      const newark: [number, number] = [-74.1724, 40.7357];
      const dist = haversineMeters(nyc, newark);
      expect(dist).toBeGreaterThan(13_000);
      expect(dist).toBeLessThan(16_000);
    });
  });

  describe('snapToRoute', () => {
    // Simple 3-point L-shaped route: east then north
    const coords: [number, number][] = [
      [-74.0, 40.0], // start
      [-73.99, 40.0], // turn point (east)
      [-73.99, 40.01], // end (north)
    ];

    it('snaps a point near the first segment to segment 0', () => {
      // Point slightly north of the east-heading first segment
      const pos: [number, number] = [-73.995, 40.0001];
      const result = snapToRoute(pos, coords);
      expect(result.segmentIndex).toBe(0);
      // Snapped point should be on the first segment (lat ≈ 40.0)
      expect(result.snapped[1]).toBeCloseTo(40.0, 3);
    });

    it('snaps a point near the second segment to segment 1', () => {
      // Point slightly west of the north-heading second segment
      const pos: [number, number] = [-73.9901, 40.005];
      const result = snapToRoute(pos, coords);
      expect(result.segmentIndex).toBe(1);
      // Snapped point should be on the second segment (lng ≈ -73.99)
      expect(result.snapped[0]).toBeCloseTo(-73.99, 3);
    });

    it('returns the start point when GPS is at route start', () => {
      const result = snapToRoute(coords[0], coords);
      expect(result.segmentIndex).toBe(0);
      expect(result.snapped[0]).toBeCloseTo(coords[0][0], 5);
      expect(result.snapped[1]).toBeCloseTo(coords[0][1], 5);
    });

    it('returns a bearing consistent with the segment direction', () => {
      // First segment goes east → bearing should be near 90°
      const result = snapToRoute([-73.995, 40.0], coords);
      expect(result.bearing).toBeCloseTo(90, 0);
    });

    it('handles a single-segment route', () => {
      const twoPoints: [number, number][] = [
        [-74.0, 40.0],
        [-73.99, 40.0],
      ];
      const pos: [number, number] = [-73.995, 40.0001];
      const result = snapToRoute(pos, twoPoints);
      expect(result.segmentIndex).toBe(0);
    });
  });

  describe('snapToRoute continuity window', () => {
    // Route that doubles back near its start: the final (southbound) segment
    // passes within ~11 m of the first (eastbound) segment.
    const loop: [number, number][] = [
      [-74.0, 40.0], // 0
      [-73.99, 40.0], // 1
      [-73.99, 40.002], // 2
      [-73.9995, 40.0019], // 3
      [-73.9995, 39.9999], // 4
    ];
    // On the first segment (lat 40.0), 11 m north of it — and exactly on the
    // final segment that doubles back.
    const pos: [number, number] = [-73.9995, 40.0001];

    it('picks the globally nearest segment without a hint', () => {
      expect(snapToRoute(pos, loop).segmentIndex).toBe(3);
    });

    it('stays on the hinted segment when it is plausibly on-route', () => {
      const result = snapToRoute(pos, loop, { hintIndex: 0 });
      expect(result.segmentIndex).toBe(0);
      expect(result.snapped[1]).toBeCloseTo(40.0, 4);
    });

    it('falls back to the global nearest when the hinted window is too far away', () => {
      // A genuine jump to the far end of the route: the fix is ~200 m from the
      // hinted segment, so continuity must yield to the real position.
      const far: [number, number] = [-73.9995, 40.0018];
      expect(snapToRoute(far, loop, { hintIndex: 0 }).segmentIndex).toBe(3);
    });
  });

  describe('snapToRoute heading-aware disambiguation', () => {
    // Two parallel lanes ~11 m apart running opposite directions, like the
    // crossing carriageways of a cloverleaf on-ramp.
    const lanes: [number, number][] = [
      [-74.0, 40.0], // 0
      [-73.99, 40.0], // 1 — eastbound lane (segment 0, bearing ~90)
      [-73.99, 40.0002], // 2 — connector (segment 1)
      [-74.0, 40.0002], // 3 — westbound lane (segment 2, bearing ~270)
      [-74.0, 40.0], // 4 — connector (segment 3)
    ];
    // Slightly closer to the westbound lane, but the vehicle is heading east.
    const pos: [number, number] = [-73.995, 40.00013];

    it('picks the globally nearest lane when the course is unknown', () => {
      expect(snapToRoute(pos, lanes).segmentIndex).toBe(2);
    });

    it('prefers the lane aligned with the travel heading', () => {
      const result = snapToRoute(pos, lanes, { heading: 90 });
      expect(result.segmentIndex).toBe(0);
      expect(result.snapped[1]).toBeCloseTo(40.0, 4);
    });
  });

  describe('computeRemainingMeters', () => {
    // 3-point straight eastward route: each segment ~1.1 km at 40° lat
    const coords: [number, number][] = [
      [-74.0, 40.0],
      [-73.99, 40.0],
      [-73.98, 40.0],
    ];
    const seg0Len = haversineMeters(coords[0], coords[1]);
    const seg1Len = haversineMeters(coords[1], coords[2]);
    const totalLen = seg0Len + seg1Len;

    it('returns ~total length when snapped at the very start (segmentIndex 0)', () => {
      const result = computeRemainingMeters(coords[0], 0, coords);
      // snapped = coords[0], haversine to coords[1] = seg0Len, plus seg1Len
      expect(result).toBeCloseTo(totalLen, -1); // within 10 m
    });

    it('returns ~half the total when snapped at the midpoint of segment 0', () => {
      const mid: [number, number] = [-73.995, 40.0];
      const result = computeRemainingMeters(mid, 0, coords);
      const expected = haversineMeters(mid, coords[1]) + seg1Len;
      expect(result).toBeCloseTo(expected, -1);
    });

    it('returns ~0 when snapped at the final vertex', () => {
      const last = coords[coords.length - 1];
      const result = computeRemainingMeters(last, coords.length - 2, coords);
      // last point to next (clamped to last) is 0; no further segments
      expect(result).toBeLessThan(1);
    });

    it('returns ~seg1Len when snapped at the turn point (start of segment 1)', () => {
      const result = computeRemainingMeters(coords[1], 1, coords);
      expect(result).toBeCloseTo(seg1Len, -1);
    });

    it('returns 0 for an empty coords array', () => {
      expect(computeRemainingMeters([0, 0], 0, [])).toBe(0);
    });
  });

  describe('snapToRoute distanceMeters', () => {
    const coords: [number, number][] = [
      [-74.0, 40.0],
      [-73.99, 40.0],
      [-73.98, 40.0],
    ];

    it('returns ~0 distanceMeters when GPS is exactly on the route', () => {
      const result = snapToRoute([-73.995, 40.0], coords);
      expect(result.distanceMeters).toBeLessThan(1);
    });

    it('returns a positive distanceMeters when GPS is offset from the route', () => {
      // Offset ~111m north (0.001° latitude ≈ 111m)
      const result = snapToRoute([-73.995, 40.001], coords);
      expect(result.distanceMeters).toBeGreaterThan(100);
      expect(result.distanceMeters).toBeLessThan(120);
    });

    it('returns a large distanceMeters when GPS is far from route', () => {
      // Offset ~555m north (0.005° latitude ≈ 555m)
      const result = snapToRoute([-73.995, 40.005], coords);
      expect(result.distanceMeters).toBeGreaterThan(500);
    });
  });

  describe('departureBearingDeg', () => {
    it('reports the road direction, not the first vertex pair', () => {
      // A route that starts on a kerb offset and then heads due east.
      const coords: [number, number][] = [
        [-74.0, 40.7],
        [-74.0, 40.70002],
        [-73.999, 40.70002],
        [-73.998, 40.70002],
      ];
      expect(departureBearingDeg(coords)).toBeCloseTo(90, -1);
    });

    it('returns ~180° for a route that leaves the opposite way', () => {
      const coords: [number, number][] = [
        [-74.0, 40.702],
        [-74.0, 40.7015],
        [-74.0, 40.701],
      ];
      expect(departureBearingDeg(coords)).toBeCloseTo(180, 0);
    });

    it('returns null for geometry shorter than a real direction', () => {
      expect(departureBearingDeg([[-74.0, 40.7]])).toBeNull();
      expect(departureBearingDeg([])).toBeNull();
      // ~0 m between the two points: no direction to read.
      expect(
        departureBearingDeg([
          [-74.0, 40.7],
          [-74.0, 40.7],
        ]),
      ).toBeNull();
    });
  });

  describe('isOffRoute', () => {
    it('returns false when distance is below threshold', () => {
      expect(isOffRoute(OFF_ROUTE_THRESHOLD_METERS - 1, OFF_ROUTE_CONSECUTIVE_COUNT)).toBe(false);
    });

    it('returns false when distance exceeds threshold but count is too low', () => {
      expect(isOffRoute(OFF_ROUTE_THRESHOLD_METERS + 10, OFF_ROUTE_CONSECUTIVE_COUNT - 1)).toBe(
        false,
      );
    });

    it('returns true when distance exceeds threshold and count meets minimum', () => {
      expect(isOffRoute(OFF_ROUTE_THRESHOLD_METERS + 10, OFF_ROUTE_CONSECUTIVE_COUNT)).toBe(true);
    });

    it('returns true when distance and count both well above thresholds', () => {
      expect(isOffRoute(200, 10)).toBe(true);
    });

    it('returns false when distance is exactly the threshold', () => {
      // Must be strictly greater than threshold
      expect(isOffRoute(OFF_ROUTE_THRESHOLD_METERS, OFF_ROUTE_CONSECUTIVE_COUNT)).toBe(false);
    });

    it('returns false when count is 0', () => {
      expect(isOffRoute(100, 0)).toBe(false);
    });
  });

  describe('routePointAt', () => {
    const coords: [number, number][] = [
      [-74, 40],
      [-74.001, 40],
    ];

    it('returns the vertex at a valid index', () => {
      expect(routePointAt(coords, 1)).toEqual([-74.001, 40]);
    });

    it('returns null past the end of a shortened route', () => {
      // A reroute can shorten the array while a native callback still holds the
      // old index; that must be "nothing to compute", never a throw.
      expect(routePointAt(coords, 7)).toBeNull();
    });

    it('returns null for a negative or non-integer index', () => {
      expect(routePointAt(coords, -1)).toBeNull();
      expect(routePointAt(coords, 0.5)).toBeNull();
    });
  });

  describe('routeBearingAt', () => {
    const coords: [number, number][] = [
      [-74, 40],
      [-74, 40.01],
    ];

    it('matches computeBearing for the same pair', () => {
      expect(routeBearingAt(coords, 0)).toBeCloseTo(computeBearing(coords[0], coords[1]), 10);
    });

    it('returns null when the segment start is missing', () => {
      expect(routeBearingAt(coords, 5)).toBeNull();
    });

    it('returns null when only the segment end is missing', () => {
      // Last vertex: there is no `index + 1`, so no bearing can be computed.
      expect(routeBearingAt(coords, coords.length - 1)).toBeNull();
    });

    it('returns null for an empty route', () => {
      expect(routeBearingAt([], 0)).toBeNull();
    });
  });

  describe('haversineMetersLngLat', () => {
    it('matches haversineMeters exactly', () => {
      const a: [number, number] = [-74.0059, 40.7128];
      const b: [number, number] = [-73.9857, 40.7484];
      expect(haversineMetersLngLat(a[0], a[1], b[0], b[1])).toBe(haversineMeters(a, b));
    });
  });
});
