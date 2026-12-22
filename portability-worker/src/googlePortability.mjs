/**
 * Minimal ephemeral bridge to Google's Data Portability API.
 *
 * Only reviews (`maps.reviews`) are requested. OAuth access tokens and archive
 * download URLs live in the in-memory job map for the lifetime of a job and are
 * never logged or returned to the app (the archive is streamed through the
 * worker instead). Jobs are evicted after `JOB_TTL_MS` (default 15 minutes).
 */

import crypto from 'node:crypto';
import {
  REVIEWS_SCOPE,
  assertAllowedResources,
  assertAllowedScopes,
  resolveAllowedScopes,
} from './scopeGuard.mjs';

const GOOGLE_API_BASE = 'https://dataportability.googleapis.com/v1';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';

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

function pickArchiveUri(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const candidates = [
    payload.downloadUrl,
    payload.archiveDownloadUrl,
    payload.url,
    ...(Array.isArray(payload.archiveDataUris) ? payload.archiveDataUris : []),
    ...(Array.isArray(payload.downloadUrls) ? payload.downloadUrls : []),
    ...(Array.isArray(payload.uris) ? payload.uris : []),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && /^https:\/\//.test(candidate)) return candidate;
    if (candidate && typeof candidate === 'object' && typeof candidate.uri === 'string') {
      return candidate.uri;
    }
  }
  return null;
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
  const jobTtlMs = Number(options.jobTtlMs ?? env.JOB_TTL_MS ?? 15 * 60 * 1000);
  const now = options.now ?? Date.now;
  /** @type {Map<string, any>} */
  const jobs = new Map();

  // Fail closed at startup if deployment config names a restricted scope.
  const configuredScopes = resolveAllowedScopes(env);
  void configuredScopes;

  function sweepExpired() {
    const cutoff = now() - jobTtlMs;
    for (const [id, job] of jobs) {
      if (job.updatedAt < cutoff) jobs.delete(id);
    }
  }

  function requireJob(jobId) {
    sweepExpired();
    const job = jobs.get(jobId);
    if (!job) throw new WorkerError(404, 'JOB_NOT_FOUND', 'Import job not found or expired');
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

  async function exchangeCode({ code, redirectUri }) {
    const clientId = env.GOOGLE_OAUTH_CLIENT_ID;
    const clientSecret = env.GOOGLE_OAUTH_CLIENT_SECRET;
    if (!clientId || !clientSecret) {
      throw new WorkerError(500, 'OAUTH_NOT_CONFIGURED', 'Google OAuth client is not configured');
    }
    if (!code) throw new WorkerError(400, 'MISSING_CODE', 'Missing OAuth authorization code');
    const params = new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri || env.GOOGLE_OAUTH_REDIRECT_URI || '',
      grant_type: 'authorization_code',
    });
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
      const scopes =
        Array.isArray(body?.scopes) && body.scopes.length > 0 ? body.scopes : [REVIEWS_SCOPE];
      assertAllowedScopes(scopes, env);
      const resources = assertAllowedResources(body?.resources ?? ['maps.reviews']);

      let accessToken = typeof body?.accessToken === 'string' ? body.accessToken : null;
      let tokenExpiresAt = now() + Number(body?.expiresIn ?? 3600) * 1000;
      if (!accessToken) {
        const token = await exchangeCode({
          code: body?.code,
          redirectUri: body?.redirectUri,
        });
        accessToken = token.accessToken;
        tokenExpiresAt = now() + token.expiresIn * 1000;
      }

      const payload = { resources };
      if (body?.accessType) payload.accessType = body.accessType;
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
        archiveUri: null,
        createdAt: now(),
        updatedAt: now(),
      };
      jobs.set(jobId, job);

      return {
        jobId,
        state: job.state,
        resources,
        scopes,
      };
    },

    async status(jobId) {
      const job = requireJob(jobId);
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
        job.archiveUri = pickArchiveUri(result);
      } else {
        job.archiveUri = null;
      }
      const out = { jobId, state: job.state, archiveJobId: job.archiveJobId };
      if (job.state === 'COMPLETE') {
        // Never expose the upstream signed URL or bearer token to the app.
        out.downloadUrl = job.archiveUri ? `/api/import/google/archive/${jobId}/download` : null;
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
      let archiveJobId = typeof body?.archiveJobId === 'string' ? body.archiveJobId : null;
      let accessToken = typeof body?.accessToken === 'string' ? body.accessToken : null;
      let job = null;

      if (jobId) {
        job = jobs.get(jobId);
        if (!job) throw new WorkerError(404, 'JOB_NOT_FOUND', 'Import job not found or expired');
        archiveJobId = job.archiveJobId;
        accessToken = job.accessToken;
      }
      if (!archiveJobId || !accessToken) {
        throw new WorkerError(400, 'MISSING_JOB', 'Missing jobId or archive authorization');
      }

      const response = await fetchImpl(
        `${apiBase}/archiveJobs/${encodeURIComponent(archiveJobId)}:resetAuthorization`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({}),
        },
      );
      if (!response.ok && response.status !== 404) {
        await upstreamJson(response, 'Google Data Portability reset failed');
      }
      if (jobId) jobs.delete(jobId);
      return { reset: true, jobId };
    },

    async download(jobId) {
      const job = requireJob(jobId);
      if (job.state !== 'COMPLETE' || !job.archiveUri) {
        throw new WorkerError(409, 'ARCHIVE_NOT_READY', 'Archive is not ready for download');
      }
      const response = await fetchImpl(job.archiveUri, { method: 'GET' });
      if (!response.ok) {
        throw new WorkerError(502, 'GOOGLE_UPSTREAM_ERROR', 'Archive download failed');
      }
      return response;
    },

    /** Snapshot for tests/diagnostics — deliberately unrelated to secrets. */
    jobCount() {
      sweepExpired();
      return jobs.size;
    },
  };
}
