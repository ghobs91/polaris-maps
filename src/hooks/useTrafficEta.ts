import { useEffect, useRef } from 'react';
import { useNavigationStore } from '../stores/navigationStore';
import { useTrafficStore } from '../stores/trafficStore';
import { computeRouteTrafficEta, trafficMatchRatio } from '../utils/etaCalculator';
import { fetchReferenceRouteEta, referenceScale } from '../services/traffic/routeEtaReference';
import { isGoogleRoutesConfigured } from '../services/traffic/googleRouteEta';

const ETA_REFRESH_INTERVAL_MS = 60_000;
/** Rate limit for the paid reference call, independent of the compute loop. */
const REFERENCE_REFRESH_INTERVAL_MS = 120_000;
/** Minimum fraction of route segments that must match traffic data before the
 *  local computation is trusted as the primary ETA source. Below this threshold
 *  the TomTom API is used as a fallback. */
const MIN_MATCH_RATIO_FOR_LOCAL = 0.1;

/**
 * Whether the fresh route-ETA API should be consulted instead of trusting the
 * local traffic set.
 *
 * Only when too little of the route matched local traffic at all. Saved data
 * — fresh observations, the weekly profile (up to a month old), holiday
 * profiles, holiday rows, saved weekday+hour flow, or the aged last-known
 * segments — is granular road-level data the device already has, so once it
 * covers the route the provider is not asked again (traffic patterns change
 * slowly; the provider's answer would cost a request and rarely differ).
 */
export function prefersRouteApiEta(matchRatio: number): boolean {
  return matchRatio < MIN_MATCH_RATIO_FOR_LOCAL;
}

/**
 * Periodically computes a traffic-adjusted ETA for the active route using
 * a segment-by-segment approach:
 *
 * 1. Decodes the route polyline into micro-segments (one per coordinate pair),
 *    assigning each segment a free-flow speed derived from the road class
 *    inferred from Valhalla maneuvers (motorway=70, secondary=30, etc.).
 *
 * 2. For each micro-segment, looks up the nearest traffic segment within 50m
 *    from the merged TomTom + P2P traffic data. Uses the traffic segment's
 *    current speed for the live estimate and its free-flow speed for the baseline.
 *
 * 3. Sums travel times across all segments to produce the total ETA.
 *
 * When local traffic data coverage is too sparse (fewer than 10% of segments
 * matched), the TomTom Calculate Route API is used as a supplementary source.
 *
 * Refreshes every 60 seconds during active navigation.
 */
export function useTrafficEta(): void {
  const activeRoute = useNavigationStore((s) => s.activeRoute);
  const isNavigating = useNavigationStore((s) => s.isNavigating);
  const updateTrafficEta = useNavigationStore((s) => s.updateTrafficEta);

  // Track normalizedSegments changes via the store so we can debounce recomputation.
  // We use the store reference to avoid re-creating the interval effect on every
  // traffic data update; the computation function reads fresh data via getState().
  const normalizedSegments = useTrafficStore((s) => s.normalizedSegments);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastReferenceAtRef = useRef(0);

  useEffect(() => {
    if (!isNavigating || !activeRoute) {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      // A new trip must ask the reference provider immediately, not inherit the
      // previous trip's throttle window.
      lastReferenceAtRef.current = 0;
      return;
    }

    /**
     * Compute the local segment-by-segment traffic ETA and update the
     * navigation store. Uses getState() to always read the latest traffic data.
     */
    const computeLocalEta = () => {
      const route = useNavigationStore.getState().activeRoute;
      if (!route) return;

      const result = computeRouteTrafficEta(route, useTrafficStore.getState().normalizedSegments);
      const matchRatio = trafficMatchRatio(result);

      updateTrafficEta(result.totalSeconds, result.freeFlowTotalSeconds, matchRatio);

      if (__DEV__) {
        // An ETA that is too short is indistinguishable from a correct one by
        // looking at the number, so log the inputs: how much of the route got a
        // reading (low = mostly free flow), and how far the traffic ETA sits
        // above its own free-flow baseline.
        const minutes = (seconds: number) => (seconds / 60).toFixed(1);
        console.log(
          `[TrafficEta] trip ${minutes(result.totalSeconds)}m vs free flow ${minutes(
            result.freeFlowTotalSeconds,
          )}m · ${Math.round(matchRatio * 100)}% of ${result.segmentCount} segments matched · ${
            useTrafficStore.getState().normalizedSegments.length
          } readings`,
        );
      }

      // Ask the reference provider (Google, then TomTom) what this trip really
      // costs right now. It answers with one duration for the whole route, so
      // it calibrates the magnitude of the local pricing rather than replacing
      // the per-segment readings, which are the only thing that knows *where*
      // the delay is. Throttled separately from the 60 s compute loop because
      // this call is the paid one.
      const now = Date.now();
      if (now - lastReferenceAtRef.current < REFERENCE_REFRESH_INTERVAL_MS) return;
      lastReferenceAtRef.current = now;
      const { setTrafficReferenceScale } = useNavigationStore.getState();

      // Without a Google key only TomTom can answer, and TomTom is a cold-start
      // bridge, not a reference: keep the old rule that it is used only when
      // local coverage is negligible (below 1 % of segments matched).
      if (!isGoogleRoutesConfigured() && !prefersRouteApiEta(matchRatio)) return;

      fetchReferenceRouteEta(route.geometry).then((reference) => {
        if (!reference) return;
        const freeFlow = Math.max(reference.travelTimeSeconds - reference.trafficDelaySeconds, 0);
        if (reference.source === 'google') {
          // Google is the reference point, above every other source: adopt its
          // trip total outright, floored at the route's own free flow so a
          // provider artefact cannot produce an ETA faster than an empty road.
          const total = Math.max(reference.travelTimeSeconds, result.freeFlowTotalSeconds);
          updateTrafficEta(total, Math.max(freeFlow, result.freeFlowTotalSeconds), 1);
          setTrafficReferenceScale(referenceScale(total, result.totalSeconds));
          if (__DEV__) {
            console.log(
              `[TrafficEta] google ${(reference.travelTimeSeconds / 60).toFixed(1)}m ` +
                `(delay ${(reference.trafficDelaySeconds / 60).toFixed(1)}m) vs local ${(
                  result.totalSeconds / 60
                ).toFixed(1)}m`,
            );
          }
          return;
        }
        if (matchRatio < 0.01) {
          updateTrafficEta(reference.travelTimeSeconds, freeFlow, 1);
          setTrafficReferenceScale(
            referenceScale(reference.travelTimeSeconds, result.totalSeconds),
          );
        }
      });
    };

    // Compute immediately, then periodically
    computeLocalEta();
    intervalRef.current = setInterval(computeLocalEta, ETA_REFRESH_INTERVAL_MS);

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
    };
  }, [isNavigating, activeRoute, updateTrafficEta]);

  // Also recompute when traffic data changes (debounced to avoid excessive
  // recomputation from rapid P2P probe updates).
  useEffect(() => {
    if (!isNavigating || !activeRoute) return;

    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      const route = useNavigationStore.getState().activeRoute;
      if (!route) return;

      const result = computeRouteTrafficEta(route, useTrafficStore.getState().normalizedSegments);
      updateTrafficEta(result.totalSeconds, result.freeFlowTotalSeconds, trafficMatchRatio(result));
    }, 3000); // 3s debounce for traffic data changes

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [normalizedSegments, isNavigating, activeRoute, updateTrafficEta]);
}
