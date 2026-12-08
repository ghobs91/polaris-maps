import type { ValhallaRoute } from '../models/route';

export interface RouteStop {
  lat: number;
  lng: number;
  name?: string;
}

export interface UpcomingStop {
  /** Index into the active-navigation waypoints array; -1 for the final destination. */
  waypointIndex: number;
  name: string;
  isDestination: boolean;
  /** Cumulative seconds from now until arrival. */
  etaSeconds: number;
}

function legDuration(route: ValhallaRoute | null, legIndex: number): number {
  return route?.legs[legIndex]?.durationSeconds ?? 0;
}

/**
 * Builds the list shown in the expanded navigation HUD: every pending stop
 * followed by the final destination, each with a cumulative ETA.
 *
 * The active route's legs line up with [origin, ...waypoints, destination], so
 * the time to reach waypoints[i] is the sum of legs from currentLegIndex
 * through i, and the destination adds the final leg.
 *
 * `remainingDistanceMeters` prices the part of the current leg already driven
 * out of the count (without it the first row quoted a full leg the driver was
 * halfway through), and `trafficScale` applies the trip's live congestion
 * factor so these clocks agree with the ETA card instead of under-reporting
 * congested time.
 */
export function buildUpcomingStops(
  route: ValhallaRoute | null,
  waypoints: RouteStop[],
  currentLegIndex: number,
  destination: { name?: string } | null,
  remainingDistanceMeters: number | null = null,
  trafficScale = 1,
): UpcomingStop[] {
  const stops: UpcomingStop[] = [];
  const start = Math.max(0, Math.min(currentLegIndex, waypoints.length));
  const scale = Number.isFinite(trafficScale) && trafficScale > 0 ? trafficScale : 1;
  const totalMeters = route?.summary.distanceMeters ?? 0;
  const remainingMeters =
    remainingDistanceMeters == null ? totalMeters : Math.max(0, remainingDistanceMeters);

  /** Seconds from now to the end of leg `target` (the destination leg is last). */
  const secondsToLegEnd = (target: number): number => {
    if (target < start) return 0;
    // Seconds and metres lying between the current leg and `target`.
    let innerSeconds = 0;
    let innerMeters = 0;
    for (let k = start + 1; k <= target; k++) {
      innerSeconds += legDuration(route, k);
      innerMeters += route?.legs[k]?.distanceMeters ?? 0;
    }
    const currentLegMeters = route?.legs[start]?.distanceMeters ?? 0;
    // A route without leg distances cannot price a fraction of the current leg,
    // so quote the whole leg rather than inventing a number.
    if (currentLegMeters <= 0) return legDuration(route, start) + innerSeconds;
    // `remainingMeters` runs to the destination, so legs beyond the target have
    // to come out of it before the target's distance is known.
    let metersBeyondTarget = 0;
    for (let k = target + 1; k <= waypoints.length; k++) {
      metersBeyondTarget += route?.legs[k]?.distanceMeters ?? 0;
    }
    const metersToTarget = Math.max(remainingMeters - metersBeyondTarget, 0);
    const metresInCurrentLeg = Math.min(
      Math.max(metersToTarget - innerMeters, 0),
      currentLegMeters,
    );
    return legDuration(route, start) * (metresInCurrentLeg / currentLegMeters) + innerSeconds;
  };

  for (let i = start; i < waypoints.length; i++) {
    stops.push({
      waypointIndex: i,
      name: waypoints[i].name ?? `Stop ${i + 1}`,
      isDestination: false,
      etaSeconds: Math.round(secondsToLegEnd(i) * scale),
    });
  }

  stops.push({
    waypointIndex: -1,
    name: destination?.name ?? 'Destination',
    isDestination: true,
    etaSeconds: Math.round(secondsToLegEnd(waypoints.length) * scale),
  });

  return stops;
}

export interface NextStop {
  name: string;
  /** Base seconds left to reach the stop, scaled by how much of the leg remains. */
  etaSeconds: number;
  /** Meters left to the stop, or null when the remaining distance isn't known. */
  distanceMeters: number | null;
}

/**
 * Describes the next intermediate stop and the time/distance left to reach it.
 * Returns null when the next target is the final destination (no pending
 * waypoints), so callers show the whole-trip ETA instead.
 *
 * The remaining distance to the stop is derived by subtracting the untouched
 * distance of every leg after the current one from the live remaining distance.
 */
export function buildNextStop(
  route: ValhallaRoute | null,
  waypoints: RouteStop[],
  currentLegIndex: number,
  remainingDistanceMeters: number | null,
): NextStop | null {
  if (currentLegIndex >= waypoints.length) return null;

  const leg = route?.legs[currentLegIndex];
  const legDistance = leg?.distanceMeters ?? 0;
  const legDuration = leg?.durationSeconds ?? 0;

  let distanceMeters: number | null = null;
  if (remainingDistanceMeters != null && route) {
    let distanceAfterLeg = 0;
    for (let i = currentLegIndex + 1; i < route.legs.length; i++) {
      distanceAfterLeg += route.legs[i].distanceMeters;
    }
    distanceMeters = Math.max(0, remainingDistanceMeters - distanceAfterLeg);
  }

  const fraction =
    legDistance > 0 && distanceMeters != null ? Math.min(1, distanceMeters / legDistance) : 1;

  return {
    name: waypoints[currentLegIndex]?.name ?? `Stop ${currentLegIndex + 1}`,
    etaSeconds: Math.round(legDuration * fraction),
    distanceMeters,
  };
}

/** Removes the stop at `index` from a pending-stops list. */
export function removeStop<T>(stops: T[], index: number): T[] {
  return stops.filter((_, i) => i !== index);
}

/**
 * Moves the stop at `index` one position earlier (-1) or later (+1).
 * Returns the same array reference when the move would fall out of bounds.
 */
export function moveStop<T>(stops: T[], index: number, direction: -1 | 1): T[] {
  const target = index + direction;
  if (index < 0 || index >= stops.length || target < 0 || target >= stops.length) {
    return stops;
  }
  const next = [...stops];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}
