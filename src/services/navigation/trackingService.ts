import * as Haptics from 'expo-haptics';
import type { LocationObject } from 'expo-location';
import type { ValhallaManeuver, ValhallaRoute } from '../../models/route';
import { decodePolyline } from '../../utils/polyline';
import { remainingTrafficEtaSeconds } from '../../utils/etaCalculator';
import {
  snapToRoute,
  computeBearing,
  computeRemainingMeters,
  haversineMeters,
  angleDifferenceDeg,
  isOffRoute,
  OFF_ROUTE_THRESHOLD_METERS,
  OFF_ROUTE_CONSECUTIVE_COUNT,
  OFF_ROUTE_MAX_ACCURACY_METERS,
} from '../../utils/routeSnap';
import { reroute } from '../routing/routingService';
import { useNavigationStore } from '../../stores/navigationStore';
import { useNavigationTrackingStore } from '../../stores/navigationTrackingStore';
import { useTrafficStore } from '../../stores/trafficStore';
import {
  isForegroundInterpolationActive,
  resetForegroundInterpolationHeartbeat,
} from './foregroundActivity';

/** Avoidance preferences forwarded to the reroute request. Injected via
 *  `setTrackingRoutePreferences` (rather than importing the settings store)
 *  so this module stays free of native-module imports for headless use. */
export interface TrackingRoutePreferences {
  avoidTolls?: boolean;
  avoidHighways?: boolean;
  avoidFerries?: boolean;
}

let reroutePrefs: TrackingRoutePreferences = {};

export function setTrackingRoutePreferences(prefs: TrackingRoutePreferences): void {
  reroutePrefs = { ...prefs };
}

/**
 * Dead-reckoning anchor: updated on every GPS fix.
 * pos/segIdx = snapped position on route; speedMps = estimated travel speed;
 * time = timestamp when this anchor was set.
 */
export interface DrAnchor {
  pos: [number, number];
  segIdx: number;
  speedMps: number;
  time: number;
}

let coords: [number, number][] = [];
let trackedGeometry = '';
let allManeuvers: ValhallaManeuver[] = [];
let trackingActive = false;

/**
 * Published-ETA cache, keyed on the 100 m bucket the driver has completed.
 *
 * Pricing the remaining road walks every route segment, so it is recomputed
 * only when the driver has actually moved 100 m rather than on each 1 Hz fix.
 * Reset wherever the route changes so a reroute never serves a stale number.
 */
let etaCacheBucket = -1;
let etaCacheSeconds = 0;

function resetEtaCache(): void {
  etaCacheBucket = -1;
  etaCacheSeconds = 0;
}

/**
 * Seconds left, priced with live readings — what every live surface displays.
 *
 * `progress × summary.duration` (the previous figure) is a free-flow number:
 * it is what made the phone's ETA disagree with CarPlay, which had already
 * moved to the traffic-priced remaining time.
 */
function publishedEtaSeconds(remainingMeters: number): number {
  const route = useNavigationStore.getState().activeRoute;
  if (!route) return 0;
  const total = route.summary.distanceMeters;
  const completed = Math.max(0, Math.min(total, total - remainingMeters));
  const bucket = Math.floor(completed / 100);
  if (bucket === etaCacheBucket) return etaCacheSeconds;
  const seconds = remainingTrafficEtaSeconds(
    route,
    useTrafficStore.getState().normalizedSegments,
    remainingMeters,
  );
  etaCacheBucket = bucket;
  etaCacheSeconds = seconds;
  return seconds;
}

// Dead-reckoning anchor state (moved from NavigationScreen refs so headless
// background location tasks can drive the same pipeline).
let drAnchor: DrAnchor | null = null;
let gpsSegmentIndex = 0;
// Counter for consecutive off-route GPS readings; triggers reroute after threshold.
let offRouteCount = 0;
// Prevents overlapping reroute requests.
let reroutingFix = false;
// Latest GPS fix received while a reroute is in flight. The old code dropped
// these fixes (early return) and re-anchored to the new route's start — i.e.
// where the user deviated — so the puck snapped backwards. We now keep
// tracking live and re-anchor to the latest position on success.
let latestFixWhileRerouting: LocationObject | null = null;
// Wrong-way driving (user moving opposite the route direction while still
// snapped near the polyline, so distance-based off-route never fires).
let wrongWayCount = 0;
let wrongWayActive = false;
let hasBeenOnRoute = false;
let trackingStartedAt = 0;
let lastGpsHeading: number | null = null;
let lastGpsSpeedMps = 0;
let lastGpsRemaining: number | null = null;
// Reroute backoff: failed attempts (offline / no coverage) must not hammer
// the engine at 1 Hz forever. Exponential backoff between attempts.
let rerouteFailureCount = 0;
let nextRerouteAllowedAt = 0;
const REROUTE_BASE_BACKOFF_MS = 5000;
const REROUTE_MAX_BACKOFF_MS = 30000;

