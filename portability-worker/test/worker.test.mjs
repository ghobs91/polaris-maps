import test from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createPortabilityWorker, WorkerError } from '../src/googlePortability.mjs';
import { startServer } from '../src/server.mjs';
import {
  assertAllowedResources,
  assertAllowedScopes,
  assertResourcesMatchScopes,
  resolveAllowedScopes,
  resourcesForScopes,
  ScopeNotAllowedError,
  ResourceNotAllowedError,
  REVIEWS_SCOPE,
  STARRED_PLACES_SCOPE,
  ALIASED_PLACES_SCOPE,
  DRIVE_FILE_SCOPE,
  resolveAllowedDriveScopes,
  assertAllowedDriveScopes,
} from '../src/scopeGuard.mjs';

const baseEnv = {
  GOOGLE_OAUTH_CLIENT_ID: 'client-id',
  GOOGLE_OAUTH_CLIENT_SECRET: 'client-secret',
  GOOGLE_OAUTH_REDIRECT_URI: 'app.polarismaps.app:/oauth/google-import',
  JOB_TTL_MS: '900000',
};

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function mockFetch(handlers) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    for (const [matcher, handler] of handlers) {
      if (String(url).includes(matcher)) return handler(String(url), init);
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  return { fetchImpl, calls };
}

test('scope guard allows only the reviews scope', () => {
  assert.deepEqual(resolveAllowedScopes(baseEnv), [REVIEWS_SCOPE]);
  assert.deepEqual(assertAllowedScopes([REVIEWS_SCOPE], baseEnv), [REVIEWS_SCOPE]);
  assert.deepEqual(assertAllowedResources(undefined), ['maps.reviews']);
});

test('Drive scope guard only allows non-restricted drive.file', () => {
  assert.deepEqual(resolveAllowedDriveScopes(baseEnv), [DRIVE_FILE_SCOPE]);
  assert.deepEqual(assertAllowedDriveScopes([DRIVE_FILE_SCOPE], baseEnv), [DRIVE_FILE_SCOPE]);
  assert.throws(() => assertAllowedDriveScopes(['openid'], baseEnv), ScopeNotAllowedError);
  assert.throws(
    () => assertAllowedDriveScopes(['https://www.googleapis.com/auth/drive.readonly'], baseEnv),
    ScopeNotAllowedError,
  );
  assert.throws(
    () => assertAllowedDriveScopes(['https://www.googleapis.com/auth/drive'], baseEnv),
    ScopeNotAllowedError,
  );
  assert.throws(
    () =>
      resolveAllowedDriveScopes({
        ...baseEnv,
        GOOGLE_DRIVE_SCOPE_ALLOWLIST: 'https://www.googleapis.com/auth/drive.readonly',
      }),
    ScopeNotAllowedError,
  );
  assert.throws(
    () => assertAllowedDriveScopes([DRIVE_FILE_SCOPE, 'openid'], baseEnv),
    ScopeNotAllowedError,
  );
});

test('scope guard rejects restricted scopes and unknown scopes', () => {
  assert.throws(
    () =>
      assertAllowedScopes(
        ['https://www.googleapis.com/auth/dataportability.maps.starred_places'],
        baseEnv,
      ),
    ScopeNotAllowedError,
  );
  assert.throws(
    () =>
      assertAllowedScopes(
        ['https://www.googleapis.com/auth/dataportability.maps.aliased_places'],
        baseEnv,
      ),
    ScopeNotAllowedError,
  );
  assert.throws(() => assertAllowedScopes(['openid'], baseEnv), ScopeNotAllowedError);
  assert.throws(
    () =>
      resolveAllowedScopes({
        ...baseEnv,
        GOOGLE_IMPORT_SCOPE_ALLOWLIST:
          'https://www.googleapis.com/auth/dataportability.maps.starred_places',
      }),
    ScopeNotAllowedError,
  );
  assert.throws(
    () => assertAllowedResources(['maps.reviews', 'maps.starred_places']),
    ResourceNotAllowedError,
  );
});

