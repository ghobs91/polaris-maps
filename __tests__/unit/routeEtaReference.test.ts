/**
 * Route-ETA reference priority: Google's traffic model outranks TomTom, and a
 * Google-scale trip total calibrates the local (per-segment) pricing.
 */

const mockGoogle = jest.fn();
const mockTomTom = jest.fn();

jest.mock('../../src/services/traffic/googleRouteEta', () => ({
  isGoogleRoutesConfigured: () => true,
  fetchGoogleRouteEtaForGeometry: (...args: unknown[]) => mockGoogle(...args),
}));

jest.mock('../../src/services/traffic/tomtomRouteEta', () => ({
  fetchRouteTrafficEtaIfUnsaved: (...args: unknown[]) => mockTomTom(...args),
}));

import {
  fetchReferenceRouteEta,
  referenceScale,
} from '../../src/services/traffic/routeEtaReference';

const GEOMETRY = 'abc';

describe('fetchReferenceRouteEta', () => {
  beforeEach(() => {
    mockGoogle.mockReset();
    mockTomTom.mockReset();
  });

  it('prefers Google over TomTom', async () => {
    mockGoogle.mockResolvedValue({ travelTimeSeconds: 960, trafficDelaySeconds: 300 });
    mockTomTom.mockResolvedValue({ travelTimeSeconds: 689, trafficDelaySeconds: 0 });

    const result = await fetchReferenceRouteEta(GEOMETRY);

    expect(result).toEqual({
      source: 'google',
      travelTimeSeconds: 960,
      trafficDelaySeconds: 300,
    });
    // TomTom is not even asked when Google answered.
    expect(mockTomTom).not.toHaveBeenCalled();
  });

  it('falls back to TomTom when Google cannot answer', async () => {
    mockGoogle.mockResolvedValue(null);
    mockTomTom.mockResolvedValue({ travelTimeSeconds: 689, trafficDelaySeconds: 0 });

    const result = await fetchReferenceRouteEta(GEOMETRY);

    expect(result).toEqual({ source: 'tomtom', travelTimeSeconds: 689, trafficDelaySeconds: 0 });
  });

  it('returns null when neither provider answers', async () => {
    mockGoogle.mockResolvedValue(null);
    mockTomTom.mockResolvedValue(null);

    expect(await fetchReferenceRouteEta(GEOMETRY)).toBeNull();
  });
});

describe('referenceScale', () => {
  it('reports how far the reference disagrees with the local total', () => {
    // The bug this exists for: local said 11 min for a trip Google priced at 16.
    expect(referenceScale(960, 640)).toBeCloseTo(1.5);
    expect(referenceScale(689, 689)).toBe(1);
  });

  it('clamps so one outlier cannot rewrite the ETA by an order of magnitude', () => {
    expect(referenceScale(6000, 600)).toBe(2);
    expect(referenceScale(60, 6000)).toBe(0.5);
  });

  it('returns null when there is nothing to compare', () => {
    expect(referenceScale(null, 640)).toBeNull();
    expect(referenceScale(689, null)).toBeNull();
    expect(referenceScale(0, 640)).toBeNull();
    expect(referenceScale(689, 0)).toBeNull();
    expect(referenceScale(Number.NaN, 640)).toBeNull();
  });
});
