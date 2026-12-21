jest.mock('react-native-mmkv', () => {
  const store = new Map<string, string>();
  return {
    MMKV: jest.fn().mockImplementation(() => ({
      getString: (key: string) => store.get(key),
      set: (key: string, value: string) => {
        store.set(key, value);
      },
      getNumber: () => undefined,
      delete: (key: string) => {
        store.delete(key);
      },
    })),
  };
});

import {
  clearSeedLedger,
  getSeededOsmNodeForOverturePlace,
  hasSeededOverturePlace,
  recordSeededOverturePlace,
} from '../../src/services/osm/overtureSeedLedger';

describe('overtureSeedLedger', () => {
  beforeEach(() => {
    clearSeedLedger();
  });

  it('remembers submitted Overture ids across calls', () => {
    expect(hasSeededOverturePlace('ov-1')).toBe(false);
    recordSeededOverturePlace('ov-1', 123);
    expect(hasSeededOverturePlace('ov-1')).toBe(true);
  });

  it('ignores empty ids', () => {
    expect(hasSeededOverturePlace('')).toBe(false);
    recordSeededOverturePlace('');
    expect(hasSeededOverturePlace('')).toBe(false);
  });

  it('clears the ledger', () => {
    recordSeededOverturePlace('ov-2');
    clearSeedLedger();
    expect(hasSeededOverturePlace('ov-2')).toBe(false);
  });

  it('returns the OSM node id recorded for an Overture place', () => {
    recordSeededOverturePlace('ov-3', 321);
    expect(getSeededOsmNodeForOverturePlace('ov-3')).toBe(321);
  });

  it('returns null when no node id was recorded or the id is unknown', () => {
    recordSeededOverturePlace('ov-4');
    expect(getSeededOsmNodeForOverturePlace('ov-4')).toBeNull();
    expect(getSeededOsmNodeForOverturePlace('ov-unknown')).toBeNull();
    expect(getSeededOsmNodeForOverturePlace('')).toBeNull();
    expect(getSeededOsmNodeForOverturePlace('ov-4')).toBeNull();
    recordSeededOverturePlace('ov-5', 0);
    expect(getSeededOsmNodeForOverturePlace('ov-5')).toBeNull();
  });
});
