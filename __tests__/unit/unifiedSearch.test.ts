// Mock native/expo modules required by transitive imports
jest.mock('expo-sqlite', () => ({}));
jest.mock('react-native-mmkv', () => ({
  MMKV: jest.fn().mockImplementation(() => ({
    getString: jest.fn(),
    set: jest.fn(),
    delete: jest.fn(),
  })),
}));
jest.mock('../../src/services/storage/mmkv', () => ({
  storage: {
    getString: jest.fn(),
    set: jest.fn(),
    delete: jest.fn(),
    getBoolean: jest.fn(),
    setBoolean: jest.fn(),
  },
}));
jest.mock('../../src/services/database/init', () => ({
  getDatabase: jest.fn(),
}));
jest.mock('../../src/services/gun/init', () => ({
  getGun: jest.fn(),
}));
jest.mock('../../src/services/identity/signing', () => ({
  sign: jest.fn(),
  createSigningPayload: jest.fn(),
}));
jest.mock('../../src/services/identity/keypair', () => ({
  getOrCreateKeypair: jest.fn(),
}));

// Mock the 6 search sources that unifiedSearch calls.
//
// Factory mocks (not automocks): automocking loads the real modules to infer
// their shape, which transitively pulls in untransformable expo ESM
// (expo/virtual/env.js) and fails the suite at import time.
jest.mock('../../src/services/poi/poiService', () => ({
  searchPlacesFts: jest.fn(),
}));
jest.mock('../../src/services/poi/categorySearchService', () => ({
  searchByCategory: jest.fn(),
}));
jest.mock('../../src/services/search/photonGeocoder', () => ({
  searchPhoton: jest.fn(),
}));
jest.mock('../../src/services/geocoding/geocodingService', () => ({
  searchAddress: jest.fn(),
}));
jest.mock('../../src/services/poi/overtureFetcher', () => ({
  fetchOverturePlaces: jest.fn(),
}));
jest.mock('../../src/services/poi/osmFetcher', () => ({
  fetchOsmPoisByName: jest.fn(),
}));
jest.mock('../../src/services/geocoding/globalGeocoderService', () => ({
  isGeonamesReady: jest.fn(() => false),
  isKnownCityName: jest.fn(async () => false),
  searchGlobalPlaces: jest.fn(),
}));
jest.mock('../../src/services/search/mapKitPlaceSource', () => ({
  searchMapKitPlaces: jest.fn(async () => []),
}));

import { unifiedSearch } from '../../src/services/search/unifiedSearch';
import { clearSearchCache } from '../../src/services/search/searchCache';
import * as poiService from '../../src/services/poi/poiService';
import * as categorySearchService from '../../src/services/poi/categorySearchService';
import * as photonGeocoder from '../../src/services/search/photonGeocoder';
import * as geocodingService from '../../src/services/geocoding/geocodingService';
import * as overtureFetcher from '../../src/services/poi/overtureFetcher';
import * as osmFetcher from '../../src/services/poi/osmFetcher';
import * as globalGeocoder from '../../src/services/geocoding/globalGeocoderService';
import * as mapKitPlaceSource from '../../src/services/search/mapKitPlaceSource';
import type { SearchStageMeta } from '../../src/services/search/unifiedSearch';
import type { Place } from '../../src/models/poi';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const defaultOpts = { lat: 40.748, lng: -73.985, zoom: 14 };

function makePlace(override: Partial<Place> = {}): Place {
  return {
    uuid: 'p-001',
    name: 'Test Place',
    category: 'cafe',
    lat: 40.748,
    lng: -73.985,
    geohash8: 'dr5rugk0',
    status: 'open',
    source: 'overture',
    authorPubkey: '',
    signature: '',
    createdAt: 1700000000,
    updatedAt: 1700000000,
    reviewCount: 0,
    ...override,
  };
}

function makeOsmPoi(name: string, lat = 40.749, lng = -73.984) {
  return {
    id: Math.floor(Math.random() * 1e9),
    lat,
    lng,
    name,
    type: 'amenity',
    subtype: 'cafe',
    tags: { name, amenity: 'cafe' },
  };
}

