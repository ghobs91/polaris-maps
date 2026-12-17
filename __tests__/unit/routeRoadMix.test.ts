import { routeHighwayShare } from '../../src/utils/routeRoadMix';
import type { ValhallaRoute, ValhallaManeuver } from '../../src/models/route';
import fixture from '../fixtures/valhallaLongIslandParkwayRoute.json';

function maneuver(overrides: Partial<ValhallaManeuver>): ValhallaManeuver {
  return {
    type: 'continue',
    instruction: '',
    distanceMeters: 1000,
    durationSeconds: 100,
    beginShapeIndex: 0,
    endShapeIndex: 1,
    verbalPreTransition: '',
    ...overrides,
  };
}

function routeWith(maneuvers: ValhallaManeuver[]): ValhallaRoute {
  return {
    summary: {
      durationSeconds: 600,
      distanceMeters: 10000,
      hasToll: false,
      hasFerry: false,
    },
    geometry: '',
    legs: [{ maneuvers, distanceMeters: 10000, durationSeconds: 600 }],
    boundingBox: [0, 0, 0, 0],
  };
}

describe('routeHighwayShare', () => {
  it('recognises the parkway fixture as highway-heavy', () => {
    expect(routeHighwayShare(fixture as ValhallaRoute)).toBeGreaterThan(0.8);
  });

  it('reports a local-street route as low highway share', () => {
    const local = routeWith([
      maneuver({ type: 'start', distanceMeters: 200, durationSeconds: 40, speedLimitMph: 25 }),
      maneuver({
        type: 'turn_right',
        distanceMeters: 5000,
        durationSeconds: 600,
        speedLimitMph: 25,
      }),
      maneuver({
        type: 'turn_left',
        distanceMeters: 3000,
        durationSeconds: 400,
        speedLimitMph: 30,
      }),
    ]);
    expect(routeHighwayShare(local)).toBe(0);
  });

  it('counts an explicitly entered highway even without a speed limit', () => {
    const highway = routeWith([
      maneuver({ type: 'enter_highway', distanceMeters: 6000, durationSeconds: 360 }),
      maneuver({ type: 'exit_highway', distanceMeters: 2000, durationSeconds: 180 }),
      maneuver({ type: 'turn_right', distanceMeters: 500, durationSeconds: 60, speedLimitMph: 25 }),
    ]);
    expect(routeHighwayShare(highway)).toBeCloseTo(8000 / 8500, 5);
  });

  it('returns zero for an empty route', () => {
    expect(routeHighwayShare(routeWith([]))).toBe(0);
  });
});
