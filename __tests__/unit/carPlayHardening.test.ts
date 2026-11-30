// Native modules are mocked exactly like carPlayManager.test.ts — the manager
// is only meaningful against the mocked CarPlay bridge.
let mockAppState = 'active';
jest.mock('react-native', () => {
  const addListener = jest.fn().mockReturnValue({ remove: jest.fn() });
  return {
    Platform: { OS: 'ios' },
    AppState: {
      get currentState() {
        return mockAppState;
      },
    },
    Appearance: {
      getColorScheme: jest.fn(() => 'light'),
      addChangeListener: jest.fn(() => ({ remove: jest.fn() })),
    },
    NativeModules: {
      PolarisCarPlay: {
        updateNavigation: jest.fn(),
        startNavigation: jest.fn(),
        endNavigation: jest.fn(),
        showTripPreview: jest.fn(),
        hideTripPreview: jest.fn(),
        showArrival: jest.fn(),
        showIncidentAlert: jest.fn(),
        updateIncidents: jest.fn(),
        updateRouteTraffic: jest.fn(),
        showReroutingAlert: jest.fn(),
        hideNavigationAlert: jest.fn(),
        pushSearchResults: jest.fn(),
        updateHomeSuggestions: jest.fn(),
        updateSearchShortcuts: jest.fn(),
        updateDashboardShortcuts: jest.fn(),
        updateMapCenter: jest.fn(),
        updateMapStyle: jest.fn(),
        isConnected: jest.fn().mockResolvedValue(false),
        addListener: jest.fn(),
        removeListeners: jest.fn(),
      },
    },
    NativeEventEmitter: jest.fn().mockImplementation(() => ({
      addListener,
      removeAllListeners: jest.fn(),
    })),
  };
});
jest.mock('expo-sqlite', () => ({}));
jest.mock('expo-location', () => ({
  Accuracy: { Balanced: 3 },
  getForegroundPermissionsAsync: jest.fn().mockResolvedValue({ status: 'granted' }),
  getLastKnownPositionAsync: jest.fn().mockResolvedValue(null),
  getCurrentPositionAsync: jest.fn().mockResolvedValue({
    coords: { latitude: 40.7128, longitude: -74.006 },
  }),
  watchPositionAsync: jest.fn().mockResolvedValue({ remove: jest.fn() }),
}));
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
  deleteItemAsync: jest.fn(),
}));
jest.mock('expo-crypto', () => ({
  randomUUID: jest.fn(() => '1234567890abcdef1234567890abcdef'),
}));
jest.mock('react-native-mmkv', () => ({
  MMKV: jest.fn().mockImplementation(() => ({
    getString: jest.fn(),
    set: jest.fn(),
    delete: jest.fn(),
  })),
}));
jest.mock('../../src/services/database/init', () => ({ getDatabase: jest.fn() }));
jest.mock('../../src/services/gun/init', () => ({ getGun: jest.fn() }));
jest.mock('../../src/services/identity/signing', () => ({
  sign: jest.fn(),
  createSigningPayload: jest.fn(),
}));
jest.mock('../../src/services/identity/keypair', () => ({ getOrCreateKeypair: jest.fn() }));
jest.mock('../../src/native/valhalla', () => ({
  computeRoute: jest.fn(),
  reroute: jest.fn(),
  initialize: jest.fn(),
  hasCoverage: jest.fn(),
  getLoadedRegions: jest.fn(),
  updateTrafficSpeeds: jest.fn(),
  dispose: jest.fn(),
}));
jest.mock('../../src/services/regions/connectivityService', () => ({
  isOnline: jest.fn().mockReturnValue(true),
}));
jest.mock('../../src/services/search/unifiedSearch', () => ({ unifiedSearch: jest.fn() }));
jest.mock('../../src/services/routing/routingService', () => ({ computeRoute: jest.fn() }));
jest.mock('../../src/services/routing/offlineRouting', () => ({
  ensureOfflineRoutingForPoints: jest.fn().mockResolvedValue(false),
}));
jest.mock('../../src/services/favorites/favoritesService', () => ({
  getFavorites: jest.fn(() => []),
  subscribeFavorites: jest.fn(() => jest.fn()),
}));
jest.mock('../../src/services/search/searchHistoryService', () => ({
  getSearchHistory: jest.fn(() => []),
}));
jest.mock('../../src/services/traffic/incidentAhead', () => ({
  findIncidentsAhead: jest.fn(() => []),
}));
jest.mock('../../src/services/traffic/incidentExchangeService', () => ({
  reportIncident: jest.fn(),
}));

import { NativeModules } from 'react-native';
import {
  initCarPlay,
  teardownCarPlay,
  selectCarPlayEtaColor,
} from '../../src/services/carplay/carPlayManager';
import * as CarPlay from '../../src/native/carplay';
import { useNavigationStore } from '../../src/stores/navigationStore';
import { useNavigationTrackingStore } from '../../src/stores/navigationTrackingStore';
import { useTrafficStore } from '../../src/stores/trafficStore';
import { useSettingsStore } from '../../src/stores/settingsStore';
import { useMapStore } from '../../src/stores/mapStore';
import { encodePolyline } from '../../src/utils/polyline';
import { _getCarPlayDiagSnapshot, _resetCarPlayDiag } from '../../src/services/carplay/carPlayDiag';
import type { NormalizedTrafficSegment, TrafficIncident } from '../../src/models/traffic';
import type { ValhallaRoute } from '../../src/models/route';

