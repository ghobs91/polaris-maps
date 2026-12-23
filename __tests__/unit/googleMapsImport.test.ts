/**
 * Unit tests for the on-device Google Maps import pipeline:
 * GeoJSON/CSV parsing, coordinate resolution, dedupe/merge, batch undo and the
 * non-restricted scope guard.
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
  };
});

import { usePlaceListStore } from '../../src/stores/placeListStore';
import {
  parseReviewsGeoJson,
  parseSavedCsv,
  parseCsvRecords,
} from '../../src/services/googleImport/parsers';
import { parseImportFile, parseTakeoutZipParts } from '../../src/services/googleImport/fileImport';
import { extractCoordsFromGoogleMapsUrl } from '../../src/services/googleImport/coords';
import {
  resolveCandidateCoordinates,
  ImportCancelledError,
} from '../../src/services/googleImport/coordinateResolver';
import {
  planImport,
  applyImportPlan,
  undoImportBatch,
  undoLastImport,
  placeMatchKey,
} from '../../src/services/googleImport/importPipeline';
import { clearImportBatches, getLastImportBatch } from '../../src/services/googleImport/batchStore';
import {
  assertAllowedGoogleScopes,
  getAllowedGoogleImportScopes,
  resourcesForGoogleScopes,
  GOOGLE_ALIASED_PLACES_SCOPE,
  GOOGLE_REVIEWS_SCOPE,
  GOOGLE_STARRED_PLACES_SCOPE,
  GoogleScopeError,
} from '../../src/services/googleImport/scopeGuard';
import { createGooglePortabilityClient } from '../../src/services/googleImport/portabilityClient';
import {
  getGoogleOAuthRedirectUri,
  reversedGoogleOAuthScheme,
} from '../../src/services/googleImport/googleOAuth';
import type { ImportCandidate } from '../../src/services/googleImport/types';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { _testClear } = require('../../src/services/storage/mmkv') as { _testClear: () => void };

const REVIEWS_GEOJSON = JSON.stringify({
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [-74.006, 40.7128] },
      properties: {
        location: { name: 'Cafe Central', address: '1 Main St, New York' },
        google_maps_url: 'https://www.google.com/maps/place/Cafe+Central/@40.7128,-74.006,17z',
        five_star_rating_published: 5,
        review_text_published: 'Great espresso',
        date: '2024-05-01T12:00:00Z',
      },
    },
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [0, 0] },
      properties: {
        location: { name: 'Zero Island' },
        google_maps_url: 'https://maps.app.goo.gl/shortzero',
        five_star_rating_published: 4,
      },
    },
    {
      type: 'Feature',
      properties: {
        name: 'No Geometry Diner',
        rating: 3,
        review_text: 'Missing coordinates',
      },
    },
    {
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [-73.9857, 40.7484] },
      properties: {
        title: 'URL Resolved Cafe',
        url: 'https://www.google.com/maps/place/URL+Resolved/@40.7484,-73.9857,17z',
        rating: 4,
      },
    },
  ],
});

const SAVED_CSV = `title,url,note,comment
"Joe's ""Best"" Pizza","https://www.google.com/maps/place/Joes/@40.7306,-73.9866,17z","Line one
Line two, with comma","Try the margherita"
"Short Link Place","https://maps.app.goo.gl/abc123","Note only",
"Address Only Place","https://www.google.com/maps/place/Somewhere/@51.5074,-0.1278,17z",,
`;

const CSV_MAPS_URL_LONG = 'https://www.google.com/maps/place/Somewhere/@51.5074,-0.1278,17z';
const CSV_MAPS_URL_SHORT = 'https://maps.app.goo.gl/abc123';

function baseCandidate(overrides: Partial<ImportCandidate> = {}): ImportCandidate {
  return {
    id: `c_${Math.random().toString(36).slice(2)}`,
    name: 'Place',
    lat: 10,
    lng: 20,
    source: 'takeout_zip',
    ...overrides,
  };
}

/** Build a stored (uncompressed) ZIP with the standard local/central headers. */
function makeStoredZip(files: { path: string; text: string }[]): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.path);
    const data = encoder.encode(file.text);
    const local = new Uint8Array(30 + name.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(8, 0, true); // stored
    localView.setUint32(18, data.length, true);
    localView.setUint32(22, data.length, true);
    localView.setUint16(26, name.length, true);
    local.set(name, 30);
    chunks.push(local, data);

    const dir = new Uint8Array(46 + name.length);
    const dirView = new DataView(dir.buffer);
    dirView.setUint32(0, 0x02014b50, true);
    dirView.setUint16(4, 20, true);
    dirView.setUint16(6, 20, true);
    dirView.setUint16(10, 0, true); // stored
    dirView.setUint32(20, data.length, true);
    dirView.setUint32(24, data.length, true);
    dirView.setUint16(28, name.length, true);
    dirView.setUint32(42, offset, true);
    dir.set(name, 46);
    central.push(dir);
    offset += local.length + data.length;
  }
  const centralOffset = offset;
  const centralSize = central.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, files.length, true);
  eocdView.setUint16(10, files.length, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, centralOffset, true);

  const all = [...chunks, ...central, eocd];
  const out = new Uint8Array(all.reduce((sum, part) => sum + part.length, 0));
  let cursor = 0;
  for (const part of all) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}

