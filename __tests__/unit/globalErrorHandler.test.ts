/**
 * Global JS error handler.
 *
 * React Native funnels uncaught exceptions into `ErrorUtils`, whose default
 * handler calls the native fatal reporter — in a release build that terminates
 * the app. A bad frame in a native-invoked callback (RAF, location watcher,
 * emitter) must not kill a drive, so the handler logs through the diagnostics
 * pipeline and, in release, does not rethrow.
 */

import {
  __resetGlobalErrorHandlerForTests,
  installGlobalErrorHandler,
  isGlobalErrorHandlerInstalled,
} from '../../src/services/diagnostics/globalErrorHandler';
import {
  __resetDiagnosticsForTests,
  getDiagnostics,
} from '../../src/services/diagnostics/diagnosticsLog';

type Handler = (error: unknown, isFatal: boolean) => void;

describe('installGlobalErrorHandler', () => {
  const previousHandler = jest.fn<Handler, [unknown, boolean]>();
  let installed: Handler | null = null;
  let originalErrorUtils: unknown;

  beforeEach(() => {
    __resetGlobalErrorHandlerForTests();
    __resetDiagnosticsForTests();
    previousHandler.mockReset();
    installed = null;
    originalErrorUtils = (globalThis as { ErrorUtils?: unknown }).ErrorUtils;
    (globalThis as { ErrorUtils?: unknown }).ErrorUtils = {
      getGlobalHandler: () => previousHandler,
      setGlobalHandler: (handler: Handler) => {
        installed = handler;
      },
    };
  });

  afterEach(() => {
    (globalThis as { ErrorUtils?: unknown }).ErrorUtils = originalErrorUtils;
    __resetGlobalErrorHandlerForTests();
  });

  it('installs once and reports idempotency', () => {
    const setGlobalHandler = jest.fn<Handler, [Handler]>();
    (globalThis as { ErrorUtils?: unknown }).ErrorUtils = {
      getGlobalHandler: () => previousHandler,
      setGlobalHandler,
    };

    expect(installGlobalErrorHandler()).toBe(true);
    expect(installGlobalErrorHandler()).toBe(false);
    expect(setGlobalHandler).toHaveBeenCalledTimes(1);
    expect(isGlobalErrorHandlerInstalled()).toBe(true);
  });

  it('records a non-fatal error and still delegates to the previous handler', () => {
    installGlobalErrorHandler();
    expect(installed).not.toBeNull();

    installed?.(new Error('boom in a callback'), false);

    const entries = getDiagnostics();
    expect(entries.at(-1)?.scope).toBe('app');
    expect(entries.at(-1)?.level).toBe('error');
    expect(entries.at(-1)?.message).toBe('uncaught error');
    expect(entries.at(-1)?.data?.message).toBe('boom in a callback');
    expect(previousHandler).toHaveBeenCalledWith(expect.any(Error), false);
  });

  it('handles a thrown non-Error value', () => {
    installGlobalErrorHandler();

    installed?.('not an error object', false);

    expect(getDiagnostics().at(-1)?.data?.value).toBe('not an error object');
  });

  it('suppresses the fatal rethrow in a release build', () => {
    const devFlag = (globalThis as { __DEV__?: boolean }).__DEV__;
    (globalThis as { __DEV__?: boolean }).__DEV__ = false;
    try {
      installGlobalErrorHandler();
      expect(installed).not.toBeNull();

      expect(() => installed?.(new Error('fatal in release'), true)).not.toThrow();

      // Logged, but never handed to the default fatal reporter.
      expect(getDiagnostics().at(-1)?.message).toBe('uncaught fatal error');
      expect(getDiagnostics().at(-1)?.data?.fatal).toBe(true);
      expect(previousHandler).not.toHaveBeenCalled();
    } finally {
      (globalThis as { __DEV__?: boolean }).__DEV__ = devFlag;
    }
  });

  it('keeps the red screen path in a dev build', () => {
    installGlobalErrorHandler();

    installed?.(new Error('fatal in dev'), true);

    expect(previousHandler).toHaveBeenCalledWith(expect.any(Error), true);
  });

  it('reports failure when the runtime has no ErrorUtils', () => {
    (globalThis as { ErrorUtils?: unknown }).ErrorUtils = undefined;

    expect(installGlobalErrorHandler()).toBe(false);
    expect(isGlobalErrorHandlerInstalled()).toBe(false);
  });
});
