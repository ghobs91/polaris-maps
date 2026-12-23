import { getStore } from '@netlify/blobs';
import {
  WorkerError,
  createPortabilityWorker,
} from '../../../portability-worker/src/googlePortability.mjs';
import {
  ScopeNotAllowedError,
  ResourceNotAllowedError,
} from '../../../portability-worker/src/scopeGuard.mjs';

const MAX_BODY_BYTES = 64 * 1024;
const allowedOrigin = (process.env.ALLOWED_ORIGIN ?? '').trim();

function corsHeaders() {
  if (!allowedOrigin) return {};
  return {
    'access-control-allow-origin': allowedOrigin,
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
  };
}

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      ...corsHeaders(),
    },
  });
}

async function readJsonBody(req) {
  const text = await req.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
    throw new WorkerError(413, 'BODY_TOO_LARGE', 'Request body too large');
  }
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new WorkerError(400, 'INVALID_JSON', 'Request body must be JSON');
  }
}

function createBlobJobStore() {
  const store = getStore({ name: 'google-import-jobs', consistency: 'strong' });
  return {
    async get(key) {
      return (await store.get(key, { type: 'json', consistency: 'strong' })) ?? null;
    },
    async set(key, value) {
      await store.setJSON(key, value);
    },
    async delete(key) {
      await store.delete(key);
    },
  };
}

let cachedWorker = null;

function getWorker() {
  if (!cachedWorker) {
    cachedWorker = createPortabilityWorker({
      env: process.env,
      store: createBlobJobStore(),
    });
  }
  return cachedWorker;
}

export default async function handler(req) {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  try {
    const url = new URL(req.url);
    const path = url.pathname;
    const method = req.method ?? 'GET';
    const worker = getWorker();

    if (method === 'GET' && path === '/api/import/google/health') {
      return jsonResponse(200, { ok: true });
    }

    if (method === 'POST' && path === '/api/import/google/initiate') {
      const body = await readJsonBody(req);
      return jsonResponse(200, await worker.initiate(body));
    }

    const statusMatch = path.match(/^\/api\/import\/google\/status\/([^/]+)$/);
    if (method === 'GET' && statusMatch) {
      return jsonResponse(200, await worker.status(decodeURIComponent(statusMatch[1])));
    }

    if (method === 'POST' && path === '/api/import/google/reset') {
      const body = await readJsonBody(req);
      return jsonResponse(200, await worker.reset(body));
    }

    const downloadMatch = path.match(/^\/api\/import\/google\/archive\/([^/]+)\/download$/);
    if (method === 'GET' && downloadMatch) {
      const part = url.searchParams.get('part') ?? '0';
      const upstream = await worker.download(decodeURIComponent(downloadMatch[1]), part);
      return new Response(upstream.body, {
        status: 200,
        headers: {
          'content-type': upstream.headers.get('content-type') || 'application/zip',
          'cache-control': 'no-store',
          ...corsHeaders(),
        },
      });
    }

    if (method === 'POST' && path === '/api/import/google/drive/download') {
      const body = await readJsonBody(req);
      const upstream = await worker.driveDownload(body);
      const headers = {
        'content-type': upstream.response.headers.get('content-type') || 'application/zip',
        'cache-control': 'no-store',
        ...corsHeaders(),
      };
      if (!upstream.response.body) {
        await upstream.revoke();
        return new Response(null, { status: 200, headers });
      }
      const reader = upstream.response.body.getReader();
      let revoked = false;
      const revokeOnce = async () => {
        if (revoked) return;
        revoked = true;
        await upstream.revoke();
      };
      const stream = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) {
              await revokeOnce();
              controller.close();
              return;
            }
            controller.enqueue(value);
          } catch (error) {
            await revokeOnce();
            controller.error(error);
          }
        },
        async cancel(reason) {
          try {
            await reader.cancel(reason);
          } finally {
            await revokeOnce();
          }
        },
      });
      return new Response(stream, { status: 200, headers });
    }

    return jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
  } catch (error) {
    if (error instanceof ScopeNotAllowedError || error instanceof ResourceNotAllowedError) {
      return jsonResponse(403, {
        error: { code: error.code, message: error.message },
      });
    }
    if (error instanceof WorkerError) {
      return jsonResponse(error.status, {
        error: { code: error.code, message: error.message },
      });
    }
    // Never log tokens or signed archive URLs.
    console.error(
      'Google import function failed',
      error instanceof Error ? error.name : 'unknown error',
    );
    return jsonResponse(500, {
      error: { code: 'INTERNAL_ERROR', message: 'Import bridge failed' },
    });
  }
}

export const config = {
  path: '/api/import/google/*',
};
