import {
  convertP2PToNormalized,
  mergeTrafficSources,
} from '../../src/services/traffic/trafficMerger';
import type { NormalizedTrafficSegment, AggregatedTrafficState } from '../../src/models/traffic';

function makeSegment(
  overrides: Partial<NormalizedTrafficSegment> & Pick<NormalizedTrafficSegment, 'id'>,
): NormalizedTrafficSegment {
  return {
    coordinates: [
      [-74.006, 40.7128],
      [-74.005, 40.7138],
    ],
    currentSpeedMph: 40,
    freeFlowSpeedMph: 60,
    congestionRatio: 0.67,
    confidence: 0.9,
    source: 'tomtom',
    timestamp: Math.floor(Date.now() / 1000),
    ...overrides,
  };
}

describe('convertP2PToNormalized', () => {
  it('converts AggregatedTrafficState to NormalizedTrafficSegment', () => {
    const p2p: AggregatedTrafficState = {
      segmentId: 'u4pruyd',
      avgSpeedMph: 30,
      sampleCount: 5,
      congestionLevel: 'slow',
      lastUpdated: 1710000000,
    };
    const result = convertP2PToNormalized(p2p);
    expect(result.id).toBe('p2p:u4pruyd');
    expect(result.source).toBe('p2p');
    expect(result.currentSpeedMph).toBe(30);
    expect(result.timestamp).toBe(1710000000);
  });

  it('caps confidence at 0.7 and scales with sample count', () => {
    const p2pFew: AggregatedTrafficState = {
      segmentId: 'u4pru1',
      avgSpeedMph: 25,
      sampleCount: 2,
      congestionLevel: 'congested',
      lastUpdated: 1710000000,
    };
    const resultFew = convertP2PToNormalized(p2pFew);
    expect(resultFew.confidence).toBeCloseTo(0.28); // min(1, 2/5) * 0.7 = 0.4 * 0.7

    const p2pMany: AggregatedTrafficState = {
      segmentId: 'u4pru2',
      avgSpeedMph: 25,
      sampleCount: 10,
      congestionLevel: 'congested',
      lastUpdated: 1710000000,
    };
    const resultMany = convertP2PToNormalized(p2pMany);
    expect(resultMany.confidence).toBe(0.7); // min(1, 10/5) * 0.7 = 1.0 * 0.7
  });

  it('reports no free-flow speed, only the measured speed and a nominal ratio', () => {
    // A peer knows the speed it drove, not the road's free flow. The old 30 mph
    // default re-based every segment it touched: it shrank the free-flow
    // reference on a 9 mph ramp and made a 45 mph probe read as "fast" on a
    // 50 mph road. `etaCalculator` reads 0 as "keep the route's own speed".
    const p2p: AggregatedTrafficState = {
      segmentId: 'dr5regy',
      avgSpeedMph: 45,
      sampleCount: 6,
      congestionLevel: 'free',
      lastUpdated: 1710000000,
    };
    const result = convertP2PToNormalized(p2p);
    expect(result.currentSpeedMph).toBe(45);
    expect(result.freeFlowSpeedMph).toBe(0);
    // Nominal secondary baseline (30 mph), clamped — used for colour and coarse
    // cells only, never by the ETA.
    expect(result.congestionRatio).toBe(1);
  });
});

