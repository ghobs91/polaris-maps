import React, { useMemo, useState, useEffect, useRef, useCallback } from 'react';
import { View, Text, StyleSheet, Pressable, Alert, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter } from 'expo-router';
import * as Location from 'expo-location';
import * as ScreenOrientation from 'expo-screen-orientation';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { MapView, NAVIGATION_PUCK_SCREEN_FRACTION } from '@/components/map/MapView';
import type { MapViewHandle } from '@/components/map/MapView';
import { NextTurnBanner, NavigationHud, FasterRouteBanner } from '@/components/navigation';
import { RoutingTierBadge } from '@/components/navigation/RoutingTierBadge';
import { TrafficCoverageBadge } from '@/components/map/TrafficCoverageBadge';
import { EtaTrafficDiagnostic } from '@/components/navigation/EtaTrafficDiagnostic';
import { AddDestinationPanel } from '@/components/navigation/AddDestinationPanel';
import { IncidentReportPanel } from '@/components/navigation/IncidentReportPanel';
import { IncidentAheadBanner } from '@/components/navigation/IncidentAheadBanner';
import type { UnifiedSearchResult } from '@/services/search/unifiedSearch';
import { useNavigationStore, type Waypoint } from '@/stores/navigationStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { spacing, typography, borderRadius } from '@/constants/theme';
import { useTheme } from '@/contexts/ThemeContext';
import { decodePolyline } from '@/utils/polyline';
import { buildUpcomingStops, buildNextStop, moveStop, removeStop } from '@/utils/navigationStops';
import { guidanceManeuverIndex, currentRoadName } from '@/utils/navigationManeuvers';
import { computeBearing, angleDifferenceDeg, routeBearingAt } from '@/utils/routeSnap';
import { computeRoute } from '@/services/routing/routingService';
import { buildRouteAlternatives } from '@/services/routing/routeAlternatives';
import { navigationModeCapabilities, navigationModeForCosting } from '@/utils/navigationMode';
import { ArrivalSummary } from '@/components/navigation/ArrivalSummary';
import { SpeedCluster } from '@/components/navigation/SpeedCluster';
import { CurrentRoadPill } from '@/components/navigation/CurrentRoadPill';
import { NavigationStepsList } from '@/components/navigation/NavigationStepsList';
import { NavigationDirectionsFeed } from '@/components/navigation/NavigationDirectionsFeed';
import { CarPlayNavigationCompanion } from '@/components/navigation/CarPlayNavigationCompanion';
import { captureBandHeight } from '@/components/imagery/captureBand';
import {
  CAPTURE_SPLIT_LEFT_PERCENT,
  shouldUseSplitCapture,
} from '@/components/imagery/captureLayout';
import { useCarPlayStore } from '@/stores/carPlayStore';
import { OverSpeedMonitor, resolveSpeedLimitMph } from '@/services/navigation/speedAlerts';
import { useSpeedLimitSignFallback } from '@/hooks/useSpeedLimitSignFallback';
import { useDrivingSide } from '@/hooks/useDrivingSide';
import { MAPILLARY_SPEED_LIMIT_ATTRIBUTION } from '@/services/speedLimits/mapillarySpeedSigns';
import { formatDuration } from '@/utils/units';
import {
  processFix,
  getAnchor,
  getGpsSegmentIndex,
  getRouteCoords,
  advanceAlongRoute,
  distToIndex,
  isWrongWayDriving,
  isOffRouteActive,
  getGpsCourse,
  getGpsSpeed,
} from '@/services/navigation/trackingService';
import { markForegroundInterpolationTick } from '@/services/navigation/foregroundActivity';
import { logDiagnostic } from '@/services/diagnostics/diagnosticsLog';
import { useNavigationTrackingStore } from '@/stores/navigationTrackingStore';
import { useStreetViewCaptureStore } from '@/stores/streetViewCaptureStore';
import { useDashCamStore } from '@/stores/dashCamStore';
import { endStreetViewSession, requestStreetViewStart } from '@/services/imagery/streetViewSession';
import { requestDashCamStart, stopDashCam } from '@/services/dashcam/dashCamSession';
import { useTrafficEta } from '@/hooks/useTrafficEta';
import { useNavigationTrafficRefresh } from '@/hooks/useNavigationTrafficRefresh';
import { useLiveActivity } from '@/hooks/useLiveActivity';
import { repeatLastAnnouncement, stopNavigationSpeech } from '@/services/tts';
import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import { GlassView } from '@/components/common/GlassView';
import * as Haptics from 'expo-haptics';

