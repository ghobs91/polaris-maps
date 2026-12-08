/**
 * Google Routes API adapter — the reference traffic ETA.
 *
 * Google's traffic model sees far more sources than TomTom's, so when a key is
 * configured its trip duration is what this app measures itself against. These
 * tests pin the parsing, the "no key means inert" contract, the single-cycle
 * cache, and the fact that nothing is written to disk (Google's terms forbid
 * keeping its content).
 */

const ORIGIN = { lat: 40.7335, lng: -73.5875 };
const DEST = { lat: 40.7635, lng: -73.5931 };

const mockSet = jest.fn();

jest.mock('../../src/services/storage/mmkv', () => ({
  getStorageSync: () => ({ get: jest.fn(), set: mockSet, getString: jest.fn(), delete: jest.fn() }),
}));

type Module = typeof import('../../src/services/traffic/googleRouteEta');

/** Load the module fresh so `constants/config` re-reads the env var. */
function loadModule(apiKey: string | undefined): Module {
  jest.resetModules();
  if (apiKey === undefined) {
    delete process.env.EXPO_PUBLIC_GOOGLE_ROUTES_API_KEY;
  } else {
    process.env.EXPO_PUBLIC_GOOGLE_ROUTES_API_KEY = apiKey;
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('../../src/services/traffic/googleRouteEta') as Module;
}

function mockJson(payload: unknown, ok = true, status = 200) {
  const fn = jest.fn().mockResolvedValue({ ok, status, json: async () => payload });
  global.fetch = fn as unknown as typeof fetch;
  return fn;
}

afterEach(() => {
  delete process.env.EXPO_PUBLIC_GOOGLE_ROUTES_API_KEY;
  mockSet.mockReset();
});

describe('googleRouteEta', () => {
  it('is inert without a key', async () => {
    const mod = loadModule(undefined);
    const fetchMock = mockJson({ routes: [{ duration: '689s' }] });

    expect(mod.isGoogleRoutesConfigured()).toBe(false);
    expect(await mod.fetchGoogleRouteEta(ORIGIN, DEST)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks for a traffic-aware route and parses duration + delay', async () => {
    const mod = loadModule('test-key');
    const fetchMock = mockJson({ routes: [{ duration: '689s', staticDuration: '528s' }] });

    const result = await mod.fetchGoogleRouteEta(ORIGIN, DEST);

    expect(result).toEqual({ travelTimeSeconds: 689, trafficDelaySeconds: 161 });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://routes.googleapis.com/directions/v2:computeRoutes');
    expect((init.headers as Record<string, string>)['X-Goog-Api-Key']).toBe('test-key');
    // Only the two durations are requested: the same SKU, and no content we
    // would not be allowed to keep.
    expect((init.headers as Record<string, string>)['X-Goog-FieldMask']).toBe(
      'routes.duration,routes.staticDuration',
    );
    const body = JSON.parse(String(init.body));
    expect(body.routingPreference).toBe('TRAFFIC_AWARE_OPTIMAL');
    expect(body.travelMode).toBe('DRIVE');
    expect(body.origin.location.latLng).toEqual({ latitude: ORIGIN.lat, longitude: ORIGIN.lng });
  });

  it('never reports negative delay when the traffic answer beats its own static time', async () => {
    const mod = loadModule('test-key');
    mockJson({ routes: [{ duration: '600s', staticDuration: '700s' }] });

    expect(await mod.fetchGoogleRouteEta(ORIGIN, DEST)).toEqual({
      travelTimeSeconds: 600,
      trafficDelaySeconds: 0,
    });
  });

  it('returns null on an error response, a missing route or unparsable durations', async () => {
    const mod = loadModule('test-key');
    mockJson({ routes: [{ duration: '689s' }] }, false, 429);
    expect(await mod.fetchGoogleRouteEta(ORIGIN, DEST)).toBeNull();

    mockJson({});
    expect(await mod.fetchGoogleRouteEta(ORIGIN, DEST)).toBeNull();

    mockJson({ routes: [{ duration: 'oops', staticDuration: '528s' }] });
    expect(await mod.fetchGoogleRouteEta(ORIGIN, DEST)).toBeNull();
  });

  it('reuses one answer for the refresh cycle instead of re-billing', async () => {
    const mod = loadModule('test-key');
    const fetchMock = mockJson({ routes: [{ duration: '689s', staticDuration: '528s' }] });

    await mod.fetchGoogleRouteEta(ORIGIN, DEST);
    await mod.fetchGoogleRouteEta(ORIGIN, DEST);

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the answer in memory only — Google content is not persisted', async () => {
    const mod = loadModule('test-key');
    mockJson({ routes: [{ duration: '689s', staticDuration: '528s' }] });

    await mod.fetchGoogleRouteEta(ORIGIN, DEST);

    expect(mockSet).not.toHaveBeenCalled();
  });
});
