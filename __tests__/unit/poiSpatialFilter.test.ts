import {
  filterPoiLabelsForDisplay,
  filterPoisForDisplay,
  filterPoisInViewport,
  STREET_LEVEL_POI_ZOOM,
  ViewportBounds,
} from '../../src/utils/poiSpatialFilter';
import type { OsmPoi } from '../../src/services/poi/osmFetcher';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const NYC_BOUNDS: ViewportBounds = {
  minLat: 40.74,
  minLng: -73.99,
  maxLat: 40.76,
  maxLng: -73.97,
};

let idCounter = 1;

function makePoi(name: string, lat: number, lng: number, subtype = 'restaurant'): OsmPoi {
  return {
    id: idCounter++,
    lat,
    lng,
    name,
    type: 'amenity',
    subtype,
    tags: { name, amenity: subtype },
  };
}

/** Generate `count` POIs spread evenly across the viewport bounds. */
function generatePois(count: number, bounds = NYC_BOUNDS): OsmPoi[] {
  const pois: OsmPoi[] = [];
  const cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  for (let r = 0; r < rows && pois.length < count; r++) {
    for (let c = 0; c < cols && pois.length < count; c++) {
      const lat = bounds.minLat + ((bounds.maxLat - bounds.minLat) * r) / rows;
      const lng = bounds.minLng + ((bounds.maxLng - bounds.minLng) * c) / cols;
      const subtypes = ['restaurant', 'cafe', 'pharmacy', 'bank', 'supermarket'];
      pois.push(makePoi(`POI ${pois.length}`, lat, lng, subtypes[pois.length % subtypes.length]));
    }
  }
  return pois;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  idCounter = 1;
});