function makePhotonResult(name: string, isPoi: boolean, lat = 40.749, lng = -73.984) {
  return {
    poi: makeOsmPoi(name, lat, lng),
    isPoi,
    address: { city: 'New York', state: 'New York' },
    displayText: `${name}, New York`,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('unifiedSearch', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    clearSearchCache();
    // Default: all sources return empty
    (poiService.searchPlacesFts as jest.Mock).mockResolvedValue([]);
    (categorySearchService.searchByCategory as jest.Mock).mockResolvedValue(null);
    (photonGeocoder.searchPhoton as jest.Mock).mockResolvedValue([]);
    (geocodingService.searchAddress as jest.Mock).mockResolvedValue([]);
    (overtureFetcher.fetchOverturePlaces as jest.Mock).mockResolvedValue([]);
    (osmFetcher.fetchOsmPoisByName as jest.Mock).mockResolvedValue([]);
    (mapKitPlaceSource.searchMapKitPlaces as jest.Mock).mockResolvedValue([]);
    (globalGeocoder.isKnownCityName as jest.Mock).mockResolvedValue(false);
  });

  it('returns empty for very short queries', async () => {
    const results = await unifiedSearch('a', defaultOpts);
    expect(results).toHaveLength(0);
  });

  it('returns local FTS results', async () => {
    (poiService.searchPlacesFts as jest.Mock).mockResolvedValue([
      makePlace({ name: 'Starbucks', uuid: 'p-starbucks' }),
    ]);

    const results = await unifiedSearch('Starbucks', defaultOpts);

    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.some((r) => r.name === 'Starbucks')).toBe(true);
  });

  it('keeps only pizza matches for a cuisine search despite FTS restaurant fanout', async () => {
    (poiService.searchPlacesFts as jest.Mock).mockResolvedValue([
      makePlace({
        name: 'Calda Pizzeria',
        uuid: 'p-calda',
        category: 'restaurant',
        taxonomy: { primary: 'pizza_restaurant', hierarchy: ['pizza_restaurant', 'restaurant'] },
      }),
      makePlace({
        name: 'Center Lane Pizza',
        uuid: 'p-center-lane',
        category: 'restaurant',
        taxonomy: { primary: 'pizza_restaurant' },
      }),
      makePlace({
        name: 'Joes Grill',
        uuid: 'p-joes-grill',
        category: 'restaurant',
        taxonomy: { primary: 'american_restaurant', hierarchy: ['restaurant'] },
      }),
    ]);

    (categorySearchService.searchByCategory as jest.Mock).mockResolvedValue({
      pois: [
        makeOsmPoi('Planet Tubes'),
        {
          id: 902,
          lat: 40.749,
          lng: -73.984,
          name: 'Spice Village',
          type: 'amenity',
          subtype: 'restaurant',
          tags: { name: 'Spice Village', amenity: 'restaurant' },
        },
      ],
      source: 'overpass',
    });

    const results = await unifiedSearch('pizza', defaultOpts);
    const names = results.map((r) => r.name);

    expect(names).toContain('Calda Pizzeria');
    expect(names).toContain('Center Lane Pizza');
    expect(names).not.toContain('Joes Grill');
    expect(names).not.toContain('Planet Tubes');
    expect(names).not.toContain('Spice Village');
  });

  it('returns category search results for known categories', async () => {
    const poi = makeOsmPoi('Java House');
    (categorySearchService.searchByCategory as jest.Mock).mockResolvedValue({
      pois: [poi],
      source: 'overpass',
    });

    const results = await unifiedSearch('coffee', defaultOpts);

    expect(results.some((r) => r.name === 'Java House')).toBe(true);
  });

  it('does not fan a business name containing a category word into category search', async () => {
    (poiService.searchPlacesFts as jest.Mock).mockResolvedValue([
      makePlace({ name: 'PopUp Bagels', uuid: 'p-popup-bagels' }),
    ]);
    (categorySearchService.searchByCategory as jest.Mock).mockResolvedValue({
      categories: ['deli', 'bakery'],
      pois: [
        {
          id: 501,
          lat: 40.749,
          lng: -73.984,
          name: 'Cherrywood Deli',
          type: 'amenity',
          subtype: 'fast_food',
          tags: { name: 'Cherrywood Deli', shop: 'deli' },
        },
      ],
      localPrimary: true,
    });

    const results = await unifiedSearch('popup bagels', defaultOpts);
    const names = results.map((r) => r.name);

    expect(categorySearchService.searchByCategory).not.toHaveBeenCalled();
    expect(names).toContain('PopUp Bagels');
    expect(names).not.toContain('Cherrywood Deli');
  });

  it('includes Photon POI results', async () => {
    (photonGeocoder.searchPhoton as jest.Mock).mockResolvedValue([
      makePhotonResult('Café Roma', true),
    ]);

    const results = await unifiedSearch('Cafe Roma', defaultOpts);

    expect(results.some((r) => r.name === 'Café Roma')).toBe(true);
    expect(results.find((r) => r.name === 'Café Roma')?.type).toBe('poi');
  });

  it('includes named non-POI Photon results in scored results', async () => {
    (photonGeocoder.searchPhoton as jest.Mock).mockResolvedValue([
      makePhotonResult('Broadway', false, 40.76, -73.98),
    ]);

    const results = await unifiedSearch('Broadway', defaultOpts);

    // Named Photon results are now scored alongside POIs, not appended as addresses
    const addrResult = results.find((r) => r.name?.includes('Broadway'));
    expect(addrResult).toBeDefined();
    expect(addrResult!.score).toBeGreaterThan(0);
  });

  it('appends address geocoding results', async () => {
    (geocodingService.searchAddress as jest.Mock).mockResolvedValue([
      {
        entry: {
          text: '350 Fifth Avenue',
          lat: 40.748,
          lng: -73.985,
          city: 'New York',
          state: 'NY',
          country: 'US',
        },
        source: 'nominatim',
      },
    ]);

    // Use a name search query (no category match)
    const results = await unifiedSearch('350 Fifth Avenue', defaultOpts);

    expect(results.some((r) => r.name === '350 Fifth Avenue')).toBe(true);
  });

  it('skips the network address pass for a plain name query', async () => {
    await unifiedSearch('michaels', defaultOpts);

    const networkAddressCalls = (geocodingService.searchAddress as jest.Mock).mock.calls.filter(
      ([, , , , opts]) => !(opts as { localOnly?: boolean } | undefined)?.localOnly,
    );
    // Photon/Overpass/Overture cover names; Nominatim is throttled to 1 req/s.
    expect(networkAddressCalls).toHaveLength(0);
  });

  it('runs the network address pass for address-like text', async () => {
    await unifiedSearch('350 Fifth Avenue', defaultOpts);

    const networkAddressCalls = (geocodingService.searchAddress as jest.Mock).mock.calls.filter(
      ([, , , , opts]) => !(opts as { localOnly?: boolean } | undefined)?.localOnly,
    );
    expect(networkAddressCalls).toHaveLength(1);
  });

  it('deduplicates results from multiple sources', async () => {
    const localPlace = makePlace({
      name: 'Starbucks',
      lat: 40.748,
      lng: -73.985,
    });
    const photonResult = makePhotonResult('Starbucks', true, 40.7481, -73.9851);

    (poiService.searchPlacesFts as jest.Mock).mockResolvedValue([localPlace]);
    (photonGeocoder.searchPhoton as jest.Mock).mockResolvedValue([photonResult]);

    const results = await unifiedSearch('Starbucks', defaultOpts);

    const starbucksResults = results.filter((r) => r.name === 'Starbucks');
    expect(starbucksResults).toHaveLength(1);
  });

  it('ranks the nearest matching Photon result first and drops another metro', async () => {
    // Simulates "Tanger outlet" where the nearest one (Deer Park, ~20km)
    // should appear above a distant one (Ottawa, Canada)
    const nearResult = makePhotonResult('Tanger Outlet Deer Park', true, 40.762, -73.32);
    const farResult = makePhotonResult('Tanger Outlet Mall', true, 45.346, -75.894);

    (photonGeocoder.searchPhoton as jest.Mock).mockResolvedValue([farResult, nearResult]);

    // User is in Levittown, NY area
    const results = await unifiedSearch('Tanger outlet', {
      lat: 40.725,
      lng: -73.514,
      zoom: 14,
    });

    expect(results[0].name).toBe('Tanger Outlet Deer Park');
    // Ottawa is ~570 km away: a different metro is not a local answer.
    expect(results.some((r) => r.name === 'Tanger Outlet Mall')).toBe(false);
  });

  it('keeps a distant match when the query names that city', async () => {
    (globalGeocoder.isKnownCityName as jest.Mock).mockResolvedValue(true);
    const bostonTatte = makePhotonResult('Tatte', true, 42.3532, -71.0573);

    (photonGeocoder.searchPhoton as jest.Mock).mockResolvedValue([bostonTatte]);

    const results = await unifiedSearch('tatte boston', {
      lat: 40.745,
      lng: -73.992,
      zoom: 15,
    });

    expect(results.map((r) => r.name)).toContain('Tatte');
  });

  it('drops a text-perfect match from another metro for a local query', async () => {
    const bostonTatte = makePhotonResult('Tatte', true, 42.3532, -71.0573);
    const arlingtonTatte = makePhotonResult('Tatte', true, 42.4154, -71.1565);

    (photonGeocoder.searchPhoton as jest.Mock).mockResolvedValue([bostonTatte, arlingtonTatte]);

    const results = await unifiedSearch('tatte', {
      lat: 40.745,
      lng: -73.992,
      zoom: 16,
    });

    expect(results).toHaveLength(0);
  });

  it('merges Apple Maps nearby POIs into the ranked candidates', async () => {
    (mapKitPlaceSource.searchMapKitPlaces as jest.Mock).mockResolvedValue([
      {
        id: -42,
        name: 'Tatte Bakery & Cafe',
        lat: 40.7405,
        lng: -73.9856,
        type: 'amenity',
        subtype: 'cafe',
        tags: { name: 'Tatte Bakery & Cafe', amenity: 'cafe' },
      },
    ]);
    (photonGeocoder.searchPhoton as jest.Mock).mockResolvedValue([]);

    const results = await unifiedSearch('tatte', {
      lat: 40.745,
      lng: -73.992,
      zoom: 16,
    });

    expect(results[0]?.name).toBe('Tatte Bakery & Cafe');
    expect(results[0]?.distanceKm).toBeLessThan(2);
  });

  it("biases Photon to the intent's fetch area, not the map zoom", async () => {
    (photonGeocoder.searchPhoton as jest.Mock).mockResolvedValue([]);

    // Photon's `zoom` is its location-bias radius, so it follows the area the
    // query is answered in: a brand lookup spans the metro (~40 km → zoom 10),
    // while a bare category stays around the user (~30 km → zoom 11). Passing
    // the raw map zoom (16 ≈ 0.6 km) confined the bias to the street the search
    // was started from.
    await unifiedSearch('plumbing supply', { lat: 40.749, lng: -73.64, zoom: 16 });
    expect((photonGeocoder.searchPhoton as jest.Mock).mock.calls[0][3]).toBe(10);

    (photonGeocoder.searchPhoton as jest.Mock).mockClear();
    await unifiedSearch('coffee', { lat: 40.749, lng: -73.64, zoom: 16 });
    expect((photonGeocoder.searchPhoton as jest.Mock).mock.calls[0][3]).toBe(11);
  });

  it('sizes the answer area from how many good matches there are', async () => {
    // "whole foods": three branches spread across the metro. A sparse answer
    // must reach the far branch instead of framing the nearest one.
    (poiService.searchPlacesFts as jest.Mock).mockResolvedValue([
      makePlace({ uuid: 'wf-near', name: 'Whole Foods Market', lat: 40.775, lng: -73.985 }),
      makePlace({ uuid: 'wf-mid', name: 'Whole Foods Market', lat: 40.885, lng: -73.985 }),
      makePlace({ uuid: 'wf-far', name: 'Whole Foods Market', lat: 41.03, lng: -73.985 }),
    ]);

    let sparseHorizon: SearchStageMeta['horizon'];
    const sparse = await unifiedSearch('whole foods', {
      ...defaultOpts,
      onStage: (_results, meta) => {
        if (meta.final) sparseHorizon = meta.horizon;
      },
    });

    expect(sparse).toHaveLength(3);
    expect(sparseHorizon?.radiusKm).toBe(40);

    // "coffee": thirty cafés within a few km. A dense answer stays local even
    // though the fetch box is far wider.
    clearSearchCache();
    (poiService.searchPlacesFts as jest.Mock).mockResolvedValue([]);
    (categorySearchService.searchByCategory as jest.Mock).mockResolvedValue({
      pois: Array.from({ length: 30 }, (_, i) =>
        // 120 m apart so the deduper does not treat them as the same venue.
        makeOsmPoi(`Cafe ${i}`, 40.748 + (0.2 + i * 0.12) / 111.32, -73.985),
      ),
      localPrimary: true,
    });

    let denseHorizon: SearchStageMeta['horizon'];
    const dense = await unifiedSearch('coffee', {
      ...defaultOpts,
      onStage: (_results, meta) => {
        if (meta.final) denseHorizon = meta.horizon;
      },
    });

    expect(denseHorizon?.radiusKm).toBe(4);
    expect(dense.length).toBeGreaterThan(20);
  });

  it('handles failures in individual sources gracefully', async () => {
    // Local FTS throws, but Photon succeeds
    (poiService.searchPlacesFts as jest.Mock).mockRejectedValue(new Error('DB error'));
    (photonGeocoder.searchPhoton as jest.Mock).mockResolvedValue([
      makePhotonResult('Good Coffee', true),
    ]);

    const results = await unifiedSearch('Good Coffee', defaultOpts);

    expect(results.length).toBeGreaterThanOrEqual(1);
    expect(results.some((r) => r.name === 'Good Coffee')).toBe(true);
  });

  it('respects the limit option', async () => {
    const pois = Array.from({ length: 50 }, (_, i) =>
      makePhotonResult(`Place ${i}`, true, 40.748 + i * 0.001, -73.985),
    );
    (photonGeocoder.searchPhoton as jest.Mock).mockResolvedValue(pois);

    const results = await unifiedSearch('Place', { ...defaultOpts, limit: 5 });

    expect(results.length).toBeLessThanOrEqual(5);
  });

  it('includes score and distanceKm on POI results', async () => {
    (poiService.searchPlacesFts as jest.Mock).mockResolvedValue([makePlace({ name: 'Test Café' })]);

    const results = await unifiedSearch('Test Cafe', defaultOpts);

    const poiResult = results.find((r) => r.type === 'poi');
    if (poiResult) {
      expect(typeof poiResult.score).toBe('number');
      expect(typeof poiResult.distanceKm).toBe('number');
    }
  });

  it('finds "deli" via Overture online fetch when local DB is empty', async () => {
    // Simulates the scenario: user searches "deli" in an area not yet browsed.
    // FTS and category search return nothing, but Overture online fetch has data.
    const deliPlace = makePlace({
      name: 'Turnpike Bagels Deli & Bakery',
      uuid: 'overture-deli-123',
      category: 'deli',
      lat: 40.725,
      lng: -73.534,
    });

    (overtureFetcher.fetchOverturePlaces as jest.Mock).mockResolvedValue([deliPlace]);

    const results = await unifiedSearch('deli', {
      lat: 40.725,
      lng: -73.534,
      zoom: 15,
    });

    expect(results.some((r) => r.name === 'Turnpike Bagels Deli & Bakery')).toBe(true);
  });

  it('includes Overture online results in scored output', async () => {
    const overturePlace = makePlace({
      name: 'Island Black Friday',
      uuid: 'overture-ibf',
      category: 'convenience',
      lat: 40.749,
      lng: -73.984,
    });

    (overtureFetcher.fetchOverturePlaces as jest.Mock).mockResolvedValue([overturePlace]);

    const results = await unifiedSearch('Island Black Friday', defaultOpts);

    expect(results.some((r) => r.name === 'Island Black Friday')).toBe(true);
    expect(results.find((r) => r.name === 'Island Black Friday')!.score).toBeGreaterThan(0);
  });

  it('finds POIs via the Overpass name-search gap-filler in sparse coverage', async () => {
    // The deli is tagged as a bakery in OSM, so category search won't find it.
    // But name search matches "deli" in "Turnpike Bagels Deli & Bakery".
    // All faster sources answer empty (sparse coverage), so the gap-filler runs.
    (osmFetcher.fetchOsmPoisByName as jest.Mock).mockResolvedValue([
      {
        id: 999001,
        lat: 40.725,
        lng: -73.534,
        name: 'Turnpike Bagels Deli & Bakery',
        type: 'shop',
        subtype: 'bakery',
        tags: { name: 'Turnpike Bagels Deli & Bakery', shop: 'bakery' },
      },
    ]);

    const results = await unifiedSearch('deli', {
      lat: 40.725,
      lng: -73.534,
      zoom: 15,
    });

    expect(results.some((r) => r.name === 'Turnpike Bagels Deli & Bakery')).toBe(true);
  });

  it('skips the Overpass name-search gap-filler when faster sources answer densely', async () => {
    // Ten strong "deli" matches within 5 km of the camera (Photon here, but same
    // for Overture/MapKit) leave nothing to fill: Overpass is not load-bearing
    // for name search, so the query neither waits on nor depends on it.
    (photonGeocoder.searchPhoton as jest.Mock).mockResolvedValue(
      Array.from({ length: 10 }, (_, i) => {
        const lat = 40.748 + i * 0.005;
        const name = `Deli Number ${i}`;
        return {
          // Tagged as delis: a "Deli" tagged as a café is contradicted by its
          // own category and no longer counts as a strong match.
          poi: {
            id: 900000 + i,
            lat,
            lng: -73.985,
            name,
            type: 'shop',
            subtype: 'deli',
            tags: { name, shop: 'deli' },
          },
          isPoi: true,
          address: { city: 'New York' },
          displayText: `${name}, New York`,
        };
      }),
    );

    const results = await unifiedSearch('deli', defaultOpts);

    expect(osmFetcher.fetchOsmPoisByName).not.toHaveBeenCalled();
    expect(results.some((r) => r.name === 'Deli Number 4')).toBe(true);
  });

  it('drops unrelated local businesses from a category query', async () => {
    // The Overture viewport pass contributes every business around the camera.
    // For "airport" they are not answers: distance and the viewport bonus alone
    // were enough to put a law firm and a bowling alley above the airports.
    (poiService.searchPlacesFts as jest.Mock).mockResolvedValue([
      makePlace({
        uuid: 'airport-real',
        name: 'Republic Airport',
        category: 'airport',
        lat: 40.78,
        lng: -73.985,
      }),
      makePlace({
        uuid: 'junk-law',
        name: 'The Latronica Law Firm',
        category: 'other',
        lat: 40.748,
        lng: -73.985,
      }),
      makePlace({
        uuid: 'junk-lanes',
        name: 'North Levittown Lanes',
        category: 'other',
        lat: 40.7485,
        lng: -73.9855,
      }),
    ]);

    const results = await unifiedSearch('airport', defaultOpts);

    expect(results.some((r) => r.name === 'Republic Airport')).toBe(true);
    expect(results.some((r) => r.name === 'The Latronica Law Firm')).toBe(false);
    expect(results.some((r) => r.name === 'North Levittown Lanes')).toBe(false);
  });

  it('keeps a business named for a category query, ranked below the members', async () => {
    (poiService.searchPlacesFts as jest.Mock).mockResolvedValue([
      makePlace({
        uuid: 'airport-real',
        name: 'Republic Airport',
        category: 'airport',
        lat: 40.79,
        lng: -73.985,
      }),
      makePlace({
        uuid: 'airport-taxi',
        name: 'Levittown Airport Taxi',
        category: 'other',
        lat: 40.7485,
        lng: -73.9855,
      }),
    ]);

    const results = await unifiedSearch('airport', defaultOpts);
    const names = results.map((r) => r.name);

    expect(names[0]).toBe('Republic Airport');
    expect(names).toContain('Levittown Airport Taxi');
  });

  it('filters out street results from Photon for category searches', async () => {
    // "deli" maps to a known category. Photon returns a street "Delisle Avenue"
    // and a POI "Joe's Deli". Only the POI should survive.
    (photonGeocoder.searchPhoton as jest.Mock).mockResolvedValue([
      {
        poi: {
          id: 800001,
          lat: 40.73,
          lng: -73.52,
          name: 'Delisle Avenue',
          type: 'highway',
          subtype: 'residential',
          tags: { name: 'Delisle Avenue', highway: 'residential' },
        },
        isPoi: false,
        address: { city: 'Roosevelt', state: 'New York' },
        displayText: 'Delisle Avenue, Roosevelt',
      },
      {
        poi: {
          id: 800002,
          lat: 40.726,
          lng: -73.535,
          name: "Joe's Deli",
          type: 'shop',
          subtype: 'deli',
          tags: { name: "Joe's Deli", shop: 'deli' },
        },
        isPoi: true,
        address: { city: 'Levittown', state: 'New York' },
        displayText: "Joe's Deli, Levittown",
      },
    ]);

    const results = await unifiedSearch('deli', {
      lat: 40.725,
      lng: -73.534,
      zoom: 15,
    });

    expect(results.some((r) => r.name === "Joe's Deli")).toBe(true);
    expect(results.some((r) => r.name === 'Delisle Avenue')).toBe(false);
  });

  /**
   * The `cities` stage has two providers: the optional GeoNames download and the
   * bundled coarse asset. Only one of them exists on a cold install, and "search
   * for Tokyo" has to work in both states without a network geocoder.
   */
  describe('unifiedSearch cities stage', () => {
    afterEach(() => {
      (globalGeocoder.isGeonamesReady as jest.Mock).mockReturnValue(false);
      (globalGeocoder.searchGlobalPlaces as jest.Mock).mockReset();
    });

    it('answers a city query from the bundled asset when GeoNames is not downloaded', async () => {
      (globalGeocoder.isGeonamesReady as jest.Mock).mockReturnValue(false);

      const results = await unifiedSearch('Paris', defaultOpts);

      expect(globalGeocoder.searchGlobalPlaces).not.toHaveBeenCalled();
      const paris = results.find((r) => r.name === 'Paris');
      expect(paris).toBeDefined();
      expect(paris!.osmSubtype).toBe('city');
    });

    it('survives the area gate even when the city is on another continent', async () => {
      (globalGeocoder.isGeonamesReady as jest.Mock).mockReturnValue(false);

      // defaultOpts centres on New York; Tokyo is ~10,000 km away.
      const results = await unifiedSearch('Tokyo', defaultOpts);

      expect(results.some((r) => r.name === 'Tokyo')).toBe(true);
    });

    it('prefers the downloaded GeoNames tier when it is available', async () => {
      (globalGeocoder.isGeonamesReady as jest.Mock).mockReturnValue(true);
      (globalGeocoder.searchGlobalPlaces as jest.Mock).mockResolvedValue([
        {
          geonameId: 2988507,
          name: 'Paris',
          displayName: 'Paris, Île-de-France, France',
          lat: 48.85341,
          lng: 2.3488,
          population: 2138551,
          countryCode: 'FR',
        },
      ]);

      const results = await unifiedSearch('Paris', defaultOpts);

      expect(globalGeocoder.searchGlobalPlaces).toHaveBeenCalled();
      expect(results.some((r) => r.name === 'Paris')).toBe(true);
    });

    it('falls back to the bundled tier when the downloaded database fails', async () => {
      (globalGeocoder.isGeonamesReady as jest.Mock).mockReturnValue(true);
      (globalGeocoder.searchGlobalPlaces as jest.Mock).mockRejectedValue(new Error('corrupt'));

      const results = await unifiedSearch('Paris', defaultOpts);

      expect(results.some((r) => r.name === 'Paris')).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Progressive (local-first) + cancellation contract
// ---------------------------------------------------------------------------

describe('unifiedSearch progressive + cancellation', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    clearSearchCache();
    // Default: all sources return empty
    (poiService.searchPlacesFts as jest.Mock).mockResolvedValue([]);
    (categorySearchService.searchByCategory as jest.Mock).mockResolvedValue(null);
    (photonGeocoder.searchPhoton as jest.Mock).mockResolvedValue([]);
    (geocodingService.searchAddress as jest.Mock).mockResolvedValue([]);
    (overtureFetcher.fetchOverturePlaces as jest.Mock).mockResolvedValue([]);
    (osmFetcher.fetchOsmPoisByName as jest.Mock).mockResolvedValue([]);
    (mapKitPlaceSource.searchMapKitPlaces as jest.Mock).mockResolvedValue([]);
    (globalGeocoder.isKnownCityName as jest.Mock).mockResolvedValue(false);
  });

  it('localOnly resolves local results without touching network sources', async () => {
    (poiService.searchPlacesFts as jest.Mock).mockResolvedValue([
      makePlace({ name: 'Starbucks', uuid: 'p-starbucks' }),
    ]);
    const onPartial = jest.fn();

    const results = await unifiedSearch('Starbucks', {
      ...defaultOpts,
      localOnly: true,
      onPartial,
    });

    expect(results).toHaveLength(1);
    expect(results[0].name).toBe('Starbucks');
    expect(results[0].type).toBe('poi');
    // Network sources are never consulted…
    expect(photonGeocoder.searchPhoton).not.toHaveBeenCalled();
    expect(overtureFetcher.fetchOverturePlaces).not.toHaveBeenCalled();
    expect(osmFetcher.fetchOsmPoisByName).not.toHaveBeenCalled();
    // …and the partial callback is redundant with the return value.
    expect(onPartial).not.toHaveBeenCalled();
    // Address ran in local-only mode for this name search.
    expect(geocodingService.searchAddress).toHaveBeenCalledWith(
      expect.anything(),
      10,
      defaultOpts.lat,
      defaultOpts.lng,
      expect.objectContaining({ localOnly: true }),
    );
  });

  it('localOnly requests localOnly from the category source for category queries', async () => {
    (categorySearchService.searchByCategory as jest.Mock).mockResolvedValue({
      categories: ['cafe'],
      pois: [],
      localPrimary: true,
    });

    await unifiedSearch('coffee', { ...defaultOpts, localOnly: true });

    expect(categorySearchService.searchByCategory).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Number),
      expect.any(Number),
      expect.any(Number),
      expect.any(Number),
      expect.any(Number),
      expect.objectContaining({ localOnly: true }),
    );
    expect(photonGeocoder.searchPhoton).not.toHaveBeenCalled();
  });

  it('keeps a category search box local and anchored to the user', async () => {
    (categorySearchService.searchByCategory as jest.Mock).mockResolvedValue({
      categories: ['deli', 'bakery'],
      pois: [],
      localPrimary: false,
    });
    const userLocation = { lat: 40.75, lng: -73.6 };

    await unifiedSearch('bagels', { lat: 40.75, lng: -73.6, zoom: 8, limit: 20, userLocation });

    const networkCall = (categorySearchService.searchByCategory as jest.Mock).mock.calls.find(
      (call) => !call[6]?.localOnly,
    );
    expect(networkCall).toBeDefined();
    const [, south, , north, , limit, opts] = networkCall!;

    // The box is the widest ring of the `nearby` ladder (30 km → ~0.54°), not
    // a function of the map zoom: uncapped, zoom 8 asks for a ~2° box that
    // includes the next city.
    expect(north - south).toBeLessThanOrEqual(0.54);
    // Deeper candidate pool than the display limit, anchored at the user.
    expect(limit).toBeGreaterThan(20);
    expect(opts.anchor).toEqual(userLocation);
  });

  it('onPartial emits local results before the network phase completes', async () => {
    // ~30 km out: inside the 75 km search area so it is returned locally, but
    // outside the 15 km strong-match radius — so the Photon fallback still runs
    // and the test can hold the network phase open.
    (poiService.searchPlacesFts as jest.Mock).mockResolvedValue([
      makePlace({ name: 'Starbucks', uuid: 'p-starbucks', lat: 40.98, lng: -73.985 }),
    ]);
    let resolvePhoton!: (value: ReturnType<typeof makePhotonResult>[]) => void;
    (photonGeocoder.searchPhoton as jest.Mock).mockImplementation(
      () =>
        new Promise<ReturnType<typeof makePhotonResult>[]>((resolve) => {
          resolvePhoton = resolve;
        }),
    );
    const onPartial = jest.fn();

    const fullPromise = unifiedSearch('Starbucks', { ...defaultOpts, onPartial });
    // Let phase 1 (local) settle while Photon is still pending.
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));

    expect(onPartial).toHaveBeenCalledTimes(1);
    expect(onPartial.mock.calls[0][0]).toHaveLength(1);
    expect(onPartial.mock.calls[0][0][0].name).toBe('Starbucks');

    resolvePhoton([makePhotonResult('Starbucks Reserve', true)]);
    const full = await fullPromise;
    expect(full).toHaveLength(2);
    expect(onPartial).toHaveBeenCalledTimes(1);
  });

  it('rejects with AbortError when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      unifiedSearch('Starbucks', { ...defaultOpts, signal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rejects with AbortError when aborted mid-network-phase', async () => {
    const controller = new AbortController();
    let resolvePhoton!: (value: ReturnType<typeof makePhotonResult>[]) => void;
    (photonGeocoder.searchPhoton as jest.Mock).mockImplementation(
      () =>
        new Promise<ReturnType<typeof makePhotonResult>[]>((resolve) => {
          resolvePhoton = resolve;
        }),
    );
    const onPartial = jest.fn();

    const pending = unifiedSearch('Starbucks', {
      ...defaultOpts,
      signal: controller.signal,
      onPartial,
    });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    // Local phase completed and emitted a partial…
    expect(onPartial).toHaveBeenCalledTimes(1);
    controller.abort();
    // …then the abort supersedes the pending network phase.
    resolvePhoton([]);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});
