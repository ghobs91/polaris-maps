/**
 * Tests for mangrove/mangroveSubject.ts — the place identity a review is
 * filed under. A drifting subject orphans reviews, so these are pinned.
 */

import {
  buildMangroveGeoSubject,
  MANGROVE_DEFAULT_RADIUS_M,
  mangroveSubjectForContext,
  normalizeMangroveOsmId,
  placeOsmIdFromUuid,
} from '../../../src/services/mangrove/mangroveSubject';

describe('buildMangroveGeoSubject', () => {
  it('formats coordinates to 6 decimals with an encoded name and radius', () => {
    expect(buildMangroveGeoSubject({ name: 'Café Central', lat: 48.21, lng: 16.3659 })).toBe(
      `geo:48.210000,16.365900?q=Caf%C3%A9%20Central&u=${MANGROVE_DEFAULT_RADIUS_M}`,
    );
  });

  it('is stable for the same place', () => {
    const first = buildMangroveGeoSubject({ name: 'Bakery', lat: 52.5, lng: 13.4 });
    const second = buildMangroveGeoSubject({ name: ' Bakery ', lat: 52.5, lng: 13.4 });
    expect(first).toBe(second);
  });

  it('omits the name when the place has none', () => {
    expect(buildMangroveGeoSubject({ lat: 1, lng: 2 })).toBe('geo:1.000000,2.000000?u=100');
  });

  it('caps the radius at Mangrove’s 10 km limit', () => {
    expect(buildMangroveGeoSubject({ lat: 1, lng: 2, radiusM: 25_000 })).toContain('u=10000');
  });

  it('rejects missing or out-of-range coordinates', () => {
    expect(() => buildMangroveGeoSubject({ lat: 1 })).toThrow(/latitude and a longitude/);
    expect(() => buildMangroveGeoSubject({ lat: 91, lng: 0 })).toThrow(/Invalid coordinates/);
    expect(() => buildMangroveGeoSubject({ lat: 0, lng: 181 })).toThrow(/Invalid coordinates/);
    expect(() => buildMangroveGeoSubject({ lat: NaN, lng: 0 })).toThrow(/Invalid coordinates/);
  });
});

describe('mangroveSubjectForContext', () => {
  it('builds a subject from a place context', () => {
    expect(mangroveSubjectForContext({ name: 'Diner', lat: 40.7, lng: -74.0 })).toContain(
      'geo:40.700000,-74.000000',
    );
  });

  it('returns null without coordinates, so the review stays local', () => {
    expect(mangroveSubjectForContext({ name: 'Somewhere' })).toBeNull();
  });
});

describe('normalizeMangroveOsmId', () => {
  it.each([
    ['node/123', 'node/123'],
    ['way/9', 'way/9'],
    ['relation/7/3', 'relation/7/3'],
    ['osm:node/123', 'node/123'],
    ['NODE:123', 'node/123'],
  ])('normalises %j to %j', (input, expected) => {
    expect(normalizeMangroveOsmId(input)).toBe(expected);
  });

  it.each(['123', '', null, undefined, 'building/1', 'node/', 'node/12/3/4'])(
    'drops the ambiguous or malformed ref %j',
    (input) => {
      expect(normalizeMangroveOsmId(input)).toBeUndefined();
    },
  );
});

describe('placeOsmIdFromUuid', () => {
  it('extracts a typed ref from an osm place uuid', () => {
    expect(placeOsmIdFromUuid('osm:node/123')).toBe('node/123');
    expect(placeOsmIdFromUuid('osm:way/45/2')).toBe('way/45/2');
  });

  it('returns undefined for ids that are not OSM refs', () => {
    expect(placeOsmIdFromUuid('550e8400-e29b-41d4-a716-446655440000')).toBeUndefined();
    expect(placeOsmIdFromUuid('osm:123')).toBeUndefined();
  });
});
