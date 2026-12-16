import { DARK_MAP_STYLE_JSON } from '../../src/constants/darkMapStyle';
import { LIGHT_MAP_STYLE_JSON } from '../../src/constants/lightMapStyle';
import { SATELLITE_STYLE_JSON } from '../../src/constants/satelliteStyle';
import {
  buildNavBuildingFilter,
  buildNavBuildingRestoration,
  extractNavBuildingLayer,
  selectOccludingBuildingIds,
  type BuildingFeature,
  type LngLat,
} from '../../src/services/map/navBuildingVisibility';

const ORIGIN: LngLat = [-73.9857, 40.7484];
const METERS_PER_DEGREE_LAT = 110540;
const METERS_PER_DEGREE_LNG = 111320 * Math.cos((ORIGIN[1] * Math.PI) / 180);

/** Convert local east/north meters around ORIGIN to lng/lat. */
function lngLat(east: number, north: number): [number, number] {
  return [ORIGIN[0] + east / METERS_PER_DEGREE_LNG, ORIGIN[1] + north / METERS_PER_DEGREE_LAT];
}

function rectangle(
  id: number | string,
  eastMin: number,
  eastMax: number,
  northMin: number,
  northMax: number,
  properties: Record<string, unknown> = { render_height: 30 },
): BuildingFeature {
  return {
    id,
    properties,
    geometry: {
      type: 'Polygon',
      coordinates: [
        [
          lngLat(eastMin, northMin),
          lngLat(eastMax, northMin),
          lngLat(eastMax, northMax),
          lngLat(eastMin, northMax),
          lngLat(eastMin, northMin),
        ],
      ],
    },
  };
}

function select(
  buildings: BuildingFeature[],
  route: Array<[number, number]>,
  options: { routeAheadMeters?: number; upcomingTurn?: [number, number] | null } = {},
): Array<string | number> {
  return selectOccludingBuildingIds({
    buildings,
    routeCoordinates: route,
    navPosition: ORIGIN,
    navBearing: 0,
    viewportHeight: 800,
    zoom: 17,
    pitch: 55,
    ...options,
  });
}

describe('extractNavBuildingLayer', () => {
  it('copies the vector source and paint expression from the browse extrusion layer', () => {
    const spec = extractNavBuildingLayer(DARK_MAP_STYLE_JSON);
    expect(spec).not.toBeNull();
    expect(spec?.source).toBe('openmaptiles');
    expect(spec?.sourceLayer).toBe('building');
    expect(spec?.aboveLayerID).toBe('building-3d');
    expect(spec?.tileJsonUrl).toBe('https://tiles.openfreemap.org/planet');
    expect(spec?.tileUrls).toBeUndefined();
    expect(spec?.minZoomLevel).toBe(14);
    expect(spec?.style.fillExtrusionOpacity).toBe(1);
    expect(spec?.style.fillExtrusionColor).toBe('#425670');
    expect(spec?.style.fillExtrusionHeight).toEqual([
      'coalesce',
      ['get', 'render_height'],
      ['get', 'height'],
      10,
    ]);
    expect(spec?.style.fillExtrusionBase).toEqual([
      'coalesce',
      ['get', 'render_min_height'],
      ['get', 'min_height'],
      0,
    ]);
    expect(spec?.style.fillExtrusionVerticalGradient).toBe(true);
  });

  it('works for the light style and returns null for raster/satellite or invalid style', () => {
    expect(extractNavBuildingLayer(LIGHT_MAP_STYLE_JSON)?.source).toBe('openmaptiles');
    expect(extractNavBuildingLayer(SATELLITE_STYLE_JSON)).toBeNull();
    expect(extractNavBuildingLayer('not json')).toBeNull();
  });
});

