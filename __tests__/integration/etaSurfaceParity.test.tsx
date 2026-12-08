/**
 * Every surface that shows "time left" during navigation must quote the same
 * number, from the same readings.
 *
 * Regression guard for a real bug: CarPlay showed the traffic-priced remainder
 * while the phone's directions header still showed `progress × free-flow
 * duration`, so the car said 13 min and the phone said 6 min for the same
 * drive. Each surface computing its own figure is how they drifted apart, so
 * this test renders all of them against one store state and compares.
 */
import React from 'react';
import { render } from '@testing-library/react-native';
import routeJson from '../fixtures/valhallaLongIslandParkwayRoute.json';
import type { ValhallaRoute } from '../../src/models/route';
import type { NormalizedTrafficSegment } from '../../src/types/traffic';
import { decodePolyline } from '../../src/utils/polyline';
import { computeRemainingTrafficEta } from '../../src/utils/etaCalculator';
import { formatDuration } from '../../src/utils/units';
import { useNavigationStore } from '../../src/stores/navigationStore';
import { useTrafficStore } from '../../src/stores/trafficStore';
import { EtaDisplay } from '../../src/components/navigation/EtaDisplay';
import { NavigationDirectionsFeed } from '../../src/components/navigation/NavigationDirectionsFeed';
import { selectCarPlayEtaSeconds } from '../../src/services/carplay/carPlayManager';
import { buildNextStop } from '../../src/utils/navigationStops';

jest.mock('react-native-reanimated', () => {
  const { View, Text, ScrollView, Image } = jest.requireActual('react-native');
  const AnimatedMock = { View, Text, ScrollView, Image };
  return {
    __esModule: true,
    default: AnimatedMock,
    useSharedValue: (initial: unknown) => ({ value: initial }),
    useAnimatedStyle: (factory: () => object) => factory(),
    withSpring: (value: unknown) => value,
    withTiming: (value: unknown) => value,
    runOnJS: (fn: unknown) => fn,
    interpolate: (value: unknown) => value,
    Extrapolation: { CLAMP: 'clamp' },
  };
});
jest.mock('react-native-gesture-handler', () => ({
  GestureDetector: ({ children }: { children: React.ReactNode }) => children,
  Gesture: { Pan: () => ({ onEnd: () => ({}) }) },
}));
jest.mock('../../src/components/common/GlassView', () => ({
  GlassView: ({ children }: { children: React.ReactNode }) => children,
}));

// carPlayManager → unifiedSearch → overtureFetcher pulls ESM Jest cannot parse.
jest.mock('@mapbox/vector-tile', () => ({ VectorTile: class {} }));
jest.mock('pmtiles', () => ({ PMTiles: class {} }));
jest.mock('pbf', () => class {});

const route = routeJson as unknown as ValhallaRoute;

function metersBetween(a: [number, number], b: [number, number]): number {
  const R = 6371000;
  const dLat = ((b[1] - a[1]) * Math.PI) / 180;
  const dLng = ((b[0] - a[0]) * Math.PI) / 180;
  const lat = ((a[1] + b[1]) / 2) * (Math.PI / 180);
  return Math.hypot(dLat * R, dLng * R * Math.cos(lat));
}

/** Single-point readings every ~500 m with a jam between two route fractions. */
function tileStyleSegments(fromPct: number, toPct: number): NormalizedTrafficSegment[] {
  const coords = decodePolyline(route.geometry) as [number, number][];
  const cumulative: number[] = [0];
  let total = 0;
  for (let i = 1; i < coords.length; i++) {
    total += metersBetween(coords[i - 1], coords[i]);
    cumulative.push(total);
  }
  const freeFlowMps = route.summary.distanceMeters / route.summary.durationSeconds;
  const out: NormalizedTrafficSegment[] = [];
  for (let d = 0; d <= total; d += 500) {
    let idx = 1;
    while (idx < cumulative.length && cumulative[idx] < d) idx++;
    const pct = d / total;
    out.push({
      coordinates: [coords[Math.min(idx, coords.length - 1)]],
      currentSpeedMph: 0,
      freeFlowSpeedMph: freeFlowMps * 2.23694,
      congestionRatio: pct >= fromPct && pct <= toPct ? 0.15 : 1,
      confidence: 0.9,
      source: 'openFeed',
      timestamp: Date.now(),
    } as NormalizedTrafficSegment);
  }
  return out;
}

/**
 * Every "12 min"-shaped fragment a rendered tree produced. Composite lines such
 * as `13 min · 3.5 mi · arrive 4:18 PM` are split so a test can look for the
 * duration on its own.
 */
function durationTexts(tree: ReturnType<typeof render>): string[] {
  return JSON.stringify(tree.toJSON())
    .split('"')
    .flatMap((part) => part.split(' · '))
    .filter((part) => /\d+\s*(min|hr)\b|arrive/.test(part));
}

