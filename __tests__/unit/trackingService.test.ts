/**
 * Unit tests for the shared turn-by-turn tracking pipeline
 * (src/services/navigation/trackingService.ts).
 *
 * Covers: happy-path fix processing, off-route boundary/counter behavior,
 * reroute triggering + route replacement, premature-step-advance guard,
 * DR no-backwards-jump rule, and speed clamping.
 */

const mockReroute = jest.fn();
jest.mock('../../src/services/routing/routingService', () => ({
  reroute: (...args: unknown[]) => mockReroute(...args),
}));

jest.mock('expo-haptics', () => ({
  notificationAsync: jest.fn().mockResolvedValue(undefined),
  impactAsync: jest.fn().mockResolvedValue(undefined),
  ImpactFeedbackStyle: { Medium: 'medium', Light: 'light' },
  NotificationFeedbackType: { Success: 'success', Warning: 'warning', Error: 'error' },
}));

import * as Haptics from 'expo-haptics';
import type { ValhallaManeuver, ValhallaRoute } from '../../src/models/route';
import { useNavigationStore } from '../../src/stores/navigationStore';
import { useNavigationTrackingStore } from '../../src/stores/navigationTrackingStore';
import {
  startTracking,
  processFix,
  stopTracking,
  isTracking,
  getAnchor,
  getGpsSegmentIndex,
  getRouteCoords,
  advanceAlongRoute,
  distToIndex,
  isOffRouteActive,
  isWrongWayDriving,
} from '../../src/services/navigation/trackingService';
import { haversineMeters, snapToRoute } from '../../src/utils/routeSnap';
import { markForegroundInterpolationTick } from '../../src/services/navigation/foregroundActivity';

// ── Fixtures ────────────────────────────────────────────────────────

/** Encode [lng, lat] pairs into a Valhalla precision-6 polyline. */
function encodePolyline(coords: [number, number][], precision = 6): string {
  const factor = Math.pow(10, precision);
  let prevLat = 0;
  let prevLng = 0;
  let out = '';
  const enc = (v: number) => {
    let val = v < 0 ? ~(v << 1) : v << 1;
    let chunk = '';
    while (val >= 0x20) {
      chunk += String.fromCharCode((0x20 | (val & 0x1f)) + 63);
      val >>= 5;
    }
    chunk += String.fromCharCode(val + 63);
    return chunk;
  };
  for (const [lng, lat] of coords) {
    const latE = Math.round(lat * factor);
    const lngE = Math.round(lng * factor);
    out += enc(latE - prevLat) + enc(lngE - prevLng);
    prevLat = latE;
    prevLng = lngE;
  }
  return out;
}

// A simple ~1.1 km northward route: A -> B.
const A: [number, number] = [-74.0, 40.7];
const B: [number, number] = [-74.0, 40.71];

function makeManeuver(overrides: Partial<ValhallaManeuver> = {}): ValhallaManeuver {
  return {
    type: 'continue',
    instruction: 'Continue',
    distanceMeters: 500,
    durationSeconds: 60,
    beginShapeIndex: 0,
    endShapeIndex: 1,
    ...overrides,
  };
}

function makeRoute(
  coords: [number, number][] = [A, B],
  maneuvers?: ValhallaManeuver[],
): ValhallaRoute {
  return {
    summary: {
      distanceMeters: haversineMeters(coords[0], coords[coords.length - 1]),
      durationSeconds: 600,
      hasToll: false,
      hasFerry: false,
    },
    legs: [
      {
        maneuvers: maneuvers ?? [
          makeManeuver({ type: 'start', beginShapeIndex: 0 }),
          makeManeuver({
            type: 'destination',
            instruction: 'Arrive',
            beginShapeIndex: 1,
            endShapeIndex: 1,
          }),
        ],
        distanceMeters: haversineMeters(coords[0], coords[coords.length - 1]),
        durationSeconds: 600,
      },
    ],
    geometry: encodePolyline(coords),
    boundingBox: [-75, 40, -73, 41],
  };
}

type FixOverrides = Partial<{
  lat: number;
  lng: number;
  speed: number | null;
  heading: number | null;
  accuracy: number | null;
}>;

function makeFix({
  lat,
  lng,
  speed = 10,
  heading = 0,
  accuracy = 5,
}: FixOverrides): Parameters<typeof processFix>[0] {
  return {
    coords: {
      latitude: lat,
      longitude: lng,
      altitude: null,
      accuracy,
      altitudeAccuracy: null,
      heading,
      speed,
    },
    timestamp: Date.now(),
    mocked: false,
  } as Parameters<typeof processFix>[0];
}

function startNav(route: ValhallaRoute) {
  useNavigationStore.getState().startNavigation(route, [], { lat: B[1], lng: B[0] }, 'auto');
}

