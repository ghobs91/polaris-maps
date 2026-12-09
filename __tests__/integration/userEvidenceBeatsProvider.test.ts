import { resolveTrafficConditions } from '../../src/services/traffic/trafficCascade';
import { TrafficHistoryService } from '../../src/services/traffic/trafficHistoryService';
import { InMemoryTrafficHistoryBackend } from '../../src/services/traffic/trafficHistoryInMemory';
import { encode as geohashEncode } from '../../src/utils/geohash';
import type { TimeBucket } from '../../src/models/trafficHistory';
import type { NormalizedTrafficSegment } from '../../src/models/traffic';

/**
 * "My own movement is more real than the provider's mediocre data."
 *
 * These drive the shipping cascade against the shipping history service (only
 * the storage backend and the clock are injected) to prove the ranking holds:
 * an observation this device made while driving a cell at a given weekday +
 * hour answers that bucket, and the provider — both saved flow and the paid
 * bridge — is never consulted for it.
 */

const LAT = 40.7432;
const LNG = -73.5875;
const CELL = geohashEncode(LAT, LNG, 5);
const POINTS = [{ lat: LAT, lng: LNG, cell: CELL }];
// Tuesday 18:00 — an evening rush bucket.
const BUCKET: TimeBucket = { dayOfWeek: 2, halfHour: 36 };

function providerSegment(ratio: number): NormalizedTrafficSegment {
  return {
    id: 'tomtom:provider',
    coordinates: [[LNG, LAT]],
    currentSpeedMph: 45 * ratio,
    freeFlowSpeedMph: 45,
    congestionRatio: ratio,
    confidence: 0.9,
    source: 'tomtom',
    timestamp: 1_800_000_000,
  };
}

function makeHarness(startSeconds = 1_800_000_000) {
  const clock = { value: startSeconds };
  const history = new TrafficHistoryService({
    backend: new InMemoryTrafficHistoryBackend(),
    now: () => clock.value,
  });
  const calls = { savedFlow: 0, provider: 0 };
  return {
    clock,
    history,
    calls,
    /** Resolve the cell exactly the way `trafficFlowService` does. */
    resolve: () =>
      resolveTrafficConditions({
        cells: [CELL],
        bucket: BUCKET,
        points: POINTS,
        history,
        p2pQuery: async () => [],
        savedFlow: async () => {
          calls.savedFlow += 1;
          return [providerSegment(0.85)];
        },
        seedFromTomTom: async () => {
          calls.provider += 1;
          return [providerSegment(0.85)];
        },
      }),
  };
}

describe('own movement outranks the provider for the same weekday + hour', () => {
  it('serves the cell from ONE slow drive and never asks the provider', async () => {
    const { history, calls, resolve, clock } = makeHarness();
    // One drive through the cell, 8 mph against a 45 mph free flow.
    await history.recordObservation(BUCKET, {
      geohash5: CELL,
      avgSpeedMph: 8,
      avgCongestionRatio: 0.2,
      freeFlowSpeedMph: 45,
      source: 'probe',
    });
    // Plenty of time later: the drive is history, not "current conditions".
    clock.value += 40 * 60;

    const result = await resolve();

    expect(result.source).toBe('local-history');
    expect(calls.savedFlow).toBe(0);
    expect(calls.provider).toBe(0);
    expect(result.breakdown.providerRequests).toBe(0);
    // The user's 0.2, not the provider's 0.85.
    expect(result.conditions.get(CELL)?.avgCongestionRatio).toBeCloseTo(0.2, 5);
    expect(result.segments[0].congestionRatio).toBeCloseTo(0.2, 5);
  });

  it('still asks the provider when the only local drive flowed freely', async () => {
    const { history, calls, resolve, clock } = makeHarness();
    // One unrepresentative quick drive must not erase a known jam.
    await history.recordObservation(BUCKET, {
      geohash5: CELL,
      avgSpeedMph: 44,
      avgCongestionRatio: 0.95,
      freeFlowSpeedMph: 45,
      source: 'probe',
    });
    clock.value += 40 * 60;

    const result = await resolve();

    expect(result.source).toBe('saved-flow');
    expect(calls.savedFlow).toBe(1);
    expect(result.conditions.get(CELL)?.avgCongestionRatio).toBeCloseTo(0.85, 5);
  });

  it('serves current conditions immediately, before any provider is considered', async () => {
    const { history, calls, resolve } = makeHarness();
    await history.recordObservation(BUCKET, {
      geohash5: CELL,
      avgSpeedMph: 52,
      avgCongestionRatio: 0.95,
      freeFlowSpeedMph: 55,
      source: 'probe',
    });

    const result = await resolve();

    // Inside the 15-minute fresh window the newest drive is "what the road
    // looks like right now", so it answers even though it shows free flow.
    expect(result.source).toBe('local-fresh');
    expect(calls.savedFlow).toBe(0);
    expect(calls.provider).toBe(0);
  });

  it('a thin provider-derived row does not pre-empt the provider tier', async () => {
    const { history, calls, resolve, clock } = makeHarness();
    // Ratio-only evidence read from a provider tile is not a movement
    // observation, so it keeps requiring the full sample count.
    await history.recordObservation(BUCKET, {
      geohash5: CELL,
      avgSpeedMph: 0,
      avgCongestionRatio: 0.2,
      freeFlowSpeedMph: 0,
      source: 'tomtom',
    });
    clock.value += 40 * 60;

    const result = await resolve();

    expect(result.source).toBe('saved-flow');
    expect(calls.savedFlow).toBe(1);
  });
});
