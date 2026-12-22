/**
 * Client protocol for the ephemeral Google Data Portability worker.
 *
 * The iOS binary never calls Google's Data Portability API directly. It only
 * talks to a short-lived proxy (`portability-worker/`), which
 * performs OAuth token exchange, `portabilityArchive:initiate`,
 * `portabilityArchiveState` polling and `resetAuthorization`. Builds that
 * disable `ENABLE_GOOGLE_PORTABILITY_IMPORT` can ship without any of this: the
 * fallback Takeout / CSV / GeoJSON importer does not depend on it.
 */

import {
  GOOGLE_REVIEWS_SCOPE,
  assertAllowedGoogleScopes,
  isGooglePortabilityImportEnabled,
} from './scopeGuard';

export type GooglePortabilityJobState = 'IN_PROGRESS' | 'COMPLETE' | 'FAILED' | 'CANCELLED';

export interface GooglePortabilityInitiateRequest {
  /** OAuth authorization code; exchanged by the worker, never stored. */
  code?: string;
  /** Short-lived access token when the caller already completed OAuth. */
  accessToken?: string;
  redirectUri?: string;
  scopes?: readonly string[];
  /** Optional inclusive date bounds supported by Data Portability. */
  startTime?: string;
  endTime?: string;
  accessType?: string;
  signal?: AbortSignal;
}

export interface GooglePortabilityStatus {
  jobId: string;
  state: GooglePortabilityJobState;
  message?: string;
  /** Worker-relative short-lived URL; the Google signed URL is never exposed. */
  downloadUrl?: string;
  expiresAt?: number;
}

export interface GooglePortabilityResetRequest {
  jobId?: string;
  accessToken?: string;
  signal?: AbortSignal;
}