describe('filterPoisForDisplay', () => {
  it('returns empty array for empty input', () => {
    expect(filterPoisForDisplay([], NYC_BOUNDS, 15)).toEqual([]);
  });

  it('permits more POIs at higher zoom levels', () => {
    const pois = generatePois(300);

    const atZoom14 = filterPoisForDisplay(pois, NYC_BOUNDS, 14);
    const atZoom17 = filterPoisForDisplay(pois, NYC_BOUNDS, 17);

    // At zoom 17, the max cap is 300 and exclusion zones are smaller,
    // so significantly more POIs should be visible.
    expect(atZoom17.length).toBeGreaterThan(atZoom14.length);
  });

  it('caps at 180 for zoom 14', () => {
    const pois = generatePois(300);
    const result = filterPoisForDisplay(pois, NYC_BOUNDS, 14);
    expect(result.length).toBeLessThanOrEqual(180);
  });

  it('caps at 100 for low zoom levels (< 14)', () => {
    const pois = generatePois(200);
    const result = filterPoisForDisplay(pois, NYC_BOUNDS, 13);
    expect(result.length).toBeLessThanOrEqual(100);
  });

  it('allows up to 420 POIs at street-level zoom', () => {
    // Generate a large set of well-spaced POIs across a wider area
    const wideBounds: ViewportBounds = {
      minLat: 40.7,
      minLng: -74.02,
      maxLat: 40.8,
      maxLng: -73.92,
    };
    const pois = generatePois(700, wideBounds);
    const result = filterPoisForDisplay(pois, wideBounds, 18);
    // Should be able to display well over 100 at street level
    expect(result.length).toBeGreaterThan(100);
    expect(result.length).toBeLessThanOrEqual(420);
  });

  it('maintains category diversity via round-robin', () => {
    // 5 restaurants and 5 cafes, all at different locations
    const pois: OsmPoi[] = [];
    for (let i = 0; i < 5; i++) {
      pois.push(makePoi(`Rest ${i}`, 40.74 + i * 0.003, -73.99, 'restaurant'));
      pois.push(makePoi(`Cafe ${i}`, 40.74 + i * 0.003, -73.98, 'cafe'));
    }

    const result = filterPoisForDisplay(pois, NYC_BOUNDS, 16);

    const restaurants = result.filter((p) => p.subtype === 'restaurant');
    const cafes = result.filter((p) => p.subtype === 'cafe');

    // Both categories should be represented
    expect(restaurants.length).toBeGreaterThan(0);
    expect(cafes.length).toBeGreaterThan(0);
  });

  it('shows adjacent-building POIs at street level while still collapsing same-building duplicates', () => {
    const lat = 40.7505;
    const lng = -73.985;
    const closeNorth = lat + 0.00001;
    const nextBuildingLng = lng + 0.00018;
    const thirdBuildingLng = lng + 0.00036;

    const pois: OsmPoi[] = [
      makePoi('Ground Floor Cafe', lat, lng, 'cafe'),
      makePoi('Lobby Coffee', closeNorth, lng, 'cafe'),
      makePoi('Bookshop', lat, nextBuildingLng, 'shop'),
      makePoi('Pharmacy', lat, thirdBuildingLng, 'pharmacy'),
    ];

    const result = filterPoisForDisplay(pois, NYC_BOUNDS, STREET_LEVEL_POI_ZOOM);

    expect(result.map((poi) => poi.name)).toEqual(['Ground Floor Cafe', 'Bookshop', 'Pharmacy']);
  });

  it('keeps the broader mid-zoom suppression behaviour before street level', () => {
    const lat = 40.7505;
    const lng = -73.985;
    const pois: OsmPoi[] = [
      makePoi('Ground Floor Cafe', lat, lng, 'cafe'),
      makePoi('Bookshop', lat, lng + 0.00018, 'shop'),
      makePoi('Pharmacy', lat, lng + 0.00036, 'pharmacy'),
    ];

    const result = filterPoisForDisplay(pois, NYC_BOUNDS, 16);

    expect(result.length).toBeLessThan(pois.length);
  });

  it('ignores off-screen POIs when choosing visible street-level candidates', () => {
    const bounds: ViewportBounds = {
      minLat: 40.7244,
      minLng: -73.5278,
      maxLat: 40.7267,
      maxLng: -73.5264,
    };

    const visiblePois: OsmPoi[] = [
      makePoi('IHOP', 40.7249, -73.5276, 'restaurant'),
      makePoi('Sabor A Colombia', 40.7262, -73.5277, 'restaurant'),
    ];
    const offscreenPois: OsmPoi[] = [
      makePoi('Panera Bread', 40.725, -73.5425, 'cafe'),
      makePoi('Dollar Tree', 40.7253, -73.5404, 'shop'),
      makePoi('TD Bank', 40.725, -73.5419, 'bank'),
    ];

    const result = filterPoisForDisplay([...visiblePois, ...offscreenPois], bounds, 17.7);

    expect(result.map((poi) => poi.name)).toEqual(['IHOP', 'Sabor A Colombia']);
  });

  it('shows fewer labels than icons at dense street-level clusters', () => {
    const lat = 40.7505;
    const lng = -73.985;
    const pois: OsmPoi[] = [
      makePoi('Ground Floor Cafe', lat, lng, 'cafe'),
      makePoi('Bookshop', lat + 0.00002, lng + 0.00016, 'shop'),
      makePoi('Pharmacy', lat + 0.00001, lng + 0.00032, 'pharmacy'),
      makePoi('Gym', lat + 0.00002, lng + 0.00048, 'gym'),
    ];

    const visible = filterPoisForDisplay(pois, NYC_BOUNDS, STREET_LEVEL_POI_ZOOM);
    const labeled = filterPoiLabelsForDisplay(visible, NYC_BOUNDS, STREET_LEVEL_POI_ZOOM);

    expect(visible.length).toBeGreaterThan(labeled.length);
    expect(labeled.length).toBeGreaterThan(0);
  });
});

describe('filterPoisInViewport', () => {
  // A metro camera (~90 km tall) over Long Island, the case where the charging
  // layer used to collapse to a couple of pins.
  const METRO_BOUNDS: ViewportBounds = {
    minLat: 40.31,
    minLng: -73.69,
    maxLat: 40.93,
    maxLng: -73.31,
  };

  it('keeps every POI inside the viewport without pixel thinning', () => {
    const pois = generatePois(463, METRO_BOUNDS);

    expect(filterPoisInViewport(pois, METRO_BOUNDS)).toHaveLength(463);
  });

  it('keeps far more than the pixel-exclusion pass at metro zoom', () => {
    const pois = generatePois(463, METRO_BOUNDS);

    const kept = filterPoisInViewport(pois, METRO_BOUNDS).length;
    const thinned = filterPoisForDisplay(pois, METRO_BOUNDS, 9.7).length;

    expect(thinned).toBeLessThan(kept / 10);
  });

  it('drops POIs outside the viewport margin', () => {
    const inside = makePoi('inside', 40.7, -73.5);
    const outside = makePoi('outside', 41.6, -73.5);

    expect(filterPoisInViewport([inside, outside], METRO_BOUNDS)).toEqual([inside]);
  });
});
