jest.mock('@mapbox/vector-tile', () => ({ VectorTile: jest.fn() }));
jest.mock('pbf', () => ({ __esModule: true, default: jest.fn() }));

import { VectorTile } from '@mapbox/vector-tile';
import {
  decodeNavBuildingTile,
  getNavBuildingTileCoords,
  lngLatToTile,
  loadNavBuildingFeatures,
  resetNavBuildingTileCachesForTests,
} from '../../src/services/map/navBuildingTiles';
import {
  extractNavBuildingLayer,
  type NavBuildingLayerSpec,
} from '../../src/services/map/navBuildingVisibility';
import { DARK_MAP_STYLE_JSON } from '../../src/constants/darkMapStyle';

const ORIGIN: [number, number] = [-122.399, 37.795];

describe('lngLatToTile', () => {
  it('matches Web Mercator tile coordinates at zoom 14', () => {
    expect(lngLatToTile(ORIGIN[0], ORIGIN[1], 14)).toEqual({ x: 2621, y: 6331 });
    expect(lngLatToTile(0, 0, 0)).toEqual({ x: 0, y: 0 });
  });
});

describe('getNavBuildingTileCoords', () => {
  it('covers the vehicle foreground and road ahead without fetching the full route', () => {
    const coords = getNavBuildingTileCoords({
      routeCoordinates: [ORIGIN, [-122.39, 37.81], [-122.2, 37.9]],
      navPosition: ORIGIN,
      upcomingTurn: [-122.395, 37.798],
    });
    expect(coords.length).toBeGreaterThanOrEqual(1);
    expect(coords.length).toBeLessThanOrEqual(16);
    const keys = coords.map((c) => `${c.z}/${c.x}/${c.y}`);
    expect(keys).toContain('14/2621/6331');
    // The far end of the route is hundreds of kilometres away, so its tiles
    // must not be downloaded.
    for (const c of coords) {
      expect(c.x).toBeGreaterThanOrEqual(2619);
      expect(c.x).toBeLessThanOrEqual(2623);
      expect(c.y).toBeGreaterThanOrEqual(6329);
      expect(c.y).toBeLessThanOrEqual(6333);
    }
  });

  it('returns no tiles for an invalid position', () => {
    expect(
      getNavBuildingTileCoords({
        routeCoordinates: [ORIGIN],
        navPosition: [Number.NaN, ORIGIN[1]],
      }),
    ).toEqual([]);
  });
});

describe('extractNavBuildingLayer tile source', () => {
  it('reads the remote TileJSON URL from the dark style', () => {
    const spec = extractNavBuildingLayer(DARK_MAP_STYLE_JSON);
    expect(spec?.tileJsonUrl).toBe('https://tiles.openfreemap.org/planet');
    expect(spec?.tileUrls).toBeUndefined();
  });

  it('reads direct tiles and maxzoom from offline vector sources', () => {
    const style = JSON.stringify({
      version: 8,
      sources: {
        offline: {
          type: 'vector',
          tiles: ['http://127.0.0.1:51234/offline-x/{z}/{x}/{y}.pbf'],
          maxzoom: 12,
        },
      },
      layers: [
        {
          id: 'building-3d',
          type: 'fill-extrusion',
          source: 'offline',
          'source-layer': 'building',
          paint: { 'fill-extrusion-color': '#fff' },
        },
      ],
    });
    const spec = extractNavBuildingLayer(style);
    expect(spec?.tileUrls).toEqual(['http://127.0.0.1:51234/offline-x/{z}/{x}/{y}.pbf']);
    expect(spec?.sourceMaxZoom).toBe(12);
  });
});

