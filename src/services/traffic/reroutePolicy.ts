/** Pure reroute policy — timing and improvement thresholds, kept import-free for testing. */

export const CONGESTION_CHECK_INTERVAL_MS = 30_000;
/**
 * Longest the monitor may go between candidate comparisons when no congestion
 * is detected ahead. Keeps the deviation case covered without routing requests
 * on every tick.
 */
export const FULL_ROUTE_COMPARE_INTERVAL_MS = 120_000;
/** Anti-thrash window between faster-route suggestions (also the dismiss cooldown). */
export const REROUTE_COOLDOWN_MS = 120_000;
/** How long a faster-route suggestion stays on screen before auto-dismissing. */
export const SUGGESTION_TIMEOUT_MS = 20_000;
/** Minimum time a candidate route must save before it is worth suggesting. */
export const MIN_FASTER_ROUTE_SAVING_SECONDS = 300;
/**
 * A candidate that trades a highway route for local streets needs a much
 * larger saving: local ETA is optimistic because it ignores signals, turn
 * penalties and side-street congestion, so a sub-5-minute "win" usually loses
 * in real driving.
 */
export const LOCAL_ROAD_DOWNGRADE_MIN_SAVING_SECONDS = 600;
/** Active route is highway-heavy at or above this limited-access share. */
export const HIGHWAY_HEAVY_SHARE = 0.5;
/** Candidate must drop limited-access share by this much to count as a downgrade. */
export const HIGHWAY_DOWNGRADE_SHARE_DROP = 0.25;

/** True when a candidate abandons a highway-heavy route for mostly local roads. */
export function isHighwayDowngrade(
  activeHighwayShare: number,
  candidateHighwayShare: number,
): boolean {
  const active = Number.isFinite(activeHighwayShare) ? activeHighwayShare : 0;
  const candidate = Number.isFinite(candidateHighwayShare) ? candidateHighwayShare : 0;
  return active >= HIGHWAY_HEAVY_SHARE && active - candidate >= HIGHWAY_DOWNGRADE_SHARE_DROP;
}

/** Saving a candidate must clear before it may be suggested. */
export function requiredFasterRouteSaving(
  activeHighwayShare: number,
  candidateHighwayShare: number,
): number {
  return isHighwayDowngrade(activeHighwayShare, candidateHighwayShare)
    ? LOCAL_ROAD_DOWNGRADE_MIN_SAVING_SECONDS
    : MIN_FASTER_ROUTE_SAVING_SECONDS;
}

/** True while a suggestion/attempt is still inside the anti-thrash cooldown window. */
export function isRerouteCoolingDown(
  now: number,
  lastRerouteAt: number,
  cooldownMs: number = REROUTE_COOLDOWN_MS,
): boolean {
  if (lastRerouteAt <= 0) return false;
  return now - lastRerouteAt < cooldownMs;
}

/**
 * True when a candidate route saves at least `minSavingSeconds` versus the
 * current route's remaining duration. A non-positive current duration cannot be
 * improved on, so it never qualifies.
 */
export function isSignificantlyFasterRoute(
  candidateDurationSeconds: number,
  currentDurationSeconds: number,
  minSavingSeconds: number = MIN_FASTER_ROUTE_SAVING_SECONDS,
): boolean {
  if (currentDurationSeconds <= 0) return false;
  return currentDurationSeconds - candidateDurationSeconds >= minSavingSeconds;
}
