import type { ValhallaRoute } from '../models/route';
import { resolveManeuverFreeFlow } from './etaCalculator';

const HIGHWAY_MANEUVER_TYPES = new Set(['enter_highway', 'exit_highway']);

/**
 * Fraction of a route's distance that runs on limited-access roads (motorway
 * or trunk class, plus Valhalla's highway-entry/exit maneuvers).
 *
 * Used by the faster-route monitor to avoid pitching a local-street route
 * against a highway route on a marginal ETA saving. Maneuver type alone misses
 * highway-to-highway transfers (Valhalla emits another `exit_highway` for those
 * while staying on a parkway), so the router's own speed / posted limit also
 * contributes through `resolveManeuverFreeFlow`.
 */
export function routeHighwayShare(route: ValhallaRoute): number {
  const maneuvers = route.legs.flatMap((leg) => leg.maneuvers);
  let totalMeters = 0;
  let highwayMeters = 0;

  for (const maneuver of maneuvers) {
    const meters = maneuver.distanceMeters;
    if (!(meters > 0) || !Number.isFinite(meters)) continue;
    totalMeters += meters;

    const freeFlow = resolveManeuverFreeFlow(maneuver);
    const isHighway =
      HIGHWAY_MANEUVER_TYPES.has(maneuver.type) ||
      freeFlow.roadClass === 'motorway' ||
      freeFlow.roadClass === 'trunk';
    if (isHighway) highwayMeters += meters;
  }

  return totalMeters > 0 ? highwayMeters / totalMeters : 0;
}
