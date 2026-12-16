/**
 * CarPlay manager — orchestrates the CarPlay integration by subscribing to
 * navigation and map stores and bridging state to the native CarPlay module.
 *
 * Handles:
 * - Syncing navigation state (maneuvers, ETA, distance) to CarPlay templates
 * - Forwarding CarPlay search queries to unifiedSearch and returning results
 * - Starting/stopping navigation from CarPlay search result selections
 * - Connecting/disconnecting lifecycle
 */

import { AppState, Appearance, Platform } from 'react-native';
import * as Location from 'expo-location';
import * as CarPlay from '../../native/carplay';
import type { CarPlayStartNavigationData } from '../../native/carplay';
import { useNavigationStore } from '../../stores/navigationStore';
import { useNavigationTrackingStore } from '../../stores/navigationTrackingStore';
import { useTrafficStore } from '../../stores/trafficStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useMapStore } from '../../stores/mapStore';
import { buildCarPlayTrafficRanges, trafficRangesSignature } from './carPlayTrafficRanges';
import { createSearchSession, type SearchSession } from '../search/searchSession';
import { computeRoute } from '../routing/routingService';
import { preferTurnManagedRoute } from '../routing/hassleTurns';
import { ensureOfflineRoutingForPoints } from '../routing/offlineRouting';
import { isForegroundInterpolationActive } from '../navigation/foregroundActivity';
import { resolveSpeedLimitMph } from '../navigation/speedAlerts';
import { formatDistance } from '../../utils/units';
import { resolveMapStyle } from '../../components/map/mapStyleResolver';
import { applyNavigationFocus } from '../map/navFocusStyle';
import { getDeviceLanguage } from '../map/labelLanguage';
import { ETA_COLOR_GREEN, ETA_COLOR_ORANGE, ETA_COLOR_RED } from '../traffic/routeTrafficService';
import { clearRouteTrafficCache, getRouteTrafficColor } from '../traffic/routeTrafficCache';
import { decodePolyline } from '../../utils/polyline';
import { getFavorites, subscribeFavorites } from '../favorites/favoritesService';
import type { FavoriteKind, FavoriteLocation } from '../favorites/favoritesService';
import { getSearchHistory } from '../search/searchHistoryService';
import { ADD_STOP_SHORTCUTS } from '../../constants/searchCategories';
import { useCarPlayStore } from '../../stores/carPlayStore';
import { useOsmPoiStore } from '../../stores/osmPoiStore';
import { findIncidentsAhead } from '../traffic/incidentAhead';
import { INCIDENT_TYPE_LABELS, isIncidentType } from '../traffic/incidentWire';
import { noteFasterRouteDismissed } from '../traffic/rerouteCooldown';
import { haversineMeters } from '../../utils/routeSnap';
import { guidanceManeuverIndex } from '../../utils/navigationManeuvers';
import type {
  CarPlayDashboardShortcut,
  CarPlaySearchShortcut,
  CarPlaySearchResult,
  CarPlayIncidentMarker,
} from '../../native/carplay';
import type { UnifiedSearchResult } from '../search/unifiedSearch';
import type { EmitterSubscription } from 'react-native';
import type { NormalizedTrafficSegment } from '../../models/traffic';
import { computeRemainingTrafficEta } from '../../utils/etaCalculator';
import type { ValhallaRoute } from '../../models/route';
import {
  recordEtaColorMemoHit,
  recordEtaColorRescan,
  recordException,
  recordRejectedPayload,
  recordSync,
  recordTrafficRebuild,
  recordTrafficSkip,
} from './carPlayDiag';

let initialized = false;
let connected = false;
let subscriptions: EmitterSubscription[] = [];
let navUnsubscribe: (() => void) | null = null;
let trackingUnsubscribe: (() => void) | null = null;
let trafficUnsubscribe: (() => void) | null = null;
let settingsUnsubscribe: (() => void) | null = null;
let mapStyleUnsubscribe: (() => void) | null = null;
let favoritesUnsubscribe: (() => void) | null = null;
let appearanceSubscription: { remove: () => void } | null = null;
let lastMapStyleKey: string | null = null;
let carPlayDark: boolean | null = null;
/**
 * Route identity of the session the native side was started for, compared by
 * object reference. The previous code built a key by concatenating the whole
 * 20–100 KB encoded geometry on every store write; a reference compare is O(1)
 * and a new route object (reroute, waypoint change) still starts a new session.
 */
let carPlayRouteRef: ValhallaRoute | null = null;
/** Destination of that session (`lat:lng`), so a retarget starts a new one. */
let carPlayRouteDestKey = '';
let previewKey: string | null = null;
let rerouteAlertShown = false;
let fasterRouteAlertShown = false;
let lastDistanceBucket: number | null = null;
let lastTrafficSignature = '';
/** Inputs of the last route-traffic rebuild, compared by identity. */
let lastTrafficGeometry: string | null = null;
let lastTrafficSegments: NormalizedTrafficSegment[] | null = null;
/**
 * Cheap view key of the navigation state CarPlay actually renders. The store
 * subscription skipped the whole sync when this is unchanged, so unrelated
 * writes (and repeated ETA writes that round to the same second) are free.
 */
let lastNavViewKey = '';
let lastNavRoute: ValhallaRoute | null = null;
let lastNavPreview: ValhallaRoute | null = null;
let lastNavAlternates: ValhallaRoute[] | null = null;
/**
 * Token for CarPlay-initiated async routing. Bumped when a new request starts
 * and when the session ends, so a route that resolves late cannot restart (or
 * retarget) a trip the driver has already changed.
 */
let requestGeneration = 0;
let searchSession: SearchSession | null = null;
/** Query of the last batch pushed to CarPlay, and whether it had rows. */
let lastPushedSearchQuery = '';
let lastPushedSearchHadRows = false;
let mapCenterUpdateTimer: ReturnType<typeof setTimeout> | null = null;
let pendingMapCenter: {
  lat: number;
  lng: number;
  heading: number;
  speedMps: number;
} | null = null;
/** Fix id + position of the last pushed map center, for duplicate-fix skips. */
let lastMapCenterFixTime = -1;
// Internal never-match sentinel (NaN ≠ any fix position). It is never forwarded
// to native: every send path validates with `isValidLatLng` first.
let lastMapCenterLat = Number.NaN;
let lastMapCenterLng = Number.NaN;
let arrivalShown = false;
let lastIncidentCheckAt = 0;
let warnedIncidentIds = new Set<string>();
let lastIncidentSignature = '';
/** Last GPS fix, cached so search ranking can promote nearby places. */
let carPlayUserLocation: { lat: number; lng: number } | null = null;
/** Idle-map location watcher (follows the car like Apple/Google Maps). */
let idleLocationSubscription: Location.LocationSubscription | null = null;
let idleLocationStarting = false;

/** Throttle for the incident look-ahead, matching the phone's banner. */
const INCIDENT_CHECK_INTERVAL_MS = 10_000;

/** Monotonic-enough clock; falls back to `Date.now` where `performance` is absent. */
function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/** Valid WGS-84 coordinate (rejects NaN/Infinity and out-of-range values). */
function isValidLatLng(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180
  );
}

/** Validated coordinate pair, or null when the input cannot reach native. */
function toLatLng(lat: unknown, lng: unknown): { lat: number; lng: number } | null {
  return isValidLatLng(lat, lng) ? { lat: lat as number, lng: lng as number } : null;
}

/** Total formatter so a partial marker can never throw inside the sync. */
function coordinateText(value: number): string {
  return Number.isFinite(value) ? value.toFixed(5) : '0';
}

/** Fallback for a number the native side formats with `Int(...)`/`String(...)`. */
function finiteOr(value: number | undefined | null, fallback: number): number {
  return Number.isFinite(value) ? (value as number) : fallback;
}

/**
 * A route is usable for CarPlay only when its geometry is a non-empty encoded
 * string and its legs are an array. Providers are not runtime-validated
 * (OSRM may answer `geometry: ''`), so a malformed route must read as "no
 * route" instead of throwing in `flatMap` / the native call.
 */
function isUsableRoute(route: ValhallaRoute | null | undefined): route is ValhallaRoute {
  return (
    route != null &&
    typeof route.geometry === 'string' &&
    route.geometry.length > 0 &&
    Array.isArray(route.legs) &&
    route.summary != null &&
    Number.isFinite(route.summary.distanceMeters) &&
    Number.isFinite(route.summary.durationSeconds)
  );
}

/**
 * `averageRouteTrafficColor` decodes the route and rescans every traffic
 * segment (O(N·M·K)). Called on the per-fix sync that was 7–136 ms each. The
 * shared route-traffic cache keys on (geometry, segments array identity) — the
 * exact inputs it depends on — so repeated calls are free while the exact same
 * thresholds and output are kept. Hits/misses are still counted for the CarPlay
 * diagnostics overlay.
 */
function clearEtaColorMemo(): void {
  clearRouteTrafficCache();
}

function memoizedAverageRouteTrafficColor(
  geometry: string,
  segments: NormalizedTrafficSegment[],
): string {
  const usableGeometry = typeof geometry === 'string' ? geometry : '';
  const usableSegments = Array.isArray(segments) ? segments : [];
  if (usableGeometry.length === 0 || usableSegments.length === 0) {
    recordEtaColorMemoHit();
    return ETA_COLOR_GREEN;
  }
  const started = nowMs();
  const result = getRouteTrafficColor(usableGeometry, usableSegments);
  if (result.cached) {
    recordEtaColorMemoHit();
    return result.color;
  }
  recordEtaColorRescan(nowMs() - started);
  return result.color;
}

/**
 * Wrap a native-event handler so an exception can never escape into a native
 * callback (which terminates a release build). Sync throws and rejected
 * promises are both counted and logged; nothing is rethrown.
 */
