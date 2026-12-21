jest.mock('../../src/services/database/init', () => ({
  getDatabase: jest.fn(),
}));

import { getDatabase } from '../../src/services/database/init';
import {
  drivingSideForPosition,
  findCountryAreaAt,
  normalizeDrivingSide,
  pointInPolygonGeometry,
  pointInRing,
} from '../../src/services/divisions/overtureDivisions';

const mockGetDatabase = getDatabase as jest.Mock;

const SQUARE = {
  type: 'Polygon',
  coordinates: [
    [
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 2],
      [0, 0],
    ],
  ],
};

const DONUT = {
  type: 'Polygon',
  coordinates: [
    [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
      [0, 0],
    ],
    [
      [1, 1],
      [3, 1],
      [3, 3],
      [1, 3],
      [1, 1],
    ],
  ],
};

describe('pointInRing', () => {
  it('detects inside vs outside points', () => {
    const ring: [number, number][] = [
      [0, 0],
      [2, 0],
      [2, 2],
      [0, 2],
      [0, 0],
    ];
    expect(pointInRing(1, 1, ring)).toBe(true);
    expect(pointInRing(3, 1, ring)).toBe(false);
  });
});

describe('pointInPolygonGeometry', () => {
  it('accepts a JSON string or parsed geometry', () => {
    expect(pointInPolygonGeometry(SQUARE, 1, 1)).toBe(true);
    expect(pointInPolygonGeometry(JSON.stringify(SQUARE), 1, 1)).toBe(true);
    expect(pointInPolygonGeometry(SQUARE, 3, 1)).toBe(false);
  });

  it('excludes holes', () => {
    expect(pointInPolygonGeometry(DONUT, 0.5, 0.5)).toBe(true);
    expect(pointInPolygonGeometry(DONUT, 2, 2)).toBe(false);
  });

  it('handles MultiPolygon and malformed geometry', () => {
    const multi = {
      type: 'MultiPolygon',
      coordinates: [SQUARE.coordinates, DONUT.coordinates],
    };
    expect(pointInPolygonGeometry(multi, 2, 2)).toBe(false);
    expect(pointInPolygonGeometry(multi, 0.5, 0.5)).toBe(true);
    expect(pointInPolygonGeometry('not json', 1, 1)).toBe(false);
    expect(pointInPolygonGeometry(null, 1, 1)).toBe(false);
  });
});

describe('normalizeDrivingSide', () => {
  it('accepts left/right and abbreviations, rejects junk', () => {
    expect(normalizeDrivingSide('LEFT')).toBe('left');
    expect(normalizeDrivingSide('r')).toBe('right');
    expect(normalizeDrivingSide(null)).toBeNull();
    expect(normalizeDrivingSide('both')).toBeNull();
  });
});

describe('findCountryAreaAt', () => {
  beforeEach(() => jest.clearAllMocks());

  it('returns the first containing country area', async () => {
    const db = {
      getAllAsync: jest.fn().mockResolvedValue([
        {
          country: 'gb',
          name: 'United Kingdom',
          driving_side: 'left',
          geometry: JSON.stringify(SQUARE),
        },
      ]),
    };
    mockGetDatabase.mockResolvedValue(db);
    await expect(findCountryAreaAt(1, 1)).resolves.toEqual({
      country: 'GB',
      name: 'United Kingdom',
      drivingSide: 'left',
    });
  });

  it('returns null when no candidate contains the point', async () => {
    const db = {
      getAllAsync: jest
        .fn()
        .mockResolvedValue([
          { country: 'GB', name: null, driving_side: 'left', geometry: JSON.stringify(SQUARE) },
        ]),
    };
    mockGetDatabase.mockResolvedValue(db);
    await expect(findCountryAreaAt(10, 10)).resolves.toBeNull();
  });

  it('returns null when the table or database is unavailable', async () => {
    mockGetDatabase.mockRejectedValue(new Error('no db'));
    await expect(drivingSideForPosition(1, 1)).resolves.toBeNull();
  });

  it('rejects non-finite coordinates without querying', async () => {
    const db = { getAllAsync: jest.fn() };
    mockGetDatabase.mockResolvedValue(db);
    await expect(findCountryAreaAt(Number.NaN, 0)).resolves.toBeNull();
    expect(db.getAllAsync).not.toHaveBeenCalled();
  });
});
