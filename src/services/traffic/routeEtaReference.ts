import { fetchGoogleRouteEtaForGeometry, isGoogleRoutesConfigured } from './googleRouteEta';
import { fetchRouteTrafficEtaIfUnsaved } from './tomtomRouteEta';

export type RouteEtaSource = 'google' | 'tomtom';

export interface ReferenceRouteEta {
  source: RouteEtaSource;
  travelTimeSeconds: number;
  trafficDelaySeconds: number;
}

/**
 * The traffic-aware route ETA the app measures itself against, in priority
 * order: Google's traffic model first, TomTom second.
 *
 * Google is preferred because its traffic is drawn from far more sources than
 * TomTom's; on the drive that exposed this bug it was the only provider that
 * saw the congestion at all. It answers with a whole-trip duration, not
 * per-road flow, so it calibrates the magnitude of the local ETA instead of
 * replacing the per-segment readings (see `useRouteTrafficWindows`).
 *
 * TomTom stays as the fallback: `fetchRouteTrafficEtaIfUnsaved` still skips the
 * request when the device already holds saved flow for the route's weekday and
 * hour, so the paid call only happens for genuinely new road.
 */
export async function fetchReferenceRouteEta(geometry: string): Promise<ReferenceRouteEta | null> {
  if (isGoogleRoutesConfigured()) {
    const google = await fetchGoogleRouteEtaForGeometry(geometry);
    if (google) {
      return {
        source: 'google',
        travelTimeSeconds: google.travelTimeSeconds,
        trafficDelaySeconds: google.trafficDelaySeconds,
      };
    }
  }

  const tomtom = await fetchRouteTrafficEtaIfUnsaved(geometry);
  if (!tomtom) return null;
  return {
    source: 'tomtom',
    travelTimeSeconds: tomtom.travelTimeSeconds,
    trafficDelaySeconds: tomtom.trafficDelaySeconds,
  };
}

/**
 * How far the reference provider disagrees with the locally priced trip.
 *
 * `null` when there is no reference or no local number to compare against, so
 * callers fall back to the local pricing untouched. Clamped well above/below 1
 * so a single provider outlier cannot rewrite the ETA by an order of magnitude.
 */
export function referenceScale(
  referenceTravelTimeSeconds: number | null | undefined,
  localTotalSeconds: number | null | undefined,
): number | null {
  if (!referenceTravelTimeSeconds || !localTotalSeconds) return null;
  if (!Number.isFinite(referenceTravelTimeSeconds) || !Number.isFinite(localTotalSeconds))
    return null;
  if (referenceTravelTimeSeconds <= 0 || localTotalSeconds <= 0) return null;
  const raw = referenceTravelTimeSeconds / localTotalSeconds;
  return Math.min(2, Math.max(0.5, raw));
}