/** GPS course is only trusted above walking speed (m/s). */
export const WRONG_WAY_MIN_SPEED_MPS = 3;
/** Heading vs route-bearing mismatch that counts as opposite direction. */
export const WRONG_WAY_HEADING_THRESHOLD_DEG = 120;
/** Consecutive opposite-direction fixes required before rerouting. */
export const WRONG_WAY_CONSECUTIVE_COUNT = 3;
/**
 * A route preview's origin comes from a one-shot location fix that can sit
 * tens of metres from the first GPS fixes during navigation. Until the driver
 * has snapped onto the route, a deviation reading inside this radius of the
 * route's start is treated as that origin mismatch, not as leaving the route
 * — otherwise the very first fixes immediately auto-reroute to another
 * alternative and silently changed the chosen route.
 */
export const ROUTE_START_ZONE_METERS = 200;
/** Maximum time the start-zone hold may suppress a first deviation reading. */
export const ROUTE_START_GRACE_MS = 10_000;

/** Monotonic id for each locked/background publish (duplicate-push detection). */
let publishCounter = 0;
/** Remaining-distance growth (m) that counts as driving backwards when no heading. */
const WRONG_WAY_BACKWARD_GROWTH_METERS = 10;

/**
 * Begin tracking `route`. Decodes the polyline, builds the maneuver list and
 * resets all per-route state. Safe to call again on reroutes (replaces state).
 */
export function startTracking(route: ValhallaRoute): void {
  // A route replacement from outside this module (traffic reroute, alternate
  // selection, add/remove stop) hands us new geometry while drAnchor and
  // gpsSegmentIndex still refer to the previous route: projecting the puck
  // from that stale anchor glided it off the new route. Drop both so the next
  // fix re-derives them. This module's own reroute path adopts its new route
  // (and re-anchors) before the caller re-runs startTracking with the same
  // geometry, so that fresh anchor survives.
  if (route.geometry !== trackedGeometry) {
    drAnchor = null;
    gpsSegmentIndex = 0;
  }
  trackedGeometry = route.geometry;
  coords = decodePolyline(route.geometry);
  allManeuvers = route.legs.flatMap((l) => l.maneuvers);
  resetEtaCache();
  trackingActive = true;
  offRouteCount = 0;
  reroutingFix = false;
  latestFixWhileRerouting = null;
  wrongWayCount = 0;
  wrongWayActive = false;
  hasBeenOnRoute = false;
  trackingStartedAt = performance.now();
  lastGpsHeading = null;
  lastGpsSpeedMps = 0;
  lastGpsRemaining = null;
  rerouteFailureCount = 0;
  nextRerouteAllowedAt = 0;
}

/** Clear all tracking state. Called when navigation ends. */
export function stopTracking(): void {
  trackingActive = false;
  coords = [];
  trackedGeometry = '';
  allManeuvers = [];
  resetEtaCache();
  drAnchor = null;
  gpsSegmentIndex = 0;
  offRouteCount = 0;
  reroutingFix = false;
  latestFixWhileRerouting = null;
  wrongWayCount = 0;
  wrongWayActive = false;
  hasBeenOnRoute = false;
  trackingStartedAt = 0;
  lastGpsHeading = null;
  lastGpsSpeedMps = 0;
  lastGpsRemaining = null;
  rerouteFailureCount = 0;
  nextRerouteAllowedAt = 0;
  // A fresh trip must not inherit a stale "the screen's loop is ticking" state
  // from the previous one.
  resetForegroundInterpolationHeartbeat();
  // Clear the published live state too: otherwise the next trip opens with the
  // previous trip's final puck position, bearing and distance countdown until
  // the first GPS fix arrives.
  const trackingStore = useNavigationTrackingStore.getState();
  trackingStore.setNavPosition(null);
  trackingStore.setNavBearing(0);
  trackingStore.setDistanceToTurn(null);
}