test('restricted saved-list scopes require opt-in + allowlist and map 1:1 to resources', () => {
  const restrictedEnv = {
    ...baseEnv,
    GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES: '1',
    GOOGLE_IMPORT_SCOPE_ALLOWLIST: [REVIEWS_SCOPE, STARRED_PLACES_SCOPE, ALIASED_PLACES_SCOPE].join(
      ',',
    ),
  };
  assert.deepEqual(resolveAllowedScopes(restrictedEnv), [
    REVIEWS_SCOPE,
    STARRED_PLACES_SCOPE,
    ALIASED_PLACES_SCOPE,
  ]);
  assert.deepEqual(
    assertAllowedScopes([STARRED_PLACES_SCOPE, ALIASED_PLACES_SCOPE], restrictedEnv),
    [STARRED_PLACES_SCOPE, ALIASED_PLACES_SCOPE],
  );
  assert.deepEqual(
    resourcesForScopes([STARRED_PLACES_SCOPE, ALIASED_PLACES_SCOPE], restrictedEnv),
    ['maps.starred_places', 'maps.aliased_places'],
  );
  assert.deepEqual(
    assertResourcesMatchScopes(
      ['maps.starred_places', 'maps.aliased_places'],
      [STARRED_PLACES_SCOPE, ALIASED_PLACES_SCOPE],
      restrictedEnv,
    ),
    ['maps.starred_places', 'maps.aliased_places'],
  );
  assert.throws(
    () => assertResourcesMatchScopes(['maps.reviews'], [STARRED_PLACES_SCOPE], restrictedEnv),
    ResourceNotAllowedError,
  );
  assert.throws(() => assertAllowedScopes([STARRED_PLACES_SCOPE], baseEnv), ScopeNotAllowedError);
});

test('initiate rejects restricted scopes before calling Google', async () => {
  const { fetchImpl, calls } = mockFetch([]);
  const worker = createPortabilityWorker({ env: baseEnv, fetchImpl });
  await assert.rejects(
    () =>
      worker.initiate({
        accessToken: 'token',
        scopes: ['https://www.googleapis.com/auth/dataportability.maps.starred_places'],
      }),
    ScopeNotAllowedError,
  );
  assert.equal(calls.length, 0);
});

test('initiate exchanges code, requests only maps.reviews and hides tokens', async () => {
  const { fetchImpl, calls } = mockFetch([
    [
      'oauth2.googleapis.com/token',
      () => jsonResponse(200, { access_token: 'secret-token', expires_in: 3600 }),
    ],
    [
      'portabilityArchive:initiate',
      () =>
        jsonResponse(200, {
          archiveJobId: 'archive-123',
        }),
    ],
  ]);
  const worker = createPortabilityWorker({ env: baseEnv, fetchImpl });
  const result = await worker.initiate({
    code: 'auth-code',
    redirectUri: baseEnv.GOOGLE_OAUTH_REDIRECT_URI,
  });

  assert.equal(result.jobId.length > 0, true);
  assert.equal(result.state, 'IN_PROGRESS');
  assert.deepEqual(result.resources, ['maps.reviews']);
  assert.equal(JSON.stringify(result).includes('secret-token'), false);

  const initiateCall = calls.find((call) => call.url.includes('portabilityArchive:initiate'));
  assert.ok(initiateCall);
  assert.equal(initiateCall.init.headers.authorization, 'Bearer secret-token');
  assert.deepEqual(JSON.parse(initiateCall.init.body), { resources: ['maps.reviews'] });
});

test('initiate supports PKCE without a client secret and derives saved-list resources', async () => {
  const restrictedEnv = {
    ...baseEnv,
    GOOGLE_OAUTH_CLIENT_SECRET: undefined,
    GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES: '1',
  };
  const { fetchImpl, calls } = mockFetch([
    [
      'oauth2.googleapis.com/token',
      () => jsonResponse(200, { access_token: 'pkce-token', expires_in: 3600 }),
    ],
    ['portabilityArchive:initiate', () => jsonResponse(200, { archiveJobId: 'archive-saved' })],
  ]);
  const worker = createPortabilityWorker({ env: restrictedEnv, fetchImpl });
  const result = await worker.initiate({
    code: 'auth-code',
    codeVerifier: 'verifier-123',
    scopes: [STARRED_PLACES_SCOPE, ALIASED_PLACES_SCOPE],
  });
  assert.deepEqual(result.resources, ['maps.starred_places', 'maps.aliased_places']);
  assert.deepEqual(result.scopes, [STARRED_PLACES_SCOPE, ALIASED_PLACES_SCOPE]);

  const tokenCall = calls.find((call) => call.url.includes('oauth2.googleapis.com/token'));
  const tokenParams = new URLSearchParams(tokenCall.init.body);
  assert.equal(tokenParams.get('code_verifier'), 'verifier-123');
  assert.equal(tokenParams.has('client_secret'), false);
  const initiateCall = calls.find((call) => call.url.includes('portabilityArchive:initiate'));
  assert.deepEqual(JSON.parse(initiateCall.init.body), {
    resources: ['maps.starred_places', 'maps.aliased_places'],
  });
});