function guardCarPlay<A extends unknown[]>(
  label: string,
  fn: (...args: A) => unknown,
): (...args: A) => void {
  return (...args: A): void => {
    try {
      const result = fn(...args) as unknown;
      if (result instanceof Promise) {
        result.catch((error: unknown) => recordException(label, error));
      }
    } catch (error) {
      recordException(label, error);
    }
  };
}

/**
 * Initialise the CarPlay manager. Safe to call multiple times — subsequent
 * calls are no-ops. Call this once at app startup.
 */
export function initCarPlay(): void {
  if (initialized || Platform.OS !== 'ios' || !CarPlay.isAvailable || !CarPlay.emitter) return;
  initialized = true;

  subscriptions = [
    CarPlay.emitter.addListener('carPlayConnected', guardCarPlay('onConnected', onConnected)),
    CarPlay.emitter.addListener(
      'carPlayDisconnected',
      guardCarPlay('onDisconnected', onDisconnected),
    ),
    CarPlay.emitter.addListener('searchQuery', guardCarPlay('onSearchQuery', onSearchQuery)),
    CarPlay.emitter.addListener(
      'searchResultSelected',
      guardCarPlay('onSearchResultSelected', onSearchResultSelected),
    ),
    CarPlay.emitter.addListener(
      'searchResultAddStop',
      guardCarPlay('onSearchResultAddStop', onSearchResultAddStop),
    ),
    CarPlay.emitter.addListener('carPlayRouteStart', guardCarPlay('onRouteStart', onRouteStart)),
    CarPlay.emitter.addListener(
      'carPlayContentStyleChanged',
      guardCarPlay('onContentStyleChanged', onContentStyleChanged),
    ),
    CarPlay.emitter.addListener('carPlayToggleMute', guardCarPlay('onToggleMute', onToggleMute)),
    CarPlay.emitter.addListener(
      'carPlayArrivalDismiss',
      guardCarPlay('onArrivalDismiss', onArrivalDismiss),
    ),
    CarPlay.emitter.addListener(
      'carPlayFasterRouteAccept',
      guardCarPlay('onFasterRouteAccept', onFasterRouteAccept),
    ),
    CarPlay.emitter.addListener(
      'carPlayFasterRouteDismiss',
      guardCarPlay('onFasterRouteDismiss', onFasterRouteDismiss),
    ),
    CarPlay.emitter.addListener(
      'carPlayDashboardFavorite',
      guardCarPlay('onDashboardFavorite', onDashboardFavorite),
    ),
    CarPlay.emitter.addListener(
      'carPlayNavigationCancelled',
      guardCarPlay('onNavigationCancelled', onNavigationCancelled),
    ),
    CarPlay.emitter.addListener(
      'carPlayLocateRequest',
      guardCarPlay('onLocateRequest', onLocateRequest),
    ),
    CarPlay.emitter.addListener(
      'carPlayReportIncident',
      guardCarPlay('onReportIncident', onReportIncident),
    ),
  ];
  appearanceSubscription?.remove();
  appearanceSubscription = Appearance.addChangeListener(guardCarPlay('syncMapStyle', syncMapStyle));

  void CarPlay.isConnected()
    .then((isConnected) => {
      if (!initialized || connected || !isConnected) return;
      onConnected();
    })
    .catch(() => {});

  // Dev-only harness. A simulator never attaches a CarPlay scene — the head
  // unit is a separate vehicle runtime — so every code path below `onConnected`
  // (navigation sync, traffic ranges, incidents, map-center pushes) is
  // otherwise unreachable off a real car. With EXPO_PUBLIC_CARPLAY_SIMULATE=1
  // the manager behaves as if a unit had connected: real store writes, real
  // polylines, real payload building, and native bridge calls that the module
  // accepts and drops because no scene is attached. This is how the hot path is
  // exercised on a simulator; it cannot run in a release build.
  if (__DEV__ && process.env.EXPO_PUBLIC_CARPLAY_SIMULATE === '1') {
    console.warn('[CarPlayDiag] EXPO_PUBLIC_CARPLAY_SIMULATE=1: simulating a head unit');
    onConnected();
    void startSimulatedDrive();
  }
}

/** Tear down all listeners. Primarily for tests. */
export function teardownCarPlay(): void {
  subscriptions.forEach((s) => s.remove());
  subscriptions = [];
  navUnsubscribe?.();
  navUnsubscribe = null;
  trackingUnsubscribe?.();
  trackingUnsubscribe = null;
  trafficUnsubscribe?.();
  trafficUnsubscribe = null;
  settingsUnsubscribe?.();
  settingsUnsubscribe = null;
  mapStyleUnsubscribe?.();
  mapStyleUnsubscribe = null;
  favoritesUnsubscribe?.();
  favoritesUnsubscribe = null;
  appearanceSubscription?.remove();
  appearanceSubscription = null;
  lastMapStyleKey = null;
  carPlayDark = null;
  clearMapCenterUpdate();
  // Drop the session itself: its generation + last query belong to the
  // connection that just ended, and a stale last query would make the next
  // session's first keystroke look like a template re-ask. `dispose()` cancels
  // any in-flight work.
  searchSession?.dispose();
  searchSession = null;
  lastPushedSearchQuery = '';
  lastPushedSearchHadRows = false;
  initialized = false;
  connected = false;
  useCarPlayStore.getState().setConnected(false);
  carPlayRouteRef = null;
  carPlayRouteDestKey = '';
  previewKey = null;
  rerouteAlertShown = false;
  arrivalShown = false;
  lastIncidentCheckAt = 0;
  warnedIncidentIds = new Set();
  lastIncidentSignature = '';
  lastDistanceBucket = null;
  lastTrafficSignature = '';
  lastTrafficGeometry = null;
  lastTrafficSegments = null;
  lastNavViewKey = '';
  lastNavRoute = null;
  lastNavPreview = null;
  lastNavAlternates = null;
  clearEtaColorMemo();
  requestGeneration += 1;
  carPlayUserLocation = null;
  stopIdleLocationUpdates();
  idleLocationStarting = false;
  fasterRouteAlertShown = false;
}

/** Whether CarPlay is currently connected. */
export function isCarPlayConnected(): boolean {
  return connected;
}

// ---------------------------------------------------------------------------
// Internal event handlers
// ---------------------------------------------------------------------------

function onConnected() {
  if (connected) return;

  connected = true;
  useCarPlayStore.getState().setConnected(true);

  // Sync navigation state when anything CarPlay renders actually changes.
  // The store fires this on every write (including the per-GPS-fix ETA
  // update); `onNavigationStoreChange` drops the no-ops with a cheap view key
  // instead of re-running the whole sync.
  navUnsubscribe?.();
  lastNavViewKey = '';
  lastNavRoute = null;
  lastNavPreview = null;
  lastNavAlternates = null;
  navUnsubscribe = useNavigationStore.subscribe(onNavigationStoreChange);
  trackingUnsubscribe?.();
  trackingUnsubscribe = useNavigationTrackingStore.subscribe(
    guardCarPlay('onTrackingUpdate', onTrackingUpdate),
  );
  trafficUnsubscribe?.();
  trafficUnsubscribe = useTrafficStore.subscribe(
    guardCarPlay('onTrafficUpdate', () => {
      syncRouteTraffic();
      syncIncidents();
    }),
  );
  settingsUnsubscribe?.();
  settingsUnsubscribe = useSettingsStore.subscribe(guardCarPlay('syncMapStyle', syncMapStyle));
  mapStyleUnsubscribe?.();
  mapStyleUnsubscribe = useMapStore.subscribe(guardCarPlay('syncMapStyle', syncMapStyle));
  favoritesUnsubscribe?.();
  favoritesUnsubscribe = subscribeFavorites(guardCarPlay('syncSavedPlaces', syncSavedPlaces));

  // Push the phone's current map style (dark/light, satellite) so the
  // CarPlay map matches the phone map.
  lastMapStyleKey = null;
  syncMapStyle();

  // If navigation is already active, push initial state
  syncNavigationState(useNavigationStore.getState());

  // Pre-search suggestions for the floating map panel, plus the Dashboard
  // shortcut card (both mirror the same favorites). Shortcuts are pushed
  // first so the single panel render (iOS 27 shows it once, then only on
  // change) already has them.
  pushSearchShortcuts();
  pushHomeSuggestions();
  pushDashboardShortcuts();

  // Center the idle map on the driver instead of leaving it at the native
  // host's (0, 0) default ("blank ocean"). No-op while navigating, where the
  // tracking pipeline already owns the camera.
  void pushUserLocation();
  // Keep following the car while idle (like Apple/Google Maps).
  void ensureIdleLocationUpdates();
}

/**
 * Starts the idle-map location watcher when CarPlay is connected and no trip is
 * active, so the head-unit map follows the car instead of freezing on the last
 * Locate fix. Suppressed while navigating or previewing a route, where the
 * tracking pipeline / route fit owns the camera.
 */
async function ensureIdleLocationUpdates(): Promise<void> {
  if (!connected || idleLocationSubscription || idleLocationStarting) return;
  idleLocationStarting = true;
  try {
    const { status } = await Location.getForegroundPermissionsAsync();
    if (!connected || status !== 'granted') return;
    const subscription = await Location.watchPositionAsync(
      // Idle map: follow closely enough that the moving 3D view stays smooth
      // (the native follow glide bridges the gaps between fixes). High accuracy
      // because the puck/heading now drive a nav-style camera, not just a dot.
      //
      // distanceInterval is the only spacing iOS honours (`timeInterval` is
      // Android-only), so a large value delayed the first heading-up fix until
      // the car had travelled that far — the map stayed north-up through a
      // slow start. Keep it short; the native ticker smooths the extra pushes.
      { accuracy: Location.Accuracy.High, distanceInterval: 5, timeInterval: 1000 },
      (location) => {
        if (!connected || !locationPushAllowed()) return;
        carPlayUserLocation = {
          lat: location.coords.latitude,
          lng: location.coords.longitude,
        };
        // Forward heading + speed so the native host can switch to the pitched
        // heading-up 3D view and nav puck while the car is moving with no
        // active trip. An unavailable course is forwarded as -1 so the native
        // host can tell "no course yet" apart from a real due-north course and
        // keep its last orientation.
        pushLocationFix(location.coords);
      },
    );
    if (!connected) {
      subscription.remove();
      return;
    }
    idleLocationSubscription = subscription;
  } catch {
    // Permission denied/unavailable — the Locate button still requests a fix.
  } finally {
    idleLocationStarting = false;
  }
}

