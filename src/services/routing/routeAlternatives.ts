import type { ValhallaRoute } from '../../models/route';

export interface RouteAlternative {
  route: ValhallaRoute;
  durationSeconds: number;
  distanceMeters: number;
  /** Seconds slower than the fastest option (0 for the fastest). */
  delaySeconds: number;
}

/**
 * Normalize a primary route plus its alternates into display-ready options,
 * sorted fastest first with the delay relative to the fastest route. Returns
 * an empty array when there is no route (callers must never render an empty
 * list as if it were a choice).
 *
 * `durationSecondsFor` (optional) prices each route independently (e.g. with
 * live traffic along *that* route). A single shared scale factor made every
 * row move when one option was selected, because the factor came from the
 * selected route's traffic match rather than each route's own.
 */
export function buildRouteAlternatives(
  primary: ValhallaRoute | null | undefined,
  alternates: readonly ValhallaRoute[],
  durationSecondsFor?: ((route: ValhallaRoute) => number | null | undefined) | null,
): RouteAlternative[] {
  const all = primary ? [primary, ...alternates] : [...alternates];
  if (all.length === 0) return [];

  const priced = all.map((route) => {
    const resolved = durationSecondsFor?.(route);
    const durationSeconds =
      resolved != null && Number.isFinite(resolved) && resolved >= 0
        ? Math.round(resolved)
        : Math.round(route.summary.durationSeconds);
    return {
      route,
      durationSeconds,
      distanceMeters: route.summary.distanceMeters,
    };
  });

  const fastest = Math.min(...priced.map((option) => option.durationSeconds));

  return priced
    .map((option) => ({
      ...option,
      delaySeconds: Math.max(0, option.durationSeconds - fastest),
    }))
    .sort((a, b) => a.durationSeconds - b.durationSeconds);
}