export function isTracking(): boolean {
  return trackingActive;
}

/** Current dead-reckoning anchor, or null before the first fix arrives. */
export function getAnchor(): Readonly<DrAnchor> | null {
  return drAnchor;
}

/** GPS-confirmed segment index, updated on every processed fix. */
export function getGpsSegmentIndex(): number {
  return gpsSegmentIndex;
}

/** True while the user is driving opposite the route direction. */
export function isWrongWayDriving(): boolean {
  return wrongWayActive;
}

/** Last trusted GPS course in degrees, or null when unknown/slow. */
export function getGpsCourse(): number | null {
  return lastGpsHeading;
}

/** Last GPS speed in m/s (0 when unknown). */
export function getGpsSpeed(): number {
  return lastGpsSpeedMps;
}

/** Decoded polyline of the route being tracked ([] when not tracking). */
export function getRouteCoords(): ReadonlyArray<[number, number]> {
  return coords;
}

/**
 * True once a deviation is CONFIRMED (the same consecutive-reading threshold
 * that triggers a reroute), at which point the puck shows live GPS and DR is
 * frozen. A single noisy off-route reading does not qualify: switching the
 * puck to raw GPS on one bad fix made it visibly leave the road while the
 * user was still on route.
 */
export function isOffRouteActive(): boolean {
  return offRouteCount >= OFF_ROUTE_CONSECUTIVE_COUNT;
}

/**
 * Walk `distMeters` forward along the tracked route polyline from
 * startPos/startSegIdx. Returns the projected [lng, lat] and the segment
 * index it falls on.
 */
export function advanceAlongRoute(
  startPos: [number, number],
  startSegIdx: number,
  distMeters: number,
): [[number, number], number] {
  let remaining = distMeters;
  let pos = startPos;
  let segIdx = startSegIdx;
  while (remaining > 0 && segIdx < coords.length - 1) {
    const segEnd = coords[segIdx + 1];
    const distToEnd = haversineMeters(pos, segEnd);
    if (distToEnd <= remaining) {
      remaining -= distToEnd;
      pos = segEnd;
      segIdx++;
    } else {
      const t = remaining / distToEnd;
      pos = [pos[0] + (segEnd[0] - pos[0]) * t, pos[1] + (segEnd[1] - pos[1]) * t];
      remaining = 0;
    }
  }
  return [pos, segIdx];
}

// Distance from pos/segIdx to coords[targetIdx], walking the polyline.
export function distToIndex(pos: [number, number], segIdx: number, targetIdx: number): number {
  if (segIdx >= targetIdx) return 0;
  let d = haversineMeters(pos, coords[segIdx + 1]);
  for (let i = segIdx + 1; i < targetIdx; i++) d += haversineMeters(coords[i], coords[i + 1]);
  return d;
}

export interface ProcessFixOptions {
  /**
   * True when invoked from the headless background location task. The reroute
   * still runs — it is single-flight and backoff-guarded (see `reroutingFix` /
   * `nextRerouteAllowedAt`) so a locked phone is not left stranded off-route
   * until the driver unlocks. Haptics are skipped because the phone is stowed.
   */
  background?: boolean;
}

/**
 * Process one GPS fix through the full turn-by-turn pipeline:
 * snap-to-route, off-route detection & rerouting, dead-reckoning anchor
 * update (with the no-backwards-jump rule), ETA update, and maneuver step
 * advancement. Identical whether invoked foreground or background, except
 * background invocations skip haptics.
 */