export default function NavigationScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { colors } = useTheme();
  const styles = useMemo(() => createStyles(colors), [colors]);
  const activeRoute = useNavigationStore((s) => s.activeRoute);
  const currentManeuver = useNavigationStore((s) => s.currentManeuver);
  const currentStepIndex = useNavigationStore((s) => s.currentStepIndex);
  const etaSeconds = useNavigationStore((s) => s.etaSeconds);
  const trafficEtaSeconds = useNavigationStore((s) => s.trafficEtaSeconds);
  const remainingDistanceMeters = useNavigationStore((s) => s.remainingDistanceMeters);
  const isNavigating = useNavigationStore((s) => s.isNavigating);
  const stopNavigation = useNavigationStore((s) => s.stopNavigation);
  const waypoints = useNavigationStore((s) => s.waypoints);
  const currentLegIndex = useNavigationStore((s) => s.currentLegIndex);
  const advanceLeg = useNavigationStore((s) => s.advanceLeg);
  const costing = useNavigationStore((s) => s.costing);
  // Automotive-only guidance widgets are hidden for walk/bike/transit modes.
  const modeCapabilities = navigationModeCapabilities(navigationModeForCosting(costing));
  const destination = useNavigationStore((s) => s.destination);
  const isRerouting = useNavigationStore((s) => s.isRerouting);
  const hasDeviated = useNavigationStore((s) => s.hasDeviated);
  const addWaypointAndReplaceRoute = useNavigationStore((s) => s.addWaypointAndReplaceRoute);
  const alternateRoutes = useNavigationStore((s) => s.alternateRoutes);
  const switchToAlternate = useNavigationStore((s) => s.switchToAlternate);
  const muted = useNavigationStore((s) => s.muted);
  const setMuted = useNavigationStore((s) => s.setMuted);
  const hasArrived = useNavigationStore((s) => s.hasArrived);
  const streetViewSession = useStreetViewCaptureStore((s) => s.session);
  const dashRecording = useDashCamStore((s) => s.recording);
  const dashCamEnabled = useSettingsStore((s) => s.dashCam.enabled);
  const devMode = useSettingsStore((s) => s.devMode);
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const capturing = Boolean(streetViewSession) || dashRecording;
  // Landscape + a live capture replaces the map with the directions/camera split.
  const splitCapture = shouldUseSplitCapture({
    width: windowWidth,
    height: windowHeight,
    capturing,
  });
  // While the live camera owns the bottom quarter of the screen, the driving
  // HUD moves above it instead of being covered.
  const bandHeight = capturing ? captureBandHeight(windowHeight) : 0;
  const bottomAnchor = bandHeight > 0 ? bandHeight : insets.bottom;
  // The rail is 52pt per action; the full stack would reach into the turn
  // banner once the camera band lifts it. While capturing, keep the two camera
  // actions (so the other capture mode can still be started or stopped) plus
  // mute, and drop the secondary actions.
  const compactRail = bandHeight > 0;
  // While CarPlay is attached the car screen drives the map; the phone becomes
  // the companion (step list + add-stop search), like Apple Maps.
  const carPlayConnected = useCarPlayStore((s) => s.connected);

  // Keep the screen awake while actively navigating (like Apple/Google Maps)
  useEffect(() => {
    if (isNavigating) {
      activateKeepAwakeAsync('navigation');
    } else {
      deactivateKeepAwake('navigation');
    }
    return () => {
      deactivateKeepAwake('navigation');
    };
  }, [isNavigating]);

  // The navigation screen is the only surface allowed to rotate; the root
  // layout keeps the rest of the app portrait. Both portrait and landscape are
  // allowed here so the driver can turn the phone sideways for capture.
  useFocusEffect(
    useCallback(() => {
      void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.DEFAULT).catch(() => {});
      return () => {
        void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(
          () => {},
        );
      };
    }, []),
  );

  // Track previous navigation state so we can detect when it ends
  const wasNavigating = useRef(false);
  useEffect(() => {
    if (wasNavigating.current && !isNavigating) {
      stopNavigationSpeech();
      router.replace('/(tabs)');
    }
    wasNavigating.current = isNavigating;
  }, [isNavigating, router]);

  // Recompute traffic-adjusted ETA when route or traffic data changes
  useTrafficEta();

  // Start/stop periodic traffic refresh based on navigation state
  useNavigationTrafficRefresh();

  // Manage iOS Live Activity (Dynamic Island) while navigating
  useLiveActivity();

  // The "starting navigation" prompt is owned by the global navigationVoice
  // service (initialized in the root layout), which also covers trips started
  // from CarPlay when this screen is never mounted. Announcing it here too
  // reset the dedupe and spoke it twice.

  // Haptic feedback at turn points — success at the destination, medium on turns.
  const prevStepIndexRef = useRef<number | null>(null);
  useEffect(() => {
    if (!isNavigating || !currentManeuver) return;
    if (prevStepIndexRef.current === currentStepIndex) return;
    prevStepIndexRef.current = currentStepIndex;
    if (currentManeuver.type === 'destination') {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    } else {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    }
  }, [isNavigating, currentStepIndex, currentManeuver]);

  useEffect(() => {
    if (!isNavigating) prevStepIndexRef.current = null;
  }, [isNavigating]);

  // Live nav position/bearing/distance-to-turn live in a shared store so the
  // headless background location task can keep them updated while this UI is
  // backgrounded (see trackingService).
  const navPosition = useNavigationTrackingStore((s) => s.navPosition);
  const navBearing = useNavigationTrackingStore((s) => s.navBearing);
  const distanceToTurn = useNavigationTrackingStore((s) => s.distanceToTurn);
  // True while the managed background location session drives fixes; when
  // false (or until it starts) the screen runs its own foreground watcher.
  const backgroundSessionActive = useNavigationTrackingStore((s) => s.backgroundSessionActive);

  // Mapillary sign detections, for roads the routing engine has no `maxspeed`
  // for. Silent unless a token and a downloaded region can supply a unit.
  const signLimitMph = useSpeedLimitSignFallback(isNavigating && modeCapabilities.speedLimit);
  // Left/right-hand traffic for roundabout + U-turn glyphs (Overture divisions).
  const drivingSide = useDrivingSide(isNavigating);
  // The over-speed sampler runs on a timer outside render, so it reads the
  // fallback through a ref rather than recomputing the whole route each second.
  const signLimitRef = useRef<number | null>(null);
  useEffect(() => {
    signLimitRef.current = signLimitMph;
  }, [signLimitMph]);

  // Voice guidance (start, advance-distance ladder, off-route/reroute, arrival)
  // is owned by the global navigationVoice service, which also covers trips
  // started from CarPlay while this screen is never mounted.

  // Reset the arrival summary when a navigation session starts or ends.
  // Detection, waypoint advance, and auto-end live in the headless
  // arrivalCoordinator so they run on every surface, not only while mounted.
  useEffect(() => {
    setShowArrival(false);
    if (isNavigating) startedAtRef.current = Date.now();
  }, [isNavigating]);

  // Present the arrival summary + haptic when the coordinator declares arrival.
  useEffect(() => {
    if (!isNavigating || !hasArrived) return;
    setShowArrival(true);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  }, [isNavigating, hasArrived]);

  // Waypoint reached haptic: the coordinator advances the leg, so a leg-index
  // increase is the visible edge.
  const prevLegIndexRef = useRef(currentLegIndex);
  useEffect(() => {
    if (isNavigating && currentLegIndex > prevLegIndexRef.current) {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    }
    prevLegIndexRef.current = currentLegIndex;
  }, [isNavigating, currentLegIndex]);

  // Current speed + over-speed alert (driving only), sampled once a second.
  useEffect(() => {
    if (!isNavigating || !modeCapabilities.speedometer) {
      setCurrentSpeedMph(null);
      setIsOverSpeed(false);
      overSpeedRef.current.reset();
      wasOverSpeedRef.current = false;
      return;
    }
    const tick = () => {
      const mps = getGpsSpeed();
      const mph = Number.isFinite(mps) ? mps * 2.23694 : 0;
      setCurrentSpeedMph(mph >= 1 ? mph : null);
      const navState = useNavigationStore.getState();
      const maneuvers = navState.activeRoute?.legs.flatMap((l) => l.maneuvers) ?? [];
      const limit =
        resolveSpeedLimitMph(maneuvers, navState.currentStepIndex) ?? signLimitRef.current;
      const over = overSpeedRef.current.update(mph, limit);
      if (over && !wasOverSpeedRef.current) {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      }
      wasOverSpeedRef.current = over;
      setIsOverSpeed(over);
    };
    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [isNavigating, modeCapabilities.speedometer]);

  // Camera follow state — breaks when user pans/zooms, restored by re-center button
  const [followCamera, setFollowCamera] = useState(true);
  const [showAddDestination, setShowAddDestination] = useState(false);
  const [showIncidentReport, setShowIncidentReport] = useState(false);
  const [hudExpanded, setHudExpanded] = useState(false);
  const [showArrival, setShowArrival] = useState(false);
  const [showSteps, setShowSteps] = useState(false);
  const [currentSpeedMph, setCurrentSpeedMph] = useState<number | null>(null);
  const [isOverSpeed, setIsOverSpeed] = useState(false);
  const overSpeedRef = useRef(new OverSpeedMonitor());
  const wasOverSpeedRef = useRef(false);
  const startedAtRef = useRef<number | null>(null);
  const mapRef = useRef<MapViewHandle>(null);
  const navPositionRef = useRef<[number, number] | null>(null);
  navPositionRef.current = navPosition;

  const handleFollowCameraChange = useCallback((following: boolean) => {
    setFollowCamera(following);
  }, []);

  const handleRecenter = useCallback(() => {
    setFollowCamera(true);
    const pos = navPositionRef.current;
    if (pos && mapRef.current) {
      mapRef.current.flyTo(pos[1], pos[0], 17);
    }
  }, []);

  const handleOpenAddDestination = useCallback(() => {
    setShowAddDestination(true);
  }, []);

  const handleCloseAddDestination = useCallback(() => {
    setShowAddDestination(false);
    // The search overview broke camera follow; resume the guidance view.
    setFollowCamera(true);
  }, []);

  // Search submitted in the add-stop panel: release camera follow so the
  // route-overview fit isn't yanked back to the chevron on the next GPS tick.
  // The Re-center button appears so the user can resume follow mode.
  const handleShowSearchResultsOnMap = useCallback(() => {
    setFollowCamera(false);
  }, []);

  // Recompute the route from the live position through the given pending stops
  // to the destination, then swap it in. Shared by add/remove/reorder actions.
  const rerouteFromStops = useCallback(
    async (pending: Waypoint[]) => {
      const pos = navPositionRef.current;
      if (!pos || !destination) return;
      const routeWaypoints = [
        { lat: pos[1], lng: pos[0] },
        ...pending,
        { lat: destination.lat, lng: destination.lng },
      ];
      try {
        const prefs = useSettingsStore.getState().routePreferences;
        const routes = await computeRoute(routeWaypoints, costing, {
          avoidTolls: prefs.avoidTolls,
          avoidHighways: prefs.avoidHighways,
          avoidFerries: prefs.avoidFerries,
        });
        if (routes.length > 0) {
          addWaypointAndReplaceRoute(routes[0], pending);
        }
      } catch {
        // Keep the existing route when recomputing fails
      }
    },
    [destination, costing, addWaypointAndReplaceRoute],
  );

  const handleSelectDestination = useCallback(
    async (result: UnifiedSearchResult) => {
      // Insert the new stop after the current target (index 1), or append if none
      const pendingWaypoints = waypoints.slice(currentLegIndex);
      const newWaypoint = { lat: result.lat, lng: result.lng, name: result.name };
      if (pendingWaypoints.length > 0) {
        pendingWaypoints.splice(1, 0, newWaypoint);
      } else {
        pendingWaypoints.push(newWaypoint);
      }

      await rerouteFromStops(pendingWaypoints);
      setShowAddDestination(false);
      // Resume the guidance view now that the stop is on the route.
      setFollowCamera(true);
    },
    [waypoints, currentLegIndex, rerouteFromStops],
  );

  const handleRemoveStop = useCallback(
    (waypointIndex: number) => {
      const pending = waypoints.slice(currentLegIndex);
      const offset = waypointIndex - currentLegIndex;
      if (offset < 0 || offset >= pending.length) return;
      void rerouteFromStops(removeStop(pending, offset));
    },
    [waypoints, currentLegIndex, rerouteFromStops],
  );

  const handleMoveStop = useCallback(
    (waypointIndex: number, direction: -1 | 1) => {
      const pending = waypoints.slice(currentLegIndex);
      const offset = waypointIndex - currentLegIndex;
      if (offset < 0 || offset >= pending.length) return;
      const reordered = moveStop(pending, offset, direction);
      if (reordered === pending) return;
      void rerouteFromStops(reordered);
    },
    [waypoints, currentLegIndex, rerouteFromStops],
  );

  // Expanded-HUD stop clocks share the ETA card's traffic factor so the sheet
  // cannot quote a shorter time than the number above it.
  const stopTrafficScale =
    trafficEtaSeconds != null && activeRoute != null && activeRoute.summary.durationSeconds > 0
      ? trafficEtaSeconds / activeRoute.summary.durationSeconds
      : 1;

  const upcomingStops = useMemo(
    () =>
      buildUpcomingStops(
        activeRoute,
        waypoints,
        currentLegIndex,
        destination,
        remainingDistanceMeters,
        stopTrafficScale,
      ),
    [
      activeRoute,
      waypoints,
      currentLegIndex,
      destination,
      remainingDistanceMeters,
      stopTrafficScale,
    ],
  );

  const nextStop = useMemo(
    () => buildNextStop(activeRoute, waypoints, currentLegIndex, remainingDistanceMeters),
    [activeRoute, waypoints, currentLegIndex, remainingDistanceMeters],
  );

  // Coordinate of the next maneuver, passed to the map so the occlusion pass
  // keeps the approach to an upcoming turn visible even when it is a bit
  // beyond the normal look-ahead.
  const upcomingTurnCoordinate = useMemo<[number, number] | null>(() => {
    if (!activeRoute) return null;
    const maneuvers = activeRoute.legs.flatMap((leg) => leg.maneuvers);
    const guidanceIndex = guidanceManeuverIndex(currentStepIndex, maneuvers);
    const upcoming = maneuvers[guidanceIndex] ?? currentManeuver;
    if (!upcoming) return null;
    const coordinates = decodePolyline(activeRoute.geometry);
    if (coordinates.length === 0) return null;
    const index = Math.max(0, Math.min(coordinates.length - 1, upcoming.beginShapeIndex));
    const coordinate = coordinates[index];
    return coordinate ? [coordinate[0], coordinate[1]] : null;
  }, [activeRoute, currentStepIndex, currentManeuver]);

  // Initialize navPosition from the route start so the chevron appears immediately
  useEffect(() => {
    if (isNavigating && activeRoute && !navPosition) {
      const coords = decodePolyline(activeRoute.geometry);
      if (coords.length >= 2) {
        const tracking = useNavigationTrackingStore.getState();
        tracking.setNavPosition(coords[0]);
        tracking.setNavBearing(computeBearing(coords[0], coords[1]));
      }
    }
  }, [isNavigating, activeRoute, navPosition]);

  // Resume follow mode at the start of every trip. This screen stays mounted
  // between trips, so a pan during the previous one left the camera parked
  // off-route for the whole next trip until the driver tapped re-center.
  useEffect(() => {
    if (isNavigating) setFollowCamera(true);
  }, [isNavigating]);

  // Rounded grid cell (~11 m) so the add-stop panel doesn't see a new search
  // center object on every GPS tick (it would restart detour math endlessly).
  // The string is referentially stable until the user moves to a new cell.
  const searchCenterCell = navPosition
    ? `${Math.round(navPosition[1] * 1e4)},${Math.round(navPosition[0] * 1e4)}`
    : 'none';
  const searchCenter = useMemo(() => {
    if (searchCenterCell === 'none') return { lat: 0, lng: 0 };
    const [latE4, lngE4] = searchCenterCell.split(',').map(Number);
    return { lat: latE4 / 1e4, lng: lngE4 / 1e4 };
  }, [searchCenterCell]);

  // Low-pass filtered bearing so turns animate smoothly rather than snapping.
  const smoothBearingRef = useRef(0);
  const interpolationRafRef = useRef<number | null>(null);
  /** Monotonic id for each published live state (CarPlay duplicate-push skip). */
  const publishIdRef = useRef(0);

  // Live GPS tracking: the shared trackingService pipeline (trackingService)
  // processes every fix — foreground watcher or headless background task —
  // updating navigationStore + navigationTrackingStore. This loop only does
  // presentation work: dead-reckoning interpolation between GPS ticks at
  // ~60fps for Google/Apple-Maps-style gliding.
  //
  // The pipeline itself is started by `backgroundSessionCoordinator` (which
  // owns the navigation lifecycle globally) rather than here, so trips started
  // from CarPlay or any other surface track even when this screen is unmounted.
  useEffect(() => {
    if (!isNavigating || !activeRoute) return;

    if (getRouteCoords().length < 2) return;

    const allManeuvers = activeRoute.legs.flatMap((l) => l.maneuvers);
    let subscription: Location.LocationSubscription | null = null;

    // Helper: shortest signed angle delta in [-180, 180].
    const shortestAngleDelta = (from: number, to: number) => ((to - from + 540) % 360) - 180;

    // Helper: interpolate between two angles along the shortest path.
    const interpolateBearing = (from: number, to: number, t: number) =>
      (from + shortestAngleDelta(from, to) * t + 360) % 360;

    // Bearing interpolation state.
    const BEARING_DURATION_MS = 200;
    let bearingTarget = smoothBearingRef.current;
    let bearingStart = smoothBearingRef.current;
    let bearingStartTime = performance.now();

    const interpolateFrame = (now: number) => {
      // Heartbeat for the shared tracking pipeline: while this display-driven
      // loop is ticking it owns the published live state. It stops with the
      // phone display (locking the phone, even with CarPlay attached), and
      // `processFix` then publishes from the GPS fixes instead.
      markForegroundInterpolationTick();
      const anchor = getAnchor();
      const trackingStore = useNavigationTrackingStore.getState();
      // Read the tracked geometry live every frame: after a reroute the
      // tracker adopts the new route (see trackingService) while this
      // closure would otherwise keep gliding along the old polyline and
      // immediately report off-route again (reroute loop).
      const coords = getRouteCoords();
      if (anchor && coords.length >= 2) {
        const elapsed = Math.min((now - anchor.time) / 1000, 2.0); // cap at 2s

        let curPos: [number, number];
        let curSegIdx: number;

        // While off-route the anchor already holds LIVE GPS (see
        // trackingService): never project it forward along the stale route —
        // that glides the puck down the original road while the car drives
        // away and feeds the rerouter a stale origin.
        const offRoute = isOffRouteActive();
        const deviated = useNavigationStore.getState().hasDeviated;
        const freezeForOffRoute = offRoute || deviated;

        if (anchor.speedMps > 0.3 && elapsed > 0 && !freezeForOffRoute) {
          // When driving the wrong way the route bearing points opposite the
          // car: point the puck along the real GPS course and hold the
          // GPS-snapped position instead of gliding forward along the route
          // (which reads as driving backwards).
          const gpsCourse = getGpsCourse();
          // Bounds-guarded read: a reroute that shortens the route leaves
          // `anchor.segIdx` past the end, and this frame runs from a native
          // RAF callback where a throw is fatal in a release build.
          const routeBearingGuess = routeBearingAt(coords, anchor.segIdx);
          const gpsDisagrees =
            gpsCourse != null &&
            (isWrongWayDriving() ||
              (routeBearingGuess !== null &&
                angleDifferenceDeg(routeBearingGuess, gpsCourse) > 90));
          if (gpsDisagrees && gpsCourse != null) {
            curPos = anchor.pos;
            curSegIdx = anchor.segIdx;
            if (Math.abs(shortestAngleDelta(bearingTarget, gpsCourse)) > 0.5) {
              bearingStart = smoothBearingRef.current;
              bearingTarget = gpsCourse;
              bearingStartTime = now;
            }
          } else {
            [curPos, curSegIdx] = advanceAlongRoute(
              anchor.pos,
              anchor.segIdx,
              anchor.speedMps * elapsed,
            );
            // Compute the route bearing and smoothly interpolate toward it.
            // Uses shortest-path interpolation over BEARING_DURATION_MS so
            // turns animate naturally without a visible snap.
            // Only restart interpolation when the target changes meaningfully
            // (>0.5°) to avoid micro-restarts from floating-point drift.
            const rawBearing = routeBearingAt(coords, curSegIdx);
            if (
              rawBearing !== null &&
              Math.abs(shortestAngleDelta(bearingTarget, rawBearing)) > 0.5
            ) {
              bearingStart = smoothBearingRef.current;
              bearingTarget = rawBearing;
              bearingStartTime = now;
            }
          }
          const t = Math.min((now - bearingStartTime) / BEARING_DURATION_MS, 1.0);
          smoothBearingRef.current = interpolateBearing(bearingStart, bearingTarget, t);
        } else {
          // Stationary, or frozen while off-route — hold at anchor position
          // (live GPS when deviated). Point the puck along the real GPS
          // course when moving so it doesn't keep the old route bearing.
          curPos = anchor.pos;
          curSegIdx = anchor.segIdx;
          if (freezeForOffRoute) {
            const gpsCourse = getGpsCourse();
            if (gpsCourse != null) {
              if (Math.abs(shortestAngleDelta(bearingTarget, gpsCourse)) > 0.5) {
                bearingStart = smoothBearingRef.current;
                bearingTarget = gpsCourse;
                bearingStartTime = now;
              }
              const t = Math.min((now - bearingStartTime) / BEARING_DURATION_MS, 1.0);
              smoothBearingRef.current = interpolateBearing(bearingStart, bearingTarget, t);
            }
          }
        }

        // Advance maneuver step when the GPS-confirmed position crosses
        // the next step's shape boundary. Using the GPS-verified segment
        // index prevents the DR-extrapolated segment index, which can drift
        // ahead of the true position, from triggering premature step advances
        // when consecutive maneuvers have close beginShapeIndex values.
        const store = useNavigationStore.getState();
        const nextStepIdx = store.currentStepIndex + 1;
        if (
          nextStepIdx < allManeuvers.length &&
          getGpsSegmentIndex() >= allManeuvers[nextStepIdx].beginShapeIndex
        ) {
          store.advanceStep();
        }

        // Compute live remaining distance to the end of the current step so the
        // banner counts down continuously rather than showing a fixed value.
        const liveStepIndex = useNavigationStore.getState().currentStepIndex;
        const stepEndIdx = Math.min(
          allManeuvers[liveStepIndex]?.endShapeIndex ?? coords.length - 1,
          coords.length - 1,
        );
        // Publish atomically so CarPlay never sees a new position paired with
        // the previous bearing (which makes the puck jitter). Speed + publish
        // id travel along so CarPlay's native coast-glide and duplicate-push
        // skip work identically for both writers (this loop and processFix).
        publishIdRef.current += 1;
        trackingStore.setLiveState(
          curPos,
          smoothBearingRef.current,
          distToIndex(curPos, curSegIdx, stepEndIdx),
          anchor.speedMps,
          publishIdRef.current,
        );
      }
    };

    /**
     * RAF driver for {@link interpolateFrame}.
     *
     * Two hard requirements make this wrapper necessary:
     *  - the frame reads the live route every tick and a reroute can invalidate
     *    an index mid-drive, so a throw would escape into the native
     *    `requestAnimationFrame` callback — fatal in a release build;
     *  - the re-arm must happen even when a frame fails, otherwise the puck
     *    freezes for the rest of the drive.
     */
    const interpolate = (now: number) => {
      try {
        interpolateFrame(now);
      } catch (error) {
        logDiagnostic('navigation', 'error', 'interpolation frame failed', {
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        interpolationRafRef.current = requestAnimationFrame(interpolate);
      }
    };

    interpolationRafRef.current = requestAnimationFrame(interpolate);

    // Foreground fallback watcher: runs until/unless the managed background
    // location session takes over delivering fixes (both feed processFix).
    // `watchPositionAsync` resolves asynchronously; if the effect is torn down
    // before it does (unmount, or `backgroundSessionActive` flipping), remove
    // the subscription immediately instead of leaking a live GPS watcher.
    let cancelled = false;
    if (!backgroundSessionActive) {
      (async () => {
        try {
          const sub = await Location.watchPositionAsync(
            {
              accuracy: Location.Accuracy.BestForNavigation,
              distanceInterval: 5,
              timeInterval: 1000,
            },
            (location) => {
              // Runs from the native location callback: the surrounding `try`
              // only covers the `await` above, so a throw here would reach the
              // bridge and terminate a release build. One malformed fix must
              // never kill the pipeline (mirrors the headless task).
              try {
                processFix(location);
              } catch (error) {
                logDiagnostic('navigation', 'error', 'foreground fix failed', {
                  message: error instanceof Error ? error.message : String(error),
                });
              }
            },
          );
          if (cancelled) {
            sub.remove();
            return;
          }
          subscription = sub;
        } catch {
          // Location unavailable/denied — the background session (if any) or a
          // later permission grant still drives the pipeline.
        }
      })();
    }

    return () => {
      cancelled = true;
      subscription?.remove();
      if (interpolationRafRef.current !== null) {
        cancelAnimationFrame(interpolationRafRef.current);
        interpolationRafRef.current = null;
      }
      smoothBearingRef.current = 0;
    };
  }, [isNavigating, activeRoute, backgroundSessionActive]);

  if (!isNavigating || !activeRoute) {
    return (
      <View style={[styles.empty, { paddingTop: insets.top }]}>
        <Text style={styles.emptyText}>No active navigation</Text>
        <Text style={styles.emptyHint}>
          Search for a destination and start a route. Driving routes can combine with transit via
          park-and-ride.
        </Text>
      </View>
    );
  }

  const allManeuvers = activeRoute.legs.flatMap((l) => l.maneuvers);
  // The store's step index is the segment the vehicle has already reached; the
  // live distance counts down to the next maneuver's begin, so that is what the
  // banner/voice must show (otherwise the instruction is one step behind).
  const guidanceIdx = guidanceManeuverIndex(currentStepIndex, allManeuvers);
  const guidance = allManeuvers[guidanceIdx] ?? currentManeuver;
  const following = allManeuvers[guidanceIdx + 1] ?? null;
  // Conversely the segment already reached is the road under the car, which is
  // what the map pill names — the banner is already announcing the next one.
  const currentRoad = currentRoadName(currentStepIndex, allManeuvers);
  // The posted limit belongs to the road under the car too, not the one being
  // announced. It holds forward across maneuvers that carry no `maxspeed`, so
  // the sign stays up for the whole trip instead of blinking out between zones.
  // When the route has no limit at all, a Mapillary detection nearby stands in.
  const routeSpeedLimitMph = modeCapabilities.speedLimit
    ? resolveSpeedLimitMph(allManeuvers, currentStepIndex)
    : null;
  const speedLimitMph = routeSpeedLimitMph ?? signLimitMph;
  // Credit is owed only when the rendered number is Mapillary's, not the
  // routing engine's (CC-BY-SA detections).
  const speedLimitAttribution =
    routeSpeedLimitMph == null && signLimitMph != null
      ? MAPILLARY_SPEED_LIMIT_ATTRIBUTION
      : undefined;

  // CarPlay companion: the car shows turn-by-turn guidance, so the phone keeps
  // the same route as a live overview (so an add-stop search can zoom out to
  // the options along it) with the step list and add-stop bar in a sheet.
  if (isNavigating && carPlayConnected) {
    return (
      <View style={styles.container}>
        {!splitCapture ? (
          <MapView
            ref={mapRef}
            routeGeometry={activeRoute.geometry}
            navigationMode={isNavigating}
            navPosition={navPosition}
            navBearing={navBearing}
            followCamera={followCamera}
            onFollowCameraChange={handleFollowCameraChange}
            destination={destination}
            remainingDistanceMeters={remainingDistanceMeters}
            upcomingTurnCoordinate={upcomingTurnCoordinate}
          />
        ) : null}

        {!splitCapture ? (
          <View
            style={[styles.bannerContainer, { top: insets.top + spacing.sm }]}
            pointerEvents="box-none"
          >
            <FasterRouteBanner />
          </View>
        ) : null}
        {splitCapture ? (
          <View style={styles.captureSplit}>
            <View style={styles.captureSplitLeft}>
              <CarPlayNavigationCompanion
                route={activeRoute}
                currentStepIndex={guidanceIdx}
                etaSeconds={etaSeconds}
                remainingDistanceMeters={remainingDistanceMeters}
                destinationName={destination?.name}
                nextStop={nextStop}
                split
                bottomInset={0}
                onAddStop={handleOpenAddDestination}
                onEnd={stopNavigation}
              />
            </View>
            <View style={styles.captureSplitRight} />
          </View>
        ) : (
          <View
            style={[
              styles.companionSheet,
              {
                bottom: bandHeight,
                paddingBottom: bandHeight > 0 ? 0 : insets.bottom,
              },
            ]}
          >
            <CarPlayNavigationCompanion
              route={activeRoute}
              currentStepIndex={guidanceIdx}
              etaSeconds={etaSeconds}
              remainingDistanceMeters={remainingDistanceMeters}
              destinationName={destination?.name}
              nextStop={nextStop}
              onAddStop={handleOpenAddDestination}
              onEnd={stopNavigation}
            />
          </View>
        )}

        <AddDestinationPanel
          visible={showAddDestination}
          onClose={handleCloseAddDestination}
          onSelect={handleSelectDestination}
          onShowOnMap={handleShowSearchResultsOnMap}
          searchCenter={searchCenter}
        />

        <IncidentReportPanel
          visible={showIncidentReport}
          onClose={() => setShowIncidentReport(false)}
          position={navPosition ?? [0, 0]}
        />

        {showArrival && destination && (
          <ArrivalSummary
            destinationName={destination.name}
            elapsedSeconds={
              startedAtRef.current ? Math.floor((Date.now() - startedAtRef.current) / 1000) : 0
            }
            distanceMeters={activeRoute?.summary.distanceMeters ?? 0}
            onDismiss={() => {
              setShowArrival(false);
              stopNavigation();
            }}
          />
        )}
      </View>
    );
  }

  // Landscape capture surface: directions feed on the left, live camera on the
  // right. CaptureHost draws the camera pane; the map and HUD are hidden so the
  // camera owns the capture surface, matching Mapillary's capture screen.
  if (splitCapture) {
    return (
      <View style={styles.container}>
        <View style={styles.captureSplit}>
          <View
            style={[
              styles.captureSplitLeft,
              {
                paddingTop: insets.top,
                paddingBottom: insets.bottom,
                paddingLeft: insets.left + 12,
              },
            ]}
          >
            <NavigationDirectionsFeed
              route={activeRoute}
              currentStepIndex={guidanceIdx}
              etaSeconds={etaSeconds}
              remainingDistanceMeters={remainingDistanceMeters}
              destinationName={destination?.name}
              onAddStop={handleOpenAddDestination}
              onEnd={stopNavigation}
              compact
            />
          </View>
          <View style={styles.captureSplitRight} />
        </View>

        <AddDestinationPanel
          visible={showAddDestination}
          onClose={handleCloseAddDestination}
          onSelect={handleSelectDestination}
          onShowOnMap={handleShowSearchResultsOnMap}
          searchCenter={searchCenter}
        />

        <IncidentReportPanel
          visible={showIncidentReport}
          onClose={() => setShowIncidentReport(false)}
          position={navPosition ?? [0, 0]}
        />

        {showArrival && destination && (
          <ArrivalSummary
            destinationName={destination.name}
            elapsedSeconds={
              startedAtRef.current ? Math.floor((Date.now() - startedAtRef.current) / 1000) : 0
            }
            distanceMeters={activeRoute?.summary.distanceMeters ?? 0}
            onDismiss={() => {
              setShowArrival(false);
              stopNavigation();
            }}
          />
        )}

        <NavigationStepsList
          visible={showSteps}
          route={activeRoute}
          currentStepIndex={guidanceIdx}
          onClose={() => setShowSteps(false)}
        />
      </View>
    );
  }

  return (
    <View style={styles.container}>
      {/* Full-screen map — tilted + heading-up when navigating */}
      <MapView
        ref={mapRef}
        routeGeometry={activeRoute.geometry}
        navigationMode={isNavigating}
        navPosition={navPosition}
        navBearing={navBearing}
        followCamera={followCamera}
        onFollowCameraChange={handleFollowCameraChange}
        destination={destination}
        remainingDistanceMeters={remainingDistanceMeters}
        upcomingTurnCoordinate={upcomingTurnCoordinate}
      />

      {/* The road under the car, floating just below the vehicle puck like
          Google/Apple Maps. Anchored to the camera's own puck fraction so it
          tracks the arrow instead of drifting when the padding changes. */}
      {!hudExpanded && (
        <View
          style={[styles.roadPillOverlay, { top: `${NAVIGATION_PUCK_SCREEN_FRACTION * 100}%` }]}
          pointerEvents="none"
        >
          <CurrentRoadPill roadName={currentRoad} />
        </View>
      )}

      {/* Turn banner + speed limit + lane guidance overlaid at top */}
      <View style={[styles.bannerContainer, { top: insets.top + spacing.sm }]}>
        {(isRerouting || hasDeviated) && (
          <View
            style={styles.rerouteBanner}
            accessibilityRole="alert"
            accessibilityLabel={isRerouting ? 'Rerouting' : 'Off route, rerouting'}
          >
            <Text style={styles.rerouteText}>
              {isRerouting ? 'Rerouting…' : 'Off route — rerouting…'}
            </Text>
            <Text style={styles.rerouteSub}>Using live GPS · auto-reroutes</Text>
          </View>
        )}
        <FasterRouteBanner />
        <IncidentAheadBanner />
        {devMode ? (
          <>
            <TrafficCoverageBadge />
            <View style={styles.devBadgeSpacer} />
            <EtaTrafficDiagnostic />
            <View style={styles.devBadgeSpacer} />
            <RoutingTierBadge />
          </>
        ) : null}

        {alternateRoutes.length > 0 && (
          <View style={styles.alternateRow}>
            {buildRouteAlternatives(activeRoute, alternateRoutes).map((option, idx) => {
              if (option.route === activeRoute) return null;
              return (
                <Pressable
                  key={`${idx}-${option.durationSeconds}`}
                  style={({ pressed }) => [styles.alternateChip, { opacity: pressed ? 0.8 : 1 }]}
                  onPress={() => {
                    switchToAlternate(option.route);
                    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={`Switch to alternate route, ${formatDuration(option.durationSeconds)}${
                    option.delaySeconds > 0 ? `, ${formatDuration(option.delaySeconds)} slower` : ''
                  }`}
                >
                  <Ionicons name="git-branch-outline" size={14} color="#fff" />
                  <Text style={styles.alternateChipText}>
                    {formatDuration(option.durationSeconds)}
                    {option.delaySeconds > 0 ? ` (+${formatDuration(option.delaySeconds)})` : ''}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        )}
        <View style={styles.bannerRow}>
          <View style={styles.bannerFlex}>
            <NextTurnBanner
              maneuver={guidance}
              nextManeuver={following}
              distanceToTurnMeters={distanceToTurn ?? undefined}
              laneGuidance={modeCapabilities.laneGuidance ? guidance?.laneGuidance : undefined}
              drivingSide={drivingSide}
            />
          </View>
        </View>
      </View>

      {/* Speed limit + current speed, on the band above the ETA bar. Hidden
          with the action rail while the stops sheet is expanded. */}
      {!hudExpanded && (
        <View style={[styles.bottomBand, { bottom: bottomAnchor + spacing.md + 110 }]}>
          {/* Gated on either capability so the sign survives if a future mode
              posts a limit without a speedometer. */}
          {(modeCapabilities.speedometer || modeCapabilities.speedLimit) && (
            <SpeedCluster
              speedLimitMph={speedLimitMph}
              speedMph={modeCapabilities.speedometer ? currentSpeedMph : null}
              over={isOverSpeed}
              attribution={speedLimitAttribution}
            />
          )}
        </View>
      )}

      {/* Expandable bottom HUD pinned above the safe area. */}
      <View style={[styles.etaContainer, { bottom: bottomAnchor + spacing.md }]}>
        <NavigationHud
          etaSeconds={etaSeconds}
          remainingDistanceMeters={remainingDistanceMeters}
          destinationName={destination?.name}
          nextStop={nextStop}
          upcomingStops={upcomingStops}
          onExit={stopNavigation}
          onAddStop={handleOpenAddDestination}
          onSkipStop={advanceLeg}
          onRemoveStop={handleRemoveStop}
          onMoveStop={handleMoveStop}
          onExpandedChange={setHudExpanded}
        />
      </View>

      {/* Right-side hovering action stack — hidden while the stops sheet is
          expanded. Re-center appears below Report when the camera is unfollowed. */}
      {!hudExpanded && (
        <View
          style={[styles.rightActions, { bottom: bottomAnchor + spacing.md + 110 }]}
          pointerEvents="box-none"
        >
          <Pressable
            style={({ pressed }) => [styles.actionFab, { opacity: pressed ? 0.85 : 1 }]}
            onPress={() => {
              if (streetViewSession) {
                void endStreetViewSession().catch((error) =>
                  Alert.alert(
                    'Could not stop capture',
                    error instanceof Error ? error.message : String(error),
                  ),
                );
              } else {
                void requestStreetViewStart('manual').catch((error) =>
                  Alert.alert(
                    'Could not start capture',
                    error instanceof Error ? error.message : String(error),
                  ),
                );
              }
            }}
            accessibilityLabel={
              streetViewSession ? 'Stop street imagery capture' : 'Capture street imagery'
            }
            accessibilityHint={
              streetViewSession
                ? 'Stops capture and opens the upload summary'
                : 'Captures street-level photos while you navigate'
            }
            accessibilityRole="button"
          >
            <GlassView material="regular" isInteractive style={styles.actionFabInner}>
              <MaterialCommunityIcons
                name="camera-marker"
                size={22}
                color={streetViewSession ? '#FF453A' : '#fff'}
              />
            </GlassView>
            {streetViewSession ? <View style={styles.fabActiveDot} /> : null}
          </Pressable>
          {dashCamEnabled ? (
            <Pressable
              style={({ pressed }) => [styles.actionFab, { opacity: pressed ? 0.85 : 1 }]}
              onPress={() => {
                if (dashRecording) {
                  stopDashCam();
                } else {
                  void requestDashCamStart().catch((error) =>
                    Alert.alert(
                      'Could not start the dash cam',
                      error instanceof Error ? error.message : String(error),
                    ),
                  );
                }
              }}
              accessibilityLabel={dashRecording ? 'Stop dash cam recording' : 'Start dash cam'}
              accessibilityHint={
                dashRecording
                  ? 'Stops recording and keeps the footage already captured'
                  : 'Continuously records the drive, keeping only the set amount of recent footage'
              }
              accessibilityRole="button"
            >
              <GlassView material="regular" isInteractive style={styles.actionFabInner}>
                <Ionicons name="videocam" size={22} color={dashRecording ? '#FF453A' : '#fff'} />
              </GlassView>
              {dashRecording ? <View style={styles.fabActiveDot} /> : null}
            </Pressable>
          ) : null}
          <Pressable
            style={({ pressed }) => [styles.actionFab, { opacity: pressed ? 0.85 : 1 }]}
            onPress={() => setMuted(!muted)}
            accessibilityLabel={muted ? 'Unmute voice guidance' : 'Mute voice guidance'}
            accessibilityRole="button"
          >
            <GlassView material="regular" isInteractive style={styles.actionFabInner}>
              <Ionicons name={muted ? 'volume-mute' : 'volume-high'} size={22} color="#fff" />
            </GlassView>
          </Pressable>
          {!compactRail ? (
            <>
              <Pressable
                style={({ pressed }) => [styles.actionFab, { opacity: pressed ? 0.85 : 1 }]}
                onPress={() => repeatLastAnnouncement()}
                accessibilityLabel="Repeat last instruction"
                accessibilityRole="button"
              >
                <GlassView material="regular" isInteractive style={styles.actionFabInner}>
                  <Ionicons name="refresh" size={22} color="#fff" />
                </GlassView>
              </Pressable>
              <Pressable
                style={({ pressed }) => [styles.actionFab, { opacity: pressed ? 0.85 : 1 }]}
                onPress={() => setShowSteps(true)}
                accessibilityLabel="Show steps"
                accessibilityHint="Show the full list of directions for this route"
                accessibilityRole="button"
              >
                <GlassView material="regular" isInteractive style={styles.actionFabInner}>
                  <Ionicons name="list" size={22} color="#fff" />
                </GlassView>
              </Pressable>
              <Pressable
                style={({ pressed }) => [styles.actionFab, { opacity: pressed ? 0.85 : 1 }]}
                onPress={() => setShowIncidentReport(true)}
                accessibilityLabel="Report incident"
                accessibilityHint="Report a traffic incident at your current location"
                accessibilityRole="button"
              >
                <GlassView material="regular" isInteractive style={styles.actionFabInner}>
                  <Ionicons name="alert-circle-outline" size={22} color="#fff" />
                </GlassView>
              </Pressable>
              {!followCamera && (
                <Pressable
                  style={({ pressed }) => [styles.actionFab, { opacity: pressed ? 0.85 : 1 }]}
                  onPress={handleRecenter}
                  accessibilityLabel="Re-center map"
                  accessibilityHint="Return the map view to your current location"
                  accessibilityRole="button"
                >
                  <GlassView material="regular" isInteractive style={styles.actionFabInner}>
                    <Ionicons name="navigate" size={22} color="#fff" />
                  </GlassView>
                </Pressable>
              )}
            </>
          ) : null}
        </View>
      )}

      {/* Add destination search panel */}
      <AddDestinationPanel
        visible={showAddDestination}
        onClose={handleCloseAddDestination}
        onSelect={handleSelectDestination}
        onShowOnMap={handleShowSearchResultsOnMap}
        searchCenter={searchCenter}
      />

      {/* Incident report panel */}
      <IncidentReportPanel
        visible={showIncidentReport}
        onClose={() => setShowIncidentReport(false)}
        position={navPosition ?? [0, 0]}
      />

      {showArrival && destination && (
        <ArrivalSummary
          destinationName={destination.name}
          elapsedSeconds={
            startedAtRef.current ? Math.floor((Date.now() - startedAtRef.current) / 1000) : 0
          }
          distanceMeters={activeRoute?.summary.distanceMeters ?? 0}
          onDismiss={() => {
            setShowArrival(false);
            stopNavigation();
          }}
        />
      )}

      <NavigationStepsList
        visible={showSteps}
        route={activeRoute}
        currentStepIndex={guidanceIdx}
        onClose={() => setShowSteps(false)}
      />
    </View>
  );
}

const createStyles = (colors: ReturnType<typeof useTheme>['colors']) =>
  StyleSheet.create({
    container: { flex: 1 },
    bannerContainer: {
      position: 'absolute',
      left: spacing.md,
      right: spacing.md,
    },
    alternateRow: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: spacing.xs,
      marginBottom: 8,
    },
    /** Gap between stacked developer-mode badges. */
    devBadgeSpacer: { height: 6 },
    alternateChip: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      backgroundColor: 'rgba(142,142,147,0.9)',
      borderRadius: 12,
      paddingVertical: 4,
      paddingHorizontal: 10,
    },
    alternateChipText: {
      color: '#fff',
      fontSize: 12,
      fontWeight: '600',
    },
    bannerRow: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing.sm,
    },
    bannerFlex: {
      flex: 1,
    },
    bottomBand: {
      position: 'absolute',
      left: spacing.md,
      // Clears the 52pt action rail on the right plus its gutter.
      right: spacing.md + 64,
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
    },
    roadPillOverlay: {
      position: 'absolute',
      left: spacing.md,
      right: spacing.md,
      alignItems: 'center',
      // Clears the puck arrow so the pill hangs under it rather than across it.
      paddingTop: 30,
    },
    etaContainer: {
      position: 'absolute',
      left: spacing.md,
      right: spacing.md,
    },
    /** CarPlay companion sheet: the phone map stays visible above it. */
    companionSheet: {
      position: 'absolute',
      left: 0,
      right: 0,
      height: '52%',
      backgroundColor: colors.backgroundDark,
      borderTopLeftRadius: borderRadius.xxl,
      borderTopRightRadius: borderRadius.xxl,
      overflow: 'hidden',
      shadowColor: '#000',
      shadowOpacity: 0.28,
      shadowRadius: 16,
      shadowOffset: { width: 0, height: -4 },
      elevation: 12,
    },
    empty: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: spacing.xl },
    emptyText: { ...typography.h3, color: colors.text, marginBottom: spacing.xs },
    emptyHint: { ...typography.body, color: colors.textSecondary, textAlign: 'center' },
    rightActions: {
      position: 'absolute',
      right: spacing.md,
      zIndex: 10,
      flexDirection: 'column',
      alignItems: 'center',
      gap: 12,
    },
    actionFab: {
      borderRadius: 999,
      overflow: 'hidden',
      borderCurve: 'continuous',
    },
    actionFabInner: {
      width: 52,
      height: 52,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: 26,
      overflow: 'hidden',
      borderCurve: 'continuous',
    },
    fabActiveDot: {
      position: 'absolute',
      top: 4,
      right: 4,
      width: 9,
      height: 9,
      borderRadius: 5,
      backgroundColor: '#FF453A',
      borderWidth: 1,
      borderColor: '#000',
    },
    captureSplit: {
      flex: 1,
      flexDirection: 'row',
      backgroundColor: '#000',
    },
    captureSplitLeft: {
      width: CAPTURE_SPLIT_LEFT_PERCENT,
      paddingRight: 12,
      backgroundColor: colors.backgroundDark,
    },
    captureSplitRight: {
      flex: 1,
      backgroundColor: '#000',
    },
    rerouteBanner: {
      backgroundColor: 'rgba(64,156,255,0.95)',
      borderRadius: 12,
      paddingVertical: 8,
      paddingHorizontal: 12,
      marginBottom: 8,
    },
    rerouteText: { color: '#fff', fontSize: 14, fontWeight: '700' },
    rerouteSub: { color: 'rgba(255,255,255,0.85)', fontSize: 11, marginTop: 1 },
  });
