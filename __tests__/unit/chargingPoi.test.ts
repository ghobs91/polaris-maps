import { isChargingPoi } from '../../src/utils/chargingPoi';

describe('isChargingPoi', () => {
  it('accepts the raw OSM subtype', () => {
    expect(isChargingPoi({ type: 'amenity', subtype: 'charging_station', tags: {} })).toBe(true);
  });

  it('accepts the engine place category used by search results', () => {
    // The POI card used to match only `charging_station`, which hid the charger
    // details for every station the engine labels `ev_charging`.
    expect(isChargingPoi({ type: 'amenity', subtype: 'ev_charging', tags: {} })).toBe(true);
  });

  it('accepts Overture and MapKit spellings', () => {
    expect(isChargingPoi({ subtype: 'ev_charging_station' })).toBe(true);
    expect(isChargingPoi({ subtype: 'MKPOICategoryEVCharger' })).toBe(true);
  });

  it('accepts a POI tagged from Open Charge Map even with no subtype', () => {
    expect(isChargingPoi({ subtype: 'place', tags: { 'ocm:id': '123' } })).toBe(true);
  });

  it('accepts an amenity tag with an unexpected subtype', () => {
    expect(isChargingPoi({ subtype: '', tags: { amenity: 'charging_station' } })).toBe(true);
  });

  it('rejects other POIs', () => {
    expect(isChargingPoi({ type: 'amenity', subtype: 'charging', tags: {} })).toBe(false);
    expect(isChargingPoi({ type: 'amenity', subtype: 'fuel', tags: { amenity: 'fuel' } })).toBe(
      false,
    );
    expect(isChargingPoi(null)).toBe(false);
    expect(isChargingPoi(undefined)).toBe(false);
    expect(isChargingPoi({})).toBe(false);
  });
});