export interface GooglePortabilityClient {
  initiate(request: GooglePortabilityInitiateRequest): Promise<GooglePortabilityStatus>;
  getStatus(jobId: string, options?: { signal?: AbortSignal }): Promise<GooglePortabilityStatus>;
  resetAuthorization(request: GooglePortabilityResetRequest): Promise<void>;
  fetchArchive(
    status: GooglePortabilityStatus,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array>;
}

export interface GooglePortabilityClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

function resolveBaseUrl(baseUrl?: string): string {
  const fromEnv = process.env.EXPO_PUBLIC_GOOGLE_PORTABILITY_API_URL;
  const value = (baseUrl ?? fromEnv ?? '').trim().replace(/\/+$/, '');
  if (!value) {
    throw new Error(
      'Google portability worker is not configured (set EXPO_PUBLIC_GOOGLE_PORTABILITY_API_URL).',
    );
  }
  return value;
}

function normalizeJobState(raw: unknown): GooglePortabilityJobState {
  const value = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (value === 'COMPLETE' || value === 'COMPLETED' || value === 'SUCCEEDED') return 'COMPLETE';
  if (value === 'FAILED' || value === 'ERROR') return 'FAILED';
  if (value === 'CANCELLED' || value === 'CANCELED') return 'CANCELLED';
  return 'IN_PROGRESS';
}

async function readError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as {
      error?: string | { code?: string; message?: string };
      message?: string;
    };
    if (typeof body.error === 'object' && body.error !== null) {
      return body.error.message ?? body.error.code ?? `HTTP ${response.status}`;
    }
    return body.message ?? body.error ?? `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}

export function createGooglePortabilityClient(
  options: GooglePortabilityClientOptions = {},
): GooglePortabilityClient {
  const fetchImpl = options.fetchImpl ?? fetch;

  const base = () => resolveBaseUrl(options.baseUrl);

  return {
    async initiate(request) {
      if (!isGooglePortabilityImportEnabled()) {
        throw new Error(
          'Google Data Portability import is disabled in this build. Use the Takeout / CSV / GeoJSON importer instead.',
        );
      }
      const scopes = request.scopes ?? [GOOGLE_REVIEWS_SCOPE];
      // Runtime guard: restricted or unconfigured scopes never leave the app.
      assertAllowedGoogleScopes(scopes);
      if (!request.code && !request.accessToken) {
        throw new Error('Google authorization is required before starting an import.');
      }

      const response = await fetchImpl(`${base()}/api/import/google/initiate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: request.signal,
        body: JSON.stringify({
          scopes,
          resources: ['maps.reviews'],
          code: request.code,
          accessToken: request.accessToken,
          redirectUri: request.redirectUri,
          startTime: request.startTime,
          endTime: request.endTime,
          accessType: request.accessType,
        }),
      });
      if (!response.ok) {
        throw new Error(`Google import could not start: ${await readError(response)}`);
      }
      const json = (await response.json()) as {
        jobId?: string;
        state?: unknown;
        message?: string;
      };
      if (!json.jobId) throw new Error('Google import worker returned no job id.');
      return {
        jobId: json.jobId,
        state: normalizeJobState(json.state),
        ...(json.message ? { message: json.message } : {}),
      };
    },

    async getStatus(jobId, opts) {
      const response = await fetchImpl(
        `${base()}/api/import/google/status/${encodeURIComponent(jobId)}`,
        { signal: opts?.signal },
      );
      if (!response.ok) {
        throw new Error(`Google import status failed: ${await readError(response)}`);
      }
      const json = (await response.json()) as {
        jobId?: string;
        state?: unknown;
        message?: string;
        downloadUrl?: string;
        expiresAt?: number;
      };
      return {
        jobId: json.jobId ?? jobId,
        state: normalizeJobState(json.state),
        ...(json.message ? { message: json.message } : {}),
        ...(json.downloadUrl ? { downloadUrl: json.downloadUrl } : {}),
        ...(typeof json.expiresAt === 'number' ? { expiresAt: json.expiresAt } : {}),
      };
    },

    async resetAuthorization(request) {
      const response = await fetchImpl(`${base()}/api/import/google/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: request.signal,
        body: JSON.stringify({
          jobId: request.jobId,
          accessToken: request.accessToken,
        }),
      });
      if (!response.ok) {
        throw new Error(`Could not reset Google authorization: ${await readError(response)}`);
      }
    },

    async fetchArchive(status, opts) {
      if (!status.downloadUrl) {
        throw new Error('Google import archive is not ready yet.');
      }
      const url = /^https?:\/\//i.test(status.downloadUrl)
        ? status.downloadUrl
        : `${base()}${status.downloadUrl.startsWith('/') ? '' : '/'}${status.downloadUrl}`;
      const response = await fetchImpl(url, { signal: opts?.signal });
      if (!response.ok) {
        throw new Error(`Could not download Google import archive: ${await readError(response)}`);
      }
      const buffer = await response.arrayBuffer();
      return new Uint8Array(buffer);
    },
  };
}

export interface PollGooglePortabilityOptions {
  intervalMs?: number;
  maxAttempts?: number;
  signal?: AbortSignal;
  onUpdate?: (status: GooglePortabilityStatus) => void;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Poll a job until it is COMPLETE, FAILED or CANCELLED. Returns the terminal
 * status so callers can decide whether to download the archive or show the
 * failure. `resetAuthorization` is the caller's responsibility (both success
 * and cancellation paths must call it).
 */
export async function pollGooglePortabilityJob(
  client: GooglePortabilityClient,
  jobId: string,
  options: PollGooglePortabilityOptions = {},
): Promise<GooglePortabilityStatus> {
  const intervalMs = options.intervalMs ?? 2000;
  const maxAttempts = options.maxAttempts ?? 150;
  const sleep = options.sleep ?? defaultSleep;

  let last: GooglePortabilityStatus = { jobId, state: 'IN_PROGRESS' };
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      return { jobId, state: 'CANCELLED', message: 'Import cancelled' };
    }
    last = await client.getStatus(jobId, { signal: options.signal });
    options.onUpdate?.(last);
    if (last.state !== 'IN_PROGRESS') return last;
    if (attempt < maxAttempts - 1) {
      await sleep(intervalMs);
    }
  }
  return {
    ...last,
    state: 'FAILED',
    message: last.message ?? 'Google export is taking longer than expected.',
  };
}

export interface RunGooglePortabilityImportOptions extends PollGooglePortabilityOptions {
  redirectUri?: string;
  code?: string;
  accessToken?: string;
}

export interface GooglePortabilityRunResult {
  status: GooglePortabilityStatus;
  archive?: Uint8Array;
  /** True when the worker confirmed `resetAuthorization` after the run. */
  authorizationReset: boolean;
}

/**
 * Initiate -> poll -> download with guaranteed `resetAuthorization` in the
 * finally path (success, FAILED, CANCELLED, abort, or download error). The raw
 * archive is returned to the caller and never persisted here.
 */
export async function runGooglePortabilityImport(
  client: GooglePortabilityClient,
  request: GooglePortabilityInitiateRequest,
  options: RunGooglePortabilityImportOptions = {},
): Promise<GooglePortabilityRunResult> {
  let jobId: string | undefined;
  let status: GooglePortabilityStatus | undefined;
  let archive: Uint8Array | undefined;
  let failure: unknown;
  let failed = false;
  try {
    const started = await client.initiate(request);
    jobId = started.jobId;
    status = started;
    if (status.state === 'IN_PROGRESS') {
      status = await pollGooglePortabilityJob(client, jobId, options);
    }
    if (status.state === 'COMPLETE') {
      archive = await client.fetchArchive(status, { signal: options.signal });
    }
  } catch (error) {
    failure = error;
    failed = true;
  }

  let authorizationReset = false;
  if (jobId) {
    try {
      await client.resetAuthorization({
        jobId,
        accessToken: request.accessToken,
      });
      authorizationReset = true;
    } catch {
      authorizationReset = false;
    }
  }
  if (failed) throw failure;
  return { status: status!, archive, authorizationReset };
}

/** Small helper the UI uses to explain why the OAuth path is unavailable. */
export function getPortabilityUnavailableReason(): string | null {
  if (!isPortabilityConfigured()) {
    return 'Google Data Portability import is not configured in this build. Use the Takeout / CSV / GeoJSON importer instead.';
  }
  return null;
}

function isPortabilityConfigured(): boolean {
  try {
    if (!isGooglePortabilityImportEnabled()) return false;
    assertAllowedGoogleScopes([GOOGLE_REVIEWS_SCOPE]);
    return Boolean(process.env.EXPO_PUBLIC_GOOGLE_PORTABILITY_API_URL);
  } catch {
    return false;
  }
}