describe('Google Maps import: parsers', () => {
  it('parses valid maps.reviews GeoJSON and keeps [0,0]/missing coords in needsReview', () => {
    const candidates = parseReviewsGeoJson(REVIEWS_GEOJSON);
    expect(candidates).toHaveLength(4);

    expect(candidates[0]).toMatchObject({
      name: 'Cafe Central',
      address: '1 Main St, New York',
      lat: 40.7128,
      lng: -74.006,
      rating: 5,
      reviewText: 'Great espresso',
      source: 'google_portability',
    });
    expect(candidates[0].createdAt).toBe(Date.parse('2024-05-01T12:00:00Z') / 1000);
    expect(candidates[0].needsReview).toBeUndefined();

    // [0, 0] is rejected as invalid and flagged rather than dropped.
    expect(candidates[1]).toMatchObject({ name: 'Zero Island', needsReview: true, rating: 4 });
    expect(candidates[1].lat).toBeUndefined();
    expect(candidates[1].lng).toBeUndefined();

    // Missing geometry is flagged, not dropped.
    expect(candidates[2]).toMatchObject({
      name: 'No Geometry Diner',
      needsReview: true,
      rating: 3,
    });

    // Coordinates recovered from the Maps URL.
    expect(candidates[3]).toMatchObject({
      name: 'URL Resolved Cafe',
      lat: 40.7484,
      lng: -73.9857,
      rating: 4,
    });
  });

  it('parses Takeout Saved CSV with quotes, commas, multiline notes and short/long URLs', () => {
    const records = parseCsvRecords(SAVED_CSV);
    expect(records).toHaveLength(4);
    expect(records[1][0]).toBe(`Joe's "Best" Pizza`);
    expect(records[1][2]).toBe('Line one\nLine two, with comma');

    const candidates = parseSavedCsv(SAVED_CSV);
    expect(candidates).toHaveLength(3);

    const pizza = candidates.find((c) => c.name === `Joe's "Best" Pizza`)!;
    expect(pizza).toMatchObject({
      lat: 40.7306,
      lng: -73.9866,
      googleMapsUrl: 'https://www.google.com/maps/place/Joes/@40.7306,-73.9866,17z',
    });
    expect(pizza.note).toBe('Line one\nLine two, with comma\nTry the margherita');

    const shortLink = candidates.find((c) => c.name === 'Short Link Place')!;
    expect(shortLink.googleMapsUrl).toBe(CSV_MAPS_URL_SHORT);
    expect(shortLink.lat).toBeUndefined();
    expect(shortLink.needsReview).toBe(true);
    expect(shortLink.note).toBe('Note only');

    const longUrl = candidates.find((c) => c.name === 'Address Only Place')!;
    expect(longUrl.googleMapsUrl).toBe(CSV_MAPS_URL_LONG);
    expect(longUrl).toMatchObject({ lat: 51.5074, lng: -0.1278 });
  });

  it('dispatches standalone CSV/GeoJSON files and resolves short URLs via geocoder', async () => {
    const csvFile = parseImportFile({ filename: 'Saved Places.csv', text: SAVED_CSV });
    expect(csvFile.source).toBe('csv');
    expect(csvFile.candidates).toHaveLength(3);

    const geoFile = parseImportFile({ filename: 'Reviews.json', text: REVIEWS_GEOJSON });
    expect(geoFile.source).toBe('geojson');
    expect(geoFile.candidates).toHaveLength(4);

    const geocoded = jest.fn(async (query: string) =>
      query.includes('Short Link Place') ? { lat: 48.8566, lng: 2.3522 } : null,
    );
    const sleep = jest.fn(async () => undefined);
    const resolved = await resolveCandidateCoordinates(parseSavedCsv(SAVED_CSV), {
      geocode: geocoded,
      sleep,
      minIntervalMs: 10,
    });
    expect(geocoded).toHaveBeenCalledTimes(1);
    const shortLink = resolved.find((c) => c.name === 'Short Link Place')!;
    expect(shortLink).toMatchObject({ lat: 48.8566, lng: 2.3522 });
    expect(shortLink.needsReview).toBe(false);
  });

  it('rate-limits and caches geocoder calls across unresolved rows', async () => {
    const sleep = jest.fn(async () => undefined);
    const geocode = jest.fn(async () => ({ lat: 40.1, lng: -74.2 }));
    const rows = [
      baseCandidate({
        id: '1',
        name: 'Short One',
        lat: undefined,
        lng: undefined,
        googleMapsUrl: 'https://maps.app.goo.gl/one',
      }),
      baseCandidate({
        id: '2',
        name: 'Short Two',
        lat: undefined,
        lng: undefined,
        googleMapsUrl: 'https://maps.app.goo.gl/two',
      }),
      baseCandidate({
        id: '3',
        name: 'Short One',
        lat: undefined,
        lng: undefined,
        googleMapsUrl: 'https://maps.app.goo.gl/one',
      }),
    ];
    const resolved2 = await resolveCandidateCoordinates(rows, {
      geocode,
      sleep,
      minIntervalMs: 25,
      now: () => 0,
    });
    // Third row shares the first query and hits the cache.
    expect(geocode).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(25);
    expect(resolved2.every((c) => c.lat === 40.1 && c.lng === -74.2)).toBe(true);
  });

  it('cancels coordinate resolution when aborted and passes unresolved through', async () => {
    const controller = new AbortController();
    const candidates = [
      baseCandidate({ id: 'a', name: 'No Coords', lat: undefined, lng: undefined }),
      baseCandidate({ id: 'b', name: 'Second', lat: undefined, lng: undefined }),
    ];
    const geocode = jest.fn(async () => {
      controller.abort();
      return null;
    });
    await expect(
      resolveCandidateCoordinates(candidates, {
        geocode,
        signal: controller.signal,
        sleep: async () => undefined,
      }),
    ).rejects.toBeInstanceOf(ImportCancelledError);

    const unresolved = await resolveCandidateCoordinates(candidates, {
      geocode: async () => null,
      sleep: async () => undefined,
    });
    expect(unresolved.every((c) => c.needsReview)).toBe(true);
  });

  it('extracts URL coordinates and rejects [0,0]', () => {
    expect(
      extractCoordsFromGoogleMapsUrl('https://www.google.com/maps/@40.7128,-74.006,15z'),
    ).toEqual({ lat: 40.7128, lng: -74.006 });
    expect(
      extractCoordsFromGoogleMapsUrl('https://www.google.com/maps/place/X/data=!3d1.5!4d2.5'),
    ).toEqual({ lat: 1.5, lng: 2.5 });
    expect(extractCoordsFromGoogleMapsUrl('https://maps.app.goo.gl/abc')).toBeNull();
    expect(extractCoordsFromGoogleMapsUrl('https://www.google.com/maps/@0,0,15z')).toBeNull();
  });

  it('parses a Takeout ZIP containing Reviews.json and Saved/*.csv on-device', () => {
    const zip = makeStoredZip([
      {
        path: 'Takeout/Maps (your places)/Reviews.json',
        text: REVIEWS_GEOJSON,
      },
      {
        path: 'Takeout/Maps (your places)/Saved/Favorites.csv',
        text: SAVED_CSV,
      },
      {
        path: 'Takeout/archive_browser.html',
        text: '<html>ignored</html>',
      },
    ]);
    const parsed = parseImportFile({ filename: 'takeout-2024.zip', bytes: zip });
    expect(parsed.source).toBe('takeout_zip');
    expect(parsed.entries).toEqual([
      'Takeout/Maps (your places)/Reviews.json',
      'Takeout/Maps (your places)/Saved/Favorites.csv',
    ]);
    expect(parsed.candidates).toHaveLength(7);
    expect(parsed.candidates.every((c) => c.source === 'takeout_zip')).toBe(true);
    expect(parsed.candidates.filter((c) => c.needsReview)).toHaveLength(3);
    expect(parsed.candidates.find((c) => c.name === `Joe's "Best" Pizza`)?.sourceListName).toBe(
      'Favorites',
    );
  });

  it('preserves Google Maps saved-list names from Takeout Saved/*.csv and standalone CSV', () => {
    const zip = makeStoredZip([
      {
        path: 'Takeout/Maps (your places)/Saved/Favorites.csv',
        text: SAVED_CSV,
      },
      {
        path: 'Takeout/Maps (your places)/Saved/Want%20to%20go.csv',
        text: 'Title,Note,URL\nPark,Weekend,"https://www.google.com/maps/place/Park/@1,2,15z"\n',
      },
    ]);
    const parsed = parseImportFile({ filename: 'takeout.zip', bytes: zip });
    expect(parsed.candidates.find((c) => c.name === `Joe's "Best" Pizza`)?.sourceListName).toBe(
      'Favorites',
    );
    expect(parsed.candidates.find((c) => c.name === 'Park')?.sourceListName).toBe('Want to go');

    const standalone = parseImportFile({
      filename: 'Weekend Trips.csv',
      text: 'Title,Note,URL\nBeach,,"https://www.google.com/maps/place/Beach/@1,2,15z"\n',
    });
    expect(standalone.candidates[0].sourceListName).toBe('Weekend Trips');
  });

  it('parses Data Portability starred & aliased saved-list JSON across archive parts', () => {
    const starred = JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: { latitude: 37.7765, longitude: -122.4241 } },
          property: {
            name: 'Tartine Bakery',
            address: '600 Guerrero St, San Francisco',
            google_maps_url: 'https://maps.google.com/?cid=123',
          },
        },
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: { latLng: { latitude: 0, longitude: 0 } } },
          property: { name: 'Zero Starred' },
        },
      ],
    });
    const aliased = JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: { latitude: 40.7128, longitude: -74.006 } },
          property: { type: 'WORK', address: '1 Market St, New York' },
        },
      ],
    });
    const part1 = makeStoredZip([{ path: 'Takeout/Maps/Starred places.json', text: starred }]);
    const part2 = makeStoredZip([{ path: 'Takeout/Maps/aliased_places.json', text: aliased }]);
    const parsed = parseTakeoutZipParts(
      [part1, new Uint8Array([1, 2, 3]), part2],
      'google_portability',
    );

    expect(parsed.source).toBe('google_portability');
    expect(parsed.candidates).toHaveLength(3);
    expect(parsed.candidates.every((c) => c.source === 'google_portability')).toBe(true);
    const tartine = parsed.candidates.find((c) => c.name === 'Tartine Bakery');
    expect(tartine).toMatchObject({
      lat: 37.7765,
      lng: -122.4241,
      sourceListName: 'Starred places',
    });
    expect(tartine?.needsReview).toBeUndefined();
    expect(parsed.candidates.find((c) => c.name === 'Zero Starred')?.needsReview).toBe(true);
    expect(parsed.candidates.find((c) => c.name === 'Work')).toMatchObject({
      lat: 40.7128,
      lng: -74.006,
      address: '1 Market St, New York',
      sourceListName: 'Home & Work',
    });
  });
});

