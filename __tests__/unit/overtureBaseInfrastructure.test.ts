// Mock ESM-only map packages the Jest Node transform cannot parse.
jest.mock('pmtiles', () => ({ PMTiles: jest.fn() }));
jest.mock('@mapbox/vector-tile', () => ({ VectorTile: jest.fn() }));
jest.mock('pbf', () => ({ __esModule: true, default: jest.fn() }));

import {
  baseInfrastructureFeatureFromParts,
  isTransitStopFeature,
  overtureChargingStationToOsmPoi,
  parseOvertureSourceTags,
  selectNearbyFeatures,
  selectTransitStopMatches,
} from '../../src/services/poi/overtureBaseInfrastructure';

const point = (lng: number, lat: number) => ({ type: 'Point', coordinates: [lng, lat] });

const chargingProps = {
  id: 'gers-charge-1',
  class: 'charging_station',
  subtype: 'transportation',
  names: JSON.stringify({ primary: 'Electrify America' }),
  source_tags: JSON.stringify({
    amenity: 'charging_station',
    operator: 'Electrify America',
    fee: 'yes',
    capacity: '4',
    'socket:chademo': '1',
    frequency: '0;60',
    bicycle: 'no',
    charge: 0.35,
  }),
};

describe('parseOvertureSourceTags', () => {
  it('parses a JSON string into string values', () => {
    expect(parseOvertureSourceTags(chargingProps.source_tags)).toEqual({
      amenity: 'charging_station',
      operator: 'Electrify America',
      fee: 'yes',
      capacity: '4',
      'socket:chademo': '1',
      frequency: '0;60',
      bicycle: 'no',
      charge: '0.35',
    });
  });

  it('accepts object input and drops non-scalar values', () => {
    expect(parseOvertureSourceTags({ a: true, b: false, c: null, d: { x: 1 } })).toEqual({
      a: 'yes',
      b: 'no',
    });
  });

  it('returns an empty object for malformed or missing input', () => {
    expect(parseOvertureSourceTags('{bad')).toEqual({});
    expect(parseOvertureSourceTags(undefined)).toEqual({});
    expect(parseOvertureSourceTags('[]')).toEqual({});
  });
});

describe('baseInfrastructureFeatureFromParts', () => {
  it('parses a point feature with name and source tags', () => {
    const feature = baseInfrastructureFeatureFromParts(point(-122.4194, 37.7749), chargingProps);
    expect(feature).toMatchObject({
      id: 'gers-charge-1',
      className: 'charging_station',
      subtype: 'transportation',
      name: 'Electrify America',
      lat: 37.7749,
      lng: -122.4194,
    });
    expect(feature?.tags.operator).toBe('Electrify America');
  });

  it('falls back to @name and then source_tags.name', () => {
    expect(
      baseInfrastructureFeatureFromParts(point(0, 0), {
        class: 'bus_stop',
        subtype: 'transit',
        '@name': 'Market St & 4th',
      })?.name,
    ).toBe('Market St & 4th');
    expect(
      baseInfrastructureFeatureFromParts(point(0, 0), {
        class: 'bus_stop',
        subtype: 'transit',
        source_tags: JSON.stringify({ name: 'From Tags' }),
      })?.name,
    ).toBe('From Tags');
  });

  it('computes a centroid for polygon geometry', () => {
    const feature = baseInfrastructureFeatureFromParts(
      {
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
      },
      { id: 'poly', class: 'parking', subtype: 'transit' },
    );
    expect(feature?.lat).toBeCloseTo(1);
    expect(feature?.lng).toBeCloseTo(1);
  });

  it('returns null when geometry is missing or class is absent', () => {
    expect(baseInfrastructureFeatureFromParts(null, chargingProps)).toBeNull();
    expect(baseInfrastructureFeatureFromParts(point(0, 0), { id: 'x' })).toBeNull();
  });
});

describe('selectNearbyFeatures', () => {
  const features = [
    {
      id: 'near',
      className: 'charging_station',
      subtype: 'transportation',
      lat: 37.775,
      lng: -122.4194,
      tags: {},
    },
    {
      id: 'far',
      className: 'charging_station',
      subtype: 'transportation',
      lat: 37.8,
      lng: -122.4194,
      tags: {},
    },
    {
      id: 'stop',
      className: 'bus_stop',
      subtype: 'transit',
      lat: 37.7749,
      lng: -122.4194,
      tags: {},
    },
  ];

  it('filters by class and sorts nearest first with distance', () => {
    const result = selectNearbyFeatures(features, 37.7749, -122.4194, {
      classes: ['charging_station'],
    });
    expect(result.map((f) => f.id)).toEqual(['near', 'far']);
    expect(result[0].distanceMeters).toBeLessThan(result[1].distanceMeters);
  });

  it('applies subtype, radius, and limit filters', () => {
    expect(
      selectNearbyFeatures(features, 37.7749, -122.4194, { subtypes: ['transit'] }).map(
        (f) => f.id,
      ),
    ).toEqual(['stop']);
    expect(
      selectNearbyFeatures(features, 37.7749, -122.4194, { maxDistanceMeters: 100 }).map(
        (f) => f.id,
      ),
    ).toEqual(['stop', 'near']);
    expect(selectNearbyFeatures(features, 37.7749, -122.4194, { limit: 1 })).toHaveLength(1);
  });
});

