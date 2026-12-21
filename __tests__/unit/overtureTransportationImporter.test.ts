import * as SQLite from 'expo-sqlite';
import { getDatabase } from '../../src/services/database/init';
import {
  importRegionOvertureDivisionsFromPack,
  importRegionOvertureTransportationFromPack,
} from '../../src/services/regions/overtureImporter';

jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));
jest.mock('../../src/services/poi/overtureFetcher', () => ({
  importOverturePlacesFromGeoJSON: jest.fn(),
  overtureFeatureToPlace: jest.fn(),
  upsertPlacesInBatches: jest.fn(),
}));
jest.mock('../../src/services/database/init', () => ({ getDatabase: jest.fn() }));

const mockOpen = SQLite.openDatabaseAsync as jest.Mock;
const mockGetDatabase = getDatabase as jest.Mock;

function sourceDb(rows: unknown[]) {
  const getFirstAsync = jest
    .fn()
    .mockResolvedValueOnce({ name: 'segments' })
    .mockResolvedValueOnce({ cnt: rows.length });
  const getAllAsync = jest.fn().mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
  return { getFirstAsync, getAllAsync, closeAsync: jest.fn().mockResolvedValue(undefined) };
}

describe('importRegionOvertureTransportationFromPack', () => {
  beforeEach(() => jest.clearAllMocks());

  it('replaces the region rows and inserts segment rows', async () => {
    const src = sourceDb([
      {
        id: 'seg-1',
        name: 'West Houston St',
        road_class: 'tertiary',
        subtype: 'road',
        speed_limits: '[{"max_speed":{"value":25,"unit":"mph"},"when":null}]',
        overture_version: 2,
        geometry: '{"type":"LineString","coordinates":[[-74.0,40.7],[-74.001,40.7]]}',
        bbox_min_lat: 40.6999,
        bbox_min_lon: -74.001,
        bbox_max_lat: 40.7001,
        bbox_max_lon: -74.0,
      },
    ]);
    mockOpen.mockResolvedValue(src);
    const tx = { runAsync: jest.fn().mockResolvedValue(undefined) };
    const dest = {
      runAsync: jest.fn().mockResolvedValue(undefined),
      withExclusiveTransactionAsync: jest.fn((fn) => fn(tx)),
    };
    mockGetDatabase.mockResolvedValue(dest);

    await expect(
      importRegionOvertureTransportationFromPack('/tmp/overture-transportation.sqlite', 'us-nyc'),
    ).resolves.toBe(1);

    expect(mockOpen).toHaveBeenCalledWith('/tmp/overture-transportation.sqlite', {
      enableChangeListener: false,
    });
    expect(dest.runAsync).toHaveBeenCalledWith('DELETE FROM overture_roads WHERE region_id = ?', [
      'us-nyc',
    ]);
    expect(tx.runAsync).toHaveBeenCalledTimes(1);
    const [sql, params] = tx.runAsync.mock.calls[0];
    expect(sql).toContain('INSERT OR REPLACE INTO overture_roads');
    expect(params[0]).toBe('us-nyc');
    expect(params[1]).toBe('seg-1');
    expect(params[5]).toContain('"value":25');
    expect(params[7]).toContain('LineString');
    expect(src.closeAsync).toHaveBeenCalled();
  });

  it('returns 0 when the bundle has no segments table', async () => {
    const src = {
      getFirstAsync: jest.fn().mockResolvedValue(null),
      getAllAsync: jest.fn(),
      closeAsync: jest.fn().mockResolvedValue(undefined),
    };
    mockOpen.mockResolvedValue(src);

    await expect(
      importRegionOvertureTransportationFromPack('/tmp/missing.sqlite', 'us-nyc'),
    ).resolves.toBe(0);
    expect(mockGetDatabase).not.toHaveBeenCalled();
    expect(src.closeAsync).toHaveBeenCalled();
  });
});

describe('importRegionOvertureDivisionsFromPack', () => {
  beforeEach(() => jest.clearAllMocks());

  it('replaces the region rows and inserts country units', async () => {
    const src = sourceDb([
      {
        id: 'ctry-gb',
        country: 'GB',
        name: 'United Kingdom',
        driving_side: 'left',
        bbox_min_lat: 49.8,
        bbox_min_lon: -8.7,
        bbox_max_lat: 61,
        bbox_max_lon: 2,
        geometry: '{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[0,1],[0,0]]]}',
      },
    ]);
    src.getFirstAsync = jest
      .fn()
      .mockResolvedValueOnce({ name: 'country_areas' })
      .mockResolvedValueOnce({ cnt: 1 });
    mockOpen.mockResolvedValue(src);
    const tx = { runAsync: jest.fn().mockResolvedValue(undefined) };
    const dest = {
      runAsync: jest.fn().mockResolvedValue(undefined),
      withExclusiveTransactionAsync: jest.fn((fn) => fn(tx)),
    };
    mockGetDatabase.mockResolvedValue(dest);

    await expect(
      importRegionOvertureDivisionsFromPack('/tmp/overture-divisions.sqlite', 'gb'),
    ).resolves.toBe(1);

    expect(dest.runAsync).toHaveBeenCalledWith(
      'DELETE FROM overture_country_areas WHERE region_id = ?',
      ['gb'],
    );
    const [sql, params] = tx.runAsync.mock.calls[0];
    expect(sql).toContain('INSERT OR REPLACE INTO overture_country_areas');
    expect(params[0]).toBe('gb');
    expect(params[2]).toBe('GB');
    expect(params[4]).toBe('left');
    expect(src.closeAsync).toHaveBeenCalled();
  });

  it('returns 0 when the bundle has no country_areas table', async () => {
    const src = {
      getFirstAsync: jest.fn().mockResolvedValue(null),
      getAllAsync: jest.fn(),
      closeAsync: jest.fn().mockResolvedValue(undefined),
    };
    mockOpen.mockResolvedValue(src);

    await expect(importRegionOvertureDivisionsFromPack('/tmp/missing.sqlite', 'gb')).resolves.toBe(
      0,
    );
    expect(mockGetDatabase).not.toHaveBeenCalled();
    expect(src.closeAsync).toHaveBeenCalled();
  });
});
