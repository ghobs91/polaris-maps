import {
  buildNextStop,
  buildUpcomingStops,
  moveStop,
  removeStop,
} from '../../src/utils/navigationStops';
import type { ValhallaRoute } from '../../src/models/route';

function makeRoute(legDurations: number[]): ValhallaRoute {
  return {
    summary: {
      distanceMeters: 0,
      durationSeconds: legDurations.reduce((sum, seconds) => sum + seconds, 0),
      hasToll: false,
      hasFerry: false,
    },
    legs: legDurations.map((durationSeconds) => ({
      maneuvers: [],
      distanceMeters: 0,
      durationSeconds,
    })),
    geometry: '',
    boundingBox: [0, 0, 0, 0],
  };
}

describe('buildUpcomingStops', () => {
  it('returns only the destination when there are no waypoints', () => {
    const stops = buildUpcomingStops(makeRoute([600]), [], 0, { name: 'Home' });
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatchObject({
      waypointIndex: -1,
      name: 'Home',
      isDestination: true,
      etaSeconds: 600,
    });
  });

  it('accumulates leg durations for each pending stop then the destination', () => {
    // legs: origin→A (300s), A→B (200s), B→destination (400s)
    const route = makeRoute([300, 200, 400]);
    const waypoints = [
      { lat: 1, lng: 1, name: 'A' },
      { lat: 2, lng: 2, name: 'B' },
    ];
    const stops = buildUpcomingStops(route, waypoints, 0, { name: 'Dest' });
    expect(stops.map((s) => [s.name, s.etaSeconds])).toEqual([
      ['A', 300],
      ['B', 500],
      ['Dest', 900],
    ]);
    expect(stops.map((s) => s.waypointIndex)).toEqual([0, 1, -1]);
    expect(stops[2].isDestination).toBe(true);
  });

  it('skips completed legs and labels unnamed stops', () => {
    const route = makeRoute([300, 200, 400]);
    const stops = buildUpcomingStops(
      route,
      [
        { lat: 1, lng: 1 },
        { lat: 2, lng: 2 },
      ],
      1,
      null,
    );
    expect(stops.map((s) => [s.name, s.etaSeconds])).toEqual([
      ['Stop 2', 200],
      ['Destination', 600],
    ]);
  });

  it('falls back to zero ETAs when the route is missing', () => {
    const stops = buildUpcomingStops(null, [{ lat: 1, lng: 1, name: 'A' }], 0, { name: 'D' });
    expect(stops.map((s) => s.etaSeconds)).toEqual([0, 0]);
  });

  it('clamps an out-of-range currentLegIndex', () => {
    const stops = buildUpcomingStops(
      makeRoute([100, 200]),
      [{ lat: 1, lng: 1, name: 'A' }],
      5,
      null,
    );
    expect(stops.map((s) => s.name)).toEqual(['Destination']);
  });

  // The expanded HUD used to sum whole leg durations, so a driver halfway
  // through a leg was quoted the time from that leg's start.
  it('prices the driven part of the current leg out of the count', () => {
    // origin→A 1000m/200s, A→destination 500m/100s; 1200m left of 1500m.
    const route = makeLegsRoute([
      { distanceMeters: 1000, durationSeconds: 200 },
      { distanceMeters: 500, durationSeconds: 100 },
    ]);
    const stops = buildUpcomingStops(
      route,
      [{ lat: 1, lng: 1, name: 'A' }],
      0,
      { name: 'Dest' },
      1200,
    );
    // 1200m left of 1500m: 700m left on leg 0 (140s), then 500m/100s to Dest.
    expect(stops.map((s) => [s.name, s.etaSeconds])).toEqual([
      ['A', 140],
      ['Dest', 240],
    ]);
  });

  it('applies the traffic factor so the HUD cannot quote less than the ETA card', () => {
    const route = makeLegsRoute([{ distanceMeters: 1000, durationSeconds: 200 }]);
    const stops = buildUpcomingStops(route, [], 0, { name: 'Dest' }, 500, 1.7);
    expect(stops[0].etaSeconds).toBe(170);
  });

  it('ignores a nonsense traffic factor instead of showing minutes of NaN', () => {
    const route = makeLegsRoute([{ distanceMeters: 1000, durationSeconds: 200 }]);
    expect(buildUpcomingStops(route, [], 0, null, 1000, Number.NaN)[0].etaSeconds).toBe(200);
    expect(buildUpcomingStops(route, [], 0, null, 1000, 0)[0].etaSeconds).toBe(200);
  });
});

