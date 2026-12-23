import http from 'node:http';
import { WorkerError, createPortabilityWorker } from './googlePortability.mjs';
import { ScopeNotAllowedError, ResourceNotAllowedError } from './scopeGuard.mjs';

const MAX_BODY_BYTES = 64 * 1024;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new WorkerError(413, 'BODY_TOO_LARGE', 'Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new WorkerError(400, 'INVALID_JSON', 'Request body must be JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

/**
 * Create the stateless/short-lived HTTP worker. Exported so tests can inject a
 * mocked `fetchImpl`; the default export below starts a Node HTTP server.
 */
export function createRequestHandler(options = {}) {
  const worker = createPortabilityWorker(options);
  const allowedOrigin = options.env?.ALLOWED_ORIGIN ?? process.env.ALLOWED_ORIGIN ?? '';

  return async function handle(req, res) {
    if (allowedOrigin) {
      res.setHeader('access-control-allow-origin', allowedOrigin);
      res.setHeader('access-control-allow-headers', 'content-type');
      res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;
      const method = req.method ?? 'GET';

      if (method === 'GET' && path === '/health') {
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'POST' && path === '/api/import/google/initiate') {
        const body = await readJsonBody(req);
        const result = await worker.initiate(body);
        return sendJson(res, 200, result);
      }

      const statusMatch = path.match(/^\/api\/import\/google\/status\/([^/]+)$/);
      if (method === 'GET' && statusMatch) {
        const result = await worker.status(decodeURIComponent(statusMatch[1]));
        return sendJson(res, 200, result);
      }

      if (method === 'POST' && path === '/api/import/google/reset') {
        const body = await readJsonBody(req);
        const result = await worker.reset(body);
        return sendJson(res, 200, result);
      }

      const downloadMatch = path.match(/^\/api\/import\/google\/archive\/([^/]+)\/download$/);
      if (method === 'GET' && downloadMatch) {
        const part = url.searchParams.get('part') ?? '0';
        const upstream = await worker.download(decodeURIComponent(downloadMatch[1]), part);
        res.writeHead(200, {
          'content-type': upstream.headers.get('content-type') || 'application/zip',
          'cache-control': 'no-store',
        });
        if (!upstream.body) {
          res.end(Buffer.alloc(0));
          return;
        }
        const reader = upstream.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(Buffer.from(value));
          }
        } finally {
          res.end();
        }
        return;
      }

      if (method === 'POST' && path === '/api/import/google/drive/download') {
        const body = await readJsonBody(req);
        const upstream = await worker.driveDownload(body);
        res.writeHead(200, {
          'content-type': upstream.response.headers.get('content-type') || 'application/zip',
          'cache-control': 'no-store',
        });
        if (!upstream.response.body) {
          res.end(Buffer.alloc(0));
          await upstream.revoke();
          return;
        }
        const reader = upstream.response.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            res.write(Buffer.from(value));
          }
        } finally {
          res.end();
          await upstream.revoke();
        }
        return;
      }

      return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found' } });
    } catch (error) {
      if (error instanceof ScopeNotAllowedError || error instanceof ResourceNotAllowedError) {
        return sendJson(res, 403, {
          error: { code: error.code, message: error.message },
        });
      }
      if (error instanceof WorkerError) {
        return sendJson(res, error.status, {
          error: { code: error.code, message: error.message },
        });
      }
      // Never log tokens or signed URLs: report only a generic internal error.
      return sendJson(res, 500, {
        error: { code: 'INTERNAL_ERROR', message: 'Import bridge failed' },
      });
    }
  };
}

export function startServer(options = {}) {
  const handler = createRequestHandler(options);
  const port = Number(options.port ?? process.env.PORT ?? 8787);
  const server = http.createServer((req, res) => {
    handler(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
      }
      res.end('{"error":{"code":"INTERNAL_ERROR","message":"Import bridge failed"}}');
    });
  });
  server.listen(port, () => {
    // Deliberately no token/URL output.
    console.log(`Google import portability worker listening on :${port}`);
  });
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startServer();
}