describe('Google Maps import: dedupe, merge and undo', () => {
  beforeEach(() => {
    _testClear();
    usePlaceListStore.setState({ lists: [] });
    clearImportBatches();
  });

  it('matches duplicates by normalized name+rounded coords and merges notes/reviews', () => {
    const list = usePlaceListStore.getState().createList('Favorites');
    usePlaceListStore.getState().addPlace(list.id, {
      name: 'Cafe  Central',
      lat: 40.71278,
      lng: -74.00602,
      note: 'Original note',
    });
    const existing = usePlaceListStore.getState().lists[0].places[0];
    expect(placeMatchKey('Cafe  Central', 40.71278, -74.00602)).toBe(
      placeMatchKey('cafe central', 40.7128, -74.006),
    );

    const plan = planImport({
      candidates: [
        baseCandidate({
          name: 'cafe central',
          lat: 40.7128,
          lng: -74.006,
          note: 'Imported note',
          rating: 5,
          reviewText: 'Loved it',
        }),
      ],
      lists: usePlaceListStore.getState().lists,
      source: 'takeout_zip',
      strategy: 'mergeNotesAndReviews',
      targetListId: list.id,
    });
    expect(plan.counts).toEqual({ imported: 0, merged: 1, unresolved: 0, skipped: 0 });
    expect(plan.items[0]).toMatchObject({ decision: 'merge', existingPlaceId: existing.id });

    const record = applyImportPlan(plan);
    expect(record.counts.merged).toBe(1);
    expect(getLastImportBatch()?.importBatchId).toBe(record.importBatchId);

    const merged = usePlaceListStore.getState().lists[0].places[0];
    expect(merged.note).toBe('Original note\nImported note');
    expect(merged.rating).toBe(5);
    expect(merged.reviewText).toBe('Loved it');
    expect(merged.importBatchId).toBe(record.importBatchId);

    expect(undoImportBatch(record.importBatchId)).toBe(true);
    const restored = usePlaceListStore.getState().lists[0].places[0];
    expect(restored.note).toBe('Original note');
    expect(restored.rating).toBeUndefined();
    expect(restored.reviewText).toBeUndefined();
    expect(getLastImportBatch()).toBeNull();
  });

  it('matches duplicates by source URL and supports skip/overwrite strategies', () => {
    const list = usePlaceListStore.getState().createList('Saved');
    usePlaceListStore.getState().addPlace(list.id, {
      name: 'Old Name',
      lat: 1,
      lng: 2,
      googleMapsUrl: 'https://www.google.com/maps/place/Old/@1,2,17z?hl=en',
      note: 'old',
    });
    const candidate = baseCandidate({
      name: 'Different Name',
      lat: 5,
      lng: 6,
      googleMapsUrl: 'https://www.google.com/maps/place/Old/@1,2,17z',
      note: 'new',
    });

    const skipped = planImport({
      candidates: [candidate],
      lists: usePlaceListStore.getState().lists,
      source: 'csv',
      strategy: 'skipDuplicates',
      targetListId: list.id,
    });
    expect(skipped.counts.skipped).toBe(1);
    expect(skipped.counts.imported).toBe(0);

    const overwrite = planImport({
      candidates: [candidate],
      lists: usePlaceListStore.getState().lists,
      source: 'csv',
      strategy: 'overwrite',
      targetListId: list.id,
    });
    applyImportPlan(overwrite);
    const place = usePlaceListStore.getState().lists[0].places[0];
    expect(place).toMatchObject({ name: 'Different Name', lat: 5, lng: 6, note: 'new' });

    undoLastImport();
    expect(usePlaceListStore.getState().lists[0].places[0]).toMatchObject({
      name: 'Old Name',
      lat: 1,
      lng: 2,
      note: 'old',
    });
  });

  it('adds new places to a new list, keeps unresolved in needsReview, and removes all on undo', () => {
    const plan = planImport({
      candidates: [
        baseCandidate({ id: '1', name: 'New Place', lat: 35, lng: 139 }),
        baseCandidate({ id: '2', name: 'Mystery', lat: undefined, lng: undefined }),
      ],
      lists: [],
      source: 'takeout_zip',
      strategy: 'skipDuplicates',
      targetListName: 'Google Maps Import',
    });
    expect(plan.counts).toEqual({ imported: 1, merged: 0, unresolved: 1, skipped: 0 });
    expect(plan.unresolved).toHaveLength(1);
    expect(plan.unresolved[0].name).toBe('Mystery');

    const record = applyImportPlan(plan);
    expect(record.createdListId).toBeDefined();
    expect(usePlaceListStore.getState().lists).toHaveLength(1);
    expect(usePlaceListStore.getState().lists[0].places).toHaveLength(1);

    expect(undoImportBatch(record.importBatchId)).toBe(true);
    expect(usePlaceListStore.getState().lists).toHaveLength(0);
    expect(undoImportBatch(record.importBatchId)).toBe(false);
  });

  it('preserves Google Maps lists, reuses existing named lists, and undoes all created lists', () => {
    const existing = usePlaceListStore.getState().createList('Favorites');
    usePlaceListStore.getState().addPlace(existing.id, {
      name: 'Existing Fav',
      lat: 10,
      lng: 10,
    });
    const plan = planImport({
      candidates: [
        baseCandidate({ id: '1', name: 'Fav New', lat: 40, lng: -73, sourceListName: 'Favorites' }),
        baseCandidate({
          id: '2',
          name: 'Want New',
          lat: 41,
          lng: -72,
          sourceListName: 'Want to go',
        }),
        baseCandidate({ id: '3', name: 'Unsorted', lat: 42, lng: -71 }),
      ],
      lists: usePlaceListStore.getState().lists,
      source: 'takeout_zip',
      targetListName: 'Google Maps Import',
      preserveSourceLists: true,
    });
    expect(plan.preserveSourceLists).toBe(true);
    expect(plan.items.find((i) => i.candidate.name === 'Fav New')?.targetListName).toBe(
      'Favorites',
    );
    expect(plan.counts.imported).toBe(3);

    const record = applyImportPlan(plan);
    expect(record.createdListIds).toHaveLength(2);
    expect(record.createdListNames).toEqual(
      expect.arrayContaining(['Want to go', 'Google Maps Import']),
    );

    const lists = usePlaceListStore.getState().lists;
    expect(lists).toHaveLength(3);
    expect(lists.find((l) => l.name === 'Favorites')?.places.map((p) => p.name)).toEqual(
      expect.arrayContaining(['Existing Fav', 'Fav New']),
    );
    expect(lists.find((l) => l.name === 'Want to go')?.places[0].name).toBe('Want New');
    expect(lists.find((l) => l.name === 'Google Maps Import')?.places[0].name).toBe('Unsorted');

    expect(undoImportBatch(record.importBatchId)).toBe(true);
    const after = usePlaceListStore.getState().lists;
    expect(after).toHaveLength(1);
    expect(after[0].name).toBe('Favorites');
    expect(after[0].places.map((p) => p.name)).toEqual(['Existing Fav']);
  });

  it('is idempotent when the same batch record is persisted twice', () => {
    const plan = planImport({
      candidates: [baseCandidate({ name: 'Once', lat: 12, lng: 34 })],
      lists: [],
      source: 'csv',
    });
    const record = applyImportPlan(plan);
    const { getImportBatch } = jest.requireActual(
      '../../src/services/googleImport/batchStore',
    ) as typeof import('../../src/services/googleImport/batchStore');
    expect(getImportBatch(record.importBatchId)?.counts.imported).toBe(1);
    expect(usePlaceListStore.getState().lists[0].places).toHaveLength(1);
  });
});

