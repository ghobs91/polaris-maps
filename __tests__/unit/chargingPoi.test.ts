import { groupChargingConnections, isChargingPoi } from '../../src/utils/chargingPoi';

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

describe('groupChargingConnections', () => {
  const j1772 = {
    type: 'Type 1 (J1772)',
    currentType: 'AC (Single-Phase)',
    powerKW: 3.7,
    quantity: 4,
    amps: 16,
    volts: 230,
    isFastCharge: false,
    powerEstimated: false,
  };

  it('collapses repeated plug types into one row with a summed count', () => {
    const groups = groupChargingConnections([j1772, { ...j1772 }]);

    expect(groups).toHaveLength(1);
    expect(groups[0].quantity).toBe(8);
    expect(groups[0].amps).toBe(16);
    expect(groups[0].volts).toBe(230);
  });

  it('drops amps and volts when the merged rows disagree', () => {
    const groups = groupChargingConnections([j1772, { ...j1772, amps: 32, volts: 400 }]);

    expect(groups[0].amps).toBeNull();
    expect(groups[0].volts).toBeNull();
  });

  it('keeps different plug types apart and sorts fast, powerful rows first', () => {
    const ccs = {
      ...j1772,
      type: 'CCS (Type 2)',
      currentType: 'DC (Three-Phase)',
      powerKW: 150,
      quantity: 2,
      amps: null,
      volts: null,
      isFastCharge: true,
      powerEstimated: true,
    };

    const groups = groupChargingConnections([j1772, ccs]);

    expect(groups.map((group) => group.type)).toEqual(['CCS (Type 2)', 'Type 1 (J1772)']);
    expect(groups[0].powerEstimated).toBe(true);
    expect(groups[1].powerEstimated).toBe(false);
  });

  it('returns nothing for a station with no connections', () => {
    expect(groupChargingConnections(null)).toEqual([]);
    expect(groupChargingConnections([])).toEqual([]);
  });
});