describe('buildNavBuildingFilter', () => {
  it('returns undefined when no building is blocked', () => {
    expect(buildNavBuildingFilter([])).toBeUndefined();
  });

  it('negates a membership test by feature id', () => {
    expect(buildNavBuildingFilter([42, 'abc'])).toEqual([
      '!',
      ['in', ['id'], ['literal', [42, 'abc']]],
    ]);
  });
});

describe('selectOccludingBuildingIds', () => {
  it('selects the block between the camera and a road after a turn, not blocks beyond it', () => {
    const route = [lngLat(0, 0), lngLat(0, 20), lngLat(80, 20)];
    const blocked = select(
      [
        rectangle('south-east-blocker', 15, 45, 2, 18, { render_height: 30 }),
        rectangle('north-east-behind-turn', 15, 45, 25, 45, { render_height: 30 }),
        rectangle('south-west-side', -35, -15, 2, 18, { render_height: 30 }),
        rectangle('far-east', 50, 75, 25, 45, { render_height: 6 }),
      ],
      route,
    );
    expect(blocked).toEqual(['south-east-blocker']);
  });

  it('uses building height at the occluding corner', () => {
    const route = [lngLat(0, 0), lngLat(0, 20), lngLat(80, 20)];
    const tall = rectangle('tall', 15, 45, 2, 12, { render_height: 30 });
    const low = rectangle('low', 15, 45, 2, 12, { render_height: 3 });
    expect(select([tall], route)).toEqual(['tall']);
    expect(select([low], route)).toEqual([]);
  });

  it('respects render_min_height and ignores ids-less features', () => {
    const route = [lngLat(0, 0), lngLat(0, 20), lngLat(80, 20)];
    const elevated = rectangle('elevated', 15, 45, 2, 12, {
      render_height: 35,
      render_min_height: 25,
    });
    const groundLevel = rectangle('ground-level', 15, 45, 2, 12, {
      render_height: 35,
      render_min_height: 0,
    });
    const noId: BuildingFeature = {
      properties: { render_height: 35 },
      geometry: groundLevel.geometry,
    };
    expect(select([elevated], route)).toEqual([]);
    expect(select([groundLevel], route)).toEqual(['ground-level']);
    expect(select([noId], route)).toEqual([]);
  });

  it('ignores route points behind the look-ahead horizon unless an upcoming turn extends it', () => {
    const route = [lngLat(0, 0), lngLat(0, 500)];
    const farBlock = rectangle('far-block', -15, 15, 360, 380, { render_height: 80 });
    expect(select([farBlock], route)).toEqual([]);
    expect(select([farBlock], route, { upcomingTurn: lngLat(0, 430) })).toEqual(['far-block']);
  });

  it('returns nothing for malformed or empty inputs', () => {
    expect(select([], [lngLat(0, 0), lngLat(0, 20)])).toEqual([]);
    expect(select([rectangle(1, -5, 5, 5, 10)], [])).toEqual([]);
  });
});

describe('buildNavBuildingRestoration', () => {
  it('hides only the affected merged groups and restores their other polygons', () => {
    const blocked = { ...rectangle('tile:0:0', 15, 45, 2, 18), groupId: 10 };
    const sibling = { ...rectangle('tile:0:1', -45, -15, 2, 18), groupId: 10 };
    const unrelated = { ...rectangle('tile:1:0', 15, 45, 25, 45), groupId: 20 };
    const result = buildNavBuildingRestoration([blocked, sibling, unrelated], ['tile:0:0']);
    expect(result.hiddenGroupIds).toEqual([10]);
    expect(result.restoreFeatures).toHaveLength(1);
    expect(result.restoreFeatures[0].geometry).toEqual(sibling.geometry);
    expect(result.restoreFeatures[0].properties).toEqual({ render_height: 30 });
  });

  it('returns nothing when there are no blocked polygons', () => {
    expect(buildNavBuildingRestoration([rectangle(1, 0, 1, 0, 1)], [])).toEqual({
      hiddenGroupIds: [],
      restoreFeatures: [],
    });
  });
});
