import {
  depthScaleForPitch,
  filterPoiLabelsForDisplay,
  filterPoisForDisplay,
  filterPoisInViewport,
  MAX_TILT_DENSITY,
  MIN_DEPTH_SCALE,
  STREET_LEVEL_POI_ZOOM,
  TILT_PITCH_THRESHOLD_DEG,
  tiltDensity,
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

describe('camera pitch', () => {
  /** Viewport around Herald Square, the block in the reported screenshot. */
  const MIDTOWN_BOUNDS: ViewportBounds = {
    minLat: 40.745,
    minLng: -73.995,
    maxLat: 40.755,
    maxLng: -73.98,
  };

  it('treats a camera under 25° as plan view', () => {
    expect(depthScaleForPitch(0)).toBe(1);
    expect(depthScaleForPitch(TILT_PITCH_THRESHOLD_DEG)).toBe(1);
    expect(depthScaleForPitch(-10)).toBe(1);
    expect(depthScaleForPitch(Number.NaN)).toBe(1);
  });

  it('compresses depth by cos(pitch) once the camera tilts', () => {
    expect(depthScaleForPitch(55)).toBeCloseTo(Math.cos((55 * Math.PI) / 180), 10);
    expect(depthScaleForPitch(60)).toBeCloseTo(0.5, 10);
    expect(depthScaleForPitch(80)).toBe(MIN_DEPTH_SCALE);
  });

  it('trades back the extra ground a tilted camera shows', () => {
    expect(tiltDensity()).toBe(1);
    expect(tiltDensity({ pitch: TILT_PITCH_THRESHOLD_DEG, bearing: 0 })).toBe(1);
    expect(tiltDensity({ pitch: 55, bearing: 0 })).toBeCloseTo(
      1 / Math.cos((55 * Math.PI) / 180),
      10,
    );
    // Floored so a very steep camera cannot thin the map into emptiness.
    expect(tiltDensity({ pitch: 80, bearing: 0 })).toBe(MAX_TILT_DENSITY);
  });

  it('leaves the cull untouched at plan-view pitch', () => {
    const pois = generatePois(300, MIDTOWN_BOUNDS);
    const flat = filterPoisForDisplay(pois, MIDTOWN_BOUNDS, 16);

    expect(filterPoisForDisplay(pois, MIDTOWN_BOUNDS, 16, { pitch: 0, bearing: 32 })).toEqual(flat);
    expect(filterPoisForDisplay(pois, MIDTOWN_BOUNDS, 16, { pitch: 20, bearing: 32 })).toEqual(
      flat,
    );
  });

  it('drops pins on a tilted camera, and drops more the further it tilts', () => {
    const pois = generatePois(400, MIDTOWN_BOUNDS);
    const flat = filterPoisForDisplay(pois, MIDTOWN_BOUNDS, 16).length;
    const tilted = filterPoisForDisplay(pois, MIDTOWN_BOUNDS, 16, { pitch: 55, bearing: 0 }).length;
    const steep = filterPoisForDisplay(pois, MIDTOWN_BOUNDS, 16, { pitch: 75, bearing: 0 }).length;

    expect(flat).toBeGreaterThan(0);
    expect(tilted).toBeLessThan(flat);
    // 75° is past the compression floor, so it can only be as sparse as 55°.
    expect(steep).toBeLessThanOrEqual(tilted);
  });

  it('thins harder along the camera depth axis than across it', () => {
    // At zoom 16 the exclusion gap is ~61px across and ~19px deep. Pins 24px
    // apart along the view direction therefore collide long before pins 68px
    // apart across it, which is the pile-up the tilted screenshot showed.
    const lat = 40.7505;
    const lng = -73.985;
    const column: OsmPoi[] = Array.from({ length: 5 }, (_, i) =>
      makePoi(`column ${i}`, lat + i * 0.000406, lng),
    );
    const row: OsmPoi[] = Array.from({ length: 5 }, (_, i) =>
      makePoi(`row ${i}`, lat, lng + i * 0.0015),
    );
    const tilt = { pitch: 55, bearing: 0 };

    expect(filterPoisForDisplay(column, MIDTOWN_BOUNDS, 16)).toHaveLength(5);
    expect(filterPoisForDisplay(row, MIDTOWN_BOUNDS, 16)).toHaveLength(5);

    const acrossCount = filterPoisForDisplay(row, MIDTOWN_BOUNDS, 16, tilt).length;
    const depthCount = filterPoisForDisplay(column, MIDTOWN_BOUNDS, 16, tilt).length;
    expect(acrossCount).toBeLessThan(5);
    expect(depthCount).toBeLessThan(acrossCount);
  });

  it('rotates the depth axis with the camera bearing', () => {
    // A north-south leg of pins ~48px apart survives a flat camera and is still
    // legible at bearing 0, where it runs away from the camera. Turn the camera
    // 90° and the same leg lies across the view, so it must clear the wider
    // pill gap and thins harder.
    const lat = 40.7505;
    const lng = -73.985;
    const column: OsmPoi[] = Array.from({ length: 5 }, (_, i) =>
      makePoi(`leg ${i}`, lat + i * 0.00081, lng),
    );

    expect(filterPoisForDisplay(column, MIDTOWN_BOUNDS, 16)).toHaveLength(5);
    const downTheView = filterPoisForDisplay(column, MIDTOWN_BOUNDS, 16, {
      pitch: 55,
      bearing: 0,
    }).length;
    const acrossTheView = filterPoisForDisplay(column, MIDTOWN_BOUNDS, 16, {
      pitch: 55,
      bearing: 90,
    }).length;

    expect(downTheView).toBeLessThan(5);
    expect(acrossTheView).toBeLessThanOrEqual(downTheView);
  });

  it('thins a dense field whichever way the camera faces', () => {
    // Irregular offsets on purpose: a perfect grid aliases against the
    // rotation and hides the effect behind a coincidence.
    const pois: OsmPoi[] = Array.from({ length: 400 }, (_, i) => {
      const h = Math.sin(i * 12.9898) * 43758.5453;
      const fx = h - Math.floor(h);
      const fy = (h * 7.31) % 1;
      return makePoi(
        `jitter ${i}`,
        40.745 + 0.01 * fy,
        -73.995 + 0.015 * fx,
        ['restaurant', 'cafe', 'pharmacy', 'bank'][i % 4],
      );
    });
    const flat = filterPoisForDisplay(pois, MIDTOWN_BOUNDS, 16).length;

    for (const bearing of [0, 45, 90, 135, 270]) {
      expect(
        filterPoisForDisplay(pois, MIDTOWN_BOUNDS, 16, { pitch: 55, bearing }).length,
      ).toBeLessThan(flat);
    }
  });

  it('thins name pills on a tilted camera too', () => {
    const pois = generatePois(400, MIDTOWN_BOUNDS);
    const tilt = { pitch: 55, bearing: 0 };
    const flatVisible = filterPoisForDisplay(pois, MIDTOWN_BOUNDS, 16);
    const tiltedVisible = filterPoisForDisplay(pois, MIDTOWN_BOUNDS, 16, tilt);

    const flatLabels = filterPoiLabelsForDisplay(flatVisible, MIDTOWN_BOUNDS, 16);
    const tiltedLabels = filterPoiLabelsForDisplay(tiltedVisible, MIDTOWN_BOUNDS, 16, tilt);

    expect(flatLabels.length).toBeGreaterThan(0);
    expect(tiltedLabels.length).toBeLessThan(flatLabels.length);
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