describe('decodeNavBuildingTile', () => {
  afterEach(() => {
    resetNavBuildingTileCachesForTests();
    jest.restoreAllMocks();
  });

  it('keeps only buildings with ids and minimal height properties', () => {
    const featureWithId = {
      id: 42,
      properties: { render_height: 25, render_min_height: 4, name: 'ignored' },
      toGeoJSON: () => ({
        type: 'Feature',
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [0, 0],
              [1, 0],
              [1, 1],
              [0, 0],
            ],
          ],
        },
        properties: {},
      }),
    };
    const featureWithoutId = {
      id: undefined,
      properties: {},
      toGeoJSON: () => {
        throw new Error('must skip id-less feature before geometry decoding');
      },
    };
    (VectorTile as jest.Mock).mockImplementation(() => ({
      layers: {
        building: {
          length: 2,
          feature: (index: number) => (index === 0 ? featureWithId : featureWithoutId),
        },
      },
    }));

    const buildings = decodeNavBuildingTile(new Uint8Array([1]), { x: 1, y: 2, z: 3 });
    expect(buildings).toHaveLength(1);
    expect(buildings[0].id).toBe('3/1/2:0:0');
    expect(buildings[0].groupId).toBe(42);
    expect(buildings[0].properties).toEqual({ render_height: 25, render_min_height: 4 });
    expect(buildings[0].geometry?.type).toBe('Polygon');
  });

  it('splits merged multipolygon groups into individually addressable polygons', () => {
    const polygon = [
      [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 0],
      ],
    ];
    (VectorTile as jest.Mock).mockImplementation(() => ({
      layers: {
        building: {
          length: 1,
          feature: () => ({
            id: 99,
            properties: { render_height: 15, render_min_height: 0 },
            toGeoJSON: () => ({
              geometry: { type: 'MultiPolygon', coordinates: [polygon, polygon] },
              properties: {},
            }),
          }),
        },
      },
    }));

    const buildings = decodeNavBuildingTile(new Uint8Array([1]), { x: 2, y: 3, z: 14 });
    expect(buildings).toHaveLength(2);
    expect(buildings.map((b) => b.id)).toEqual(['14/2/3:0:0', '14/2/3:0:1']);
    expect(buildings.every((b) => b.groupId === 99)).toBe(true);
    expect(buildings.every((b) => b.geometry?.type === 'Polygon')).toBe(true);
  });
});

describe('loadNavBuildingFeatures', () => {
  const spec = extractNavBuildingLayer(DARK_MAP_STYLE_JSON) as NavBuildingLayerSpec;
  const directSpec: NavBuildingLayerSpec = {
    ...spec,
    tileUrls: ['https://tiles.example/{z}/{x}/{y}.pbf'],
    tileJsonUrl: undefined,
    sourceMaxZoom: 14,
  };

  afterEach(() => {
    resetNavBuildingTileCachesForTests();
    jest.restoreAllMocks();
  });

  it('fetches tiles once, decodes buildings, and reuses the tile cache', async () => {
    (VectorTile as jest.Mock).mockImplementation(() => ({
      layers: {
        building: {
          length: 1,
          feature: () => ({
            id: 7,
            properties: { render_height: 30, render_min_height: 0 },
            toGeoJSON: () => ({
              geometry: {
                type: 'Polygon',
                coordinates: [
                  [
                    [ORIGIN[0], ORIGIN[1]],
                    [ORIGIN[0] + 0.0001, ORIGIN[1]],
                    [ORIGIN[0], ORIGIN[1] + 0.0001],
                    [ORIGIN[0], ORIGIN[1]],
                  ],
                ],
              },
              properties: {},
            }),
          }),
        },
      },
    }));
    const fetchMock = jest.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer,
    }));
    (global as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;

    const query = {
      routeCoordinates: [ORIGIN, [-122.395, 37.8]] as Array<[number, number]>,
      navPosition: ORIGIN,
    };
    const first = await loadNavBuildingFeatures(query, directSpec);
    expect(first.tileCount).toBeGreaterThanOrEqual(1);
    expect(first.buildings.length).toBeGreaterThanOrEqual(1);
    expect(String(first.buildings[0].id)).toMatch(/^14\/\d+\/\d+:0:0$/);
    expect(first.buildings[0].groupId).toBe(7);
    expect(fetchMock).toHaveBeenCalledTimes(first.tileCount);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(
      /^https:\/\/tiles\.example\/14\/\d+\/\d+\.pbf$/,
    );

    const second = await loadNavBuildingFeatures(query, directSpec);
    expect(second.buildings.length).toBe(first.buildings.length);
    expect(fetchMock).toHaveBeenCalledTimes(first.tileCount);
  });
});