test('initiate rejects resources that do not match the requested scopes', async () => {
  const restrictedEnv = {
    ...baseEnv,
    GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES: '1',
  };
  const worker = createPortabilityWorker({
    env: restrictedEnv,
    fetchImpl: mockFetch([]).fetchImpl,
  });
  await assert.rejects(
    () =>
      worker.initiate({
        accessToken: 'token',
        scopes: [STARRED_PLACES_SCOPE],
        resources: ['maps.reviews'],
      }),
    ResourceNotAllowedError,
  );
});

test('status polls IN_PROGRESS -> COMPLETE and exposes only a worker download path', async () => {
  let state = 'IN_PROGRESS';
  const { fetchImpl } = mockFetch([
    ['portabilityArchive:initiate', () => jsonResponse(200, { archiveJobId: 'archive-123' })],
    [
      '/portabilityArchiveState',
      () =>
        state === 'COMPLETE'
          ? jsonResponse(200, {
              state: 'COMPLETE',
              archiveDataUris: ['https://storage.example/signed-archive?secret=1'],
            })
          : jsonResponse(200, { state }),
    ],
  ]);
  const worker = createPortabilityWorker({ env: baseEnv, fetchImpl });
  const { jobId } = await worker.initiate({ accessToken: 'token' });

  const first = await worker.status(jobId);
  assert.equal(first.state, 'IN_PROGRESS');
  assert.equal(first.downloadUrl, undefined);

  state = 'COMPLETE';
  const second = await worker.status(jobId);
  assert.equal(second.state, 'COMPLETE');
  assert.equal(second.downloadUrl, `/api/import/google/archive/${jobId}/download`);
  assert.equal(JSON.stringify(second).includes('signed-archive'), false);
});

test('status normalizes FAILED and CANCELLED', async () => {
  let state = 'FAILED';
  const { fetchImpl } = mockFetch([
    ['portabilityArchive:initiate', () => jsonResponse(200, { archiveJobId: 'archive-1' })],
    ['/portabilityArchiveState', () => jsonResponse(200, { state, message: 'region unavailable' })],
  ]);
  const worker = createPortabilityWorker({ env: baseEnv, fetchImpl });
  const failed = await worker.initiate({ accessToken: 'token' });
  const failedStatus = await worker.status(failed.jobId);
  assert.equal(failedStatus.state, 'FAILED');
  assert.equal(failedStatus.message, 'region unavailable');

  const second = await worker.initiate({ accessToken: 'token' });
  state = 'CANCELLED';
  const cancelled = await worker.status(second.jobId);
  assert.equal(cancelled.state, 'CANCELLED');
});

test('status exposes every archive URL part and downloads the requested part', async () => {
  const { fetchImpl } = mockFetch([
    ['portabilityArchive:initiate', () => jsonResponse(200, { archiveJobId: 'archive-parts' })],
    [
      '/portabilityArchiveState',
      () =>
        jsonResponse(200, {
          state: 'COMPLETE',
          urls: [
            'https://storage.example/part-1?secret=1',
            'https://storage.example/part-2?secret=2',
          ],
        }),
    ],
    ['storage.example/part-2', () => new Response('second-part', { status: 200 })],
  ]);
  const worker = createPortabilityWorker({ env: baseEnv, fetchImpl });
  const { jobId } = await worker.initiate({ accessToken: 'token' });
  const status = await worker.status(jobId);
  assert.equal(status.state, 'COMPLETE');
  assert.deepEqual(status.downloadUrls, [
    `/api/import/google/archive/${jobId}/download?part=0`,
    `/api/import/google/archive/${jobId}/download?part=1`,
  ]);
  assert.equal(JSON.stringify(status).includes('secret'), false);

  const part = await worker.download(jobId, 1);
  assert.equal(await part.text(), 'second-part');
  await assert.rejects(() => worker.download(jobId, 2), WorkerError);
});

