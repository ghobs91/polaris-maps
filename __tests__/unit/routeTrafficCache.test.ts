/**
 * Shared route-traffic memo.
 *
 * The map layer, the CarPlay bridge, the ETA readout and the two route-preview
 * panels all asked the same question — "how congested is this route?" — and each
 * decoded the polyline and rescanned the traffic feed on its own. This module is
 * the single keyed computation they now share.
 */

import {
  clearRouteTrafficCache,
  getRouteCoordinates,
  getRouteTrafficColor,
  getRouteTrafficGeoJSON,
} from '../../src/services/traffic/routeTrafficCache';
import {
  averageRouteTrafficColor,
  buildRouteTrafficGeoJSON,
} from '../../src/services/traffic/routeTrafficService';
import { encodePolyline } from '../../src/utils/polyline';
import type { NormalizedTrafficSegment } from '../../src/models/traffic';

const GEOMETRY = encodePolyline([
  [0, 0],
  [0.01, 0],
  [0.02, 0],
  [0.03, 0],
]);

function segment(lng: number, congestionRatio: number): NormalizedTrafficSegment {
  // A short two-vertex segment centred on `lng`.
  return {
    id: `seg-${lng}`,
    coordinates: [
      [lng - 0.001, 0],
      [lng + 0.001, 0],
    ],
    currentSpeedMph: 30,
    freeFlowSpeedMph: 40,
    congestionRatio,
    confidence: 0.8,
    source: 'probe',
    timestamp: Date.now(),
  };
}

describe('routeTrafficCache', () => {
  beforeEach(() => {
    clearRouteTrafficCache();
  });

  it('decodes a geometry string once', () => {
    const first = getRouteCoordinates(GEOMETRY);
    const second = getRouteCoordinates(GEOMETRY);

    expect(second).toBe(first);
    expect(first.length).toBe(4);
  });

  it('serves the GeoJSON from the memo for unchanged inputs', () => {
    const segments = [segment(0.01, 0.2)];

    const first = getRouteTrafficGeoJSON(GEOMETRY, segments);
    const second = getRouteTrafficGeoJSON(GEOMETRY, segments);

    expect(first.cached).toBe(false);
    expect(second.cached).toBe(true);
    expect(second.collection).toBe(first.collection);
    // Behaviour preserved: output equals a direct computation.
    expect(first.collection).toEqual(
      buildRouteTrafficGeoJSON(getRouteCoordinates(GEOMETRY), segments),
    );
  });

  it('recomputes when the segments array identity changes', () => {
    const first = getRouteTrafficGeoJSON(GEOMETRY, [segment(0.01, 0.2)]);
    const second = getRouteTrafficGeoJSON(GEOMETRY, [segment(0.01, 0.2)]);

    expect(second.cached).toBe(false);
    expect(second.collection).not.toBe(first.collection);
  });

  it('returns the same ETA colour as a direct computation', () => {
    const segments = [segment(0.01, 0.2), segment(0.02, 0.9)];

    const { color, cached } = getRouteTrafficColor(GEOMETRY, segments);

    expect(cached).toBe(false);
    expect(color).toBe(averageRouteTrafficColor(getRouteCoordinates(GEOMETRY), segments));
    expect(getRouteTrafficColor(GEOMETRY, segments)).toEqual({ color, cached: true });
  });

  it('tracks GeoJSON and colour independently inside one entry', () => {
    const segments = [segment(0.01, 0.2)];

    // The CarPlay sync asks for ranges first; the ETA readout then needs colour.
    expect(getRouteTrafficGeoJSON(GEOMETRY, segments).cached).toBe(false);
    expect(getRouteTrafficColor(GEOMETRY, segments).cached).toBe(false);
    // Both are memoised afterwards, and neither recomputes the other.
    expect(getRouteTrafficGeoJSON(GEOMETRY, segments).cached).toBe(true);
    expect(getRouteTrafficColor(GEOMETRY, segments).cached).toBe(true);
  });

  it('shares one decoded polyline across entries with different feeds', () => {
    const a = getRouteTrafficGeoJSON(GEOMETRY, [segment(0.01, 0.2)]);
    const b = getRouteTrafficGeoJSON(GEOMETRY, [segment(0.01, 0.3)]);

    expect(b.coordinates).toBe(a.coordinates);
  });

  it('keeps only a few routes and drops evicted geometry', () => {
    const first = getRouteTrafficGeoJSON(GEOMETRY, [segment(0.01, 0.2)]);
    for (let i = 0; i < 5; i++) {
      const otherGeometry = encodePolyline([
        [i, 1],
        [i + 0.01, 1],
        [i + 0.02, 1],
      ]);
      getRouteTrafficGeoJSON(otherGeometry, [segment(0.01, 0.2)]);
    }

    // The original route fell out of the LRU, so asking again recomputes.
    const again = getRouteTrafficGeoJSON(GEOMETRY, [segment(0.01, 0.2)]);
    expect(again.cached).toBe(false);
    expect(again.collection).toEqual(first.collection);
    expect(again.coordinates).not.toBe(first.coordinates);
  });

  it('handles empty segments without throwing', () => {
    // With no traffic data the whole route is drawn in the default colour.
    const { collection } = getRouteTrafficGeoJSON(GEOMETRY, []);
    expect(collection.features).toHaveLength(1);
    expect(collection.features[0].properties.color).toBe('#0B6ED6');
    expect(typeof getRouteTrafficColor(GEOMETRY, []).color).toBe('string');
  });
});
