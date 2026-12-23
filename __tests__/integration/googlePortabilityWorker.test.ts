/**
 * Integration/contract tests for the Google Data Portability worker client
 * using mocked HTTP. Covers initiate payloads, IN_PROGRESS -> COMPLETE
 * polling, FAILED / CANCELLED handling and the post-import resetAuthorization.
 */

import {
  createGooglePortabilityClient,
  pollGooglePortabilityJob,
  runGooglePortabilityImport,
} from '../../src/services/googleImport/portabilityClient';
import { GOOGLE_REVIEWS_SCOPE } from '../../src/services/googleImport/scopeGuard';

const BASE_URL = 'https://worker.example';

function fakeResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    arrayBuffer: async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]).buffer,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response;
}

type FetchCall = { url: string; init?: RequestInit; body?: Record<string, unknown> };

function makeFetch(resolver: (call: FetchCall, index: number) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const fetchImpl = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: FetchCall = {
      url: String(input),
      init,
      body:
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined,
    };
    calls.push(call);
    return resolver(call, calls.length - 1);
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls, mock: fetchImpl };
}

describe('Google portability worker contract (mocked HTTP)', () => {
  const originalFlag = process.env.EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT;

  beforeEach(() => {
    process.env.EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT = '1';
  });

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT;
    else process.env.EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT = originalFlag;
  });

  it('initiate posts only the non-restricted review scope and maps.reviews resource', async () => {
    const { fetchImpl, calls } = makeFetch(() =>
      fakeResponse(200, { jobId: 'job-1', state: 'IN_PROGRESS' }),
    );
    const client = createGooglePortabilityClient({ baseUrl: BASE_URL, fetchImpl });

    const started = await client.initiate({
      code: 'oauth-code',
      redirectUri: 'com.googleusercontent.apps.123456-abc:/oauth2redirect',
    });

    expect(started).toEqual({ jobId: 'job-1', state: 'IN_PROGRESS' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BASE_URL}/api/import/google/initiate`);
    expect(calls[0].init?.method).toBe('POST');
    expect(calls[0].body).toMatchObject({
      code: 'oauth-code',
      scopes: [GOOGLE_REVIEWS_SCOPE],
      resources: ['maps.reviews'],
    });
    expect(JSON.stringify(calls[0].body)).not.toContain('starred_places');
    expect(JSON.stringify(calls[0].body)).not.toContain('aliased_places');
  });

  it('polls IN_PROGRESS -> COMPLETE, downloads archive, then resetAuthorization', async () => {
    let statusPolls = 0;
    const { fetchImpl, calls } = makeFetch((call) => {
      if (call.url.endsWith('/api/import/google/initiate')) {
        return fakeResponse(200, { jobId: 'job-2', state: 'IN_PROGRESS' });
      }
      if (call.url.includes('/api/import/google/status/job-2')) {
        statusPolls += 1;
        if (statusPolls === 1) return fakeResponse(200, { jobId: 'job-2', state: 'IN_PROGRESS' });
        return fakeResponse(200, {
          jobId: 'job-2',
          state: 'COMPLETE',
          downloadUrl: '/api/import/google/archive/job-2/download',
        });
      }
      if (call.url.endsWith('/api/import/google/archive/job-2/download')) {
        return fakeResponse(200, {});
      }
      if (call.url.endsWith('/api/import/google/reset')) {
        return fakeResponse(200, { reset: true });
      }
      throw new Error(`Unexpected URL: ${call.url}`);
    });
    const client = createGooglePortabilityClient({ baseUrl: BASE_URL, fetchImpl });
    const updates: string[] = [];

    const result = await runGooglePortabilityImport(
      client,
      { code: 'oauth-code' },
      {
        intervalMs: 5,
        sleep: async () => undefined,
        onUpdate: (status) => updates.push(status.state),
      },
    );

    expect(statusPolls).toBe(2);
    expect(updates).toEqual(['IN_PROGRESS', 'COMPLETE']);
    expect(result.status.state).toBe('COMPLETE');
    expect(result.authorizationReset).toBe(true);
    expect(result.archive).toBeInstanceOf(Uint8Array);

    const urls = calls.map((call) => call.url);
    expect(urls).toEqual([
      `${BASE_URL}/api/import/google/initiate`,
      `${BASE_URL}/api/import/google/status/job-2`,
      `${BASE_URL}/api/import/google/status/job-2`,
      `${BASE_URL}/api/import/google/archive/job-2/download`,
      `${BASE_URL}/api/import/google/reset`,
    ]);
    expect(calls[calls.length - 1].body).toMatchObject({ jobId: 'job-2' });
  });

  it('handles FAILED status without downloading and still resets authorization', async () => {
    const { fetchImpl, calls } = makeFetch((call) => {
      if (call.url.endsWith('/api/import/google/initiate')) {
        return fakeResponse(200, { jobId: 'job-3', state: 'IN_PROGRESS' });
      }
      if (call.url.includes('/status/job-3')) {
        return fakeResponse(200, {
          jobId: 'job-3',
          state: 'FAILED',
          message: 'Data Portability is not available in your region',
        });
      }
      if (call.url.endsWith('/reset')) return fakeResponse(200, { reset: true });
      throw new Error(`Unexpected URL: ${call.url}`);
    });
    const client = createGooglePortabilityClient({ baseUrl: BASE_URL, fetchImpl });

    const result = await runGooglePortabilityImport(
      client,
      { accessToken: 'short-lived-token' },
      { sleep: async () => undefined },
    );

    expect(result.status).toEqual({
      jobId: 'job-3',
      state: 'FAILED',
      message: 'Data Portability is not available in your region',
    });
    expect(result.archive).toBeUndefined();
    expect(result.authorizationReset).toBe(true);
    expect(calls.some((call) => call.url.includes('/archive/'))).toBe(false);
    expect(calls.some((call) => call.url.endsWith('/reset'))).toBe(true);
  });

  it('handles CANCELLED via abort and resets authorization', async () => {
    const controller = new AbortController();
    const { fetchImpl, calls } = makeFetch((call) => {
      if (call.url.endsWith('/initiate')) {
        return fakeResponse(200, { jobId: 'job-4', state: 'IN_PROGRESS' });
      }
      if (call.url.includes('/status/job-4')) {
        return fakeResponse(200, { jobId: 'job-4', state: 'IN_PROGRESS' });
      }
      if (call.url.endsWith('/reset')) return fakeResponse(200, { reset: true });
      throw new Error(`Unexpected URL: ${call.url}`);
    });
    const client = createGooglePortabilityClient({ baseUrl: BASE_URL, fetchImpl });

    const result = await runGooglePortabilityImport(
      client,
      { code: 'oauth-code' },
      {
        signal: controller.signal,
        intervalMs: 5,
        sleep: async () => {
          controller.abort();
        },
      },
    );

    expect(result.status.state).toBe('CANCELLED');
    expect(result.archive).toBeUndefined();
    expect(result.authorizationReset).toBe(true);
    expect(calls.some((call) => call.url.endsWith('/reset'))).toBe(true);
  });

  it('normalizes CANCELLED from the worker and leaves grants reset', async () => {
    const { fetchImpl } = makeFetch((call) => {
      if (call.url.endsWith('/status/job-5')) {
        return fakeResponse(200, { jobId: 'job-5', state: 'CANCELLED' });
      }
      if (call.url.endsWith('/reset')) return fakeResponse(200, { reset: true });
      throw new Error(`Unexpected URL: ${call.url}`);
    });
    const client = createGooglePortabilityClient({ baseUrl: BASE_URL, fetchImpl });

    const status = await pollGooglePortabilityJob(client, 'job-5', {
      sleep: async () => undefined,
    });
    expect(status.state).toBe('CANCELLED');

    await client.resetAuthorization({ jobId: 'job-5' });
  });

  it('treats polling that exceeds maxAttempts as FAILED', async () => {
    const { fetchImpl } = makeFetch(() =>
      fakeResponse(200, { jobId: 'job-6', state: 'IN_PROGRESS' }),
    );
    const client = createGooglePortabilityClient({ baseUrl: BASE_URL, fetchImpl });
    const status = await pollGooglePortabilityJob(client, 'job-6', {
      maxAttempts: 3,
      intervalMs: 1,
      sleep: async () => undefined,
    });
    expect(status.state).toBe('FAILED');
    expect(status.message).toMatch(/longer than expected/);
  });

  it('surfaces regional/eligibility errors returned by the worker', async () => {
    const { fetchImpl } = makeFetch(() =>
      fakeResponse(502, {
        error: {
          code: 'GOOGLE_UPSTREAM_ERROR',
          message: 'Region not eligible for Data Portability',
        },
      }),
    );
    const client = createGooglePortabilityClient({ baseUrl: BASE_URL, fetchImpl });
    await expect(client.initiate({ code: 'oauth-code' })).rejects.toThrow(
      /Region not eligible for Data Portability/,
    );
  });

  it('rejects a COMPLETE status with no downloadUrl when fetching the archive', async () => {
    const { fetchImpl } = makeFetch(() => fakeResponse(200, { jobId: 'job-7', state: 'COMPLETE' }));
    const client = createGooglePortabilityClient({ baseUrl: BASE_URL, fetchImpl });
    const status = await client.getStatus('job-7');
    await expect(client.fetchArchive(status)).rejects.toThrow(/not ready/);
  });
});