describe('isTransitStopFeature', () => {
  it('recognizes transit stop classes and rejects non-stops', () => {
    expect(isTransitStopFeature({ className: 'bus_stop', subtype: 'transit' })).toBe(true);
    expect(isTransitStopFeature({ className: 'platform', subtype: 'transit' })).toBe(true);
    expect(isTransitStopFeature({ className: 'bicycle_parking', subtype: 'transit' })).toBe(false);
    expect(isTransitStopFeature({ className: 'bus_stop', subtype: 'transportation' })).toBe(false);
    expect(isTransitStopFeature({ className: 'charging_station', subtype: 'transportation' })).toBe(
      false,
    );
  });
});

describe('selectTransitStopMatches', () => {
  const stops = [
    {
      id: 'a',
      className: 'bus_stop',
      subtype: 'transit',
      name: 'Market Street & 4th',
      lat: 37.78,
      lng: -122.4,
      tags: {},
      distanceMeters: 500,
    },
    {
      id: 'b',
      className: 'bus_stop',
      subtype: 'transit',
      name: 'Old Market Loop',
      lat: 37.77,
      lng: -122.4,
      tags: {},
      distanceMeters: 100,
    },
    {
      id: 'c',
      className: 'railway_station',
      subtype: 'transit',
      name: 'Montgomery Street',
      lat: 37.79,
      lng: -122.4,
      tags: {},
      distanceMeters: 50,
    },
    { id: 'd', className: 'bus_stop', subtype: 'transit', lat: 37.77, lng: -122.4, tags: {} },
  ];

  it('matches case-insensitively and ranks prefix matches before nearer substrings', () => {
    const result = selectTransitStopMatches(stops, 'market');
    expect(result.map((s) => s.name)).toEqual(['Market Street & 4th', 'Old Market Loop']);
    expect(result[0]).toMatchObject({ lat: 37.78, lon: -122.4, subtype: 'bus_stop' });
  });

  it('ignores unnamed features and empty queries', () => {
    expect(selectTransitStopMatches(stops, '')).toEqual([]);
    expect(selectTransitStopMatches(stops, 'zzz')).toEqual([]);
  });

  it('respects the limit', () => {
    expect(selectTransitStopMatches(stops, 'street', 1)).toHaveLength(1);
  });
});

describe('overtureChargingStationToOsmPoi', () => {
  it('converts to an OsmPoi with charger tags and a deterministic negative id', () => {
    const feature = baseInfrastructureFeatureFromParts(point(-122.4194, 37.7749), chargingProps)!;
    const poi = overtureChargingStationToOsmPoi(feature);
    expect(poi.id).toBeLessThan(0);
    expect(overtureChargingStationToOsmPoi(feature).id).toBe(poi.id);
    expect(poi).toMatchObject({
      lat: 37.7749,
      lng: -122.4194,
      name: 'Electrify America',
      type: 'amenity',
      subtype: 'charging_station',
    });
    expect(poi.tags).toMatchObject({
      amenity: 'charging_station',
      'polaris:source': 'overture_base',
      'overture:id': 'gers-charge-1',
      operator: 'Electrify America',
      fee: 'yes',
      capacity: '4',
      'socket:chademo': '1',
      name: 'Electrify America',
    });
  });

  it('falls back to a generic name and preserves a source name tag', () => {
    const feature = baseInfrastructureFeatureFromParts(point(0, 0), {
      id: 'charge-unnamed',
      class: 'charging_station',
      source_tags: JSON.stringify({ name: 'Curbside Charger' }),
    })!;
    expect(overtureChargingStationToOsmPoi(feature).name).toBe('Curbside Charger');
    const unnamed = baseInfrastructureFeatureFromParts(point(0, 0), {
      class: 'charging_station',
    })!;
    expect(overtureChargingStationToOsmPoi(unnamed).name).toBe('EV Charging Station');
  });
});
