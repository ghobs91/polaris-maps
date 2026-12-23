/**
 * Minimal ephemeral bridge to Google's Data Portability API.
 *
 * The bridge supports reviews (`maps.reviews`) by default and saved place
 * lists (`maps.starred_places`, `maps.aliased_places`) only when the
 * deployment explicitly opts in and whitelists the restricted scopes. OAuth
 * access tokens and signed archive URLs live only in the in-memory job map for
 * the lifetime of a job; they are never logged or returned to the app. Archive
 * bytes are streamed through the worker instead. Jobs are evicted after
 * `JOB_TTL_MS` (default 15 minutes).
 */

import crypto from 'node:crypto';
import {
  DRIVE_FILE_SCOPE,
  REVIEWS_SCOPE,
  assertAllowedDriveScopes,
  assertAllowedScopes,
  assertResourcesMatchScopes,
  resolveAllowedScopes,
  resourcesForScopes,
} from './scopeGuard.mjs';

const GOOGLE_API_BASE = 'https://dataportability.googleapis.com/v1';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const DRIVE_FILE_ID_PATTERN = /^[A-Za-z0-9._-]{1,512}$/;

const NORMALIZED_STATES = {
  IN_PROGRESS: 'IN_PROGRESS',
  COMPLETE: 'COMPLETE',
  COMPLETED: 'COMPLETE',
  SUCCEEDED: 'COMPLETE',
  FAILED: 'FAILED',
  ERROR: 'FAILED',
  CANCELLED: 'CANCELLED',
  CANCELED: 'CANCELLED',
};

export class WorkerError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'WorkerError';
    this.status = status;
    this.code = code;
  }
}

function normalizeState(raw) {
  if (!raw) return 'IN_PROGRESS';
  const key = String(raw)
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  return NORMALIZED_STATES[key] ?? 'IN_PROGRESS';
}

function collectUris(...values) {
  const uris = [];
  for (const value of values) {
    if (typeof value === 'string' && /^https:\/\//.test(value)) {
      uris.push(value);
    } else if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === 'string' && /^https:\/\//.test(entry)) {
          uris.push(entry);
        } else if (entry && typeof entry === 'object') {
          const nested = entry.uri ?? entry.url;
          if (typeof nested === 'string' && /^https:\/\//.test(nested)) uris.push(nested);
        }
      }
    } else if (value && typeof value === 'object') {
      const nested = value.uri ?? value.url;
      if (typeof nested === 'string' && /^https:\/\//.test(nested)) uris.push(nested);
    }
  }
  return [...new Set(uris)];
}

/** Google returns `urls: string[]`; legacy/proxy payloads may use other keys. */
function pickArchiveUris(payload) {
  if (!payload || typeof payload !== 'object') return [];
  return collectUris(
    payload.urls,
    payload.archiveDataUris,
    payload.downloadUrls,
    payload.uris,
    payload.archiveUris,
    payload.downloadUrl,
    payload.archiveDownloadUrl,
    payload.url,
  );
}

