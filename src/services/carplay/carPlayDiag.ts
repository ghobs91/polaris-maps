/**
 * Cheap instrumentation for the CarPlay hot path.
 *
 * A CarPlay drive used to trip the iOS watchdog (`0x8badf00d`) because every
 * navigation-store write re-ran the whole sync, including a polyline decode and
 * an O(N·M·K) traffic rescan. The counters here make that cost observable on a
 * real drive: one `[CarPlayDiag]` line is logged at most every
 * {@link DIAG_LOG_INTERVAL_MS}, and immediately on the first swallowed
 * exception.
 *
 * Everything here is O(1) per call — a counter increment plus (when counts are
 * dirty) a single `Date.now()` comparison, so the diagnostic itself can never
 * become the hot path it is measuring.
 */

export interface CarPlayDiagSnapshot {
  /** `syncNavigationState` invocations (the guarded entry point). */
  syncInvocations: number;
  /** Cumulative wall time spent inside `syncNavigationState`. */
  syncTotalMs: number;
  /** Slowest single `syncNavigationState` call. */
  syncMaxMs: number;
  /** Calls to `selectCarPlayEtaColor` that reached the memo. */
  etaColorCalls: number;
  /** Cumulative time spent decoding + scanning for an ETA color (rescans only). */
  etaColorMs: number;
  /** ETA-color computations that had to decode + rescan the route. */
  etaColorRescans: number;
  /** ETA-color computations served from the identity memo (free). */
  etaColorMemoHits: number;
  /** Exceptions swallowed by the CarPlay guards. */
  exceptions: number;
  /** Native payloads rejected because a number was non-finite/out of range. */
  rejectedPayloads: number;
  /** Route-traffic range rebuilds after a real input change. */
  trafficRebuilds: number;
  /** Route-traffic syncs skipped because the inputs were unchanged. */
  trafficSkips: number;
  /** Label of the last exception site (e.g. `syncNavigationState`). */
  lastExceptionLabel: string;
  /** Message of the last exception. */
  lastExceptionMessage: string;
}

/** How often the accumulated counters are logged during a drive. */
export const DIAG_LOG_INTERVAL_MS = 30_000;

let syncInvocations = 0;
let syncTotalMs = 0;
let syncMaxMs = 0;
let etaColorCalls = 0;
let etaColorMs = 0;
let etaColorRescans = 0;
let etaColorMemoHits = 0;
let exceptions = 0;
let rejectedPayloads = 0;
let trafficRebuilds = 0;
let trafficSkips = 0;
let lastExceptionLabel = '';
let lastExceptionMessage = '';

/** Set by any counter change; cleared when a line is logged. */
let dirty = false;
let nextLogAt = 0;
let firstExceptionLogged = false;

function markDirty(): void {
  dirty = true;
}

/**
 * Emit the single diagnostic line when it is due. No-op when nothing changed,
 * so a quiet session costs one boolean read per call.
 */
function maybeLog(force: boolean): void {
  if (!dirty) return;
  const now = Date.now();
  if (!force && now < nextLogAt) return;
  nextLogAt = now + DIAG_LOG_INTERVAL_MS;
  dirty = false;
  console.warn(
    `[CarPlayDiag] syncs=${syncInvocations} totalMs=${syncTotalMs.toFixed(1)} ` +
      `maxMs=${syncMaxMs.toFixed(1)} ` +
      `etaColorCalls=${etaColorCalls} etaColorMs=${etaColorMs.toFixed(1)} ` +
      `rescans=${etaColorRescans} memoHits=${etaColorMemoHits} ` +
      `exceptions=${exceptions} rejectedPayloads=${rejectedPayloads} ` +
      `trafficRebuilds=${trafficRebuilds} trafficSkips=${trafficSkips}` +
      (lastExceptionLabel ? ` lastException=${lastExceptionLabel}: ${lastExceptionMessage}` : ''),
  );
}

/** Record one guarded `syncNavigationState` pass and how long it took. */
export function recordSync(durationMs: number): void {
  syncInvocations += 1;
  if (Number.isFinite(durationMs) && durationMs > 0) {
    syncTotalMs += durationMs;
    if (durationMs > syncMaxMs) syncMaxMs = durationMs;
  }
  markDirty();
  maybeLog(false);
}

/** Record an ETA-color call that had to decode the route and rescan segments. */
export function recordEtaColorRescan(durationMs: number): void {
  etaColorCalls += 1;
  etaColorRescans += 1;
  if (Number.isFinite(durationMs) && durationMs > 0) etaColorMs += durationMs;
  markDirty();
  maybeLog(false);
}

/** Record an ETA-color call served from the identity memo (no decode, no scan). */
export function recordEtaColorMemoHit(): void {
  etaColorCalls += 1;
  etaColorMemoHits += 1;
  markDirty();
  maybeLog(false);
}

/**
 * Record a swallowed exception. The first one flushes the line immediately so a
 * crash-prone drive leaves evidence even if JS dies moments later.
 */
export function recordException(label: string, error: unknown): void {
  exceptions += 1;
  lastExceptionLabel = label;
  lastExceptionMessage = describeError(error);
  markDirty();
  if (!firstExceptionLogged) {
    firstExceptionLogged = true;
    maybeLog(true);
    return;
  }
  maybeLog(false);
}

/** Record a native payload dropped because it carried a non-finite coordinate. */
export function recordRejectedPayload(reason: string): void {
  rejectedPayloads += 1;
  lastExceptionLabel = `rejected:${reason}`;
  markDirty();
  maybeLog(false);
}

/** Record a route-traffic range rebuild (inputs actually changed). */
export function recordTrafficRebuild(): void {
  trafficRebuilds += 1;
  markDirty();
  maybeLog(false);
}

/** Record a route-traffic sync skipped because the inputs were unchanged. */
export function recordTrafficSkip(): void {
  trafficSkips += 1;
  markDirty();
  maybeLog(false);
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return String(error);
  } catch {
    return 'unknown error';
  }
}

/** Test-only: current counter values (underscored so app code never depends on it). */
export function _getCarPlayDiagSnapshot(): Readonly<CarPlayDiagSnapshot> {
  return {
    syncInvocations,
    syncTotalMs,
    syncMaxMs,
    etaColorCalls,
    etaColorMs,
    etaColorRescans,
    etaColorMemoHits,
    exceptions,
    rejectedPayloads,
    trafficRebuilds,
    trafficSkips,
    lastExceptionLabel,
    lastExceptionMessage,
  };
}

/** Test-only: reset every counter and the log throttle. */
export function _resetCarPlayDiag(): void {
  syncInvocations = 0;
  syncTotalMs = 0;
  syncMaxMs = 0;
  etaColorCalls = 0;
  etaColorMs = 0;
  etaColorRescans = 0;
  etaColorMemoHits = 0;
  exceptions = 0;
  rejectedPayloads = 0;
  trafficRebuilds = 0;
  trafficSkips = 0;
  lastExceptionLabel = '';
  lastExceptionMessage = '';
  dirty = false;
  nextLogAt = 0;
  firstExceptionLogged = false;
}