function makeLegsRoute(legs: { distanceMeters: number; durationSeconds: number }[]): ValhallaRoute {
  return {
    summary: {
      distanceMeters: legs.reduce((sum, leg) => sum + leg.distanceMeters, 0),
      durationSeconds: legs.reduce((sum, leg) => sum + leg.durationSeconds, 0),
      hasToll: false,
      hasFerry: false,
    },
    legs: legs.map((leg) => ({
      maneuvers: [],
      distanceMeters: leg.distanceMeters,
      durationSeconds: leg.durationSeconds,
    })),
    geometry: '',
    boundingBox: [0, 0, 0, 0],
  };
}

describe('buildNextStop', () => {
  const waypoints = [
    { lat: 1, lng: 1, name: 'A' },
    { lat: 2, lng: 2, name: 'B' },
  ];

  it('returns null once only the destination remains', () => {
    const route = makeLegsRoute([{ distanceMeters: 1000, durationSeconds: 200 }]);
    expect(buildNextStop(route, waypoints, 2, 1000)).toBeNull();
  });

  it('sizes the ETA to the distance left on the current leg', () => {
    // origin→A 1000m/200s, A→B 500m/100s, B→destination 500m/100s
    const route = makeLegsRoute([
      { distanceMeters: 1000, durationSeconds: 200 },
      { distanceMeters: 500, durationSeconds: 100 },
      { distanceMeters: 500, durationSeconds: 100 },
    ]);
    // 1200m left overall → 200m left on the first leg (1000m of later legs remain)
    expect(buildNextStop(route, waypoints, 0, 1200)).toEqual({
      name: 'A',
      etaSeconds: 40,
      distanceMeters: 200,
    });
  });

  it('never exceeds the full leg duration when remaining distance is too large', () => {
    const route = makeLegsRoute([{ distanceMeters: 1000, durationSeconds: 200 }]);
    expect(buildNextStop(route, waypoints, 0, 5000)).toEqual({
      name: 'A',
      etaSeconds: 200,
      distanceMeters: 5000,
    });
  });

  it('labels unnamed stops', () => {
    const route = makeLegsRoute([{ distanceMeters: 1000, durationSeconds: 200 }]);
    expect(buildNextStop(route, [{ lat: 1, lng: 1 }], 0, 1000)?.name).toBe('Stop 1');
  });

  it('falls back to the whole leg when the remaining distance is unknown', () => {
    const route = makeLegsRoute([{ distanceMeters: 1000, durationSeconds: 200 }]);
    expect(buildNextStop(route, waypoints, 0, null)).toEqual({
      name: 'A',
      etaSeconds: 200,
      distanceMeters: null,
    });
  });
});

describe('removeStop', () => {
  it('removes the stop at the given index without mutating the input', () => {
    const stops = ['a', 'b', 'c'];
    expect(removeStop(stops, 1)).toEqual(['a', 'c']);
    expect(stops).toEqual(['a', 'b', 'c']);
  });

  it('ignores out-of-range indices', () => {
    expect(removeStop(['a'], 4)).toEqual(['a']);
  });
});

describe('moveStop', () => {
  it('swaps a stop with the one after it', () => {
    expect(moveStop(['a', 'b', 'c'], 0, 1)).toEqual(['b', 'a', 'c']);
  });

  it('swaps a stop with the one before it', () => {
    expect(moveStop(['a', 'b', 'c'], 2, -1)).toEqual(['a', 'c', 'b']);
  });

  it('returns the same reference when the move would fall out of bounds', () => {
    const stops = ['a', 'b'];
    expect(moveStop(stops, 0, -1)).toBe(stops);
    expect(moveStop(stops, 1, 1)).toBe(stops);
    expect(moveStop(stops, 9, 1)).toBe(stops);
  });
});
