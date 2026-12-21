import { getDatabase } from '../../src/services/database/init';
import {
  findNearestOvertureSpeedLimit,
  parseOvertureSpeedLimitMph,
  pickNearestOvertureSpeedLimit,
  type OvertureRoadRow,
} from '../../src/services/speedLimits/overtureRoads';

jest.mock('../../src/services/database/init', () => ({
  getDatabase: jest.fn(),
}));

describe('parseOvertureSpeedLimitMph', () => {
  it('reads an unconditional mph limit', () => {
    const raw = [
      {
        max_speed: { value: 25, unit: 'mph' },
        is_max_speed_variable: null,
        when: null,
      },
    ];
    expect(parseOvertureSpeedLimitMph(raw)).toBe(25);
  });

  it('converts an unconditional km/h limit to mph', () => {
    expect(
      parseOvertureSpeedLimitMph([{ max_speed: { value: 50, unit: 'km/h' }, when: null }]),
    ).toBeCloseTo(31.0686, 3);
  });

  it('accepts the JSON string form stored in SQLite', () => {
    const raw = JSON.stringify([{ max_speed: { value: 40, unit: 'mph' }, when: null }]);
    expect(parseOvertureSpeedLimitMph(raw)).toBe(40);
  });

  it('skips conditional rules (HGV, heading, permit holders)', () => {
    const raw = [
      { max_speed: { value: 65, unit: 'mph' }, when: { mode: ['hgv'], heading: 'forward' } },
      { max_speed: { value: 70, unit: 'mph' }, when: { heading: 'forward' } },
      { max_speed: { value: 80, unit: 'mph' }, when: { recognized: ['permit'] } },
      { max_speed: { value: 55, unit: 'mph' }, when: { mode: ['motor_vehicle'] } },
    ];
    expect(parseOvertureSpeedLimitMph(raw)).toBe(55);
  });

  it('ignores variable-speed corridors and malformed entries', () => {
    expect(
      parseOvertureSpeedLimitMph([
        { max_speed: { value: 70, unit: 'mph' }, is_max_speed_variable: true, when: null },
        { max_speed: { value: 30, unit: 'unknown' }, when: null },
      ]),
    ).toBeNull();
    expect(parseOvertureSpeedLimitMph('not json')).toBeNull();
    expect(parseOvertureSpeedLimitMph(null)).toBeNull();
  });
});

function line(lat: number, lng: number, lengthDeg = 0.001): string {
  return JSON.stringify({
    type: 'LineString',
    coordinates: [
      [lng, lat],
      [lng + lengthDeg, lat],
    ],
  });
}

function row(overrides: Partial<OvertureRoadRow>): OvertureRoadRow {
  return {
    id: 'seg',
    name: 'Main St',
    road_class: 'residential',
    subtype: 'road',
    speed_limits: JSON.stringify([{ max_speed: { value: 25, unit: 'mph' }, when: null }]),
    geometry: line(40.7, -74.0),
    ...overrides,
  };
}

describe('pickNearestOvertureSpeedLimit', () => {
  it('matches the nearest segment within the radius', () => {
    const far = row({ id: 'far', geometry: line(40.7005, -74.0) });
    const near = row({ id: 'near', geometry: line(40.7, -74.0, 0.002) });
    const match = pickNearestOvertureSpeedLimit([far, near], 40.7, -74.0002, 30);
    expect(match?.id).toBe('near');
    expect(match?.distanceMeters).toBeLessThan(20);
  });

  it('returns null when nothing is within the radius', () => {
    const rows = [row({ geometry: line(40.71, -74.0) })];
    expect(pickNearestOvertureSpeedLimit(rows, 40.7, -74.0, 30)).toBeNull();
  });

  it('ignores footways even when they carry a limit', () => {
    const rows = [row({ road_class: 'footway' })];
    expect(pickNearestOvertureSpeedLimit(rows, 40.7, -74.0, 30)).toBeNull();
  });

  it('skips segments with only conditional rules and picks the next nearest', () => {
    const conditional = row({
      id: 'conditional',
      geometry: line(40.7, -74.0),
      speed_limits: JSON.stringify([
        { max_speed: { value: 50, unit: 'mph' }, when: { mode: ['hgv'] } },
      ]),
    });
    const general = row({
      id: 'general',
      geometry: line(40.70002, -74.0),
      speed_limits: JSON.stringify([{ max_speed: { value: 30, unit: 'mph' }, when: null }]),
    });
    const match = pickNearestOvertureSpeedLimit([conditional, general], 40.7, -74.0002, 30);
    expect(match?.id).toBe('general');
    expect(match?.limitMph).toBe(30);
  });
});

describe('findNearestOvertureSpeedLimit', () => {
  it('queries the offline table by bounding box and picks the nearest row', async () => {
    const getAllAsync = jest.fn().mockResolvedValue([
      {
        id: 'seg-1',
        name: 'West Houston St',
        road_class: 'residential',
        subtype: 'road',
        speed_limits: JSON.stringify([{ max_speed: { value: 25, unit: 'mph' }, when: null }]),
        geometry: line(40.7274, -74.0025, 0.01),
      },
    ]);
    (getDatabase as jest.Mock).mockResolvedValue({ getAllAsync });

    const match = await findNearestOvertureSpeedLimit(40.7274, -74.0025);
    expect(match?.id).toBe('seg-1');
    expect(match?.limitMph).toBe(25);
    expect(getAllAsync).toHaveBeenCalledWith(
      expect.stringContaining('FROM overture_roads'),
      expect.any(Array),
    );
  });
});