test('reset revokes authorization via authorization:reset with the stored token and drops the job', async () => {
  const { fetchImpl, calls } = mockFetch([
    ['portabilityArchive:initiate', () => jsonResponse(200, { archiveJobId: 'archive-9' })],
    ['authorization:reset', () => new Response(null, { status: 200 })],
  ]);
  const worker = createPortabilityWorker({ env: baseEnv, fetchImpl });
  const { jobId } = await worker.initiate({ accessToken: 'token-9' });
  const result = await worker.reset({ jobId });
  assert.deepEqual(result, { reset: true, jobId });

  const resetCall = calls.find((call) => call.url.includes('authorization:reset'));
  assert.ok(resetCall);
  assert.equal(resetCall.url, 'https://dataportability.googleapis.com/v1/authorization:reset');
  assert.equal(resetCall.init.headers.authorization, 'Bearer token-9');
  await assert.rejects(() => worker.status(jobId), WorkerError);
});

test('reset works with a short-lived access token when no job is tracked', async () => {
  const { fetchImpl, calls } = mockFetch([
    ['authorization:reset', () => new Response(null, { status: 200 })],
  ]);
  const worker = createPortabilityWorker({ env: baseEnv, fetchImpl });
  const result = await worker.reset({ accessToken: 'direct-token' });
  assert.deepEqual(result, { reset: true, jobId: null });
  assert.equal(
    calls.find((call) => call.url.includes('authorization:reset')).init.headers.authorization,
    'Bearer direct-token',
  );
});

test('driveDownload exchanges code, streams selected file and revokes token', async () => {
  const { fetchImpl, calls } = mockFetch([
    [
      'oauth2.googleapis.com/token',
      () => jsonResponse(200, { access_token: 'drive-secret-token', expires_in: 3600 }),
    ],
    [
      'www.googleapis.com/drive/v3/files/',
      () =>
        new Response('PK-drive-zip-bytes', {
          status: 200,
          headers: { 'content-type': 'application/zip' },
        }),
    ],
    ['oauth2.googleapis.com/revoke', () => new Response(null, { status: 200 })],
  ]);
  const worker = createPortabilityWorker({
    env: { ...baseEnv, GOOGLE_OAUTH_CLIENT_SECRET: '' },
    fetchImpl,
  });
  const result = await worker.driveDownload({
    code: 'picker-code',
    codeVerifier: 'verifier-123',
    redirectUri: baseEnv.GOOGLE_OAUTH_REDIRECT_URI,
    fileId: 'drive_file-123',
  });

  assert.equal(result.fileId, 'drive_file-123');
  assert.deepEqual(result.scopes, [DRIVE_FILE_SCOPE]);
  assert.equal(await result.response.text(), 'PK-drive-zip-bytes');
  assert.equal(JSON.stringify(result).includes('drive-secret-token'), false);

  const tokenCall = calls.find((call) => call.url.includes('oauth2.googleapis.com/token'));
  const tokenParams = new URLSearchParams(tokenCall.init.body);
  assert.equal(tokenParams.get('code'), 'picker-code');
  assert.equal(tokenParams.get('code_verifier'), 'verifier-123');
  assert.equal(tokenParams.has('client_secret'), false);

  const driveCall = calls.find((call) => call.url.includes('/drive/v3/files/'));
  assert.equal(driveCall.url, 'https://www.googleapis.com/drive/v3/files/drive_file-123?alt=media');
  assert.equal(driveCall.init.headers.authorization, 'Bearer drive-secret-token');

  await result.revoke();
  const revokeCall = calls.find((call) => call.url.includes('oauth2.googleapis.com/revoke'));
  assert.ok(revokeCall);
  assert.equal(new URLSearchParams(revokeCall.init.body).get('token'), 'drive-secret-token');
  assert.equal(revokeCall.url.includes('drive-secret-token'), false);
});

test('driveDownload rejects broader Drive scopes and invalid file ids before fetch', async () => {
  const { fetchImpl, calls } = mockFetch([]);
  const worker = createPortabilityWorker({ env: baseEnv, fetchImpl });
  await assert.rejects(
    () =>
      worker.driveDownload({
        accessToken: 'token',
        scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        fileId: 'abc',
      }),
    ScopeNotAllowedError,
  );
  await assert.rejects(
    () => worker.driveDownload({ accessToken: 'token', fileId: '../bad' }),
    WorkerError,
  );
  assert.equal(calls.length, 0);
});