// ── Controlled clock ────────────────────────────────────────────────

let nowMs = 1_000_000;
beforeEach(() => {
  jest.spyOn(performance, 'now').mockImplementation(() => nowMs);
});

afterEach(() => {
  jest.restoreAllMocks();
  stopTracking();
  useNavigationStore.getState().stopNavigation();
  jest.clearAllMocks();
  nowMs = 1_000_000;
});

// ── Tests ───────────────────────────────────────────────────────────

describe('trackingService — lifecycle', () => {
  it('startTracking decodes the route and activates tracking', () => {
    const route = makeRoute();
    startTracking(route);

    expect(isTracking()).toBe(true);
    expect(getRouteCoords().length).toBe(2);
    expect(getAnchor()).toBeNull();
    expect(getGpsSegmentIndex()).toBe(0);
  });

  it('processFix is a no-op when not tracking', () => {
    processFix(makeFix({ lat: A[1], lng: A[0] }));
    expect(getAnchor()).toBeNull();
  });

  it('stopTracking clears all state', () => {
    startNav(makeRoute());
    startTracking(makeRoute());
    processFix(makeFix({ lat: (A[1] + B[1]) / 2, lng: A[0], speed: 10 }));

    stopTracking();

    expect(isTracking()).toBe(false);
    expect(getAnchor()).toBeNull();
    expect(getGpsSegmentIndex()).toBe(0);
    expect(getRouteCoords()).toEqual([]);
  });

  it('stopTracking clears the published live state so trips do not leak into each other', () => {
    const route = makeRoute();
    startNav(route);
    startTracking(route);
    processFix(makeFix({ lat: (A[1] + B[1]) / 2, lng: A[0], speed: 12 }));
    expect(useNavigationTrackingStore.getState().navPosition).not.toBeNull();

    stopTracking();

    const tracking = useNavigationTrackingStore.getState();
    expect(tracking.navPosition).toBeNull();
    expect(tracking.navBearing).toBe(0);
    expect(tracking.distanceToTurn).toBeNull();
  });
});

describe('trackingService — happy path fix processing', () => {
  it('snaps the fix, sets a DR anchor and updates ETA', () => {
    const route = makeRoute();
    startNav(route);
    startTracking(route);

    // Fix at the midpoint of A->B with valid GPS speed.
    processFix(makeFix({ lat: (A[1] + B[1]) / 2, lng: A[0], speed: 12 }));

    const anchor = getAnchor()!;
    expect(anchor).not.toBeNull();
    expect(anchor.segIdx).toBe(0);
    expect(anchor.speedMps).toBeCloseTo(12, 5);

    const nav = useNavigationStore.getState();
    expect(nav.remainingDistanceMeters).not.toBeNull();
    // Roughly half the route remains (~556 m of ~1112 m).
    expect(nav.remainingDistanceMeters!).toBeGreaterThan(400);
    expect(nav.remainingDistanceMeters!).toBeLessThan(700);
    expect(nav.etaSeconds).toBeGreaterThan(0);
    expect(nav.etaSeconds).toBeLessThan(600);
  });

  it('advances the step when the fix crosses the next maneuver beginShapeIndex', () => {
    // 3-point route so a fix past the midpoint snaps to segment index 1.
    const C: [number, number] = [-74.0, 40.72];
    const route = makeRoute(
      [A, B, C],
      [
        makeManeuver({ type: 'start', beginShapeIndex: 0 }),
        makeManeuver({ type: 'continue', instruction: 'Turn', beginShapeIndex: 1 }),
        makeManeuver({
          type: 'destination',
          instruction: 'Arrive',
          beginShapeIndex: 2,
          endShapeIndex: 2,
        }),
      ],
    );
    startNav(route);
    startTracking(route);
    expect(useNavigationStore.getState().currentStepIndex).toBe(0);

    // Fix beyond C → snapped to segment index 1 (>= maneuver[1].beginShapeIndex).
    processFix(makeFix({ lat: C[1] + 0.001, lng: A[0], speed: 10 }));

    expect(useNavigationStore.getState().currentStepIndex).toBe(1);
  });

  it('does not advance the step while still on an earlier segment', () => {
    const route = makeRoute();
    startNav(route);
    startTracking(route);

    // Fix near A → segment index 0 (< destination beginShapeIndex 1).
    processFix(makeFix({ lat: A[1] + 0.0001, lng: A[0], speed: 10 }));

    expect(useNavigationStore.getState().currentStepIndex).toBe(0);
  });

  it('publishes the live position/bearing/countdown for background consumers', () => {
    const route = makeRoute();
    startNav(route);
    startTracking(route);

    // Headless delivery (phone locked / screen off) must feed the shared
    // tracking store: the screen's interpolation loop does not run in the
    // background, and CarPlay would otherwise stay frozen at the lock-time
    // position until the phone is unlocked.
    processFix(makeFix({ lat: (A[1] + B[1]) / 2, lng: A[0], speed: 12 }), { background: true });

    const tracking = useNavigationTrackingStore.getState();
    expect(tracking.navPosition).not.toBeNull();
    expect(tracking.navPosition![0]).toBeCloseTo(A[0], 4);
    expect(tracking.navPosition![1]).toBeCloseTo((A[1] + B[1]) / 2, 4);
    // Northbound route → heading-up camera faces north.
    expect(tracking.navBearing).toBeCloseTo(0, 1);
    // Distance to the end of the current step, so the banner counts down too.
    expect(tracking.distanceToTurn).toBeGreaterThan(0);
    expect(tracking.distanceToTurn!).toBeLessThan(route.summary.distanceMeters);
    // Clamped speed + monotonic publish id travel with the fix so CarPlay's
    // native glide can coast between sparse locked-phone pushes and skip
    // duplicate re-pushes of one fix.
    expect(tracking.navSpeedMps).toBeCloseTo(12, 5);
    const firstFixTime = tracking.navFixTime;
    expect(firstFixTime).toBeGreaterThan(0);
  });

  it('publishes a strictly increasing fix id for duplicate-push detection', () => {
    const route = makeRoute();
    startNav(route);
    startTracking(route);

    processFix(makeFix({ lat: (A[1] + B[1]) / 2, lng: A[0], speed: 12 }), { background: true });
    const first = useNavigationTrackingStore.getState().navFixTime;
    nowMs += 1000;
    processFix(makeFix({ lat: (A[1] + B[1]) / 2 + 0.0001, lng: A[0], speed: 12 }), {
      background: true,
    });
    const second = useNavigationTrackingStore.getState().navFixTime;

    expect(second).toBeGreaterThan(first);
  });
});

