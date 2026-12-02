/**
 * Store behaviour against a fake MMKV. The store is the only place preferences
 * are written, so the persistence payload and the "unset stays unset" rule are
 * asserted directly, plus one reload to prove the round-trip.
 */

jest.mock('../../src/services/storage/mmkv', () => {
  const store = new Map<string, string>();
  return {
    storage: {
      getString: (key: string) => store.get(key),
      set: (key: string, value: string) => store.set(key, value),
      delete: (key: string) => store.delete(key),
    },
    _testClear: () => store.clear(),
    _testGet: (key: string) => store.get(key),
  };
});

import { useMatchPreferenceStore } from '../../src/stores/matchPreferenceStore';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { _testClear, _testGet } = require('../../src/services/storage/mmkv') as {
  _testClear: () => void;
  _testGet: (key: string) => string | undefined;
};

const STORAGE_KEY = 'match_preferences_v1';

const reset = () => {
  _testClear();
  useMatchPreferenceStore.setState({
    preferences: {},
    vibeByDomain: {},
    onboarded: false,
  });
};

const persisted = () => JSON.parse(_testGet(STORAGE_KEY) ?? '{}');

describe('matchPreferenceStore', () => {
  beforeEach(reset);

  describe('toggleFacetOption', () => {
    it('adds a multi-select value and persists the document', () => {
      useMatchPreferenceStore
        .getState()
        .toggleFacetOption('restaurant', 'everyday', 'cuisine', 'italian');

      expect(useMatchPreferenceStore.getState().preferences).toEqual({
        restaurant: { everyday: { cuisine: ['italian'] } },
      });
      expect(persisted().preferences).toEqual({
        restaurant: { everyday: { cuisine: ['italian'] } },
      });
    });

    it('removes a value when toggled again and clears the empty scope', () => {
      const store = useMatchPreferenceStore.getState();
      store.toggleFacetOption('restaurant', 'everyday', 'cuisine', 'italian');
      store.toggleFacetOption('restaurant', 'everyday', 'cuisine', 'italian');

      expect(useMatchPreferenceStore.getState().preferences).toEqual({});
      expect(persisted().preferences).toEqual({});
    });

    it('replaces the value for a single-select facet', () => {
      const store = useMatchPreferenceStore.getState();
      store.toggleFacetOption('restaurant', 'everyday', 'price', 'budget');
      store.toggleFacetOption('restaurant', 'everyday', 'price', 'upscale');

      expect(useMatchPreferenceStore.getState().preferences.restaurant?.everyday.price).toEqual([
        'upscale',
      ]);
    });

    it('clears a single-select facet when the selected value is tapped again', () => {
      const store = useMatchPreferenceStore.getState();
      store.toggleFacetOption('restaurant', 'everyday', 'price', 'budget');
      store.toggleFacetOption('restaurant', 'everyday', 'price', 'budget');

      expect(useMatchPreferenceStore.getState().preferences).toEqual({});
    });

    it('toggles a flag facet on and off', () => {
      const store = useMatchPreferenceStore.getState();
      store.toggleFacetOption('restaurant', 'everyday', 'takeaway', 'must');
      expect(useMatchPreferenceStore.getState().preferences.restaurant?.everyday.takeaway).toEqual([
        'must',
      ]);

      store.toggleFacetOption('restaurant', 'everyday', 'takeaway', 'must');
      expect(useMatchPreferenceStore.getState().preferences).toEqual({});
    });

    it('writes vibe answers into their own scope', () => {
      const store = useMatchPreferenceStore.getState();
      store.toggleFacetOption('restaurant', 'everyday', 'cuisine', 'italian');
      store.toggleFacetOption('restaurant', 'quick_bite', 'takeaway', 'must');

      expect(useMatchPreferenceStore.getState().preferences.restaurant).toEqual({
        everyday: { cuisine: ['italian'] },
        quick_bite: { takeaway: ['must'] },
      });
    });

    it('ignores unknown facets', () => {
      useMatchPreferenceStore
        .getState()
        .toggleFacetOption('restaurant', 'everyday', 'notAFacet', 'x');

      expect(useMatchPreferenceStore.getState().preferences).toEqual({});
      expect(_testGet(STORAGE_KEY)).toBeUndefined();
    });
  });

  describe('scope and domain management', () => {
    it('copies everyday answers into a vibe', () => {
      const store = useMatchPreferenceStore.getState();
      store.toggleFacetOption('restaurant', 'everyday', 'price', 'budget');
      store.copyEverydayToVibe('restaurant', 'special_occasion');

      expect(useMatchPreferenceStore.getState().preferences.restaurant?.special_occasion).toEqual({
        price: ['budget'],
      });
    });

    it('clears a single scope but keeps the others', () => {
      const store = useMatchPreferenceStore.getState();
      store.toggleFacetOption('restaurant', 'everyday', 'cuisine', 'italian');
      store.toggleFacetOption('restaurant', 'group_fun', 'capacity', '6');
      store.clearScope('restaurant', 'group_fun');

      expect(useMatchPreferenceStore.getState().preferences.restaurant).toEqual({
        everyday: { cuisine: ['italian'] },
      });
    });

    it('clears a whole domain', () => {
      const store = useMatchPreferenceStore.getState();
      store.toggleFacetOption('restaurant', 'everyday', 'cuisine', 'italian');
      store.toggleFacetOption('gym', 'everyday', 'opens24h', 'must');
      store.clearDomain('restaurant');

      expect(useMatchPreferenceStore.getState().preferences).toEqual({
        gym: { everyday: { opens24h: ['must'] } },
      });
    });

    it('remembers the chosen vibe per domain and rejects unknown vibes', () => {
      const store = useMatchPreferenceStore.getState();
      store.setDomainVibe('restaurant', 'group_fun');
      expect(useMatchPreferenceStore.getState().vibeByDomain).toEqual({
        restaurant: 'group_fun',
      });

      store.setDomainVibe('restaurant', 'quick_service' as never);
      expect(useMatchPreferenceStore.getState().vibeByDomain).toEqual({
        restaurant: 'group_fun',
      });
    });

    it('marks onboarding complete and resets everything', () => {
      const store = useMatchPreferenceStore.getState();
      store.toggleFacetOption('restaurant', 'everyday', 'cuisine', 'italian');
      store.markOnboarded();
      expect(useMatchPreferenceStore.getState().onboarded).toBe(true);
      expect(persisted().onboarded).toBe(true);

      useMatchPreferenceStore.getState().resetPreferences();
      expect(useMatchPreferenceStore.getState().preferences).toEqual({});
      expect(useMatchPreferenceStore.getState().onboarded).toBe(false);
      expect(persisted()).toEqual({ preferences: {}, vibeByDomain: {}, onboarded: false });
    });
  });

  describe('reload', () => {
    it('restores a sanitized document from storage', async () => {
      // A stored document from a previous version: one good entry, one facet
      // that no longer exists, one bogus domain.
      _testClear();
      const payload = JSON.stringify({
        preferences: {
          restaurant: { everyday: { cuisine: ['italian'], retiredFacet: ['x'] } },
          casino: { everyday: { price: ['budget'] } },
        },
        vibeByDomain: { restaurant: 'group_fun', casino: 'everyday' },
        onboarded: true,
      });
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../src/services/storage/mmkv').storage.set(STORAGE_KEY, payload);

      let restored: typeof useMatchPreferenceStore;
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        restored = require('../../src/stores/matchPreferenceStore').useMatchPreferenceStore;
      });

      const state = restored!.getState();
      expect(state.preferences).toEqual({
        restaurant: { everyday: { cuisine: ['italian'] } },
      });
      expect(state.vibeByDomain).toEqual({ restaurant: 'group_fun' });
      expect(state.onboarded).toBe(true);
    });

    it('ignores a corrupt payload instead of throwing', async () => {
      _testClear();
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../src/services/storage/mmkv').storage.set(STORAGE_KEY, '{not json');

      let restored: typeof useMatchPreferenceStore;
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        restored = require('../../src/stores/matchPreferenceStore').useMatchPreferenceStore;
      });

      expect(restored!.getState().preferences).toEqual({});
      expect(restored!.getState().onboarded).toBe(false);
    });
  });
});