test('HTTP worker streams Drive downloads and revokes the access token', async () => {
  const { fetchImpl, calls } = mockFetch([
    [
      'oauth2.googleapis.com/token',
      () => jsonResponse(200, { access_token: 'http-drive-token', expires_in: 3600 }),
    ],
    ['www.googleapis.com/drive/v3/files/', () => new Response('takeout-bytes', { status: 200 })],
    ['oauth2.googleapis.com/revoke', () => new Response(null, { status: 200 })],
  ]);
  const server = startServer({ env: baseEnv, fetchImpl, port: 0 });
  if (!server.listening) await once(server, 'listening');
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  try {
    const response = await fetch(`${origin}/api/import/google/drive/download`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: 'picker-code',
        codeVerifier: 'verifier-123',
        redirectUri: baseEnv.GOOGLE_OAUTH_REDIRECT_URI,
        fileId: 'drive-file-1',
      }),
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'takeout-bytes');
    assert.ok(calls.some((call) => call.url.includes('oauth2.googleapis.com/revoke')));
  } finally {
    server.close();
  }
});

test('jobs expire after TTL', async () => {
  let clock = 1000;
  const { fetchImpl } = mockFetch([
    ['portabilityArchive:initiate', () => jsonResponse(200, { archiveJobId: 'archive-ttl' })],
  ]);
  const worker = createPortabilityWorker({
    env: baseEnv,
    fetchImpl,
    now: () => clock,
    jobTtlMs: 100,
  });
  const { jobId } = await worker.initiate({ accessToken: 'token' });
  clock += 500;
  assert.equal(worker.jobCount(), 0);
  await assert.rejects(() => worker.status(jobId), WorkerError);
});

test('HTTP worker serves health, initiate, status and reset over real HTTP', async () => {
  let state = 'IN_PROGRESS';
  const { fetchImpl } = mockFetch([
    ['portabilityArchive:initiate', () => jsonResponse(200, { archiveJobId: 'archive-http' })],
    [
      '/portabilityArchiveState',
      () =>
        state === 'COMPLETE'
          ? jsonResponse(200, {
              state: 'COMPLETE',
              urls: ['https://storage.example/signed?token=secret'],
            })
          : jsonResponse(200, { state }),
    ],
    ['authorization:reset', () => new Response(null, { status: 200 })],
  ]);
  const server = startServer({ env: baseEnv, fetchImpl, port: 0 });
  if (!server.listening) await once(server, 'listening');
  const port = server.address().port;
  const origin = `http://127.0.0.1:${port}`;
  try {
    const health = await fetch(`${origin}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });

    const restricted = await fetch(`${origin}/api/import/google/initiate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        accessToken: 'token',
        scopes: ['https://www.googleapis.com/auth/dataportability.maps.starred_places'],
      }),
    });
    assert.equal(restricted.status, 403);
    assert.equal((await restricted.json()).error.code, 'GOOGLE_SCOPE_NOT_ALLOWED');

    const startedResponse = await fetch(`${origin}/api/import/google/initiate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accessToken: 'token', scopes: [REVIEWS_SCOPE] }),
    });
    assert.equal(startedResponse.status, 200);
    const started = await startedResponse.json();
    assert.equal(started.state, 'IN_PROGRESS');

    const first = await (await fetch(`${origin}/api/import/google/status/${started.jobId}`)).json();
    assert.equal(first.state, 'IN_PROGRESS');

    state = 'COMPLETE';
    const completeResponse = await fetch(`${origin}/api/import/google/status/${started.jobId}`);
    const complete = await completeResponse.json();
    assert.equal(complete.state, 'COMPLETE');
    assert.equal(complete.downloadUrl, `/api/import/google/archive/${started.jobId}/download`);
    assert.equal(JSON.stringify(complete).includes('signed'), false);

    const resetResponse = await fetch(`${origin}/api/import/google/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId: started.jobId }),
    });
    assert.equal(resetResponse.status, 200);
    assert.deepEqual(await resetResponse.json(), { reset: true, jobId: started.jobId });
  } finally {
    server.close();
  }
});