function stopIdleLocationUpdates(): void {
  idleLocationSubscription?.remove();
  idleLocationSubscription = null;
}

function onDisconnected() {
  connected = false;
  useCarPlayStore.getState().setConnected(false);
  navUnsubscribe?.();
  navUnsubscribe = null;
  trackingUnsubscribe?.();
  trackingUnsubscribe = null;
  trafficUnsubscribe?.();
  trafficUnsubscribe = null;
  settingsUnsubscribe?.();
  settingsUnsubscribe = null;
  mapStyleUnsubscribe?.();
  mapStyleUnsubscribe = null;
  favoritesUnsubscribe?.();
  favoritesUnsubscribe = null;
  lastMapStyleKey = null;
  carPlayDark = null;
  clearMapCenterUpdate();
  searchSession?.cancel();
  carPlayRouteRef = null;
  carPlayRouteDestKey = '';
  previewKey = null;
  rerouteAlertShown = false;
  arrivalShown = false;
  lastIncidentCheckAt = 0;
  warnedIncidentIds = new Set();
  lastIncidentSignature = '';
  lastDistanceBucket = null;
  lastTrafficSignature = '';
  lastTrafficGeometry = null;
  lastTrafficSegments = null;
  lastNavViewKey = '';
  lastNavRoute = null;
  lastNavPreview = null;
  lastNavAlternates = null;
  clearEtaColorMemo();
  // A route that resolves after the head unit went away must not start a trip.
  requestGeneration += 1;
  // Drop the cached fix so a reconnect re-reads the driver's live position
  // instead of reusing a stale one for search ranking / route origin.
  carPlayUserLocation = null;
  lastMapCenterFixTime = -1;
  lastMapCenterLat = Number.NaN;
  lastMapCenterLng = Number.NaN;
  stopIdleLocationUpdates();
  fasterRouteAlertShown = false;
}

/**
 * Cheap view key of the fields CarPlay renders. Two consecutive store states
 * with the same key (and the same route object) produce identical native
 * payloads, so the sync can be skipped entirely. Never includes geometry.
 */
function navigationViewKey(state: ReturnType<typeof useNavigationStore.getState>): string {
  const destination = state.destination;
  const suggestion = state.fasterRouteSuggestion;
  const previewDestination = state.routePreviewDestination;
  return [
    state.isNavigating ? '1' : '0',
    state.muted ? '1' : '0',
    state.isRerouting ? '1' : '0',
    state.hasDeviated ? '1' : '0',
    state.hasArrived ? '1' : '0',
    state.currentStepIndex,
    state.etaSeconds ?? 'x',
    state.remainingDistanceMeters ?? 'x',
    state.trafficEtaSeconds ?? 'x',
    state.freeFlowEtaSeconds ?? 'x',
    state.currentManeuver?.beginShapeIndex ?? 'x',
    state.currentManeuver?.type ?? '',
    destination ? `${destination.lat},${destination.lng},${destination.name ?? ''}` : '',
    suggestion ? suggestion.savingSeconds : '',
    state.routePreviewCosting,
    state.routePreviewTrafficEta ?? 'x',
    previewDestination ? `${previewDestination.lat},${previewDestination.lng}` : '',
    state.isNavigating ? state.currentLegIndex : 0,
  ].join('|');
}

/**
 * Navigation-store subscriber. The store fires on every write — including the
 * per-GPS-fix `updateEta` — so a cheap view key (route identity by reference,
 * no geometry string) decides whether the real sync has anything to do.
 */
function onNavigationStoreChange(state: ReturnType<typeof useNavigationStore.getState>): void {
  try {
    const key = navigationViewKey(state);
    const changed =
      key !== lastNavViewKey ||
      state.activeRoute !== lastNavRoute ||
      state.routePreview !== lastNavPreview ||
      state.routePreviewAlternates !== lastNavAlternates;
    lastNavViewKey = key;
    lastNavRoute = state.activeRoute;
    lastNavPreview = state.routePreview;
    lastNavAlternates = state.routePreviewAlternates;
    if (!changed) return;
    syncNavigationState(state);
  } catch (error) {
    recordException('onNavigationStoreChange', error);
  }
}

/**
 * Guarded entry point: a throw here runs inside a native-event / store
 * callback, where an uncaught exception terminates a release build.
 */
function syncNavigationState(state: ReturnType<typeof useNavigationStore.getState>) {
  const started = nowMs();
  try {
    applyNavigationState(state);
  } catch (error) {
    recordException('syncNavigationState', error);
  } finally {
    recordSync(nowMs() - started);
  }
}

/** Tears the native guidance session down (idempotent, unlike `endNavigation`). */
function endCarPlayNavigationSession(state: ReturnType<typeof useNavigationStore.getState>): void {
  clearMapCenterUpdate();
  // Only tear down a session we actually started. Repeating finishTrip while
  // idle can flicker a stale guidance card on some head units.
  if (carPlayRouteRef !== null) {
    CarPlay.updateNavigation({ isNavigating: false } as any);
    CarPlay.endNavigation();
    carPlayRouteRef = null;
    carPlayRouteDestKey = '';
  }
  lastDistanceBucket = null;
  lastTrafficSignature = '';
  lastTrafficGeometry = null;
  lastTrafficSegments = null;
  hideRerouteAlert();
  syncFasterRouteAlert(null);
  syncIncidents();
  syncRoutePreview(state);
}

function applyNavigationState(state: ReturnType<typeof useNavigationStore.getState>) {
  if (!connected) return;

  // Starting or ending a trip swaps the basemap between browse and navigation
  // focus, exactly like the phone. Dedupes internally, so the extra call on
  // every navigation-store change is free.
  syncMapStyle();

  // The idle map follows the car; once a trip is active the tracking pipeline
  // owns the camera (and the idle watcher would just burn battery).
  if (state.isNavigating) {
    stopIdleLocationUpdates();
  } else {
    void ensureIdleLocationUpdates();
  }

  // A route without a usable geometry / legs is treated as "no route": the
  // providers are not runtime-validated (OSRM can answer `geometry: ''`).
  if (
    !state.isNavigating ||
    !isUsableRoute(state.activeRoute) ||
    !state.currentManeuver ||
    !isValidLatLng(state.destination?.lat, state.destination?.lng)
  ) {
    endCarPlayNavigationSession(state);
    return;
  }

  const route = state.activeRoute;
  const destination = state.destination;
  // `destination` was validated above; the cast narrows the nullable field.
  const validDestination = destination as NonNullable<typeof destination>;

  // Navigation won the race with a preview the driver was still comparing.
  if (previewKey !== null) {
    previewKey = null;
    CarPlay.hideTripPreview();
  }

  // Route identity by reference — never by concatenating the geometry.
  const destinationKey = `${validDestination.lat}:${validDestination.lng}`;
  if (carPlayRouteRef !== route || carPlayRouteDestKey !== destinationKey) {
    const payload = toCarPlayNavigationData(state);
    if (!payload) {
      // Missing / truncated geometry: treat as no route instead of crashing.
      recordRejectedPayload('startNavigation.geometry');
      endCarPlayNavigationSession(state);
      return;
    }
    CarPlay.startNavigation(payload);
    carPlayRouteRef = route;
    carPlayRouteDestKey = destinationKey;
    // Fresh route — re-evaluate traffic colors even if the store didn't change.
    lastTrafficSignature = '';
    lastTrafficGeometry = null;
    lastTrafficSegments = null;
    arrivalShown = false;
    lastIncidentCheckAt = 0;
    warnedIncidentIds = new Set();
    lastIncidentSignature = '';
    syncRouteTraffic();
    syncIncidents();
  }

  const allManeuvers = route.legs.flatMap((leg) =>
    Array.isArray(leg.maneuvers) ? leg.maneuvers : [],
  );
  // Guidance is the next maneuver (the live distance counts down to its begin);
  // the store's step index is the segment already reached.
  const guidanceIdx = guidanceManeuverIndex(state.currentStepIndex, allManeuvers);
  const maneuver = allManeuvers[guidanceIdx] ?? state.currentManeuver;
  const nextManeuver = allManeuvers[guidanceIdx + 1];
  const tracking = useNavigationTrackingStore.getState();
  const rerouting = state.isRerouting || state.hasDeviated;
  syncRerouteAlert(rerouting);
  syncFasterRouteAlert(state.fasterRouteSuggestion);
  const liveDistance = finiteOr(tracking.distanceToTurn ?? maneuver.distanceMeters, 0);
  lastDistanceBucket = distanceBucket(liveDistance);

  CarPlay.updateNavigation({
    isNavigating: true,
    instruction: maneuver.instruction,
    displayInstruction: maneuver.verbalPreTransition || maneuver.instruction,
    maneuverType: maneuver.type,
    // Live countdown from the tracking pipeline (like the phone banner),
    // falling back to the static route value before the first GPS fix.
    distanceToTurnMeters: liveDistance,
    // Traffic-scaled like the phone's `EtaDisplay` next-stop countdown: the
    // maneuver card mustn't show the free-flow time while the trip bar shows
    // the congested one, or the head unit reads far faster than the phone.
    durationToTurnSeconds: liveDurationToTurnSeconds(
      maneuver,
      liveDistance,
      selectCarPlayTrafficScale(state),
    ),
    // Traffic-scaled remaining ETA, exactly like the phone's EtaDisplay.
    etaSeconds: selectCarPlayEtaSeconds(state),
    remainingDistanceMeters: state.remainingDistanceMeters ?? 0,
    nextInstruction: nextManeuver?.instruction,
    nextManeuverType: nextManeuver?.type,
    nextDistanceMeters:
      nextManeuver?.distanceMeters != null ? finiteOr(nextManeuver.distanceMeters, 0) : undefined,
    nextDurationSeconds:
      nextManeuver?.durationSeconds != null ? finiteOr(nextManeuver.durationSeconds, 0) : undefined,
    nextStreetNames: nextManeuver?.streetNames,
    // The limit for the road under the car, resolved the same way as the
    // phone's sign so both screens hold the same value across untagged gaps.
    ...toCarPlaySpeedLimit(resolveSpeedLimitMph(allManeuvers, state.currentStepIndex) ?? undefined),
    laneGuidance: maneuver.laneGuidance
      ? {
          laneCount: maneuver.laneGuidance.laneCount,
          activeLanes: maneuver.laneGuidance.activeLanes,
          laneDirections: maneuver.laneGuidance.laneDirections,
        }
      : undefined,
    isRerouting: rerouting,
    muted: state.muted,
    etaColor: selectCarPlayEtaColor(state),
    highwayExitLabel: maneuver.exitNumber ?? maneuver.exitBranch,
    useMetric: useSettingsStore.getState().useMetric,
  });

  if (state.hasArrived && !arrivalShown) {
    arrivalShown = true;
    CarPlay.showArrival({ destinationName: validDestination.name ?? 'your destination' });
  } else if (!state.hasArrived) {
    arrivalShown = false;
  }
  syncMapCenter(tracking);
}