export function processFix(location: LocationObject, opts?: ProcessFixOptions): void {
  if (!trackingActive || coords.length < 2) return;
  const isBackground = opts?.background === true;

  const gpsPos: [number, number] = [location.coords.longitude, location.coords.latitude];

  // Course/validity are needed before snapping, because the snap is
  // heading-aware: on a self-approaching junction (cloverleaf on-ramp,
  // parallel carriageway) it keeps the puck on the lane being driven instead
  // of whichever loop is a few metres closer. An unknown/slow course is left
  // out so the snap stays purely geometric.
  const rawSpeed = location.coords.speed ?? -1;
  const rawHeading = location.coords.heading;
  const headingValid =
    rawHeading != null && Number.isFinite(rawHeading) && rawHeading >= 0 && rawHeading <= 360;
  const movingFast = rawSpeed >= WRONG_WAY_MIN_SPEED_MPS;
  const trustedHeading = movingFast && headingValid ? rawHeading! : undefined;
  lastGpsSpeedMps = rawSpeed >= 0 ? rawSpeed : 0;
  lastGpsHeading = trustedHeading ?? null;

  // Publish the raw fix before snapping. Street-imagery capture needs the
  // camera's real position and heading; the snapped puck is road-centre and
  // dead-reckoned, which would misplace every photo.
  useNavigationTrackingStore.getState().setRawFix({
    lat: location.coords.latitude,
    lng: location.coords.longitude,
    altitude:
      location.coords.altitude != null && Number.isFinite(location.coords.altitude)
        ? location.coords.altitude
        : null,
    heading: headingValid ? rawHeading! : null,
    speedMps: rawSpeed >= 0 && Number.isFinite(rawSpeed) ? rawSpeed : 0,
    accuracyMeters:
      location.coords.accuracy != null && Number.isFinite(location.coords.accuracy)
        ? location.coords.accuracy
        : null,
    timestamp:
      typeof location.timestamp === 'number' && location.timestamp > 0
        ? location.timestamp
        : Date.now(),
  });

  // Constrain the snap to the previous segment's neighbourhood (and prefer the
  // direction of travel) so a fix near a self-approaching section cannot snap
  // to a distant part of the route and make the puck "fly" off in another
  // direction while the user is still on the same road.
  const {
    snapped,
    segmentIndex,
    distanceMeters: distFromRoute,
    bearing: routeBearing,
  } = snapToRoute(gpsPos, coords, { hintIndex: gpsSegmentIndex, heading: trustedHeading });
  gpsSegmentIndex = segmentIndex;
  const now = performance.now();

  // Once the driver is actually on the route, normal deviation logic applies.
  // Before that, hold off on off-route/wrong-way triggers while a fix still
  // sits inside the route's start neighbourhood during the initial grace
  // window — the preview's one-shot origin can be slightly off the road.
  if (distFromRoute <= OFF_ROUTE_THRESHOLD_METERS) hasBeenOnRoute = true;
  const nearRouteStart =
    coords.length > 0 && haversineMeters(gpsPos, coords[0]) <= ROUTE_START_ZONE_METERS;
  const startZoneHold =
    !hasBeenOnRoute && nearRouteStart && now - trackingStartedAt <= ROUTE_START_GRACE_MS;

  // --- Wrong-way detection (driving opposite the route while still near it) ---
  // Distance-based off-route never fires here: the snapped point stays close
  // to the polyline, so compare travel direction against the route bearing.
  const gpsRemainingNow = computeRemainingMeters(snapped, segmentIndex, coords);
  if (distFromRoute <= OFF_ROUTE_THRESHOLD_METERS && movingFast && !startZoneHold) {
    if (headingValid) {
      const headingDiff = angleDifferenceDeg(routeBearing, rawHeading!);
      // A large heading/route mismatch only proves wrong-way when the vehicle
      // is NOT still closing on the destination. On a tight bend the compass
      // lags the route tangent while the remaining distance keeps shrinking —
      // counting that as wrong-way rerouted the driver mid-on-ramp. Genuine
      // wrong-way driving grows the remaining distance, so require that.
      const progressing =
        lastGpsRemaining != null &&
        gpsRemainingNow < lastGpsRemaining - WRONG_WAY_BACKWARD_GROWTH_METERS;
      if (headingDiff > WRONG_WAY_HEADING_THRESHOLD_DEG && !progressing) {
        wrongWayCount++;
      } else {
        wrongWayCount = 0;
        if (headingDiff < 90) wrongWayActive = false;
      }
    } else {
      // No compass course — fall back to route progress: remaining distance
      // growing while moving means driving backwards along the route.
      if (lastGpsRemaining != null) {
        const growth = gpsRemainingNow - lastGpsRemaining;
        if (growth > WRONG_WAY_BACKWARD_GROWTH_METERS) {
          wrongWayCount++;
        } else if (growth < -WRONG_WAY_BACKWARD_GROWTH_METERS) {
          wrongWayCount = 0;
          wrongWayActive = false;
        }
      }
    }
    if (wrongWayCount >= WRONG_WAY_CONSECUTIVE_COUNT) wrongWayActive = true;
  } else if (distFromRoute > OFF_ROUTE_THRESHOLD_METERS) {
    // Truly off-route — heading comparison is meaningless until re-snapped.
    wrongWayCount = 0;
    wrongWayActive = false;
  }
  lastGpsRemaining = gpsRemainingNow;

  // --- Off-route detection & rerouting ---
  // Only count a reading as deviation evidence when the GPS fix is accurate
  // enough to trust: a fix whose own error circle is wide cannot prove the
  // user left the route. Ignoring such fixes keeps a noisy low-accuracy lock
  // from dragging the puck off the road.
  const rawAccuracy = location.coords.accuracy;
  const accuracyTrustworthy =
    rawAccuracy == null ||
    !Number.isFinite(rawAccuracy) ||
    rawAccuracy <= OFF_ROUTE_MAX_ACCURACY_METERS;
  if (distFromRoute > OFF_ROUTE_THRESHOLD_METERS) {
    if (accuracyTrustworthy && !startZoneHold) offRouteCount++;
  } else {
    offRouteCount = 0;
  }

  const store = useNavigationStore.getState();
  const backoffElapsed = Date.now() >= nextRerouteAllowedAt;
  const offRouteReading = isOffRoute(distFromRoute, offRouteCount);
  const wrongWayReading = wrongWayCount >= WRONG_WAY_CONSECUTIVE_COUNT;
  const needsReroute = (offRouteReading || wrongWayReading) && backoffElapsed;

  // While a reroute is in flight, keep tracking the live position — do NOT
  // early-return. Dropping fixes here froze the puck at the deviation point.
  if (reroutingFix) {
    latestFixWhileRerouting = location;
    // Fall through to the DR/ETA update below so the marker keeps moving.
  }

  if (needsReroute && !reroutingFix && store.destination) {
    reroutingFix = true;
    latestFixWhileRerouting = null;
    store.setDeviated(true);
    store.setRerouting(true);

    const gpsBearing = location.coords.heading ?? 0;
    // Preserve the stops the user hasn't reached yet — rerouting to the
    // final destination only would silently drop them from the trip.
    const pending = store.waypoints.slice(store.currentLegIndex);
    const rerouteFrom = {
      lat: location.coords.latitude,
      lng: location.coords.longitude,
      bearing: gpsBearing,
    };
    const rerouteHeading = movingFast && headingValid ? rawHeading! : undefined;
    reroute(
      rerouteFrom,
      { lat: store.destination.lat, lng: store.destination.lng },
      store.costing,
      {
        via: pending.length > 0 ? pending : undefined,
        avoidTolls: reroutePrefs.avoidTolls,
        avoidHighways: reroutePrefs.avoidHighways,
        avoidFerries: reroutePrefs.avoidFerries,
        // Only trust the compass course when moving — a stationary/fresh
        // GPS heading (or the 0 fallback) would bias the engine toward a
        // phantom direction and produce U-turn-heavy "weird" routes.
        heading: rerouteHeading,
        // A deviation must be resolved in the direction of travel. A wrong-way
        // reading is the opposite: there the correct answer is a reversal, so
        // keep the engine's choice.
        preferForwardDeparture: offRouteReading,
      },
    )
      .then((newRoute) => {
        const navStore = useNavigationStore.getState();
        // Re-anchor to the LATEST live position — not the stale fix that
        // triggered the reroute. The user keeps moving during the request;
        // anchoring to newCoords[0] snapped the puck back to the deviation
        // point.
        const anchorFix = latestFixWhileRerouting ?? location;
        const anchorPos: [number, number] = [anchorFix.coords.longitude, anchorFix.coords.latitude];
        const anchorSpeed = (anchorFix.coords.speed ?? -1) >= 0 ? anchorFix.coords.speed! : 0;
        const newCoords = decodePolyline(newRoute.geometry);
        // Is the car actually ON the answer? The on-device engine has no start
        // bearing, so it can reply with the road the driver just left, whose
        // nearest point is hundreds of metres away. Adopting that snapped the
        // puck onto the abandoned road, cleared the deviation state, and
        // re-triggered the very same reroute two fixes later — the endless
        // "reloads the same route" loop, with the puck gliding (and facing)
        // along a road the car was not on. Snap with the course so a route
        // that passes back over the car is read on the pass being driven.
        const anchorSnap =
          newCoords.length >= 2
            ? snapToRoute(anchorPos, newCoords, { heading: lastGpsHeading ?? undefined })
            : null;
        const reconciled =
          anchorSnap != null && anchorSnap.distanceMeters <= OFF_ROUTE_THRESHOLD_METERS;

        if (navStore.isNavigating && reconciled) {
          // The reroute was computed from the current position through the
          // stops still ahead, so re-baseline the waypoint list and leg index
          // to keep next-stop ETAs and arrival detection aligned with its legs.
          navStore.addWaypointAndReplaceRoute(newRoute, pending);
          // Haptics are skipped from the headless background task: the phone
          // is stowed, and the round-trip only eats into the background
          // execution window.
          if (!isBackground) {
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
          }
          // Adopt the new route into this tracker without resetting
          // bookkeeping the caller may still rely on.
          coords = newCoords;
          // Keep this module's own geometry key in step with what it tracks; a
          // later `startTracking` for the same route must not read as "some
          // other route" and drop the anchor established here.
          trackedGeometry = newRoute.geometry;
          allManeuvers = newRoute.legs.flatMap((l) => l.maneuvers);
          resetEtaCache();
          drAnchor = {
            pos: anchorSnap.snapped,
            segIdx: anchorSnap.segmentIndex,
            speedMps: anchorSpeed,
            time: performance.now(),
          };
          gpsSegmentIndex = anchorSnap.segmentIndex;
          offRouteCount = 0;
          rerouteFailureCount = 0;
          nextRerouteAllowedAt = 0;
        } else if (navStore.isNavigating) {
          // The engine answered with a route the car is not on. Keep the trip
          // that is running and stay in the deviation state: the puck then
          // holds live GPS and the real course (see the freeze in this module
          // and in the navigation screen), the banner stays up, and the next
          // attempt waits out the same exponential backoff a failed request
          // gets instead of hammering the engine every three seconds.
          navStore.setRerouting(false);
          navStore.setDeviated(true);
          offRouteCount = Math.max(offRouteCount, OFF_ROUTE_CONSECUTIVE_COUNT);
          rerouteFailureCount += 1;
          nextRerouteAllowedAt =
            Date.now() +
            Math.min(
              REROUTE_MAX_BACKOFF_MS,
              REROUTE_BASE_BACKOFF_MS * 2 ** (rerouteFailureCount - 1),
            );
        } else {
          offRouteCount = 0;
          rerouteFailureCount = 0;
          nextRerouteAllowedAt = 0;
        }
        latestFixWhileRerouting = null;
        wrongWayCount = 0;
        wrongWayActive = false;
        lastGpsRemaining = null;
        reroutingFix = false;
      })
      .catch(() => {
        // Reroute failed (e.g., no connectivity) — back off exponentially
        // instead of retrying on the very next 1 Hz fix forever.
        // The puck keeps showing live GPS (see anchor update below) while
        // the next attempt waits out the backoff window.
        rerouteFailureCount += 1;
        const backoff = Math.min(
          REROUTE_MAX_BACKOFF_MS,
          REROUTE_BASE_BACKOFF_MS * 2 ** (rerouteFailureCount - 1),
        );
        nextRerouteAllowedAt = Date.now() + backoff;
        useNavigationStore.getState().setRerouting(false);
        reroutingFix = false;
      });

    // Fall through (no early return): keep the DR anchor, ETA, and step
    // advancement live using the current fix while the reroute flies.
  }

  // Prefer the GPS speed field; fall back to estimating from distance/time delta.
  let speedMps = (location.coords.speed ?? -1) >= 0 ? location.coords.speed! : 0;
  if (speedMps <= 0 && drAnchor) {
    const dt = (now - drAnchor.time) / 1000;
    if (dt > 0.1) {
      speedMps = haversineMeters(drAnchor.pos, snapped) / dt;
    }
  }
  // Clamp to reasonable road speed (0–55 m/s ≈ 200 km/h)
  speedMps = Math.min(Math.max(speedMps, 0), 55);

  // Never move the marker backwards — unless the user is CONFIRMED to be
  // driving the wrong way. In that case the GPS-snapped position legitimately
  // moves backwards along the route, and holding the DR projection ahead is
  // exactly what makes the puck glide forward while the car reverses relative
  // to it. Once a deviation is CONFIRMED (same consecutive-reading threshold as
  // the reroute), anchor to LIVE GPS (not the snapped point) and freeze
  // dead-reckoning advance: projecting forward along the stale route is what
  // made the puck glide down the original road while the car drove away,
  // feeding the rerouter a stale origin on every retry.
  //
  // Use the CONFIRMED `wrongWayActive`, not a single `wrongWayCount` reading:
  // one noisy snap-back (GPS noise landing on the previous polyline segment)
  // momentarily grows the remaining distance and increments the counter, and
  // letting that one reading abandon DR yanked the puck ~a segment backwards
  // on the locked/background publish path — visible as rapid forward/backward
  // shaking while the foreground loop (which already gates on
  // `isWrongWayDriving()`) stayed smooth.
  const suspectedWrongWay = wrongWayActive;
  const offRouteConfirmed = isOffRoute(distFromRoute, offRouteCount);
  const prevAnchor = drAnchor;
  if (offRouteConfirmed) {
    drAnchor = { pos: gpsPos, segIdx: segmentIndex, speedMps, time: now };
  } else if (prevAnchor && prevAnchor.speedMps > 0.3 && !suspectedWrongWay) {
    const elapsed = Math.min((now - prevAnchor.time) / 1000, 2.0);
    const [drPos, drSegIdx] = advanceAlongRoute(
      prevAnchor.pos,
      prevAnchor.segIdx,
      prevAnchor.speedMps * elapsed,
    );
    const drRemaining = computeRemainingMeters(drPos, drSegIdx, coords);
    const gpsRemaining = computeRemainingMeters(snapped, segmentIndex, coords);
    if (drRemaining < gpsRemaining) {
      // DR is ahead of GPS — anchor at DR position, update speed only
      drAnchor = { pos: drPos, segIdx: drSegIdx, speedMps, time: now };
    } else {
      drAnchor = { pos: snapped, segIdx: segmentIndex, speedMps, time: now };
    }
  } else {
    drAnchor = { pos: snapped, segIdx: segmentIndex, speedMps, time: now };
  }

  // Update remaining distance and ETA based on current GPS position
  const remainingMeters = computeRemainingMeters(snapped, segmentIndex, coords);
  store.updateEta(publishedEtaSeconds(remainingMeters), remainingMeters);

  // Advance maneuver step if user has progressed past the next step's start shape index
  const nextStep = store.currentStepIndex + 1;
  if (nextStep < allManeuvers.length && segmentIndex >= allManeuvers[nextStep].beginShapeIndex) {
    store.advanceStep();
  }

  // Publish the live position/bearing/distance for consumers rendered outside
  // this screen (CarPlay, instrument cluster). While the navigation screen's
  // display-driven interpolation loop is actually ticking it is the sole
  // publisher (smooth, 60fps) and we must not interleave. Once it stops — the
  // phone display sleeps (even though CarPlay keeps the app active and fixes
  // flowing), the screen unmounts, or the app is suspended — this path
  // publishes instead so CarPlay keeps moving while the phone is locked.
  if (isForegroundInterpolationActive()) return;
  const anchor = drAnchor;
  if (!anchor) return;
  const routeBearingAtAnchor = computeBearing(
    coords[anchor.segIdx],
    coords[Math.min(anchor.segIdx + 1, coords.length - 1)],
  );
  // Point along the real GPS course when it disagrees with the route
  // (wrong-way or off-route), matching the screen's interpolation loop.
  const gpsDisagrees =
    lastGpsHeading != null &&
    (wrongWayActive || angleDifferenceDeg(routeBearingAtAnchor, lastGpsHeading) > 90);
  const bearing = gpsDisagrees ? lastGpsHeading! : routeBearingAtAnchor;
  const liveStepIndex = useNavigationStore.getState().currentStepIndex;
  const stepEndIdx = Math.min(
    allManeuvers[liveStepIndex]?.endShapeIndex ?? coords.length - 1,
    coords.length - 1,
  );
  // Publish everything (position, bearing, countdown, speed, fix id) in a
  // single store update so consumers never see a new position paired with the
  // previous bearing — the exact mechanism behind the locked-path puck jitter.
  // Speed feeds the native coast-glide so CarPlay keeps moving between sparse
  // background fixes; the monotonic fix id lets CarPlay skip duplicates.
  // The foreground interpolation loop publishes its own speed/fixTime values.
  useNavigationTrackingStore
    .getState()
    .setLiveState(
      anchor.pos,
      bearing,
      distToIndex(anchor.pos, anchor.segIdx, stepEndIdx),
      speedMps,
      ++publishCounter,
    );
}
