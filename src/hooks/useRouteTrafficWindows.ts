import { useMemo } from 'react';
import type { ValhallaRoute } from '../models/route';
import { computeRemainingTrafficEta, computeRouteTrafficEta } from '../utils/etaCalculator';
import { useTrafficStore } from '../stores/trafficStore';
import { useNavigationStore } from '../stores/navigationStore';

export interface RouteTrafficWindows {
  /** Whole remainder, priced with the live readings. */
  remaining: { totalSeconds: number; freeFlowTotalSeconds: number };
  /** Remainder up to the next stop, or null when the destination is the target. */
  stop: { totalSeconds: number } | null;
}

const BUCKET_METERS = 100;

/**
 * Prices the road still ahead from the live traffic readings.
 *
 * Two windows, both walked over the same readings: the whole remainder, and —
 * when a stop is pending — the remainder up to that stop. Congestion is not
 * spread evenly, so scaling a whole-route figure by the remaining-distance
 * fraction under-reports the stretch before a jam; pricing the actual road
 * ahead does not.
 *
 * The readings only know *where* the road is slow. How much delay an hour of
 * the day really carries comes from the reference provider (Google, else
 * TomTom) as `trafficReferenceScale`, which rescales both windows without
 * touching their shape. That is what keeps this app inside the range Google
 * Maps quotes for the same drive.
 *
 * Shared by every live surface (phone ETA card, directions header, CarPlay) so
 * they cannot disagree about the same drive, and memoised on a 100 m bucket so
 * a 1 Hz position update does not re-walk the route.
 */
export function useRouteTrafficWindows(
  route: ValhallaRoute | null,
  remainingDistanceMeters: number | null,
  stopDistanceMeters?: number | null,
): RouteTrafficWindows | null {
  const normalizedSegments = useTrafficStore((s) => s.normalizedSegments);
  const referenceScale = useNavigationStore((s) => s.trafficReferenceScale);
  const totalMeters = route?.summary.distanceMeters ?? 0;
  const remainingMeters = remainingDistanceMeters ?? totalMeters;
  const completedMeters = Math.max(0, Math.min(totalMeters, totalMeters - remainingMeters));
  const completedBucket = Math.floor(completedMeters / BUCKET_METERS) * BUCKET_METERS;
  const stopBucket =
    stopDistanceMeters != null ? Math.ceil(stopDistanceMeters / BUCKET_METERS) * BUCKET_METERS : 0;

  const remaining = useMemo(() => {
    if (route == null || normalizedSegments.length === 0) return null;
    const scale = referenceScale != null && referenceScale > 0 ? referenceScale : 1;
    const result = computeRemainingTrafficEta(route, normalizedSegments, completedBucket);
    const stop =
      stopBucket > 0
        ? computeRouteTrafficEta(route, normalizedSegments, {
            fromMeters: completedBucket,
            toMeters: completedBucket + stopBucket,
          })
        : null;
    // Traffic adds delay; it never turns the road ahead into one faster than
    // free flow. A reference that pulls the local number down past its own
    // free-flow baseline is a provider artefact, not a tailwind.
    const priced = (seconds: number, freeFlowSeconds: number) =>
      Math.round(Math.max(seconds * scale, freeFlowSeconds));
    return {
      remaining: {
        totalSeconds: priced(result.totalSeconds, result.freeFlowTotalSeconds),
        // The free-flow reference stays unscaled: the delay shown to the driver
        // is `traffic - free flow`, and both sides must describe the same road.
        freeFlowTotalSeconds: result.freeFlowTotalSeconds,
      },
      stop: stop ? { totalSeconds: priced(stop.totalSeconds, stop.freeFlowTotalSeconds) } : null,
    };
    // Keyed on the buckets (not on the segment array identity, which the
    // traffic store replaces on every probe) so a re-render is cheap.
  }, [route, normalizedSegments, completedBucket, stopBucket, referenceScale]);

  return remaining;
}
