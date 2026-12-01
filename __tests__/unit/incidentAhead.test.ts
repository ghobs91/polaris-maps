import { findIncidentsAhead } from '../../src/services/traffic/incidentAhead';
import { projectRouteDistance } from '../../src/services/traffic/congestionAhead';
import { encode as geohashEncode } from '../../src/utils/geohash';
import type { IncidentType, TrafficIncident } from '../../src/models/traffic';

// A straight ~3.3 km route heading east at the equator. 0.01° lng ≈ 1113 m.
const ROUTE: [number, number][] = [
  [0, 0],
  [0.01, 0],
  [0.02, 0],
  [0.03, 0],
];

function incident(lng: number, overrides: Partial<TrafficIncident> = {}): TrafficIncident {
  const type: IncidentType = 'hazard';
  return {
    id: `inc-${lng}`,
    reporterPubkey: 'pubkey',
    lat: 0,
    lng,
    geohash6: geohashEncode(0, lng, 6),
    type,
    description: '',
    reportedAt: Date.now() - 1_000,
    expiresAt: Date.now() + 3_600_000,
    signature: new Uint8Array(0),
    ...overrides,
  };
}

describe('findIncidentsAhead', () => {
  it('returns incidents ahead within the look-ahead window', () => {
    const result = findIncidentsAhead(ROUTE, [0, 0], [incident(0.02)]);
    expect(result).toHaveLength(1);
  });

  it('excludes incidents behind the vehicle', () => {
    const result = findIncidentsAhead(ROUTE, [0.02, 0], [incident(0.01)]);
    expect(result).toHaveLength(0);
  });

  it('excludes incidents beyond the look-ahead window', () => {
    const result = findIncidentsAhead(ROUTE, [0, 0], [incident(0.03)], { lookaheadMeters: 1_000 });
    expect(result).toHaveLength(0);
  });

  it('excludes expired incidents', () => {
    const result = findIncidentsAhead(
      ROUTE,
      [0, 0],
      [incident(0.02, { expiresAt: Date.now() - 1 })],
    );
    expect(result).toHaveLength(0);
  });

  it('orders incidents nearest first', () => {
    const result = findIncidentsAhead(ROUTE, [0, 0], [incident(0.02), incident(0.01)]);
    expect(result.map((i) => i.id)).toEqual(['inc-0.01', 'inc-0.02']);
  });

  it('returns nothing for a route with fewer than two vertices', () => {
    const result = findIncidentsAhead([[0, 0]], [0, 0], [incident(0.02)]);
    expect(result).toHaveLength(0);
  });

  it('matches the per-call projection for every incident (memoised cumulative path)', () => {
    // The fast path shares one cumulative-distance array across the vehicle and
    // every incident. Compare against the original one-shot projection, called
    // on a *copy* of the route so the identity cache cannot serve it.
    const coords: [number, number][] = [
      [0, 0],
      [0.004, 0.001],
      [0.011, -0.002],
      [0.017, 0.003],
      [0.024, 0.004],
      [0.031, 0.001],
    ];
    const incidents = [incident(0.005), incident(0.012), incident(0.025), incident(0.03)];
    const vehicle: [number, number] = [0.001, 0];

    const fast = findIncidentsAhead(coords, vehicle, incidents);
    const slowCurrent = projectRouteDistance([...coords], vehicle);
    const slow = incidents
      .filter((i) => i.expiresAt > Date.now())
      .map((i) => ({
        incident: i,
        routeDistance: projectRouteDistance([...coords], [i.lng, i.lat]),
      }))
      .filter((e) => e.routeDistance > slowCurrent && e.routeDistance - slowCurrent <= 5_000)
      .sort((a, b) => a.routeDistance - b.routeDistance)
      .map((e) => e.incident);

    expect(fast.map((i) => i.id)).toEqual(slow.map((i) => i.id));
  });

  it('does not throw when an incident projects outside the route bounds', () => {
    const result = findIncidentsAhead(ROUTE, [0, 0], [incident(-0.5), incident(40)]);
    expect(Array.isArray(result)).toBe(true);
  });
});
