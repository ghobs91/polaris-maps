import { isParkingPoi } from '../../src/utils/parkingPoi';

describe('isParkingPoi', () => {
  it('accepts the raw OSM amenity tag', () => {
    expect(isParkingPoi({ type: 'amenity', subtype: 'parking', tags: {} })).toBe(true);
  });

  it('accepts a Place category', () => {
    expect(isParkingPoi({ category: 'parking' })).toBe(true);
  });

  it('accepts Overture and MapKit spellings', () => {
    expect(isParkingPoi({ subtype: 'parking_lot' })).toBe(true);
    expect(isParkingPoi({ subtype: 'parking_garage' })).toBe(true);
    expect(isParkingPoi({ subtype: 'park_ride' })).toBe(true);
    expect(isParkingPoi({ subtype: 'MKPOICategoryParking' })).toBe(true);
  });

  it('accepts an amenity tag with an unexpected subtype', () => {
    expect(isParkingPoi({ subtype: 'place', tags: { amenity: 'parking' } })).toBe(true);
  });

  it('rejects other POIs', () => {
    expect(isParkingPoi({ type: 'amenity', subtype: 'fuel', tags: { amenity: 'fuel' } })).toBe(
      false,
    );
    expect(isParkingPoi({ category: 'restaurant' })).toBe(false);
    expect(isParkingPoi(null)).toBe(false);
    expect(isParkingPoi(undefined)).toBe(false);
    expect(isParkingPoi({})).toBe(false);
  });
});
