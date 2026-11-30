/**
 * Open Charge Map service: key handling and station parsing.
 *
 * The EV layer's visible failure mode was a silent one — a bare
 * `OPEN_CHARGE_MAP_API_KEY` is never inlined into the bundle, so OCM answered
 * 403 to every request and the map simply drew no stations. These tests pin the
 * contract that made that possible: the key must reach the request, rejected
 * requests must surface as errors (not as an empty array), and the parsed
 * station must carry the connector count / bay quantity / status the POI card
 * renders.
 */

const mockEnv: { EXPO_PUBLIC_OPEN_CHARGE_MAP_API_KEY?: string } = {};

jest.mock('expo/virtual/env', () => ({
  __esModule: true,
  env: mockEnv,
}));

type ServiceModule = typeof import('../../src/services/poi/openChargeMapService');

function loadService(): ServiceModule {
  let mod: ServiceModule | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require('../../src/services/poi/openChargeMapService') as ServiceModule;
  });
  return mod as ServiceModule;
}

const OCM_RESPONSE = [
  {
    ID: 226983,
    AddressInfo: {
      Title: 'Roslyn Heights, NY - Willis Avenue Supercharger',
      AddressLine1: '373 Willis Avenue',
      Town: 'Roslyn Heights',
      StateOrProvince: 'NY',
      Postcode: '11577',
      Latitude: 40.7871,
      Longitude: -73.6481,
    },
    OperatorInfo: { Title: 'Tesla' },
    StatusType: { IsOperational: true },
    Connections: [
      { ConnectionTypeID: 12, LevelID: 3, PowerKW: 250, Quantity: 8 },
      { ConnectionTypeID: 8, LevelID: 2, Quantity: 2 },
    ],
  },
];

describe('openChargeMapService', () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;
  let warnSpy: jest.SpyInstance;
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    delete mockEnv.EXPO_PUBLIC_OPEN_CHARGE_MAP_API_KEY;
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    global.fetch = originalFetch;
    warnSpy.mockRestore();
    logSpy.mockRestore();
  });

  it('reports a missing key instead of pretending requests can succeed', () => {
    const service = loadService();

    expect(service.hasOpenChargeMapKey()).toBe(false);
  });

  it('omits the key parameter when no key is configured', async () => {
    const service = loadService();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => [],
    });

    await service.fetchChargingStations(40.7871, -73.6481, 5, 500);

    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.searchParams.has('key')).toBe(false);
    expect(url.searchParams.get('maxresults')).toBe('500');
  });

  it('sends the EXPO_PUBLIC_-inlined key when configured', async () => {
    mockEnv.EXPO_PUBLIC_OPEN_CHARGE_MAP_API_KEY = 'test-key';
    const service = loadService();
    fetchMock.mockResolvedValue({ ok: true, json: async () => [] });

    expect(service.hasOpenChargeMapKey()).toBe(true);

    await service.fetchChargingStations(40.7871, -73.6481);
    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.searchParams.get('key')).toBe('test-key');
  });

  it('throws (and logs) on a 403 instead of returning an empty list', async () => {
    const service = loadService();
    fetchMock.mockResolvedValue({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      text: async () => 'You must specify an API key',
    });

    await expect(service.fetchChargingStations(40.7871, -73.6481)).rejects.toThrow(
      'Open Charge Map API error: 403',
    );
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('key=MISSING'));
  });

  it('parses connector bays, per-connection quantity and operational status', async () => {
    const service = loadService();
    fetchMock.mockResolvedValue({ ok: true, json: async () => OCM_RESPONSE });

    const [station] = await service.fetchChargingStations(40.7871, -73.6481);

    expect(station.name).toBe('Roslyn Heights, NY - Willis Avenue Supercharger');
    expect(station.operator).toBe('Tesla');
    expect(station.isOperational).toBe(true);
    // 8 Tesla Supercharger + 2 J1772 = 10 physical connectors.
    expect(station.connectorCount).toBe(10);
    expect(station.connections).toHaveLength(2);
    expect(station.connections[0]).toEqual({
      type: 'Tesla Supercharger',
      powerKW: 250,
      isFastCharge: true,
      quantity: 8,
    });
    // No PowerKW on the wire → the AC level's max is used.
    expect(station.connections[1]).toEqual({
      type: 'J1772 (Level 2)',
      powerKW: 22,
      isFastCharge: false,
      quantity: 2,
    });
  });

  it('defaults missing quantities to one bay and unknown status to null', async () => {
    const service = loadService();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => [
        {
          ID: 1,
          AddressInfo: { Title: 'Bare station', Latitude: 1, Longitude: 2 },
          Connections: [{ ConnectionTypeID: 999 }],
        },
      ],
    });

    const [station] = await service.fetchChargingStations(1, 2);

    expect(station.connections[0].quantity).toBe(1);
    expect(station.connectorCount).toBe(1);
    expect(station.isOperational).toBeNull();
  });

  it('fetches a single station by its Open Charge Map id', async () => {
    const service = loadService();
    fetchMock.mockResolvedValue({ ok: true, json: async () => OCM_RESPONSE });

    const station = await service.fetchChargingStationById(226983);

    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.searchParams.get('chargepointids')).toBe('226983');
    expect(station?.id).toBe(226983);
  });

  it('returns null for an unknown station id and on a rejected lookup', async () => {
    const service = loadService();

    fetchMock.mockResolvedValueOnce({ ok: true, json: async () => [] });
    await expect(service.fetchChargingStationById(42)).resolves.toBeNull();

    fetchMock.mockResolvedValueOnce({ ok: false, status: 403, statusText: 'Forbidden' });
    await expect(service.fetchChargingStationById(42)).resolves.toBeNull();
  });

  it('matches a nearby station to a POI that has no OCM id', async () => {
    const service = loadService();
    fetchMock.mockResolvedValue({ ok: true, json: async () => OCM_RESPONSE });

    const station = await service.findChargingStationNear(40.7871, -73.6482);

    const url = new URL(String(fetchMock.mock.calls[0][0]));
    expect(url.searchParams.get('distance')).toBe('0.5');
    expect(station?.id).toBe(226983);
  });

  it('rejects a station that is further away than the match threshold', async () => {
    const service = loadService();
    // ~1.1 km off the query point: same town, different site.
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => [
        { ...OCM_RESPONSE[0], AddressInfo: { ...OCM_RESPONSE[0].AddressInfo, Latitude: 40.7971 } },
      ],
    });

    await expect(service.findChargingStationNear(40.7871, -73.6482)).resolves.toBeNull();
  });

  it('returns null when no station is anywhere near', async () => {
    const service = loadService();
    fetchMock.mockResolvedValue({ ok: true, json: async () => [] });

    await expect(service.findChargingStationNear(40.7871, -73.6482)).resolves.toBeNull();
  });
});