/**
 * Warns about the nearest crowd-reported incident ahead on the active route,
 * reusing the phone's `findIncidentsAhead` and announcing each incident once
 * per navigation session (mirrors `IncidentAheadBanner`).
 */
function checkIncidentsAhead(
  tracking: ReturnType<typeof useNavigationTrackingStore.getState>,
): void {
  if (!isValidLatLng(tracking.navPosition?.[1], tracking.navPosition?.[0])) return;
  const now = Date.now();
  if (now - lastIncidentCheckAt < INCIDENT_CHECK_INTERVAL_MS) return;
  lastIncidentCheckAt = now;

  const nav = useNavigationStore.getState();
  if (!isUsableRoute(nav.activeRoute)) return;
  const routeCoords = decodePolyline(nav.activeRoute.geometry);
  // A missing/short geometry reads as "no route" — never as an alert at (0,0).
  if (routeCoords.length < 2) return;
  const navPosition = tracking.navPosition as [number, number];
  const ahead = findIncidentsAhead(routeCoords, navPosition, useTrafficStore.getState().incidents);
  const next = ahead.find(
    (incident) => !warnedIncidentIds.has(incident.id) && isValidLatLng(incident.lat, incident.lng),
  );
  if (!next) return;

  // The native formatter does `Int(distance)`: a NaN would trap it.
  const distanceMeters = haversineMeters(navPosition, [next.lng, next.lat]);
  if (!Number.isFinite(distanceMeters)) {
    recordRejectedPayload('showIncidentAlert.distance');
    return;
  }

  warnedIncidentIds.add(next.id);
  CarPlay.showIncidentAlert({
    label: INCIDENT_TYPE_LABELS[next.type],
    distanceMeters,
  });
}

/** Phone EtaDisplay's overall traffic color, mapped to the CarPlay enum. */
export function selectCarPlayEtaColor(
  state: Pick<ReturnType<typeof useNavigationStore.getState>, 'activeRoute'>,
): 'green' | 'orange' | 'red' {
  if (!state.activeRoute || typeof state.activeRoute.geometry !== 'string') return 'green';
  // Memoized on (geometry identity, segments identity): the per-fix sync calls
  // this ~1 Hz with unchanged inputs and must not decode + rescan every time.
  const color = memoizedAverageRouteTrafficColor(
    state.activeRoute.geometry,
    useTrafficStore.getState().normalizedSegments,
  );
  if (color === ETA_COLOR_ORANGE) return 'orange';
  if (color === ETA_COLOR_RED) return 'red';
  return 'green';
}

/**
 * Mirrors the phone's route-preview state as an Apple/Google-style CarPlay
 * trip preview: every computed route becomes a `CPRouteChoice`, and the driver
 * starts one by tapping Go (native then emits `carPlayRouteStart`).
 */
function syncRoutePreview(state: ReturnType<typeof useNavigationStore.getState>): void {
  if (
    !isUsableRoute(state.routePreview) ||
    !isValidLatLng(state.routePreviewDestination?.lat, state.routePreviewDestination?.lng)
  ) {
    if (previewKey !== null) {
      previewKey = null;
      CarPlay.hideTripPreview();
    }
    return;
  }

  const destination = state.routePreviewDestination as { lat: number; lng: number; name?: string };
  // Alternates come from the same unvalidated providers; drop unusable ones
  // instead of forwarding an empty polyline the native side cannot draw.
  const routes = [state.routePreview, ...state.routePreviewAlternates].filter(isUsableRoute);
  if (routes.length === 0) {
    if (previewKey !== null) {
      previewKey = null;
      CarPlay.hideTripPreview();
    }
    return;
  }
  // The TomTom traffic ETA resolves asynchronously after the preview appears and
  // is car-only, matching the phone's route-preview header
  // (`routePreviewTrafficEta ?? summary.durationSeconds` when costing is auto).
  const primaryTrafficEta =
    state.routePreviewCosting === 'auto' ? state.routePreviewTrafficEta : null;
  // Fold the traffic ETA into the dedupe key: without it the store change that
  // carries the resolved ETA would be treated as a no-op and the head unit would
  // keep the base duration.
  const key = `${routes.map((route) => route.geometry).join('|')}:${destination.lat}:${destination.lng}:${primaryTrafficEta ?? ''}`;
  if (key === previewKey) return;
  previewKey = key;

  CarPlay.showTripPreview({
    destinationName: destination.name ?? 'Destination',
    destinationLat: destination.lat,
    destinationLng: destination.lng,
    useMetric: useSettingsStore.getState().useMetric,
    routes: routes.map((route, index) => {
      // Only the primary route carries a traffic ETA; the phone shows base
      // durations for alternates (no per-alternate traffic fetch).
      const durationSeconds =
        index === 0 && primaryTrafficEta != null
          ? primaryTrafficEta
          : route.summary.durationSeconds;
      return {
        encodedPolyline: route.geometry,
        summary: formatCarPlayRouteSummary(route.summary.distanceMeters, durationSeconds),
        distanceMeters: route.summary.distanceMeters,
        durationSeconds,
      };
    }),
  });
}

/** Starts the phone-side trip the driver selected in the CarPlay preview. */
function onRouteStart({ index }: { index?: number }): void {
  if (!connected) return;
  const state = useNavigationStore.getState();
  if (!state.routePreview || !state.routePreviewDestination) return;
  const routes = [state.routePreview, ...state.routePreviewAlternates];
  const selected = routes[index ?? 0];
  if (!selected) return;
  useNavigationStore.getState().startNavigation(
    selected,
    routes.filter((route) => route !== selected),
    state.routePreviewDestination,
    state.routePreviewCosting,
    state.routePreviewWaypoints,
  );
}

/** The head unit switched light/dark; re-resolve the phone map style. */
function onContentStyleChanged({ dark }: { dark?: boolean }): void {
  carPlayDark = dark ?? null;
  lastMapStyleKey = null;
  syncMapStyle();
}

/** CarPlay's mute button toggled voice guidance. */
function onToggleMute(): void {
  const nav = useNavigationStore.getState();
  nav.setMuted(!nav.muted);
}

/** The driver tapped Done on the CarPlay arrival card; end on the phone too. */
function onArrivalDismiss(): void {
  arrivalShown = false;
  useNavigationStore.getState().stopNavigation();
}

/** The driver tapped "Take it" on the CarPlay faster-route suggestion. */
function onFasterRouteAccept(): void {
  useNavigationStore.getState().acceptFasterRoute();
}

/** The driver dismissed the CarPlay faster-route suggestion; start the cooldown. */
function onFasterRouteDismiss(): void {
  useNavigationStore.getState().dismissFasterRoute();
  noteFasterRouteDismissed();
}

/** The driver ended the trip from CarPlay; stop navigation on the phone too. */
function onNavigationCancelled(): void {
  const nav = useNavigationStore.getState();
  if (nav.isNavigating) nav.stopNavigation();
}

/**
 * The driver picked an incident type from the CarPlay report grid (the ETA-tray
 * card's **Report** action, or the Report map button). Sign and share the same
 * P2P incident the phone's `IncidentReportPanel` submits, at the best position
 * we have: the fix native pushed with the event, else the live navigation
 * position, else the cached idle GPS fix / phone viewport.
 */
async function onReportIncident({
  type,
  lat,
  lng,
}: {
  type?: string;
  lat?: number;
  lng?: number;
}): Promise<void> {
  if (!isIncidentType(type)) return;
  const position = resolveReportPosition(lat, lng);
  if (!position) return;
  try {
    // Lazy require: the P2P transport chain (Hyperswarm → expo-file-system) is
    // heavy and must not load on the CarPlay import path until a report is
    // actually submitted. Matches the lazy-`require` pattern in
    // `trafficCascade`/`mapSelectionPoi`, and keeps the CarPlay unit suite
    // parseable under Jest's ESM setup.
    const { reportIncident } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../traffic/incidentExchangeService') as typeof import('../traffic/incidentExchangeService');
    await reportIncident(position.lat, position.lng, type, '');
  } catch {
    // Transport failed; `reportIncident` still queues most cases offline, so
    // stay silent on CarPlay rather than blocking the map with an error.
  }
}