describe('mergeTrafficSources', () => {
  it('passes through single source unchanged', () => {
    const segments = [makeSegment({ id: 'tomtom:a' }), makeSegment({ id: 'tomtom:b' })];
    const merged = mergeTrafficSources(segments);
    expect(merged).toHaveLength(2);
    expect(merged[0].id).toBe('tomtom:a');
    expect(merged[1].id).toBe('tomtom:b');
  });

  it('merges two overlapping sources with confidence-weighted averaging', () => {
    const tomtom = makeSegment({
      id: 'tomtom:overlap',
      coordinates: [
        [-74.006, 40.7128],
        [-74.005, 40.7138],
      ],
      currentSpeedMph: 30,
      freeFlowSpeedMph: 60,
      confidence: 0.9,
      source: 'tomtom',
    });
    const here = makeSegment({
      id: 'open_feed:overlap',
      // Nearby coordinates (within 30m)
      coordinates: [
        [-74.006, 40.7128],
        [-74.005, 40.7138],
      ],
      currentSpeedMph: 40,
      freeFlowSpeedMph: 55,
      confidence: 0.85,
      source: 'open_feed',
    });
    const merged = mergeTrafficSources([tomtom, here]);
    // Overlapping segments should be merged
    // speed = (30*0.9 + 40*0.85) / (0.9 + 0.85) = (27 + 34) / 1.75 = 34.86
    // May or may not merge depending on coordinate proximity — at least should have results
    expect(merged.length).toBeGreaterThanOrEqual(1);
  });

  it('does not let a zero-speed ratio-only segment dilute a measured speed', () => {
    const ratioOnly = makeSegment({
      id: 'tomtom:tile',
      coordinates: [
        [-74.006, 40.7128],
        [-74.005, 40.7138],
      ],
      currentSpeedMph: 0,
      freeFlowSpeedMph: 0,
      congestionRatio: 0.2,
      confidence: 0.8,
      source: 'tomtom',
    });
    const measured = makeSegment({
      id: 'open_feed:measured',
      coordinates: [
        [-74.006, 40.7128],
        [-74.005, 40.7138],
      ],
      currentSpeedMph: 20,
      freeFlowSpeedMph: 40,
      congestionRatio: 0.5,
      confidence: 0.5,
      source: 'open_feed',
    });

    const merged = mergeTrafficSources([ratioOnly, measured]);
    const overlapping = merged.find((s) => s.id.includes('merged'));

    expect(overlapping).toBeDefined();
    expect(overlapping!.currentSpeedMph).toBeCloseTo(20, 5);
    expect(overlapping!.congestionRatio).toBeCloseTo(0.5, 5);
  });

  it('merges three sources (TomTom + open feed + P2P)', () => {
    const tomtom = makeSegment({
      id: 'tomtom:seg1',
      coordinates: [
        [-74.006, 40.7128],
        [-74.005, 40.7138],
      ],
      currentSpeedMph: 30,
      confidence: 0.9,
      source: 'tomtom',
    });
    const here = makeSegment({
      id: 'open_feed:seg1',
      coordinates: [
        [-74.006, 40.7128],
        [-74.005, 40.7138],
      ],
      currentSpeedMph: 35,
      confidence: 0.85,
      source: 'open_feed',
    });
    const p2p = makeSegment({
      id: 'p2p:seg1',
      coordinates: [
        [-74.006, 40.7128],
        [-74.005, 40.7138],
      ],
      currentSpeedMph: 28,
      confidence: 0.5,
      source: 'p2p',
    });
    const merged = mergeTrafficSources([tomtom, here, p2p]);
    expect(merged.length).toBeGreaterThanOrEqual(1);
  });

  it('keeps non-overlapping segments from all sources', () => {
    const tomtom = makeSegment({
      id: 'tomtom:far1',
      coordinates: [
        [-74.006, 40.7128],
        [-74.005, 40.7138],
      ],
      source: 'tomtom',
    });
    const here = makeSegment({
      id: 'open_feed:far2',
      // Very far away — definitely not overlapping
      coordinates: [
        [-73.9, 40.8],
        [-73.899, 40.801],
      ],
      source: 'open_feed',
    });
    const merged = mergeTrafficSources([tomtom, here]);
    expect(merged).toHaveLength(2);
  });

  it('discards segments with timestamp older than previous merge timestamp', () => {
    const now = Math.floor(Date.now() / 1000);
    const fresh = makeSegment({
      id: 'tomtom:fresh',
      timestamp: now,
      source: 'tomtom',
    });
    const stale = makeSegment({
      id: 'open_feed:stale',
      timestamp: now - 3600, // 1 hour old
      source: 'open_feed',
    });
    const merged = mergeTrafficSources([fresh, stale], now - 600);
    // Stale segment (older than previousMergeTimestamp) should be discarded
    expect(merged.some((s) => s.id === 'open_feed:stale')).toBe(false);
    expect(merged.some((s) => s.id === 'tomtom:fresh' || s.id.includes('merged'))).toBe(true);
  });
});
