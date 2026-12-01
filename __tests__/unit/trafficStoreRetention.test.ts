/**
 * Mesh segment retention in `trafficStore`.
 *
 * `bulkUpdateSegments` runs on every 3 s mesh broadcast and used to copy the
 * whole `segmentTraffic` map while nothing ever expired: the map grew for the
 * length of a drive, and every traffic refresh turned all of it into
 * `normalizedSegments` (which the route match scan then walked point by point).
 */

import { SEGMENT_RETENTION_MS, useTrafficStore } from '../../src/stores/trafficStore';
import type { AggregatedTrafficState } from '../../src/models/traffic';

function state(
  segmentId: string,
  ageMs: number,
  overrides: Partial<AggregatedTrafficState> = {},
): AggregatedTrafficState {
  return {
    segmentId,
    avgSpeedMph: 30,
    sampleCount: 3,
    congestionLevel: 'free_flow',
    // Epoch SECONDS, as produced by `trafficAggregator`.
    lastUpdated: Math.floor((Date.now() - ageMs) / 1000),
    ...overrides,
  };
}

function reset(): void {
  useTrafficStore.setState({ segmentTraffic: {} });
}

describe('trafficStore mesh retention', () => {
  beforeEach(reset);

  it('drops entries older than the retention window', () => {
    useTrafficStore
      .getState()
      .bulkUpdateSegments([state('stale', SEGMENT_RETENTION_MS + 60_000), state('fresh', 1_000)]);

    expect(Object.keys(useTrafficStore.getState().segmentTraffic)).toEqual(['stale', 'fresh']);

    // The next broadcast no longer carries `stale` (or anything else old).
    useTrafficStore.getState().bulkUpdateSegments([state('fresh', 1_000)]);

    const after = useTrafficStore.getState().segmentTraffic;
    expect(Object.keys(after)).toEqual(['fresh']);
  });

  it('keeps fresh entries and applies their new values', () => {
    useTrafficStore.getState().bulkUpdateSegments([state('a', 5_000)]);
    useTrafficStore
      .getState()
      .bulkUpdateSegments([state('a', 1_000, { avgSpeedMph: 12, congestionLevel: 'congested' })]);

    const entry = useTrafficStore.getState().segmentTraffic.a;
    expect(entry.avgSpeedMph).toBe(12);
    expect(entry.congestionLevel).toBe('congested');
  });

  it('treats an identical broadcast as a no-op', () => {
    const incoming = [state('a', 2_000), state('b', 1_000)];
    useTrafficStore.getState().bulkUpdateSegments(incoming);
    const before = useTrafficStore.getState().segmentTraffic;

    const listener = jest.fn();
    const unsubscribe = useTrafficStore.subscribe(listener);
    useTrafficStore.getState().bulkUpdateSegments([state('a', 2_000), state('b', 1_000)]);
    unsubscribe();

    // Same map reference => zustand short-circuits and notifies nobody.
    expect(useTrafficStore.getState().segmentTraffic).toBe(before);
    expect(listener).not.toHaveBeenCalled();
  });

  it('still updates when a same-size set carries a different timestamp', () => {
    useTrafficStore.getState().bulkUpdateSegments([state('a', 60_000)]);
    const before = useTrafficStore.getState().segmentTraffic;

    useTrafficStore.getState().bulkUpdateSegments([state('a', 1_000)]);

    expect(useTrafficStore.getState().segmentTraffic).not.toBe(before);
    expect(useTrafficStore.getState().segmentTraffic.a.lastUpdated).toBeGreaterThan(
      before.a.lastUpdated,
    );
  });

  it('handles millisecond timestamps as well as epoch seconds', () => {
    useTrafficStore
      .getState()
      .bulkUpdateSegments([{ ...state('ms', 0), lastUpdated: Date.now() - 1_000 }]);
    useTrafficStore
      .getState()
      .bulkUpdateSegments([
        { ...state('sec', 0), lastUpdated: Math.floor((Date.now() - 1_000) / 1000) },
      ]);

    expect(Object.keys(useTrafficStore.getState().segmentTraffic).sort()).toEqual(['ms', 'sec']);
  });

  it('empties the map when every entry has aged out', () => {
    useTrafficStore
      .getState()
      .bulkUpdateSegments([
        state('a', SEGMENT_RETENTION_MS + 1),
        state('b', SEGMENT_RETENTION_MS + 1),
      ]);

    useTrafficStore.getState().bulkUpdateSegments([]);

    expect(useTrafficStore.getState().segmentTraffic).toEqual({});
  });
});