/**
 * Best available position for a CarPlay incident report. `(0, 0)` is the map
 * host's pre-fix default (the Gulf of Guinea), not a real location, so it is
 * treated as missing.
 */
export function resolveReportPosition(
  lat?: number,
  lng?: number,
): { lat: number; lng: number } | null {
  if (lat != null && lng != null && !(lat === 0 && lng === 0)) return { lat, lng };
  const navPosition = useNavigationTrackingStore.getState().navPosition;
  if (navPosition != null) return { lat: navPosition[1], lng: navPosition[0] };
  if (carPlayUserLocation) return carPlayUserLocation;
  const { viewport } = useMapStore.getState();
  if (viewport && !(viewport.lat === 0 && viewport.lng === 0)) {
    return { lat: viewport.lat, lng: viewport.lng };
  }
  return null;
}

/**
 * CarPlay dashboard shortcut (Home / Work / first custom place): start
 * navigation to that favorite directly, like Apple Maps. A route preview is
 * useless here — it renders on the full-screen template, which the driver isn't
 * looking at while the Dashboard split view is up.
 *
 * No `connected` guard: the native event itself proves the Dashboard scene is
 * attached, and the JS mirror can lag behind a scene connect that happened
 * while the phone was locked.
 */
async function onDashboardFavorite({ id, kind }: { id?: string; kind?: string }): Promise<void> {
  if (!id && !kind) return;
  const favorites = getFavorites();
  // New native builds send the favorite id; older ones send only the kind.
  const favorite = id
    ? favorites.find((entry) => entry.id === id)
    : favorites.find((entry) => entry.kind === kind);
  if (!favorite) return;
  // Generation token: a route that lands after a disconnect / trip end / newer
  // pick must not (re)start a trip the driver already left. `connected` is
  // deliberately not re-checked here (see above) — disconnect bumps the
  // generation, which invalidates in-flight work just the same.
  const generation = ++requestGeneration;
  const stale = () => generation !== requestGeneration;
  const origin = await resolveRouteOrigin();
  if (stale()) return;
  const prefs = useSettingsStore.getState().routePreferences;
  try {
    await ensureOfflineRoutingForPoints([
      origin,
      { lat: favorite.entry.lat, lng: favorite.entry.lng },
    ]).catch(() => false);
    if (stale()) return;
    const routes = await computeRoute(
      [origin, { lat: favorite.entry.lat, lng: favorite.entry.lng }],
      'auto',
      {
        avoidTolls: prefs.avoidTolls,
        avoidHighways: prefs.avoidHighways,
        avoidFerries: prefs.avoidFerries,
        alternates: 2,
      },
    );
    const rankedRoutes = await preferTurnManagedRoute(routes, 'auto');
    const route = rankedRoutes[0];
    if (!route || stale()) return;
    useNavigationStore
      .getState()
      .startNavigation(
        route,
        rankedRoutes.slice(1),
        { lat: favorite.entry.lat, lng: favorite.entry.lng, name: favorite.label },
        'auto',
      );
  } catch {
    // Route computation failed — silently ignore on CarPlay
  }
}

/** Shows/dismisses the native "Rerouting" alert only on transitions. */
function syncRerouteAlert(rerouting: boolean): void {
  if (rerouting === rerouteAlertShown) return;
  rerouteAlertShown = rerouting;
  if (rerouting) {
    CarPlay.showReroutingAlert();
  } else if (!fasterRouteAlertShown) {
    CarPlay.hideNavigationAlert();
  }
}

function hideRerouteAlert(): void {
  if (!rerouteAlertShown) return;
  rerouteAlertShown = false;
  // Don't tear down a faster-route alert that now owns the head unit.
  if (!fasterRouteAlertShown) CarPlay.hideNavigationAlert();
}

/** Shows/dismisses the CarPlay faster-route suggestion only on transitions. */
function syncFasterRouteAlert(suggestion: { savingSeconds?: number } | null): void {
  const want = suggestion != null;
  if (want === fasterRouteAlertShown) return;
  fasterRouteAlertShown = want;
  if (want) {
    // The payload can be partial (an adopted/queued suggestion); never assert
    // it away — the native card formats this number.
    const savingSeconds = suggestion?.savingSeconds;
    CarPlay.showFasterRouteAlert({
      savingSeconds: Number.isFinite(savingSeconds) ? (savingSeconds as number) : 0,
    });
  } else if (!rerouteAlertShown) {
    CarPlay.hideNavigationAlert();
  }
}

/**
 * Posted speed limit for the CarPlay sign, converted to the user's unit
 * preference exactly like the phone's `SpeedLimitSign`.
 */
export function toCarPlaySpeedLimit(speedLimitMph: number | undefined): {
  speedLimitValue?: number;
  speedLimitUnit?: 'mph' | 'km/h';
} {
  if (speedLimitMph == null) return {};
  const useMetric = useSettingsStore.getState().useMetric;
  return {
    speedLimitValue: useMetric ? Math.round(speedLimitMph * 1.60934) : speedLimitMph,
    speedLimitUnit: useMetric ? 'km/h' : 'mph',
  };
}

/**
 * Trip ETA for CarPlay, matching the phone's `EtaDisplay`: the part of the route
 * still ahead priced with the live readings, falling back to the base route ETA.
 *
 * The store's traffic ETA covers the whole route, so scaling it by the
 * remaining-distance fraction assumes congestion is spread evenly. It is not —
 * that fallback is kept only for when no readings exist at all.
 */
export function selectCarPlayEtaSeconds(
  state: Pick<
    ReturnType<typeof useNavigationStore.getState>,
    'activeRoute' | 'remainingDistanceMeters' | 'trafficEtaSeconds' | 'etaSeconds'
  > & { trafficReferenceScale?: number | null },
  segments: NormalizedTrafficSegment[] = useTrafficStore.getState().normalizedSegments,
): number {
  const route = state.activeRoute;
  if (state.trafficEtaSeconds != null && route != null) {
    const totalMeters = route.summary.distanceMeters;
    const remaining = state.remainingDistanceMeters ?? totalMeters;
    if (segments.length > 0) {
      const completed = Math.max(0, Math.min(totalMeters, totalMeters - remaining));
      const priced = computeRemainingTrafficEta(route, segments, completed);
      // Same reference factor the phone applies (`useRouteTrafficWindows`), so
      // the car and the phone cannot drift apart, and the same free-flow floor:
      // a provider that prices a trip below free flow is wrong, not optimistic.
      const scale =
        state.trafficReferenceScale != null && state.trafficReferenceScale > 0
          ? state.trafficReferenceScale
          : 1;
      return Math.round(Math.max(priced.totalSeconds * scale, priced.freeFlowTotalSeconds));
    }
    const progress = totalMeters > 0 ? remaining / totalMeters : 0;
    return Math.round(progress * state.trafficEtaSeconds);
  }
  return state.trafficEtaSeconds ?? state.etaSeconds ?? 0;
}

/**
 * Route-wide traffic factor (live ÷ free-flow), matching the phone
 * `EtaDisplay`'s `trafficScale`. Live TomTom traffic is slower than the base
 * route, so the factor is ≥ 1 under congestion; without traffic it is 1.
 */
export function selectCarPlayTrafficScale(
  state: Pick<ReturnType<typeof useNavigationStore.getState>, 'activeRoute' | 'trafficEtaSeconds'>,
): number {
  const baseSeconds = state.activeRoute?.summary.durationSeconds ?? 0;
  if (state.trafficEtaSeconds != null && baseSeconds > 0) {
    return state.trafficEtaSeconds / baseSeconds;
  }
  return 1;
}

/**
 * Live time-to-turn for CarPlay: the static maneuver duration scaled by the
 * remaining fraction of the maneuver and the route traffic factor, so the
 * CarPlay card counts down like the phone banner's distance countdown without
 * under-reporting congested time.
 */
export function liveDurationToTurnSeconds(
  maneuver: Pick<
    { distanceMeters: number; durationSeconds: number },
    'distanceMeters' | 'durationSeconds'
  >,
  liveDistanceMeters: number,
  trafficScale = 1,
): number {
  if (maneuver.distanceMeters <= 0) return maneuver.durationSeconds * trafficScale;
  return (
    (maneuver.durationSeconds * trafficScale * Math.max(liveDistanceMeters, 0)) /
    maneuver.distanceMeters
  );
}

/** Route-preview duration format, mirroring the phone's FloatingSearchPanel. */
function formatPreviewDuration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

/**
 * Route-choice summary for CarPlay ("26 min · 13.8 mi"), mirroring the
 * phone's route-preview header: duration first, then `formatDistance` so
 * units always match the phone (imperial/metric via device locale).
 */
export function formatCarPlayRouteSummary(distanceMeters: number, durationSeconds: number): string {
  return `${formatPreviewDuration(durationSeconds)} · ${formatDistance(distanceMeters)}`;
}

/**
 * Pushes the phone's resolved map style (dark/light, satellite preference,
 * navigation focus while a trip is active) to the CarPlay map. No-ops unless
 * the resolved style actually changed — the JSON is large and the store
 * subscribers fire on every GPS tick.
 */
