// Mock ESM-only map packages the Jest Node transform cannot parse.
jest.mock('pmtiles', () => ({ PMTiles: jest.fn() }));
jest.mock('@mapbox/vector-tile', () => ({ VectorTile: jest.fn() }));
jest.mock('pbf', () => ({ __esModule: true, default: jest.fn() }));

import {
  buildingTileFeatureFromParts,
  selectContainingBuilding,
} from '../../src/services/poi/overtureBuildings';
import { polygonCentroid, pointInPolygonGeometry } from '../../src/utils/pointInPolygon';
import { formatBuildingSummary } from '../../src/utils/buildingInfo';

const square = (minX: number, minY: number, maxX: number, maxY: number) => ({
  type: 'Polygon',
  coordinates: [
    [
      [minX, minY],
      [maxX, minY],
      [maxX, maxY],
      [minX, maxY],
      [minX, minY],
    ],
  ],
});

describe('polygonCentroid', () => {
  it('returns the area centroid of a square', () => {
    const centroid = polygonCentroid(square(0, 0, 2, 2));
    expect(centroid).not.toBeNull();
    expect(centroid!.lng).toBeCloseTo(1);
    expect(centroid!.lat).toBeCloseTo(1);
  });

  it('weights multiple polygons of a MultiPolygon by area', () => {
    const centroid = polygonCentroid({
      type: 'MultiPolygon',
      coordinates: [square(0, 0, 1, 1).coordinates, square(10, 10, 14, 14).coordinates],
    });
    expect(centroid).not.toBeNull();
    // 1x1 square at (0.5, 0.5) + 4x4 square at (12, 12) → area-weighted 11.32.
    expect(centroid!.lng).toBeCloseTo((1 * 0.5 + 16 * 12) / 17);
    expect(centroid!.lat).toBeCloseTo((1 * 0.5 + 16 * 12) / 17);
  });

  it('returns null for non-polygon input', () => {
    expect(polygonCentroid({ type: 'Point', coordinates: [0, 0] })).toBeNull();
    expect(polygonCentroid('not json')).toBeNull();
  });
});

describe('buildingTileFeatureFromParts', () => {
  const props = {
    id: 'b-1',
    names: JSON.stringify({ primary: 'Empire State Building' }),
    class: 'office',
    subtype: 'commercial',
    height: 443.2,
    num_floors: '102',
    roof_shape: 'flat',
    roof_color: '#CCCCCC',
    facade_color: '#DDDDDD',
  };

  it('parses Overture building properties and centroid', () => {
    const building = buildingTileFeatureFromParts(square(-74, 40, -73, 41), props);
    expect(building).not.toBeNull();
    expect(building!.info).toMatchObject({
      id: 'b-1',
      name: 'Empire State Building',
      className: 'office',
      subtype: 'commercial',
      heightMeters: 443.2,
      floors: 102,
      roofShape: 'flat',
      roofColor: '#CCCCCC',
      facadeColor: '#DDDDDD',
    });
    expect(building!.info.centroid.lng).toBeCloseTo(-73.5);
    expect(building!.info.centroid.lat).toBeCloseTo(40.5);
  });

  it('falls back to the @name property when names is missing', () => {
    const building = buildingTileFeatureFromParts(square(0, 0, 1, 1), {
      id: 'b-2',
      '@name': 'Flatiron Building',
    });
    expect(building?.info.name).toBe('Flatiron Building');
    expect(building?.info.className).toBeUndefined();
  });

  it('handles malformed names JSON and missing id', () => {
    const building = buildingTileFeatureFromParts(square(0, 0, 1, 1), { names: '{bad' });
    expect(building).not.toBeNull();
    expect(building!.info.id).toBe('');
    expect(building!.info.name).toBeUndefined();
  });

  it('returns null for missing or non-polygon geometry', () => {
    expect(buildingTileFeatureFromParts(null, props)).toBeNull();
    expect(buildingTileFeatureFromParts({ type: 'Point', coordinates: [0, 0] }, props)).toBeNull();
  });
});

describe('selectContainingBuilding', () => {
  const large = {
    info: { id: 'large', centroid: { lat: 5, lng: 5 } },
    geometry: square(0, 0, 10, 10),
  };
  const small = {
    info: { id: 'small', centroid: { lat: 0.5, lng: 0.5 } },
    geometry: square(0, 0, 1, 1),
  };

  it('picks the smallest footprint containing the point', () => {
    expect(selectContainingBuilding([large, small], 0.5, 0.5)?.info.id).toBe('small');
    expect(selectContainingBuilding([large, small], 5, 5)?.info.id).toBe('large');
  });

  it('prefers the smaller footprint regardless of input order', () => {
    expect(selectContainingBuilding([small, large], 0.5, 0.5)?.info.id).toBe('small');
  });

  it('returns null when no building contains the point', () => {
    expect(selectContainingBuilding([large, small], 20, 20)).toBeNull();
    expect(selectContainingBuilding([], 0.5, 0.5)).toBeNull();
  });

  it('respects holes in polygons', () => {
    const donut = {
      type: 'Polygon',
      coordinates: [square(0, 0, 10, 10).coordinates[0], square(4, 4, 6, 6).coordinates[0]],
    };
    expect(pointInPolygonGeometry(donut, 5, 5)).toBe(false);
    const building = { info: { id: 'donut', centroid: { lat: 5, lng: 5 } }, geometry: donut };
    expect(selectContainingBuilding([building], 5, 5)).toBeNull();
    expect(selectContainingBuilding([building], 1, 1)?.info.id).toBe('donut');
  });
});

describe('formatBuildingSummary', () => {
  it('formats class, floors, height and roof shape', () => {
    expect(
      formatBuildingSummary({
        className: 'office',
        subtype: 'commercial',
        floors: 102,
        heightMeters: 443.2,
        roofShape: 'flat',
      }),
    ).toBe('Office · Commercial · 102 floors · 443 m tall · Flat roof');
  });

  it('deduplicates identical class and subtype labels', () => {
    expect(
      formatBuildingSummary({ className: 'residential', subtype: 'residential', floors: 1 }),
    ).toBe('Residential · 1 floor');
  });

  it('returns null when there is nothing to show', () => {
    expect(formatBuildingSummary({})).toBeNull();
    expect(formatBuildingSummary({ floors: 0, heightMeters: Number.NaN })).toBeNull();
  });
});