const carPlayEmitter = CarPlay.emitter!;
let eventListeners: Record<string, (...args: unknown[]) => void> = {};

const geometry = encodePolyline([
  [-73.98, 40.75],
  [-73.975, 40.755],
  [-73.97, 40.76],
]);

function makeRoute(overrides: Partial<ValhallaRoute> = {}): ValhallaRoute {
  return {
    summary: { distanceMeters: 5000, durationSeconds: 600, hasToll: false, hasFerry: false },
    legs: [
      {
        distanceMeters: 5000,
        durationSeconds: 600,
        maneuvers: [
          {
            type: 'start',
            instruction: 'Head north on Main St',
            distanceMeters: 200,
            durationSeconds: 30,
            beginShapeIndex: 0,
            endShapeIndex: 2,
            streetNames: ['Main St'],
            verbalPreTransition: 'Head north on Main Street',
          },
          {
            type: 'destination',
            instruction: 'Arrive at destination',
            distanceMeters: 0,
            durationSeconds: 0,
            beginShapeIndex: 2,
            endShapeIndex: 2,
            verbalPreTransition: 'You have arrived',
          },
        ],
      },
    ],
    geometry,
    boundingBox: [-73.99, 40.74, -73.97, 40.76],
    ...overrides,
  };
}

function segment(ratio: number): NormalizedTrafficSegment {
  return {
    id: `seg-${ratio}`,
    coordinates: [
      [-73.98, 40.75],
      [-73.97, 40.76],
    ],
    currentSpeedMph: 30 * ratio,
    freeFlowSpeedMph: 30,
    congestionRatio: ratio,
    confidence: 0.9,
    source: 'tomtom',
    timestamp: Date.now(),
  };
}

function fireEvent(eventName: string, data?: Record<string, unknown>) {
  const listener = eventListeners[eventName];
  if (!listener) throw new Error(`No listener for event: ${eventName}`);
  listener(data ?? {});
}

/** Connects the mocked head unit and starts a trip on the mocked route. */
function connectAndStart(route: ValhallaRoute = makeRoute()) {
  initCarPlay();
  fireEvent('carPlayConnected');
  useNavigationStore
    .getState()
    .startNavigation(route, [], { lat: 40.76, lng: -73.97, name: 'Home' }, 'auto');
  return route;
}

const carPlay = () => NativeModules.PolarisCarPlay;