describe('trackingService — display-awake publish gate', () => {
  it('lets the screen loop own publishing while it is ticking', () => {
    const route = makeRoute();
    startNav(route);
    startTracking(route);

    // Phone display on: the navigation screen's ~60fps loop is publishing, so
    // the fix must not interleave a second writer (visible puck jitter).
    markForegroundInterpolationTick();
    processFix(makeFix({ lat: (A[1] + B[1]) / 2, lng: A[0], speed: 12 }));

    expect(useNavigationTrackingStore.getState().navPosition).toBeNull();
    // The fix was still fully processed (anchor/ETA advanced).
    expect(getAnchor()).not.toBeNull();
  });

  it('publishes from fixes once the display sleeps with CarPlay still active', () => {
    const route = makeRoute();
    startNav(route);
    startTracking(route);

    markForegroundInterpolationTick();
    // Display sleeps: the display-driven loop stops ticking, while the app
    // stays `active` because the CarPlay scene keeps it foreground.
    const realNow = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(realNow + 5000);

    processFix(makeFix({ lat: (A[1] + B[1]) / 2, lng: A[0], speed: 12 }), { background: true });

    expect(useNavigationTrackingStore.getState().navPosition).not.toBeNull();
  });
});

describe('trackingService — locked-path anchor continuity', () => {
  it('does not let a single noisy snap-back yank the anchor backwards', () => {
    // ~1.1 km northbound route with a vertex mid-way.
    const route = makeRoute([
      [-74.0, 40.7],
      [-74.0, 40.705],
      [-74.0, 40.71],
    ]);
    startNav(route);
    startTracking(route);

    // Drive forward for a few fixes so the anchor is established ahead.
    for (let i = 0; i < 3; i++) {
      nowMs += 1000;
      processFix(makeFix({ lat: 40.702 + i * 0.0001, lng: A[0], speed: 13, heading: 0 }), {
        background: true,
      });
    }
    const before = useNavigationTrackingStore.getState().navPosition!;
    const anchorBefore = getAnchor()!;

    // Next fix snaps ~11 m BACK onto the previous polyline segment (GPS noise
    // at a vertex) with no usable course. The remaining distance grows past the
    // wrong-way growth threshold, which used to abandon dead reckoning and
    // anchor at the raw snapped point — the locked/background publish path then
    // jumped the puck backwards (rapid forward/backward shaking).
    nowMs += 1000;
    processFix(makeFix({ lat: 40.702 - 0.0001, lng: A[0], speed: 13, heading: -1 }), {
      background: true,
    });

    const after = useNavigationTrackingStore.getState().navPosition!;
    // Northbound route: the published latitude must not go backwards.
    expect(after[1]).toBeGreaterThanOrEqual(before[1]);
    expect(getAnchor()!.pos[1]).toBeGreaterThanOrEqual(anchorBefore.pos[1]);
  });
});