describe('navigation ETA surfaces agree', () => {
  const segments = tileStyleSegments(0.62, 0.78);
  const remainingMeters = route.summary.distanceMeters * 0.3;
  const completedMeters = route.summary.distanceMeters - remainingMeters;
  // What the phone used to show: proportional free-flow, no traffic at all.
  const freeFlowOnly = Math.round(
    (remainingMeters / route.summary.distanceMeters) * route.summary.durationSeconds,
  );

  beforeAll(() => {
    const priced = computeRemainingTrafficEta(route, segments, completedMeters);
    useTrafficStore.setState({ normalizedSegments: segments } as never);
    useNavigationStore.setState({
      activeRoute: route,
      isNavigating: true,
      remainingDistanceMeters: remainingMeters,
      // Deliberately stale/free-flow: every surface must prefer live readings.
      etaSeconds: freeFlowOnly,
      trafficEtaSeconds: priced.totalSeconds,
      freeFlowEtaSeconds: priced.freeFlowTotalSeconds,
      trafficMatchRatio: 0,
      currentLegIndex: 0,
      currentStepIndex: 0,
    } as never);
  });

  it('prices the remainder well above the free-flow figure', () => {
    expect(selectCarPlayEtaSeconds(useNavigationStore.getState())).toBeGreaterThan(
      freeFlowOnly * 1.3,
    );
  });

  it('shows the same time on the ETA card and in the directions header', () => {
    const priced = computeRemainingTrafficEta(route, segments, completedMeters);
    const expected = formatDuration(Math.round(priced.totalSeconds));

    const card = render(
      <EtaDisplay etaSeconds={freeFlowOnly} remainingDistanceMeters={remainingMeters} />,
    );
    const feed = render(
      <NavigationDirectionsFeed
        route={route}
        currentStepIndex={0}
        etaSeconds={freeFlowOnly}
        remainingDistanceMeters={remainingMeters}
        destinationName="Destination"
      />,
    );

    expect(durationTexts(card)).toContain(expected);
    expect(durationTexts(feed)).toContain(expected);
    // And neither may fall back to the free-flow prop it was handed.
    expect(durationTexts(feed)).not.toContain(formatDuration(freeFlowOnly));
  });

  it('quotes the CarPlay selector the same rounded number as the card', () => {
    const carplay = selectCarPlayEtaSeconds(useNavigationStore.getState());
    const card = render(
      <EtaDisplay etaSeconds={freeFlowOnly} remainingDistanceMeters={remainingMeters} />,
    );
    expect(durationTexts(card)).toContain(formatDuration(Math.round(carplay)));
  });

  it('prices a next stop from the road left, not the free-flow leg duration', () => {
    const waypoints = [{ lat: 0, lng: 0, name: 'Stop A' }];
    const nextStop = buildNextStop(route, waypoints, 0, remainingMeters);
    const feed = render(
      <NavigationDirectionsFeed
        route={route}
        currentStepIndex={0}
        etaSeconds={freeFlowOnly}
        remainingDistanceMeters={remainingMeters}
        destinationName="Destination"
        nextStop={nextStop}
      />,
    );

    // The leg-level estimate is free-flow; the header must ignore it in favour
    // of the priced remainder, which for a stop at the route end is the trip.
    const priced = computeRemainingTrafficEta(route, segments, completedMeters);
    const texts = durationTexts(feed);
    expect(texts).toContain(formatDuration(Math.round(priced.totalSeconds)));
    expect(texts).not.toContain(formatDuration(nextStop?.etaSeconds ?? 0));
  });

  it('rescales every surface by the reference provider, keeping them in step', () => {
    // Google's traffic model prices this trip higher than the local readings do.
    // The readings supply the shape, the reference supplies the magnitude, and
    // every surface must apply the same factor.
    useNavigationStore.setState({ trafficReferenceScale: 1.5 } as never);
    try {
      const priced = computeRemainingTrafficEta(route, segments, completedMeters);
      const expected = formatDuration(Math.round(priced.totalSeconds * 1.5));

      const card = render(
        <EtaDisplay etaSeconds={freeFlowOnly} remainingDistanceMeters={remainingMeters} />,
      );
      const feed = render(
        <NavigationDirectionsFeed
          route={route}
          currentStepIndex={0}
          etaSeconds={freeFlowOnly}
          remainingDistanceMeters={remainingMeters}
          destinationName="Destination"
        />,
      );
      const carplay = selectCarPlayEtaSeconds(useNavigationStore.getState());

      expect(durationTexts(card)).toContain(expected);
      expect(durationTexts(feed)).toContain(expected);
      expect(Math.round(carplay)).toBe(Math.round(priced.totalSeconds * 1.5));
    } finally {
      useNavigationStore.setState({ trafficReferenceScale: null } as never);
    }
  });
});