export function syncMapStyle(): void {
  if (!connected) return;
  const themeMode = useSettingsStore.getState().themeMode;
  const systemDark = Appearance.getColorScheme() === 'dark';
  // An explicit phone theme is authoritative — the driver picked Dark/Light for
  // the app, so CarPlay must match it. Only `system` defers to the head unit's
  // content style (the car's own appearance), which can resolve late or report
  // light on a Dashboard-only session; letting it override an explicit Dark
  // left the Dashboard map light until the full-screen template presented.
  const isDark = themeMode === 'system' ? (carPlayDark ?? systemDark) : themeMode === 'dark';
  const mapStylePref = useMapStore.getState().mapStyle;
  const isNavigating = useNavigationStore.getState().isNavigating;
  const language = getDeviceLanguage();
  const key = `${isDark ? 'dark' : 'light'}:${mapStylePref}:${isNavigating ? 'nav' : 'browse'}:${language}`;
  if (key === lastMapStyleKey) return;
  lastMapStyleKey = key;
  try {
    let style = resolveMapStyle({ mapStylePref, isDark, styleLoadFailed: false, language });
    if (isNavigating) {
      // CarPlay renders the pushed style natively and has no JS polygon
      // occlusion layer, so keep the style's solid `building-3d` extrusion.
      style = applyNavigationFocus(style, isDark, { hideBuildings: false });
    }
    CarPlay.updateMapStyle(style);
  } catch {
    lastMapStyleKey = null;
  }
}

/**
 * Pushes traffic-colored route ranges to the native map. Runs on traffic
 * store updates and route starts only — never on the hot position path —
 * and no-ops unless the colors actually changed.
 */
function syncRouteTraffic(): void {
  if (!connected || carPlayRouteRef === null) return;
  const nav = useNavigationStore.getState();
  const route = nav.activeRoute;
  if (!nav.isNavigating || !isUsableRoute(route)) return;
  const segments = useTrafficStore.getState().normalizedSegments;
  // Cheap identity check FIRST: the traffic refresh issues three store writes
  // per pass and this subscriber runs for each of them.
  if (route.geometry === lastTrafficGeometry && segments === lastTrafficSegments) {
    recordTrafficSkip();
    return;
  }
  lastTrafficGeometry = route.geometry;
  lastTrafficSegments = segments;
  recordTrafficRebuild();
  const ranges = buildCarPlayTrafficRanges(route.geometry, segments);
  const signature = trafficRangesSignature(ranges);
  if (signature === lastTrafficSignature) return;
  lastTrafficSignature = signature;
  CarPlay.updateRouteTraffic(ranges ?? []);
}

/**
 * Draws the phone's crowd-reported incidents on the CarPlay map, mirroring
 * `IncidentLayer`. Only active during navigation; clears when the trip ends.
 * No-ops unless the marker set actually changed.
 */
function syncIncidents(): void {
  if (!connected) return;
  const nav = useNavigationStore.getState();
  if (!nav.isNavigating) {
    if (lastIncidentSignature !== '') {
      lastIncidentSignature = '';
      CarPlay.updateIncidents([]);
    }
    return;
  }
  const markers: CarPlayIncidentMarker[] = useTrafficStore
    .getState()
    .incidents.filter(
      (incident) => incident.expiresAt > Date.now() && isValidLatLng(incident.lat, incident.lng),
    )
    .map((incident) => ({ type: incident.type, lat: incident.lat, lng: incident.lng }));
  if (markers.length === 0) {
    if (lastIncidentSignature !== '') {
      lastIncidentSignature = '';
      CarPlay.updateIncidents([]);
    }
    return;
  }
  const signature = markers
    .map((marker) => `${marker.type}:${coordinateText(marker.lat)},${coordinateText(marker.lng)}`)
    .join(';');
  if (signature === lastIncidentSignature) return;
  lastIncidentSignature = signature;
  CarPlay.updateIncidents(markers);
}

/**
 * Tracking-pipeline subscriber: moves the map camera and re-pushes the
 * maneuver panel when the live countdown crosses a distance bucket. The
 * native side applies those re-pushes as in-place estimate updates (no card
 * rebuild), so the CarPlay banner counts down just like the phone banner.
 */
function onTrackingUpdate(state: ReturnType<typeof useNavigationTrackingStore.getState>) {
  syncMapCenter(state);
  if (!connected) return;
  const nav = useNavigationStore.getState();
  if (!nav.isNavigating || !nav.currentManeuver) return;
  checkIncidentsAhead(state);
  const live = state.distanceToTurn ?? nav.currentManeuver.distanceMeters;
  const bucket = distanceBucket(live);
  if (bucket === lastDistanceBucket) return;
  syncNavigationState(nav);
}

/** Coarse buckets keep countdown pushes near ~1 Hz at city speeds. */
function distanceBucket(meters: number): number {
  if (meters < 100) return Math.round(meters / 5) * 5;
  if (meters < 500) return Math.round(meters / 10) * 10;
  return Math.round(meters / 25) * 25;
}

function syncMapCenter(state: ReturnType<typeof useNavigationTrackingStore.getState>) {
  if (!connected || !useNavigationStore.getState().isNavigating || !state.navPosition) return;

  // Duplicate fix on the locked path: processFix publishes every fix it
  // receives to the tracking store, and the tracking subscriber fires for
  // every published update that changes position/bearing/countdown — which
  // includes re-pushes where only `distanceToTurn` ticked for the SAME fix.
  // Passing the unchanged position to the native follow glide would restart
  // its animation from the current interpolated point: visible 1 Hz hiccup.
  // Skip those; the countdown pushes don't need a camera change every time.
  if (
    lastMapCenterFixTime === state.navFixTime &&
    state.navPosition[0] === lastMapCenterLng &&
    state.navPosition[1] === lastMapCenterLat
  ) {
    return;
  }
  lastMapCenterFixTime = state.navFixTime;
  lastMapCenterLat = state.navPosition[1];
  lastMapCenterLng = state.navPosition[0];

  pendingMapCenter = {
    lat: state.navPosition[1],
    lng: state.navPosition[0],
    heading: state.navBearing,
    speedMps: state.navSpeedMps,
  };
  // While the phone screen is awake its display-driven interpolation loop is
  // ticking and publishes ~60fps; throttle to ~30Hz so the native follow glide
  // is re-targeted often enough to stay smooth, without a bridge write per
  // frame. Once the loop stops — the phone display sleeps, including while
  // CarPlay keeps the app running and `AppState` reports `active` — a throttled
  // push could sit pending until iOS re-suspends the process, leaving CarPlay
  // frozen at the lock-time position. Push every fix immediately then.
  if (!isForegroundInterpolationActive()) {
    flushMapCenter();
    return;
  }
  if (mapCenterUpdateTimer !== null) return;

  mapCenterUpdateTimer = setTimeout(flushMapCenter, 33);
}

function flushMapCenter() {
  if (mapCenterUpdateTimer !== null) {
    clearTimeout(mapCenterUpdateTimer);
    mapCenterUpdateTimer = null;
  }
  const center = pendingMapCenter;
  pendingMapCenter = null;
  if (!center || !connected || !useNavigationStore.getState().isNavigating) return;
  // `pushLocationFix` already guards; this is the second door into the native
  // follow glide and must stay total as well.
  if (!isValidLatLng(center.lat, center.lng)) {
    recordRejectedPayload('updateMapCenter');
    return;
  }
  CarPlay.updateMapCenter(
    center.lat,
    center.lng,
    Number.isFinite(center.heading) ? center.heading : -1,
    Number.isFinite(center.speedMps) && center.speedMps > 0 ? center.speedMps : 0,
  );
}

function clearMapCenterUpdate() {
  if (mapCenterUpdateTimer !== null) {
    clearTimeout(mapCenterUpdateTimer);
    mapCenterUpdateTimer = null;
  }
  pendingMapCenter = null;
  // A stale coast velocity from an ended trip must not leak into the next
  // navigation session's glide re-anchoring on CarPlay.
  lastMapCenterFixTime = -1;
  lastMapCenterLat = Number.NaN;
  lastMapCenterLng = Number.NaN;
}

/** CarPlay's Locate/Recenter button: refresh the map from the phone's GPS. */
function onLocateRequest(): void {
  void pushUserLocation();
}

/**
 * Pushes a position to the CarPlay map, preserving a valid GPS course and
 * speed. An unavailable course is sent as -1 so the native host keeps its last
 * orientation instead of mistaking "unknown" for due north.
 */
function pushLocationFix(coords: {
  latitude: number;
  longitude: number;
  heading?: number | null;
  speed?: number | null;
}): void {
  const heading = coords.heading != null && coords.heading >= 0 ? coords.heading : -1;
  const speed = coords.speed != null && coords.speed > 0 ? coords.speed : 0;
  if (!isValidLatLng(coords.latitude, coords.longitude)) {
    recordRejectedPayload('pushLocationFix');
    return;
  }
  CarPlay.updateMapCenter(coords.latitude, coords.longitude, heading, speed);
}

/**
 * Centers the CarPlay map on the driver's live position. Runs on connect and
 * when the driver taps Locate/Recenter, since the native map host has no
 * position of its own outside navigation.
 */
async function pushUserLocation(): Promise<void> {
  if (!locationPushAllowed()) return;

  let pushed = false;
  try {
    const { status } = await Location.getForegroundPermissionsAsync();
    if (!locationPushAllowed()) return;
    if (status !== 'granted') {
      syncFallbackCenter();
      return;
    }
    // Last-known first for an instant response, then the fresh fix. Re-check
    // between awaits: a trip preview or active navigation can start while the
    // GPS call is in flight, and its camera fit must win.
    const last = await Location.getLastKnownPositionAsync();
    if (last && locationPushAllowed()) {
      carPlayUserLocation = { lat: last.coords.latitude, lng: last.coords.longitude };
      pushLocationFix(last.coords);
      pushed = true;
    }
    const current = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.Balanced,
    });
    if (locationPushAllowed()) {
      carPlayUserLocation = { lat: current.coords.latitude, lng: current.coords.longitude };
      pushLocationFix(current.coords);
      pushed = true;
    }
  } catch {
    // Fall through to the viewport fallback.
  }
  if (!pushed && locationPushAllowed()) syncFallbackCenter();
}

