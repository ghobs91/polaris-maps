/**
 * Tests for mangrove/mangroveClient.ts — request shape, error mapping and the
 * submit fallback. Fetch is stubbed; the real service was exercised separately
 * against api.mangrove.reviews.
 */

import {
  fetchMangroveReviews,
  MANGROVE_API_BASE_URL,
  MangroveApiError,
  submitMangroveReview,
} from '../../../src/services/mangrove/mangroveClient';

interface MockResponseInit {
  status?: number;
  body?: string;
}

const ok = (body = '{"reviews":[]}'): MockResponseInit => ({ status: 200, body });

const response = ({ status = 200, body = '' }: MockResponseInit): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
  }) as unknown as Response;

const fetchMock = jest.fn<Promise<Response>, [string, RequestInit?]>();

beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = fetchMock as unknown as typeof fetch;
});

describe('MANGROVE_API_BASE_URL', () => {
  it('defaults to the public service', () => {
    expect(MANGROVE_API_BASE_URL).toBe('https://api.mangrove.reviews');
  });
});

describe('fetchMangroveReviews', () => {
  it('queries the subject with a limit and latest edits only', async () => {
    fetchMock.mockResolvedValueOnce(response(ok()));

    await fetchMangroveReviews({ sub: 'geo:1.000000,2.000000?q=Caf%C3%A9&u=100' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `${MANGROVE_API_BASE_URL}/reviews?sub=geo%3A1.000000%2C2.000000%3Fq%3DCaf%25C3%25A9%26u%3D100&limit=50&latest_edits_only=true`,
    );
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>).Accept).toBe('application/json');
  });

  it('forwards limit, offset and the test-subject switch', async () => {
    fetchMock.mockResolvedValueOnce(response(ok()));

    await fetchMangroveReviews({
      sub: 'geo:1,2',
      limit: 7,
      offset: 21,
      examples: true,
      latestEditsOnly: false,
    });

    const url = fetchMock.mock.calls[0][0];
    expect(url).toContain('limit=7');
    expect(url).toContain('offset=21');
    expect(url).toContain('examples=true');
    expect(url).toContain('latest_edits_only=false');
  });

  it('returns the reviews array', async () => {
    fetchMock.mockResolvedValueOnce(
      response(
        ok(JSON.stringify({ reviews: [{ signature: 'a', jwt: 'b', kid: 'c', payload: {} }] })),
      ),
    );

    await expect(fetchMangroveReviews({ sub: 'geo:1,2' })).resolves.toHaveLength(1);
  });

  it('returns an empty list when the response has no reviews', async () => {
    fetchMock.mockResolvedValueOnce(response({ status: 200, body: '{}' }));
    await expect(fetchMangroveReviews({ sub: 'geo:1,2' })).resolves.toEqual([]);
  });

  it('surfaces a 400 without retrying', async () => {
    fetchMock.mockResolvedValueOnce(response({ status: 400, body: 'Invalid sub' }));

    await expect(fetchMangroveReviews({ sub: 'nonsense' })).rejects.toThrow(MangroveApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('submitMangroveReview', () => {
  it('posts the JWT as a plain-text body', async () => {
    fetchMock.mockResolvedValueOnce(response({ status: 200, body: 'true' }));

    await submitMangroveReview('header.payload.signature');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`${MANGROVE_API_BASE_URL}/submit`);
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)['Content-Type']).toBe('text/plain');
    expect(init?.body).toBe('header.payload.signature');
  });

  it('falls back to PUT /submit/<jwt> when POST is unsupported', async () => {
    fetchMock
      .mockResolvedValueOnce(response({ status: 405, body: 'Method Not Allowed' }))
      .mockResolvedValueOnce(response({ status: 200, body: 'true' }));

    await submitMangroveReview('header.payload.signature');

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe(
      `${MANGROVE_API_BASE_URL}/submit/header.payload.signature`,
    );
    expect(fetchMock.mock.calls[1][1]?.method).toBe('PUT');
  });

  it('reports an invalid JWT instead of retrying', async () => {
    fetchMock.mockResolvedValueOnce(
      response({ status: 400, body: 'Incorrect JWT: InvalidKeyFormat' }),
    );

    await expect(submitMangroveReview('bad.jwt.here')).rejects.toMatchObject({
      status: 400,
      body: 'Incorrect JWT: InvalidKeyFormat',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries a transient server error once', async () => {
    fetchMock
      .mockResolvedValueOnce(response({ status: 503, body: 'unavailable' }))
      .mockResolvedValueOnce(response({ status: 200, body: 'true' }));

    await submitMangroveReview('header.payload.signature');

    expect(fetchMock).toHaveBeenCalledTimes(2);
  }, 10_000);

  it('retries a network failure and then reports it', async () => {
    fetchMock.mockRejectedValue(new TypeError('Network request failed'));

    await expect(submitMangroveReview('header.payload.signature')).rejects.toThrow(
      'Network request failed',
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }, 10_000);
});