describe('trackingService — snap continuity', () => {
  // Route that doubles back near its start: the final (southbound) segment
  // passes within ~11 m of the first (eastbound) segment.
  const loop: [number, number][] = [
    [-74.0, 40.0],
    [-73.99, 40.0],
    [-73.99, 40.002],
    [-73.9995, 40.0019],
    [-73.9995, 39.9999],
  ];

  it('does not teleport the puck to a distant self-approaching segment', () => {
    startNav(makeRoute(loop));
    startTracking(makeRoute(loop));

    // First fix lies on the eastbound segment (lat 40.0) but exactly on the
    // final segment that doubles back. Without continuity it would snap to the
    // end of the route and the puck would fly off in the wrong direction.
    processFix(makeFix({ lat: 40.0001, lng: -73.9995, speed: 10 }));

    expect(getGpsSegmentIndex()).toBe(0);
    const anchor = getAnchor()!;
    expect(anchor.segIdx).toBe(0);
    expect(anchor.pos[1]).toBeCloseTo(40.0, 4);
  });
});

describe('trackingService — tight-turn (cloverleaf) continuity', () => {
  it('does not flag wrong-way mid-bend while the vehicle is still progressing', () => {
    const route = makeRoute();
    startNav(route);
    startTracking(route);

    // Fixes advancing north (remaining distance shrinking) while the compass
    // reads backwards — as it can on the inside of a tight ramp loop. The old
    // heading-only check rerouted here; requiring backward progress keeps the
    // trip on-course.
    for (let i = 1; i <= 4; i++) {
      nowMs += 1000;
      processFix(makeFix({ lat: A[1] + i * 0.0001, lng: A[0], speed: 13, heading: 180 }), {
        background: true,
      });
    }

    expect(isWrongWayDriving()).toBe(false);
    expect(mockReroute).not.toHaveBeenCalled();
  });

  it('still flags genuine wrong-way driving (remaining distance growing)', () => {
    const route = makeRoute();
    startNav(route);
    startTracking(route);
    mockReroute.mockResolvedValue(makeRoute());

    // Get established partway up the route, then reverse: heading south while
    // the position also moves south, so the remaining distance grows.
    for (let i = 1; i <= 3; i++) {
      nowMs += 1000;
      processFix(makeFix({ lat: 40.7 + i * 0.002, lng: A[0], speed: 13, heading: 0 }), {
        background: true,
      });
    }
    for (let i = 0; i < 3; i++) {
      nowMs += 1000;
      processFix(makeFix({ lat: 40.706 - i * 0.002, lng: A[0], speed: 13, heading: 180 }), {
        background: true,
      });
    }

    expect(isWrongWayDriving()).toBe(true);
  });
});

describe('trackingService — external route replacement', () => {
  // Route A: 40 vertices ~11 m apart heading north (dense, like a real route).
  const routeACoords: [number, number][] = Array.from({ length: 40 }, (_, i) => [
    -74.0,
    40.7 + i * 0.0001,
  ]);
  // Replacement route (traffic reroute / alternate / add-stop): same origin,
  // then heads north-east — a different geometry from A's later segments.
  const routeBCoords: [number, number][] = Array.from({ length: 30 }, (_, i) => [
    -74.0 + i * 0.0001,
    40.702 + i * 0.0001,
  ]);

  it('re-derives the anchor and segment hint from the next fix after a replaceRoute', () => {
    const routeA = makeRoute(routeACoords);
    startNav(routeA);
    startTracking(routeA);

    // Drive A up to vertex ~20 at ~11 m/s, one fix per second.
    for (let i = 0; i <= 20; i++) {
      nowMs += 1000;
      processFix(makeFix({ lat: 40.7 + i * 0.0001, lng: -74.0, speed: 11.1 }));
    }
    expect(getGpsSegmentIndex()).toBe(20);

    // A traffic-style replacement swaps the store route, then the navigation
    // screen effect re-runs startTracking with the new geometry. The tracker's
    // anchor and segment hint still belong to the OLD route.
    const routeB = makeRoute(routeBCoords);
    useNavigationStore.getState().replaceRoute(routeB);
    startTracking(routeB);

    // Next fix: the user is exactly at the new route's origin.
    nowMs += 1000;
    const fix = makeFix({ lat: routeBCoords[0][1], lng: routeBCoords[0][0], speed: 11.1 });
    processFix(fix);

    // The stale segment hint must not pull the snap (and thus the puck) tens
    // of metres up the new route.
    const fixSnap = snapToRoute([fix.coords.longitude, fix.coords.latitude], getRouteCoords());
    expect(getGpsSegmentIndex()).toBe(fixSnap.segmentIndex);
    expect(haversineMeters(getAnchor()!.pos, fixSnap.snapped)).toBeLessThan(2);
  });
});