/**
 * Whether the idle GPS locate may move the camera: never while driving (the
 * tracking pipeline owns the camera) and never while a trip preview is up
 * (the route-overview fit owns it instead).
 */
function locationPushAllowed(): boolean {
  if (!connected) return false;
  const nav = useNavigationStore.getState();
  return !nav.isNavigating && !nav.routePreview;
}

/** Last phone map viewport center, used when GPS is unavailable. */
function syncFallbackCenter(): void {
  const { viewport } = useMapStore.getState();
  if (!viewport || (viewport.lat === 0 && viewport.lng === 0)) return;
  // The viewport is an unvalidated store value; never forward a NaN centre.
  if (!isValidLatLng(viewport.lat, viewport.lng)) {
    recordRejectedPayload('syncFallbackCenter');
    return;
  }
  CarPlay.updateMapCenter(viewport.lat, viewport.lng, -1);
}

function getSearchSession(): SearchSession {
  if (!searchSession) {
    searchSession = createSearchSession({
      limit: 12,
      // Shorter than the phone's 300 ms: CarPlay delivers a completion per
      // keystroke, so a snappier full phase keeps suggestions current.
      debounceMs: 200,
      getContext: () => {
        const { viewport } = useMapStore.getState();
        const bounds = useOsmPoiStore.getState().viewportBounds;
        // The phone map may not have reported a viewport yet (a CarPlay-first
        // session, or the map screen sitting behind the region gate): its
        // `(0, 0, zoom 2)` default would centre the entire search in the Gulf
        // of Guinea, so the local FTS / Overture / Overpass boxes return
        // nothing and only Photon's bias-less fuzzy pass answers. Fall back to
        // the driver's live GPS fix so every source is anchored on the car.
        const hasViewport =
          Number.isFinite(viewport.lat) &&
          Number.isFinite(viewport.lng) &&
          viewport.zoom > 0 &&
          !(viewport.lat === 0 && viewport.lng === 0);
        const center = hasViewport
          ? { lat: viewport.lat, lng: viewport.lng, zoom: viewport.zoom }
          : carPlayUserLocation
            ? { lat: carPlayUserLocation.lat, lng: carPlayUserLocation.lng, zoom: 15 }
            : { lat: viewport.lat, lng: viewport.lng, zoom: viewport.zoom };
        return {
          lat: center.lat,
          lng: center.lng,
          zoom: center.zoom,
          // Bounds tracked by the phone map only make sense alongside its
          // viewport; drop them when we substitute the car's position.
          viewportBounds:
            hasViewport && bounds
              ? {
                  south: bounds.minLat,
                  north: bounds.maxLat,
                  west: bounds.minLng,
                  east: bounds.maxLng,
                }
              : undefined,
          userLocation: carPlayUserLocation ?? undefined,
        };
      },
      onResults: (results, meta) => {
        if (!connected) return;
        lastPushedSearchQuery = meta.query;
        lastPushedSearchHadRows = results.length > 0;
        // `toCarPlaySearchResult` returns null for an unplaceable row (NaN
        // latitude/longitude), which `pushSearchResults` cannot format.
        const rows = results
          .slice(0, 12)
          .map(toCarPlaySearchResult)
          .filter((row): row is NonNullable<typeof row> => row !== null);
        CarPlay.pushSearchResults(rows, meta.query, meta.final);
      },
      onError: () => {
        if (!connected) return;
        const query = (searchSession?.getLastQuery() ?? '').trim();
        if (!query) return;
        // Never blank rows the driver is already looking at: a failure after a
        // batch that produced rows must not turn the list into "No Results".
        if (lastPushedSearchQuery === query && lastPushedSearchHadRows) return;
        CarPlay.pushSearchResults([], query, true);
      },
    });
  }
  return searchSession;
}

/** Maps a ranked unified result to a CarPlay row (rich subtitle + icon kind). */
function toCarPlaySearchResult(result: UnifiedSearchResult): CarPlaySearchResult | null {
  // Unplaceable rows would reach the native list formatter as NaN.
  if (!isValidLatLng(result.lat, result.lng)) {
    recordRejectedPayload('pushSearchResults');
    return null;
  }
  const subtitleParts: string[] = [];
  if (result.distanceKm > 0) subtitleParts.push(formatDistance(result.distanceKm * 1000));
  if (result.brand && result.brand !== result.name) subtitleParts.push(result.brand);
  if (result.subtitle) subtitleParts.push(result.subtitle);
  return {
    name: result.name,
    subtitle: subtitleParts.join(' · '),
    lat: result.lat,
    lng: result.lng,
    // Drives the native category icon; the phone's `getPoiCategory` equivalent.
    kind: result.osmSubtype ?? result.osmType ?? result.type,
  };
}

function onSearchQuery({ query }: { query: string }) {
  if (!connected) return;
  // Empty query: clear the search list. Saved/recents places live in the
  // floating map panel (`pushHomeSuggestions`), so the keyboard never covers
  // a list of suggestions.
  if (!query.trim()) {
    searchSession?.cancel();
    CarPlay.pushSearchResults([], '', true);
    return;
  }
  ensureSearchUserLocation();
  const session = getSearchSession();
  const trimmed = query.trim();
  // The native template asks again for the same text when nothing answered it
  // (e.g. the debounce timer was frozen because the phone display sleeps), so a
  // repeat of the current query is a request for the full search right now.
  const repeated = session.getLastQuery().trim() === trimmed;
  if (repeated || searchTimersUnreliable()) {
    // The debounced network merge may never fire: run the full pipeline on this
    // tick instead, mirroring the `syncMapCenter` bypass.
    void session.submit(query);
  } else {
    // Staged, local-first search: the local pass resolves in milliseconds and
    // the debounced network merge follows, exactly like the phone's search.
    // Running the whole multi-source network pipeline per keystroke (the old
    // heartbeat-only branch) aborted it again on the next character and could
    // leave longer queries with no answer at all.
    session.search(query);
  }
}

/**
 * Whether `setTimeout` may not fire for the debounced search merge: iOS freezes
 * JS timers while the phone display sleeps. `AppState` cannot decide that on
 * its own — with CarPlay attached it stays `active` while the phone is locked —
 * so the navigation screen's display-driven heartbeat breaks the tie. Gate it
 * on an active trip: that loop is the only JS tick tied to the display, and
 * with no trip it never runs, even on an awake, foreground phone (which is what
 * made idle CarPlay search run a full network search on every keystroke).
 */
function searchTimersUnreliable(): boolean {
  if (AppState.currentState !== 'active') return true;
  return useNavigationStore.getState().isNavigating && !isForegroundInterpolationActive();
}

/** Lazily caches a GPS fix so search ranking can promote nearby places. */
function ensureSearchUserLocation(): void {
  if (carPlayUserLocation) return;
  void (async () => {
    try {
      const { status } = await Location.getForegroundPermissionsAsync();
      if (status !== 'granted') return;
      const pos = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
      carPlayUserLocation = { lat: pos.coords.latitude, lng: pos.coords.longitude };
    } catch {
      // Ignore GPS failures during search.
    }
  })();
}

/**
 * Native row-icon kinds for the add-stop shortcuts (see the native
 * `searchIcon(for:)` mapping). The shared category ids are UI ids, not POI
 * subtypes, so they are translated here instead of in the constants module.
 */
const SHORTCUT_ICON_KINDS: Record<string, string> = {
  gas_stations: 'fuel',
  ev_charging: 'charging_station',
  fast_food: 'fast_food',
  coffee: 'cafe',
};

/** Add-stop shortcut rows: Gas / EV charging / Fast food / Coffee. */
function searchShortcutItems(): CarPlaySearchShortcut[] {
  return ADD_STOP_SHORTCUTS.map((shortcut) => ({
    name: shortcut.label,
    query: shortcut.searchQuery,
    kind: SHORTCUT_ICON_KINDS[shortcut.id] ?? '',
  }));
}

/** Pushes the add-stop shortcut rows the native search list renders first. */
function pushSearchShortcuts(): void {
  if (!connected) return;
  CarPlay.updateSearchShortcuts(searchShortcutItems());
}

/** Pushes the Pinned/Recents suggestions for the floating CarPlay map panel. */
function pushHomeSuggestions(): void {
  if (!connected) return;
  CarPlay.updateHomeSuggestions(emptyQueryResults());
}

/** Favorites changed (add/remove/iCloud restore): refresh both CarPlay surfaces. */
function syncSavedPlaces(): void {
  pushHomeSuggestions();
  pushDashboardShortcuts();
}

/**
 * The CarPlay Dashboard shortcut buttons, in priority order Home → Work → first
 * custom pinned place, skipping favorites that aren't set. CarPlay shows at
 * most two buttons, so only the first two are sent.
 */
function dashboardShortcutItems(): CarPlayDashboardShortcut[] {
  const favorites = getFavorites();
  const firstOfKind = (kind: FavoriteKind): FavoriteLocation | undefined =>
    favorites.find((favorite) => favorite.kind === kind);
  const ordered = [firstOfKind('home'), firstOfKind('work'), firstOfKind('pin')].filter(
    (favorite): favorite is FavoriteLocation => favorite != null,
  );
  return ordered.slice(0, 2).map((favorite) => ({
    id: favorite.id,
    kind: favorite.kind,
    title: favorite.label,
    subtitle: favorite.entry.text,
  }));
}

/** Pushes the Dashboard shortcut card (Home / Work / first custom place). */
function pushDashboardShortcuts(): void {
  if (!connected) return;
  CarPlay.updateDashboardShortcuts(dashboardShortcutItems());
}

