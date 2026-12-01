import { logDiagnostic } from './diagnosticsLog';

/**
 * Global JS error handler.
 *
 * React Native rethrows every uncaught exception — including ones raised inside
 * native-invoked callbacks such as `requestAnimationFrame`, location watchers or
 * emitter listeners — into `ErrorUtils`, whose default handler calls the native
 * `reportFatalError`. In a release build that terminates the app; before this
 * module existed there was no handler anywhere in the project, so a single bad
 * frame during navigation killed the trip.
 *
 * The handler records the exception through the diagnostics pipeline (exportable
 * from the diagnostics sheet / CarPlay overlay) and, for fatal errors in release
 * builds, stops there instead of rethrowing.
 */

type GlobalErrorHandler = (error: unknown, isFatal: boolean) => void;

interface ErrorUtilsLike {
  getGlobalHandler?: () => GlobalErrorHandler;
  setGlobalHandler?: (handler: GlobalErrorHandler) => void;
}

/** Marks the install on `globalThis` so a double bundle evaluation cannot wrap twice. */
const INSTALL_FLAG = '__polarisGlobalErrorHandlerInstalled';

/** Cap on the stack we keep; diagnostics entries are bounded and persisted. */
const MAX_STACK_CHARS = 2_000;

function getErrorUtils(): ErrorUtilsLike | null {
  const candidate = (globalThis as unknown as { ErrorUtils?: unknown }).ErrorUtils;
  if (typeof candidate !== 'object' || candidate === null) return null;
  return candidate as ErrorUtilsLike;
}

function globals(): Record<string, unknown> {
  return globalThis as unknown as Record<string, unknown>;
}

/** True when a handler installed by this module is already active. */
export function isGlobalErrorHandlerInstalled(): boolean {
  return globals()[INSTALL_FLAG] === true;
}

function describeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack?.slice(0, MAX_STACK_CHARS),
    };
  }
  return { value: String(error) };
}

/**
 * Install the handler. Idempotent: returns `false` when it was already
 * installed (or when the runtime has no `ErrorUtils`, e.g. under some tests).
 */
export function installGlobalErrorHandler(): boolean {
  const errorUtils = getErrorUtils();
  if (errorUtils === null || typeof errorUtils.setGlobalHandler !== 'function') return false;
  if (isGlobalErrorHandlerInstalled()) return false;

  const previous =
    typeof errorUtils.getGlobalHandler === 'function' ? errorUtils.getGlobalHandler() : null;

  const handler: GlobalErrorHandler = (error, isFatal) => {
    logDiagnostic('app', 'error', isFatal ? 'uncaught fatal error' : 'uncaught error', {
      fatal: isFatal,
      ...describeError(error),
    });

    // Non-fatal: keep the runtime's own behaviour (console noise, dev warning).
    if (!isFatal) {
      previous?.(error, isFatal);
      return;
    }

    // Dev builds keep the default fatal path so the red screen still appears.
    if (__DEV__) {
      previous?.(error, isFatal);
      return;
    }

    // Release: deliberately do not rethrow. The default handler would call the
    // native fatal reporter, which terminates the process — the exact failure
    // this handler exists to prevent. The diagnostics entry above is the record.
  };

  errorUtils.setGlobalHandler(handler);
  globals()[INSTALL_FLAG] = true;
  return true;
}

/** Test helper: forget the installation marker without touching `ErrorUtils`. */
export function __resetGlobalErrorHandlerForTests(): void {
  delete globals()[INSTALL_FLAG];
}