describe('trackingService — off-route detection & rerouting', () => {
  function farOffRouteFix(): Parameters<typeof processFix>[0] {
    // Well over OFF_ROUTE_THRESHOLD_METERS (50 m) east of the route.
    return makeFix({ lat: A[1], lng: A[0] + 0.01, speed: 10 });
  }

  it('requires consecutive off-route readings before rerouting', () => {
    startNav(makeRoute());
    startTracking(makeRoute());
    mockReroute.mockResolvedValue(makeRoute());

    processFix(farOffRouteFix());
    processFix(farOffRouteFix());
    expect(mockReroute).not.toHaveBeenCalled();

    // A single on-route reading resets the counter.
    processFix(makeFix({ lat: (A[1] + B[1]) / 2, lng: A[0], speed: 10 }));
    processFix(farOffRouteFix());
    processFix(farOffRouteFix());
    expect(mockReroute).not.toHaveBeenCalled();
  });

  it('keeps the puck on the route and DR live for a single noisy off-route fix', () => {
    startNav(makeRoute());
    startTracking(makeRoute());

    // Establish an anchor on the route.
    processFix(makeFix({ lat: A[1] + 0.0005, lng: A[0], speed: 10 }));
    const before = getAnchor()!;
    expect(before.pos[0]).toBeCloseTo(A[0], 4);

    // One GPS glitch well east of the route must not yank the marker to raw
    // GPS (or freeze DR): that made the puck leave the road while on route.
    processFix(farOffRouteFix());

    expect(isOffRouteActive()).toBe(false);
    expect(getAnchor()!.pos[0]).toBeCloseTo(A[0], 4);
  });

  it('anchors to live GPS and flags off-route once the deviation is confirmed', () => {
    startNav(makeRoute());
    startTracking(makeRoute());

    processFix(farOffRouteFix());
    processFix(farOffRouteFix());
    expect(isOffRouteActive()).toBe(false);

    processFix(farOffRouteFix());

    expect(isOffRouteActive()).toBe(true);
    expect(getAnchor()!.pos[0]).toBeCloseTo(A[0] + 0.01, 4);
  });

  it('ignores off-route fixes whose own GPS accuracy is worse than the threshold', () => {
    startNav(makeRoute());
    startTracking(makeRoute());
    mockReroute.mockResolvedValue(makeRoute());

    // 80 m accuracy is wider than the 50 m deviation threshold, so a fix
    // reported "off route" proves nothing — do not move the puck or reroute.
    const blurryOffRoute = () => makeFix({ lat: A[1], lng: A[0] + 0.01, speed: 10, accuracy: 80 });
    processFix(blurryOffRoute());
    processFix(blurryOffRoute());
    processFix(blurryOffRoute());

    expect(isOffRouteActive()).toBe(false);
    expect(mockReroute).not.toHaveBeenCalled();
    expect(getAnchor()!.pos[0]).toBeCloseTo(A[0], 4);
  });

  it('holds off auto-rerouting in the route start zone during the initial grace window', async () => {
    const route = makeRoute();
    startNav(route);
    startTracking(route);
    mockReroute.mockResolvedValue(route);

    // ~85 m east of the route, still within 200 m of its start (the preview
    // origin came from a one-shot fix that can sit slightly off-road).
    const nearStartOffRoute = () =>
      makeFix({ lat: A[1], lng: A[0] + 0.001, speed: 10, accuracy: 5 });
    processFix(nearStartOffRoute());
    processFix(nearStartOffRoute());
    processFix(nearStartOffRoute());

    expect(mockReroute).not.toHaveBeenCalled();

    // Once the grace window ends, three genuine off-route fixes reroute again.
    nowMs += 11_000;
    processFix(nearStartOffRoute());
    processFix(nearStartOffRoute());
    processFix(nearStartOffRoute());
    expect(mockReroute).toHaveBeenCalledTimes(1);
  });

  it('triggers reroute on the third consecutive off-route reading and replaces the route', async () => {
    startNav(makeRoute());
    startTracking(makeRoute());

    const newRoute = makeRoute([
      [A[0] + 0.01, A[1]],
      [A[0] + 0.01, B[1]],
    ]);
    mockReroute.mockResolvedValue(newRoute);

    processFix(farOffRouteFix());
    processFix(farOffRouteFix());
    processFix(farOffRouteFix());

    expect(mockReroute).toHaveBeenCalledTimes(1);
    await Promise.resolve(); // flush .then

    const nav = useNavigationStore.getState();
    expect(nav.isRerouting).toBe(false);
    // replaceRoute clears transient deviation flags (matches screen behaviour).
    expect(nav.hasDeviated).toBe(false);
    expect(nav.activeRoute).toBe(newRoute);
    expect(mockReroute.mock.calls[0][2]).toBe('auto'); // costing forwarded
    // Anchor reset to start of new route; tracker adopted the new geometry.
    expect(getGpsSegmentIndex()).toBe(0);
    expect(getRouteCoords()[0]).toEqual([A[0] + 0.01, A[1]]);
    expect(getAnchor()!.pos).toEqual([A[0] + 0.01, A[1]]);
  });

  it('clears the rerouting flag when the reroute request fails', async () => {
    startNav(makeRoute());
    startTracking(makeRoute());
    mockReroute.mockRejectedValue(new Error('offline'));

    processFix(farOffRouteFix());
    processFix(farOffRouteFix());
    processFix(farOffRouteFix());
    await Promise.resolve();
    await Promise.resolve(); // flush .catch

    expect(useNavigationStore.getState().isRerouting).toBe(false);
    // Failed attempts back off exponentially instead of retrying on the very
    // next 1 Hz fix (which hammered the engine endlessly while offline).
    mockReroute.mockClear();
    mockReroute.mockResolvedValue(makeRoute());
    processFix(farOffRouteFix());
    await Promise.resolve();
    expect(mockReroute).not.toHaveBeenCalled();

    // After the backoff window elapses, the next off-route fix retries.
    const realNow = Date.now();
    const dateNowSpy = jest.spyOn(Date, 'now').mockImplementation(() => realNow + 60_000);
    try {
      processFix(farOffRouteFix());
      await Promise.resolve();
      expect(mockReroute).toHaveBeenCalledTimes(1);
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  it('reroutes in the background but skips haptics', async () => {
    startNav(makeRoute());
    startTracking(makeRoute());

    const newRoute = makeRoute([
      [A[0] + 0.01, A[1]],
      [A[0] + 0.01, B[1]],
    ]);
    mockReroute.mockResolvedValue(newRoute);

    const bg = { background: true } as const;
    processFix(farOffRouteFix(), bg);
    processFix(farOffRouteFix(), bg);
    processFix(farOffRouteFix(), bg);

    // A locked phone still reroutes (single-flight, backoff-guarded) so the
    // driver isn't left on a stale route until they unlock.
    expect(mockReroute).toHaveBeenCalledTimes(1);
    expect(useNavigationStore.getState().hasDeviated).toBe(true);
    // The anchor/ETA pipeline still advanced on the same fixes.
    expect(getAnchor()).not.toBeNull();
    expect(useNavigationStore.getState().remainingDistanceMeters).not.toBeNull();

    await Promise.resolve(); // flush .then
    expect(useNavigationStore.getState().activeRoute).toBe(newRoute);
    // Background reroutes skip haptics (phone stowed).
    expect(Haptics.notificationAsync).not.toHaveBeenCalled();
  });

  it('does not trigger overlapping reroutes', async () => {
    startNav(makeRoute());
    startTracking(makeRoute());
    // Never-resolving promise simulates an in-flight request.
    mockReroute.mockReturnValue(new Promise(() => {}));

    processFix(farOffRouteFix());
    processFix(farOffRouteFix());
    processFix(farOffRouteFix());
    processFix(farOffRouteFix());
    processFix(farOffRouteFix());

    expect(mockReroute).toHaveBeenCalledTimes(1);
  });

  it('skips rerouting when there is no destination', () => {
    startTracking(makeRoute());
    // Navigate without setting a destination.
    useNavigationStore.setState({
      isNavigating: true,
      activeRoute: makeRoute(),
      destination: null,
    });

    processFix(farOffRouteFix());
    processFix(farOffRouteFix());
    processFix(farOffRouteFix());

    expect(mockReroute).not.toHaveBeenCalled();
  });

  it('forwards unreached waypoints to reroute so stops survive deviation', async () => {
    const stop = { lat: B[1], lng: B[0], name: 'Mid stop' };
    useNavigationStore
      .getState()
      .startNavigation(makeRoute(), [], { lat: B[1], lng: B[0] }, 'auto', [stop]);
    startTracking(makeRoute());
    mockReroute.mockResolvedValue(makeRoute());

    processFix(farOffRouteFix());
    processFix(farOffRouteFix());
    processFix(farOffRouteFix());
    await Promise.resolve();

    expect(mockReroute).toHaveBeenCalledTimes(1);
    expect(mockReroute.mock.calls[0][3]).toMatchObject({ via: [stop] });
  });

  it('re-baselines the leg index after a reroute so next-stop ETAs stay aligned', async () => {
    const first = { lat: B[1], lng: B[0], name: 'First' };
    const second = { lat: B[1] + 0.01, lng: B[0], name: 'Second' };
    useNavigationStore
      .getState()
      .startNavigation(makeRoute(), [], { lat: second.lat, lng: second.lng }, 'auto', [
        first,
        second,
      ]);
    // The driver already reached the first stop.
    useNavigationStore.setState({ currentLegIndex: 1 });
    startTracking(makeRoute());
    // A route that runs along the road the driver deviated onto, so it is
    // adoptable (the leg re-baseline only happens for an adopted reroute).
    mockReroute.mockResolvedValue(
      makeRoute([
        [A[0] + 0.01, A[1]],
        [A[0] + 0.01, B[1]],
      ]),
    );

    processFix(farOffRouteFix());
    processFix(farOffRouteFix());
    processFix(farOffRouteFix());
    await Promise.resolve();
    await Promise.resolve();

    expect(mockReroute.mock.calls[0][3]).toMatchObject({ via: [second] });
    const nav = useNavigationStore.getState();
    expect(nav.currentLegIndex).toBe(0);
    expect(nav.waypoints).toEqual([second]);
  });

  it('omits via-points when the trip has no intermediate stops', async () => {
    startNav(makeRoute());
    startTracking(makeRoute());
    mockReroute.mockResolvedValue(makeRoute());

    processFix(farOffRouteFix());
    processFix(farOffRouteFix());
    processFix(farOffRouteFix());
    await Promise.resolve();

    expect(mockReroute).toHaveBeenCalledTimes(1);
    expect(mockReroute.mock.calls[0][3]).toMatchObject({ via: undefined });
  });

  it('asks for a forward departure on a deviation, but not on a wrong-way reading', async () => {
    startNav(makeRoute());
    startTracking(makeRoute());
    mockReroute.mockResolvedValue(makeRoute());

    // Deviation: well east of the route, still heading north.
    for (let i = 1; i <= 3; i++) {
      nowMs += 1000;
      processFix(makeFix({ lat: A[1] + i * 0.0001, lng: A[0] + 0.01, speed: 13, heading: 0 }));
    }
    expect(mockReroute).toHaveBeenCalledTimes(1);
    expect(mockReroute.mock.calls[0][3]).toMatchObject({ preferForwardDeparture: true });

    // Wrong-way: on the route, driving the other way. A U-turn *is* the answer
    // there, so the reversal must not be rejected.
    mockReroute.mockClear();
    stopTracking();
    startNav(makeRoute());
    startTracking(makeRoute());
    for (let i = 1; i <= 3; i++) {
      nowMs += 1000;
      processFix(makeFix({ lat: A[1] + i * 0.002, lng: A[0], speed: 13, heading: 0 }));
    }
    for (let i = 0; i < 3; i++) {
      nowMs += 1000;
      processFix(makeFix({ lat: A[1] + 0.006 - i * 0.002, lng: A[0], speed: 13, heading: 180 }));
    }
    expect(mockReroute).toHaveBeenCalled();
    expect(mockReroute.mock.calls[0][3]).toMatchObject({ preferForwardDeparture: false });
  });

  it('keeps the deviation state and backs off when the answer is the road it left', async () => {
    // 80 vertices ~11 m apart heading north; the driver is ~600 m east.
    const routeCoords: [number, number][] = Array.from({ length: 80 }, (_, i) => [
      -74.0,
      40.7 + i * 0.0001,
    ]);
    const route = makeRoute(routeCoords);
    startNav(route);
    startTracking(route);

    // The on-device engine (no start bearing) answers with the same road.
    mockReroute.mockResolvedValue(route);

    for (let i = 1; i <= 12; i++) {
      nowMs += 1000;
      processFix(makeFix({ lat: 40.703 + i * 0.0001, lng: -74.0 + 0.006, speed: 13 }));
      await Promise.resolve();
      await Promise.resolve();
    }

    // One attempt, not one every three fixes: the old code adopted the same
    // route, cleared the deviation, and re-triggered the identical request
    // ~3 s later — the endless "reloads the same route" loop.
    expect(mockReroute).toHaveBeenCalledTimes(1);
    // Still genuinely off-route, so the banner/flags stay up...
    const nav = useNavigationStore.getState();
    expect(nav.hasDeviated).toBe(true);
    expect(nav.isRerouting).toBe(false);
    // ...and the puck stays on live GPS instead of being snapped back onto the
    // road the car is 600 m away from (which faced it down a route it was not
    // driving).
    const anchor = getAnchor()!;
    expect(anchor.pos[0]).toBeCloseTo(-74.0 + 0.006, 4);
  });

  it('adopts a reroute that the car is actually on', async () => {
    const routeCoords: [number, number][] = Array.from({ length: 40 }, (_, i) => [
      -74.0,
      40.7 + i * 0.0001,
    ]);
    const route = makeRoute(routeCoords);
    startNav(route);
    startTracking(route);

    // The engine answers from the deviation point: a parallel road ~600 m east.
    const parallel = makeRoute(
      Array.from({ length: 40 }, (_, i) => [-73.994, 40.702 + i * 0.0001]),
    );
    mockReroute.mockResolvedValue(parallel);

    for (let i = 1; i <= 3; i++) {
      nowMs += 1000;
      processFix(makeFix({ lat: 40.702 + i * 0.0001, lng: -73.994, speed: 13 }));
    }
    await Promise.resolve();
    await Promise.resolve();

    const nav = useNavigationStore.getState();
    expect(nav.activeRoute).toBe(parallel);
    expect(nav.hasDeviated).toBe(false);
    expect(getRouteCoords()[0][0]).toBeCloseTo(-73.994, 5);
    expect(getAnchor()!.pos[0]).toBeCloseTo(-73.994, 5);
  });
});

describe('trackingService — dead reckoning rules', () => {
  it('keeps the DR projection when it is ahead of the GPS position (no backwards jump)', () => {
    startNav(makeRoute());
    startTracking(makeRoute());

    // First fix near A moving fast.
    nowMs = 1000;
    processFix(makeFix({ lat: A[1], lng: A[0], speed: 30 }));

    // Advance time so DR projects forward along the route.
    nowMs = 3000; // 2 s at 30 m/s ≈ 60 m ≈ 0.00054° latitude
    processFix(makeFix({ lat: A[1] + 0.0002, lng: A[0], speed: 25 }));

    const anchor = getAnchor()!;
    // The anchor must remain ahead of the GPS-snapped position: DR projected
    // forward along the route, so it moved well past the second fix's latitude.
    expect(anchor.pos[1]).toBeGreaterThan(A[1] + 0.0002);
    expect(anchor.segIdx).toBe(0);
    // Speed adopted from latest GPS fix.
    expect(anchor.speedMps).toBeCloseTo(25, 5);
  });

  it('anchors at the GPS position when it is ahead of the DR projection', () => {
    startNav(makeRoute());
    startTracking(makeRoute());

    // First fix stationary-ish (slow speed → no extrapolation).
    nowMs = 1000;
    processFix(makeFix({ lat: A[1], lng: A[0], speed: 0 }));
    // dt > 0.1 s and speed 0 → estimated speed from displacement; move far north.
    nowMs = 5000;
    processFix(makeFix({ lat: A[1] + 0.005, lng: A[0], speed: 20 }));

    const anchor = getAnchor()!;
    expect(anchor.pos[1]).toBeCloseTo(A[1] + 0.005, 6);
  });

  it('clamps speed to 55 m/s', () => {
    startNav(makeRoute());
    startTracking(makeRoute());

    processFix(makeFix({ lat: (A[1] + B[1]) / 2, lng: A[0], speed: 120 }));

    expect(getAnchor()!.speedMps).toBeLessThanOrEqual(55);
  });

  it('estimates speed from displacement when GPS speed is unavailable', () => {
    startNav(makeRoute());
    startTracking(makeRoute());

    nowMs = 1000;
    processFix(makeFix({ lat: A[1], lng: A[0], speed: null }));
    nowMs = 2000; // 1 s later, moved ~11 m north ≈ 0.0001°
    processFix(makeFix({ lat: A[1] + 0.0001, lng: A[0], speed: null }));

    const anchor = getAnchor()!;
    expect(anchor.speedMps).toBeGreaterThan(0);
    expect(anchor.speedMps).toBeLessThanOrEqual(55);
  });
});

describe('trackingService — polyline helpers', () => {
  beforeEach(() => {
    startTracking(makeRoute([A, B, [-74.0, 40.72]]));
  });

  it('advanceAlongRoute walks the polyline and returns segment indices', () => {
    const [pos, segIdx] = advanceAlongRoute(A, 0, 0);
    expect(pos).toEqual(A);
    expect(segIdx).toBe(0);

    // Walk more than one full segment (each ≈ 1112 m).
    const [pos2, segIdx2] = advanceAlongRoute(A, 0, 2500);
    expect(segIdx2).toBe(2);
    expect(pos2[1]).toBeCloseTo(40.72, 5);
  });

  it('distToIndex sums segments up to the target index', () => {
    const full = haversineMeters(A, B);
    expect(distToIndex(A, 0, 1)).toBeCloseTo(full, -1);
    expect(distToIndex(A, 1, 1)).toBe(0);
  });
});