/**
 * Pre-search list, Apple Maps style: a "Pinned" section (Home → Work → pins,
 * matching `favoritesService`'s ordering) followed by a "Recents" section
 * built from the phone's search history. `kind` drives the row icon; `section`
 * groups rows under headers on the native side.
 */
function emptyQueryResults(): CarPlaySearchResult[] {
  const pinned: CarPlaySearchResult[] = getFavorites().map((favorite) => ({
    name: favorite.label,
    subtitle: favorite.kind === 'home' ? 'Close by' : favorite.entry.text,
    lat: favorite.entry.lat,
    lng: favorite.entry.lng,
    kind: favorite.kind,
    section: 'pinned',
  }));

  const recents: CarPlaySearchResult[] = getSearchHistory().map((entry) => {
    const region = [entry.entry.city, entry.entry.state].filter(Boolean).join(', ');
    return {
      name: entry.entry.text,
      subtitle: region || entry.query || 'Recent',
      lat: entry.entry.lat,
      lng: entry.entry.lng,
      kind: 'recent',
      section: 'recent',
    };
  });

  return [...pinned, ...recents];
}

/** How long a one-shot GPS fix may hold up a CarPlay-initiated route. */
const ROUTE_ORIGIN_FIX_TIMEOUT_MS = 4000;

/** Resolves with `null` when `promise` doesn't settle within `ms` (timer cleared). */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

/**
 * Route origin for CarPlay destinations: the live navigation position while
 * driving, otherwise the driver's GPS fix, falling back to the phone's map
 * viewport. Mirrors the phone, which never routes from a panned map centre.
 *
 * A locked phone can take a long time to answer a one-shot fix request (and
 * without "Always" it may never answer while backgrounded), so prefer the
 * cached CarPlay fix / OS last-known fix and bound the fresh request — a
 * Dashboard Home/Work tap must not hang waiting for GPS.
 */
async function resolveRouteOrigin(): Promise<{ lat: number; lng: number }> {
  const navPosition = useNavigationTrackingStore.getState().navPosition;
  if (navPosition != null) return { lat: navPosition[1], lng: navPosition[0] };
  // Idle-map follow / search / Locate already cached a recent fix.
  if (carPlayUserLocation) return carPlayUserLocation;
  try {
    const { status } = await Location.getForegroundPermissionsAsync();
    if (status === 'granted') {
      const last = await Location.getLastKnownPositionAsync();
      if (last) {
        carPlayUserLocation = { lat: last.coords.latitude, lng: last.coords.longitude };
        return carPlayUserLocation;
      }
      const current = await withTimeout(
        Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }),
        ROUTE_ORIGIN_FIX_TIMEOUT_MS,
      );
      if (current) {
        carPlayUserLocation = { lat: current.coords.latitude, lng: current.coords.longitude };
        return carPlayUserLocation;
      }
    }
  } catch {
    // Fall through to the viewport.
  }
  const { viewport } = useMapStore.getState();
  return { lat: viewport.lat, lng: viewport.lng };
}

async function onSearchResultSelected(result: { name?: string; lat?: number; lng?: number }) {
  if (!connected) return;

  const point = toLatLng(result.lat, result.lng);
  const name = result.name ?? 'Destination';
  if (!point) {
    recordRejectedPayload('onSearchResultSelected');
    return;
  }
  const { lat, lng } = point;
  // Generation token: a route that lands after a disconnect, a trip end, or a
  // newer pick must not restart (or hijack) the drive.
  const generation = ++requestGeneration;
  const stale = () => generation !== requestGeneration || !connected;

  const origin = await resolveRouteOrigin();
  if (stale()) return;
  const prefs = useSettingsStore.getState().routePreferences;

  try {
    await ensureOfflineRoutingForPoints([origin, { lat, lng }]).catch(() => false);
    if (stale()) return;
    const routes = await computeRoute([origin, { lat, lng }], 'auto', {
      avoidTolls: prefs.avoidTolls,
      avoidHighways: prefs.avoidHighways,
      avoidFerries: prefs.avoidFerries,
      alternates: 2,
    });

    const rankedRoutes = await preferTurnManagedRoute(routes, 'auto');
    const route = rankedRoutes[0];
    if (!route || stale()) return;

    // Start at once: a destination picked on the head unit is the trip. A
    // route preview would leave the driver waiting on a Go tap they cannot
    // make from CarPlay.
    useNavigationStore
      .getState()
      .startNavigation(route, rankedRoutes.slice(1), { lat, lng, name }, 'auto');
  } catch {
    // Route computation failed — silently ignore on CarPlay
  }
}

/**
 * Adds a CarPlay search result as an intermediate stop on the active drive,
 * mirroring the phone's add-destination panel. Falls back to starting fresh
 * navigation when nothing is active.
 */
async function onSearchResultAddStop(result: { name?: string; lat?: number; lng?: number }) {
  if (!connected) return;

  const point = toLatLng(result.lat, result.lng);
  const name = result.name ?? 'Destination';
  if (!point) {
    recordRejectedPayload('onSearchResultAddStop');
    return;
  }
  const { lat, lng } = point;
  const generation = ++requestGeneration;
  const stale = () => generation !== requestGeneration || !connected;

  const nav = useNavigationStore.getState();
  if (
    !nav.isNavigating ||
    !isUsableRoute(nav.activeRoute) ||
    !isValidLatLng(nav.destination?.lat, nav.destination?.lng)
  ) {
    await onSearchResultSelected(result);
    return;
  }
  const destination = nav.destination as { lat: number; lng: number };

  // Origin from the live nav position (like the phone), GPS/viewport fallback.
  const origin = await resolveRouteOrigin();
  if (stale()) return;

  try {
    const prefs = useSettingsStore.getState().routePreferences;
    // Insert after the current target (index 1), matching the phone panel.
    const pendingWaypoints = (nav.waypoints ?? []).slice(nav.currentLegIndex);
    const newWaypoint = { lat, lng, name };
    if (pendingWaypoints.length > 0) {
      pendingWaypoints.splice(1, 0, newWaypoint);
    } else {
      pendingWaypoints.push(newWaypoint);
    }
    await ensureOfflineRoutingForPoints([
      origin,
      ...pendingWaypoints,
      { lat: destination.lat, lng: destination.lng },
    ]).catch(() => false);
    if (stale()) return;
    const routes = await computeRoute(
      [origin, ...pendingWaypoints, { lat: destination.lat, lng: destination.lng }],
      nav.costing,
      {
        avoidTolls: prefs.avoidTolls,
        avoidHighways: prefs.avoidHighways,
        avoidFerries: prefs.avoidFerries,
      },
    );
    const route = routes[0];
    if (!route || stale()) return;
    useNavigationStore.getState().addWaypointAndReplaceRoute(route, pendingWaypoints);
  } catch {
    // Route computation failed — silently ignore on CarPlay
  }
}

/**
 * Dev-only drive harness (see the `EXPO_PUBLIC_CARPLAY_SIMULATE` block in
 * {@link initCarPlay}). Waits for the simulator's first real fix (drive it with
 * `xcrun simctl location start`), then starts an ordinary navigation session to
 * a fixed downtown destination through the exact path a CarPlay search result
 * uses — real routing, real guidance, real store writes, real CarPlay payloads.
 * Never runs in a release build.
 */
async function startSimulatedDrive(): Promise<void> {
  // ~7 km south of Midtown, so guidance keeps running for minutes.
  const destination = { name: 'Exchange Place', lat: 40.7069, lng: -74.0113 };
  // The app launches before the playback has produced its first fix.
  await new Promise((resolve) => setTimeout(resolve, 8000));
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const origin = await resolveRouteOrigin();
    console.warn(
      `[CarPlayDiag] simulated drive attempt ${attempt} from ` +
        `${origin.lat.toFixed(5)},${origin.lng.toFixed(5)}`,
    );
    await onSearchResultSelected(destination);
    if (useNavigationStore.getState().isNavigating) {
      console.warn('[CarPlayDiag] simulated drive navigating');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
  console.warn('[CarPlayDiag] simulated drive: could not start a route');
}

function toCarPlayNavigationData(
  state: ReturnType<typeof useNavigationStore.getState>,
): CarPlayStartNavigationData | null {
  const route = state.activeRoute;
  const destination = state.destination;
  // Routes are not runtime-validated (OSRM can answer `geometry: ''`), so a
  // missing/undecodable polyline reads as "no route" instead of crashing the
  // native presenter or drawing a zero-length line.
  if (!isUsableRoute(route) || !isValidLatLng(destination?.lat, destination?.lng)) return null;
  if (decodePolyline(route.geometry).length < 2) return null;
  const validDestination = destination as NonNullable<typeof destination>;

  return {
    destinationName: validDestination.name ?? 'Destination',
    destinationLat: validDestination.lat,
    destinationLng: validDestination.lng,
    encodedPolyline: route.geometry,
    // Phone route-preview summary so units/order match the phone exactly.
    routeSummary: formatCarPlayRouteSummary(
      route.summary.distanceMeters,
      route.summary.durationSeconds,
    ),
    useMetric: useSettingsStore.getState().useMetric,
    maneuvers: route.legs.flatMap((leg) =>
      (Array.isArray(leg.maneuvers) ? leg.maneuvers : [])
        .filter((maneuver) => maneuver != null)
        .map((maneuver) => ({
          instruction: maneuver.instruction,
          // Phone-banner text; the native side prefers it for display.
          displayInstruction: maneuver.verbalPreTransition || maneuver.instruction,
          maneuverType: maneuver.type,
          distanceMeters: Number.isFinite(maneuver.distanceMeters) ? maneuver.distanceMeters : 0,
          durationSeconds: Number.isFinite(maneuver.durationSeconds) ? maneuver.durationSeconds : 0,
          hasLaneGuidance: maneuver.laneGuidance != null,
        })),
    ),
  };
}