describe('CarPlay crash hardening', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    teardownCarPlay();
    useNavigationStore.getState().stopNavigation();
    useNavigationStore.getState().clearRoutePreview();
    useNavigationTrackingStore.getState().setDistanceToTurn(null);
    useNavigationTrackingStore.getState().setNavPosition(null);
    useTrafficStore.getState().setNormalizedSegments([]);
    useTrafficStore.getState().setIncidents([]);
    useSettingsStore.getState().setUseMetric(false);
    useMapStore.getState().setViewport({ lat: 0, lng: 0, zoom: 2 });
    mockAppState = 'active';
    _resetCarPlayDiag();
    eventListeners = {};
    carPlay().updateNavigation.mockImplementation(() => undefined);
    carPlay().isConnected.mockResolvedValue(false);
    jest.spyOn(carPlayEmitter, 'addListener').mockImplementation((event: string, handler: any) => {
      eventListeners[event] = handler;
      return { remove: jest.fn() } as any;
    });
  });

  describe('per-set rescan (watchdog 0x8badf00d)', () => {
    it('skips the sync when a store set changes nothing CarPlay renders', () => {
      connectAndStart();
      const syncsAfterStart = _getCarPlayDiagSnapshot().syncInvocations;
      expect(syncsAfterStart).toBeGreaterThan(0);

      // The per-GPS-fix `updateEta` writes eta/remaining: the first one is a
      // real change, an identical repeat (same fix re-published) is not.
      useNavigationStore.getState().updateEta(600, 4200);
      const afterFirst = _getCarPlayDiagSnapshot().syncInvocations;
      useNavigationStore.getState().updateEta(600, 4200);
      useNavigationStore.getState().updateEta(600, 4200);

      expect(_getCarPlayDiagSnapshot().syncInvocations).toBe(afterFirst);
      expect(afterFirst).toBe(syncsAfterStart + 1);
    });

    it('never rebuilds route traffic for unchanged inputs', () => {
      connectAndStart();
      const segments = [segment(0.1)];
      useTrafficStore.getState().setNormalizedSegments(segments);
      const rebuilds = _getCarPlayDiagSnapshot().trafficRebuilds;
      expect(rebuilds).toBeGreaterThan(0);

      // The traffic refresh issues three store writes per pass; only the first
      // carries a new segments array.
      useTrafficStore.setState({ lastResolveSource: 'a' });
      useTrafficStore.setState({ lastResolveSource: 'b' });
      useTrafficStore.setState({ lastResolveSource: 'c' });

      expect(_getCarPlayDiagSnapshot().trafficRebuilds).toBe(rebuilds);
      expect(_getCarPlayDiagSnapshot().trafficSkips).toBeGreaterThan(0);
    });

    it('serves repeated ETA-color calls from the identity memo', () => {
      const route = connectAndStart();
      useTrafficStore.getState().setNormalizedSegments([segment(0.1)]);
      const nav = useNavigationStore.getState();
      useNavigationStore.setState({ activeRoute: route });

      const first = selectCarPlayEtaColor({ activeRoute: route });
      const callsAfterFirst = _getCarPlayDiagSnapshot().etaColorRescans;
      const hitsBefore = _getCarPlayDiagSnapshot().etaColorMemoHits;
      const second = selectCarPlayEtaColor({ activeRoute: nav.activeRoute });
      const third = selectCarPlayEtaColor({ activeRoute: nav.activeRoute });

      // Behavior preserved: congested segments still map to red.
      expect(first).toBe('red');
      expect(second).toBe(first);
      expect(third).toBe(first);
      // Only the first call decoded + rescanned; the rest hit the memo.
      expect(callsAfterFirst).toBe(1);
      expect(_getCarPlayDiagSnapshot().etaColorRescans).toBe(1);
      expect(_getCarPlayDiagSnapshot().etaColorMemoHits - hitsBefore).toBe(2);
    });
  });

  describe('guarded native payloads', () => {
    it('swallows a throwing native call instead of crashing the app', () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      connectAndStart();
      carPlay().updateNavigation.mockImplementation(() => {
        throw new Error('native blew up');
      });

      expect(() => useNavigationStore.getState().setMuted(true)).not.toThrow();

      const diag = _getCarPlayDiagSnapshot();
      expect(diag.exceptions).toBeGreaterThan(0);
      expect(diag.lastExceptionLabel).toBe('syncNavigationState');
      expect(diag.lastExceptionMessage).toBe('native blew up');
      // The first exception flushes the diagnostic line immediately.
      expect(warn.mock.calls.some((call) => String(call[0]).startsWith('[CarPlayDiag]'))).toBe(
        true,
      );
      warn.mockRestore();
    });

    it('treats a route with no geometry as "no route" instead of throwing', () => {
      initCarPlay();
      fireEvent('carPlayConnected');
      const broken = makeRoute({ geometry: '' });

      expect(() =>
        useNavigationStore
          .getState()
          .startNavigation(broken, [], { lat: 40.76, lng: -73.97, name: 'Broken' }, 'auto'),
      ).not.toThrow();

      expect(carPlay().startNavigation).not.toHaveBeenCalled();
      expect(_getCarPlayDiagSnapshot().exceptions).toBe(0);
    });

    it('drops incidents with a non-finite position before the native formatter', () => {
      connectAndStart();
      const incidents = [
        {
          id: 'bad',
          type: 'congestion',
          lat: Number.NaN,
          lng: -73.9,
          expiresAt: Date.now() + 60_000,
        },
        { id: 'far', type: 'congestion', lat: 41.5, lng: -72.5, expiresAt: Date.now() + 60_000 },
      ] as unknown as TrafficIncident[];

      expect(() => useTrafficStore.getState().setIncidents(incidents)).not.toThrow();

      for (const call of carPlay().updateIncidents.mock.calls) {
        for (const marker of call[0] as { lat: number; lng: number }[]) {
          expect(Number.isFinite(marker.lat)).toBe(true);
          expect(Number.isFinite(marker.lng)).toBe(true);
        }
      }
      expect(_getCarPlayDiagSnapshot().exceptions).toBe(0);
    });

    it('never forwards a NaN map centre for the idle map', () => {
      initCarPlay();
      fireEvent('carPlayConnected');
      useMapStore.getState().setViewport({ lat: Number.NaN, lng: Number.NaN, zoom: 12 });
      fireEvent('carPlayLocateRequest');

      for (const call of carPlay().updateMapCenter.mock.calls) {
        expect(Number.isFinite(call[0])).toBe(true);
        expect(Number.isFinite(call[1])).toBe(true);
      }
    });
  });

  describe('diag snapshot', () => {
    it('counts syncs, time, and traffic work', () => {
      connectAndStart();
      useTrafficStore.getState().setNormalizedSegments([segment(0.1)]);
      const diag = _getCarPlayDiagSnapshot();

      expect(diag.syncInvocations).toBeGreaterThan(0);
      expect(diag.syncTotalMs).toBeGreaterThanOrEqual(0);
      expect(diag.syncMaxMs).toBeLessThanOrEqual(diag.syncTotalMs + 0.0001);
      expect(diag.trafficRebuilds).toBeGreaterThan(0);
      expect(diag.exceptions).toBe(0);
    });
  });
});