export function createPortabilityWorker(options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const apiBase = (
    options.apiBase ??
    env.GOOGLE_DATAPORTABILITY_API_BASE ??
    GOOGLE_API_BASE
  ).replace(/\/$/, '');
  const tokenUrl = env.GOOGLE_OAUTH_TOKEN_URL ?? GOOGLE_TOKEN_URL;
  const driveApiBase = (
    options.driveApiBase ??
    env.GOOGLE_DRIVE_API_BASE ??
    GOOGLE_DRIVE_API_BASE
  ).replace(/\/$/, '');
  const revokeUrl = env.GOOGLE_OAUTH_REVOKE_URL ?? GOOGLE_REVOKE_URL;
  const jobTtlMs = Number(options.jobTtlMs ?? env.JOB_TTL_MS ?? 15 * 60 * 1000);
  const now = options.now ?? Date.now;
  /** @type {Map<string, any>} */
  const jobs = new Map();
  /** Optional async job store (e.g. Netlify Blobs): get/set/delete. */
  const externalStore = options.store ?? null;

  // Fail closed at startup if deployment config names an unsupported scope or
  // a restricted scope without the explicit opt-in.
  const configuredScopes = resolveAllowedScopes(env);
  void configuredScopes;

  async function readJob(jobId) {
    if (externalStore) return (await externalStore.get(jobId)) ?? null;
    return jobs.get(jobId) ?? null;
  }

  async function writeJob(job) {
    if (externalStore) {
      await externalStore.set(job.jobId, job);
    } else {
      jobs.set(job.jobId, job);
    }
  }

  async function deleteJob(jobId) {
    if (externalStore) {
      await externalStore.delete(jobId);
    } else {
      jobs.delete(jobId);
    }
  }

  function sweepExpired() {
    if (externalStore) return;
    const cutoff = now() - jobTtlMs;
    for (const [id, job] of jobs) {
      if (job.updatedAt < cutoff) jobs.delete(id);
    }
  }

  async function requireJob(jobId) {
    sweepExpired();
    const job = await readJob(jobId);
    if (!job) throw new WorkerError(404, 'JOB_NOT_FOUND', 'Import job not found or expired');
    if (job.updatedAt < now() - jobTtlMs) {
      await deleteJob(jobId);
      throw new WorkerError(404, 'JOB_NOT_FOUND', 'Import job not found or expired');
    }
    return job;
  }

  async function upstreamJson(response, fallbackMessage) {
    const text = await response.text().catch(() => '');
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!response.ok) {
      const reason = body?.error?.message || body?.error_description || fallbackMessage;
      throw new WorkerError(502, 'GOOGLE_UPSTREAM_ERROR', reason);
    }
    return body ?? {};
  }

  async function exchangeCode({ code, redirectUri, codeVerifier }) {
    const clientId = env.GOOGLE_OAUTH_CLIENT_ID;
    const clientSecret = env.GOOGLE_OAUTH_CLIENT_SECRET;
    if (!clientId) {
      throw new WorkerError(500, 'OAUTH_NOT_CONFIGURED', 'Google OAuth client is not configured');
    }
    if (!clientSecret && !codeVerifier) {
      throw new WorkerError(
        500,
        'OAUTH_NOT_CONFIGURED',
        'Google OAuth client needs GOOGLE_OAUTH_CLIENT_SECRET or a PKCE codeVerifier',
      );
    }
    if (!code) throw new WorkerError(400, 'MISSING_CODE', 'Missing OAuth authorization code');
    const params = new URLSearchParams({
      code,
      client_id: clientId,
      redirect_uri: redirectUri || env.GOOGLE_OAUTH_REDIRECT_URI || '',
      grant_type: 'authorization_code',
    });
    if (clientSecret) params.set('client_secret', clientSecret);
    if (codeVerifier) params.set('code_verifier', codeVerifier);
    const response = await fetchImpl(tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    const body = await upstreamJson(response, 'OAuth token exchange failed');
    if (!body.access_token) {
      throw new WorkerError(502, 'GOOGLE_UPSTREAM_ERROR', 'OAuth token exchange returned no token');
    }
    return { accessToken: body.access_token, expiresIn: Number(body.expires_in ?? 3600) };
  }

  return {
    async initiate(body) {
      const requestedScopes =
        Array.isArray(body?.scopes) && body.scopes.length > 0 ? body.scopes : [REVIEWS_SCOPE];
      const scopes = assertAllowedScopes(requestedScopes, env);
      const resources =
        body?.resources !== undefined
          ? assertResourcesMatchScopes(body.resources, scopes, env)
          : resourcesForScopes(scopes, env);

      let accessToken = typeof body?.accessToken === 'string' ? body.accessToken : null;
      let tokenExpiresAt = now() + Number(body?.expiresIn ?? 3600) * 1000;
      if (!accessToken) {
        const token = await exchangeCode({
          code: body?.code,
          redirectUri: body?.redirectUri,
          codeVerifier: typeof body?.codeVerifier === 'string' ? body.codeVerifier : undefined,
        });
        accessToken = token.accessToken;
        tokenExpiresAt = now() + token.expiresIn * 1000;
      }

      // Google only accepts resources + optional time bounds on initiate;
      // accessType is a response field, not a request field.
      const payload = { resources };
      if (body?.startTime) payload.startTime = body.startTime;
      if (body?.endTime) payload.endTime = body.endTime;

      const response = await fetchImpl(`${apiBase}/portabilityArchive:initiate`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const result = await upstreamJson(response, 'Google Data Portability initiate failed');
      const archiveJobId =
        result.archiveJobId ||
        result.jobId ||
        (result.name ? String(result.name).split('/').pop() : null);
      if (!archiveJobId) {
        throw new WorkerError(
          502,
          'GOOGLE_UPSTREAM_ERROR',
          'Initiate response had no archiveJobId',
        );
      }

      const jobId = crypto.randomUUID();
      const job = {
        jobId,
        archiveJobId,
        accessToken,
        tokenExpiresAt,
        state: 'IN_PROGRESS',
        archiveUris: [],
        createdAt: now(),
        updatedAt: now(),
      };
      await writeJob(job);

      return {
        jobId,
        state: job.state,
        resources,
        scopes,
      };
    },

    async status(jobId) {
      const job = await requireJob(jobId);
      const response = await fetchImpl(
        `${apiBase}/archiveJobs/${encodeURIComponent(job.archiveJobId)}/portabilityArchiveState`,
        {
          method: 'GET',
          headers: { authorization: `Bearer ${job.accessToken}` },
        },
      );
      const result = await upstreamJson(response, 'Google Data Portability status failed');
      job.state = normalizeState(result.state);
      job.updatedAt = now();
      if (job.state === 'COMPLETE') {
        job.archiveUris = pickArchiveUris(result);
      } else {
        job.archiveUris = [];
      }
      await writeJob(job);
      const out = { jobId, state: job.state, archiveJobId: job.archiveJobId };
      if (job.state === 'COMPLETE') {
        // Never expose upstream signed URLs or bearer tokens to the app; the
        // app only receives worker-relative short-lived download paths.
        const basePath = `/api/import/google/archive/${jobId}/download`;
        if (job.archiveUris.length === 0) {
          out.downloadUrl = null;
          out.downloadUrls = [];
        } else if (job.archiveUris.length === 1) {
          out.downloadUrl = basePath;
          out.downloadUrls = [basePath];
        } else {
          out.downloadUrl = basePath;
          out.downloadUrls = job.archiveUris.map((_, index) => `${basePath}?part=${index}`);
        }
      }
      if (job.state === 'FAILED' || job.state === 'CANCELLED') {
        out.message =
          result.error?.message ||
          result.message ||
          `Google archive job ${job.state.toLowerCase()}`;
      }
      return out;
    },

    async reset(body) {
      const jobId = typeof body?.jobId === 'string' ? body.jobId : null;
      let accessToken = typeof body?.accessToken === 'string' ? body.accessToken : null;
      let job = null;

      if (jobId) {
        job = await requireJob(jobId);
        accessToken = job.accessToken;
      }
      // Reset authorization revokes the grant itself, not a per-job archive;
      // it only needs the bearer token, with or without a tracked job.
      if (!accessToken) {
        throw new WorkerError(400, 'MISSING_TOKEN', 'Missing jobId or Google access token');
      }

      const response = await fetchImpl(`${apiBase}/authorization:reset`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      if (!response.ok) {
        await upstreamJson(response, 'Google Data Portability reset failed');
      }
      if (job && jobId) await deleteJob(jobId);
      return { reset: true, jobId };
    },

    async download(jobId, partIndex = 0) {
      const job = await requireJob(jobId);
      if (job.state !== 'COMPLETE' || job.archiveUris.length === 0) {
        throw new WorkerError(409, 'ARCHIVE_NOT_READY', 'Archive is not ready for download');
      }
      const index = Number(partIndex);
      if (!Number.isInteger(index) || index < 0 || index >= job.archiveUris.length) {
        throw new WorkerError(400, 'INVALID_ARCHIVE_PART', 'Archive part does not exist');
      }
      const uri = job.archiveUris[index];
      const response = await fetchImpl(uri, { method: 'GET' });
      if (!response.ok) {
        throw new WorkerError(502, 'GOOGLE_UPSTREAM_ERROR', 'Archive download failed');
      }
      return response;
    },

    /**
     * Exchange the one-time Picker authorization code and stream a Drive file
     * (typically the user's Takeout ZIP). The access token never leaves this
     * closure; `revoke()` invalidates it after the body has been consumed.
     * Only the non-restricted `drive.file` scope is accepted — Google Picker
     * grants access solely to the file the user selected.
     */
    async driveDownload(body) {
      const requestedScopes =
        Array.isArray(body?.scopes) && body.scopes.length > 0
          ? body.scopes
          : [typeof body?.scope === 'string' ? body.scope : DRIVE_FILE_SCOPE];
      const scopes = assertAllowedDriveScopes(requestedScopes, env);
      const fileId = typeof body?.fileId === 'string' ? body.fileId.trim() : '';
      if (!fileId || !DRIVE_FILE_ID_PATTERN.test(fileId)) {
        throw new WorkerError(400, 'INVALID_FILE_ID', 'A Google Drive file must be selected');
      }

      const token = await exchangeCode({
        code: body?.code,
        redirectUri: body?.redirectUri,
        codeVerifier: typeof body?.codeVerifier === 'string' ? body.codeVerifier : undefined,
      });

      const response = await fetchImpl(
        `${driveApiBase}/files/${encodeURIComponent(fileId)}?alt=media`,
        {
          method: 'GET',
          headers: { authorization: `Bearer ${token.accessToken}` },
        },
      );
      if (!response.ok) {
        await upstreamJson(response, 'Google Drive download failed');
        throw new WorkerError(502, 'GOOGLE_UPSTREAM_ERROR', 'Google Drive download failed');
      }

      let revoked = false;
      const revoke = async () => {
        if (revoked) return;
        revoked = true;
        try {
          await fetchImpl(revokeUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ token: token.accessToken }).toString(),
          });
        } catch {
          // Best-effort revocation; the token is short-lived and never stored.
        }
      };

      return { response, fileId, scopes, revoke };
    },

    /** Snapshot for tests/diagnostics — deliberately unrelated to secrets. */
    jobCount() {
      sweepExpired();
      return jobs.size;
    },
  };
}