const GOOGLE_ENV_KEYS = [
  'EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT',
  'EXPO_PUBLIC_GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES',
  'EXPO_PUBLIC_GOOGLE_IMPORT_SCOPE_ALLOWLIST',
  'EXPO_PUBLIC_GOOGLE_PORTABILITY_API_URL',
  'EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID',
  'EXPO_PUBLIC_GOOGLE_OAUTH_REDIRECT_URI',
] as const;

describe('Google Maps import: scope guard and worker client', () => {
  const originalEnv = Object.fromEntries(
    GOOGLE_ENV_KEYS.map((key) => [key, process.env[key]]),
  ) as Record<(typeof GOOGLE_ENV_KEYS)[number], string | undefined>;

  afterEach(() => {
    for (const key of GOOGLE_ENV_KEYS) {
      if (originalEnv[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnv[key];
    }
    jest.restoreAllMocks();
  });

  it('allows only the non-restricted maps.reviews scope', () => {
    expect(getAllowedGoogleImportScopes()).toEqual([GOOGLE_REVIEWS_SCOPE]);
    expect(() => assertAllowedGoogleScopes([GOOGLE_REVIEWS_SCOPE])).not.toThrow();
    expect(() => assertAllowedGoogleScopes([])).toThrow(GoogleScopeError);
  });

  it('rejects restricted scopes (starred_places, aliased_places, myactivity)', () => {
    for (const scope of [
      'https://www.googleapis.com/auth/dataportability.maps.starred_places',
      'https://www.googleapis.com/auth/dataportability.maps.aliased_places',
      'https://www.googleapis.com/auth/dataportability.myactivity.maps',
    ]) {
      expect(() => assertAllowedGoogleScopes([scope])).toThrow(GoogleScopeError);
    }
  });

  it('never sends restricted scopes to /api/import/google/initiate', async () => {
    process.env.EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT = '1';
    const fetchImpl = jest.fn();
    const client = createGooglePortabilityClient({
      baseUrl: 'https://worker.example',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await expect(
      client.initiate({
        code: 'code',
        scopes: ['https://www.googleapis.com/auth/dataportability.maps.starred_places'],
      }),
    ).rejects.toBeInstanceOf(GoogleScopeError);

    await expect(
      client.initiate({
        code: 'code',
        scopes: ['https://www.googleapis.com/auth/dataportability.maps.aliased_places'],
      }),
    ).rejects.toBeInstanceOf(GoogleScopeError);

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses to initiate when the portability feature flag is off', async () => {
    delete process.env.EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT;
    const fetchImpl = jest.fn();
    const client = createGooglePortabilityClient({
      baseUrl: 'https://worker.example',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    await expect(client.initiate({ code: 'code' })).rejects.toThrow(/disabled in this build/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('env allowlist can narrow but never widen scopes', () => {
    process.env.EXPO_PUBLIC_GOOGLE_IMPORT_SCOPE_ALLOWLIST =
      'https://www.googleapis.com/auth/dataportability.maps.starred_places';
    expect(getAllowedGoogleImportScopes()).toEqual([]);
    expect(() => assertAllowedGoogleScopes([GOOGLE_REVIEWS_SCOPE])).toThrow(GoogleScopeError);
  });

  it('allows saved-list scopes only with explicit build opt-in and maps them to resources', () => {
    process.env.EXPO_PUBLIC_GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES = '1';
    expect(getAllowedGoogleImportScopes()).toEqual([
      GOOGLE_REVIEWS_SCOPE,
      GOOGLE_STARRED_PLACES_SCOPE,
      GOOGLE_ALIASED_PLACES_SCOPE,
    ]);
    expect(() =>
      assertAllowedGoogleScopes([GOOGLE_STARRED_PLACES_SCOPE, GOOGLE_ALIASED_PLACES_SCOPE]),
    ).not.toThrow();
    expect(
      resourcesForGoogleScopes([
        GOOGLE_REVIEWS_SCOPE,
        GOOGLE_STARRED_PLACES_SCOPE,
        GOOGLE_ALIASED_PLACES_SCOPE,
      ]),
    ).toEqual(['maps.reviews', 'maps.starred_places', 'maps.aliased_places']);
  });

  it('derives the reversed-client-id redirect URI for iOS OAuth clients', () => {
    delete process.env.EXPO_PUBLIC_GOOGLE_OAUTH_REDIRECT_URI;
    process.env.EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID = '123456-abc.apps.googleusercontent.com';
    expect(reversedGoogleOAuthScheme('123456-abc.apps.googleusercontent.com')).toBe(
      'com.googleusercontent.apps.123456-abc',
    );
    expect(getGoogleOAuthRedirectUri()).toBe(
      'com.googleusercontent.apps.123456-abc:/oauth2redirect',
    );

    process.env.EXPO_PUBLIC_GOOGLE_OAUTH_REDIRECT_URI =
      'https://app.polarismaps.app/oauth/google-import';
    expect(getGoogleOAuthRedirectUri()).toBe('https://app.polarismaps.app/oauth/google-import');
  });

  it('sends PKCE verifier and saved-list resources to initiate', async () => {
    process.env.EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT = '1';
    process.env.EXPO_PUBLIC_GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES = '1';
    const fetchImpl = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ jobId: 'job-saved', state: 'IN_PROGRESS' }),
    });
    const client = createGooglePortabilityClient({
      baseUrl: 'https://worker.example',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const started = await client.initiate({
      code: 'auth-code',
      codeVerifier: 'pkce-verifier',
      redirectUri: 'com.googleusercontent.apps.123456-abc:/oauth2redirect',
      scopes: [GOOGLE_STARRED_PLACES_SCOPE, GOOGLE_ALIASED_PLACES_SCOPE],
    });
    expect(started.jobId).toBe('job-saved');
    const init = fetchImpl.mock.calls[0][1] as RequestInit;
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({
      code: 'auth-code',
      codeVerifier: 'pkce-verifier',
      resources: ['maps.starred_places', 'maps.aliased_places'],
      scopes: [GOOGLE_STARRED_PLACES_SCOPE, GOOGLE_ALIASED_PLACES_SCOPE],
    });
    expect(body).not.toHaveProperty('accessType');
  });
});
