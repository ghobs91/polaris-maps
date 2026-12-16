/**
 * Navigation building visibility.
 *
 * While navigating, the basemap's extruded buildings stay fully solid except
 * for the ones whose volume actually hides the road ahead from the pitched
 * camera. The route between the vehicle and upcoming turn is sampled and
 * tested against each visible building footprint with a 3D ray, so only real
 * occluders are excluded; browse mode keeps the untouched style layer.
 *
 * Pure geometry and style JSON — no native or Expo imports.
 */

export type LngLat = readonly [number, number];

export interface NavBuildingLayerSpec {
  source: string;
  sourceLayer: string;
  /** Direct tile URL templates when the style source declares `tiles`. */
  tileUrls?: string[];
  /** TileJSON URL when the style source declares `url` instead of `tiles`. */
  tileJsonUrl?: string;
  /** Source maximum zoom, if the style pins one. */
  sourceMaxZoom?: number;
  minZoomLevel?: number;
  maxZoomLevel?: number;
  aboveLayerID: string;
  style: {
    fillExtrusionColor?: unknown;
    fillExtrusionHeight?: unknown;
    fillExtrusionBase?: unknown;
    fillExtrusionOpacity: number;
    fillExtrusionVerticalGradient?: unknown;
  };
}

export interface BuildingFeature {
  id?: string | number;
  /**
   * Original vector-tile feature id when `id` is a per-polygon key. Tile
   * encoders merge many same-height footprints into one feature; the native
   * layer can only be filtered by that merged id, so the non-occluding
   * polygons of a hidden group are restored in a GeoJSON overlay.
   */
  groupId?: string | number;
  geometry?: {
    type?: string;
    coordinates?: unknown;
  } | null;
  properties?: Record<string, unknown> | null;
}

interface StyleLayer {
  id?: string;
  type?: string;
  source?: string;
  'source-layer'?: string;
  minzoom?: number;
  maxzoom?: number;
  paint?: Record<string, unknown>;
  [key: string]: unknown;
}

const BUILDING_STYLE_LAYER_ID = 'building-3d';
const DEFAULT_BUILDING_HEIGHT_METERS = 3;

/**
 * Reads the ordinary browse extrusion layer and returns a solid-opacity spec
 * the Map view can mount over the same vector source. Styles without a
 * building extrusion layer (satellite/terrain) return null.
 */
export function extractNavBuildingLayer(styleJson: string): NavBuildingLayerSpec | null {
  let style: {
    layers?: StyleLayer[];
    sources?: Record<string, { tiles?: unknown; url?: unknown; maxzoom?: unknown }>;
  };
  try {
    style = JSON.parse(styleJson) as typeof style;
  } catch {
    return null;
  }
  if (!Array.isArray(style.layers)) return null;

  const layer = style.layers.find((candidate) => candidate.id === BUILDING_STYLE_LAYER_ID);
  if (!layer || layer.type !== 'fill-extrusion') return null;
  if (typeof layer.source !== 'string' || !layer.source) return null;
  if (typeof layer['source-layer'] !== 'string' || !layer['source-layer']) return null;

  const paint = layer.paint ?? {};
  const specStyle: NavBuildingLayerSpec['style'] = { fillExtrusionOpacity: 1 };
  if (paint['fill-extrusion-color'] !== undefined) {
    specStyle.fillExtrusionColor = paint['fill-extrusion-color'];
  }
  if (paint['fill-extrusion-height'] !== undefined) {
    specStyle.fillExtrusionHeight = paint['fill-extrusion-height'];
  }
  if (paint['fill-extrusion-base'] !== undefined) {
    specStyle.fillExtrusionBase = paint['fill-extrusion-base'];
  }
  if (paint['fill-extrusion-vertical-gradient'] !== undefined) {
    specStyle.fillExtrusionVerticalGradient = paint['fill-extrusion-vertical-gradient'];
  }

  const sourceDef = style.sources?.[layer.source];
  const tileUrls =
    Array.isArray(sourceDef?.tiles) && sourceDef.tiles.every((tile) => typeof tile === 'string')
      ? (sourceDef.tiles as string[])
      : undefined;
  const tileJsonUrl = typeof sourceDef?.url === 'string' ? sourceDef.url : undefined;
  const sourceMaxZoom =
    typeof sourceDef?.maxzoom === 'number' && Number.isFinite(sourceDef.maxzoom)
      ? sourceDef.maxzoom
      : undefined;

  return {
    source: layer.source,
    sourceLayer: layer['source-layer'],
    ...(tileUrls && tileUrls.length > 0 ? { tileUrls } : {}),
    ...(tileJsonUrl ? { tileJsonUrl } : {}),
    ...(sourceMaxZoom !== undefined ? { sourceMaxZoom } : {}),
    ...(typeof layer.minzoom === 'number' ? { minZoomLevel: layer.minzoom } : {}),
    ...(typeof layer.maxzoom === 'number' ? { maxZoomLevel: layer.maxzoom } : {}),
    aboveLayerID: BUILDING_STYLE_LAYER_ID,
    style: specStyle,
  };
}

/** MapLibre filter excluding the occluding building ids; undefined = no filter. */
export function buildNavBuildingFilter(
  blockedIds: readonly (string | number)[],
): unknown[] | undefined {
  if (blockedIds.length === 0) return undefined;
  return ['!', ['in', ['id'], ['literal', [...blockedIds]]]];
}

export interface SelectOccludingBuildingsParams {
  buildings: readonly BuildingFeature[];
  /** Route geometry ahead of / in the direction of the vehicle, lng/lat. */
  routeCoordinates: readonly LngLat[];
  /** Vehicle position [lng, lat]. */
  navPosition: LngLat;
  /** Course over ground in degrees clockwise from north. */
  navBearing: number;
  /** Optional upcoming-turn point, used to extend the sampled route. */
  upcomingTurn?: LngLat | null;
  zoom?: number;
  pitch?: number;
  viewportHeight?: number;
  routeAheadMeters?: number;
  stepMeters?: number;
}

export const NAV_CAMERA_FOV_RADIANS = 0.6435011087932844; // MapLibre default (~36.87°)

interface Point {
  x: number;
  y: number;
}

interface RingBox {
  points: Point[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

interface PreparedBuilding {
  id: string | number;
  height: number;
  base: number;
  rings: RingBox[];
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

const DEG_TO_RAD = Math.PI / 180;
const EARTH_CIRCUMFERENCE_METERS = 40075016.686;
const METERS_PER_DEGREE_LAT = 110540;
const METERS_PER_DEGREE_LNG_EQUATOR = 111320;

function isLngLat(value: unknown): value is LngLat {
  return (
    Array.isArray(value) &&
    value.length >= 2 &&
    typeof value[0] === 'number' &&
    Number.isFinite(value[0]) &&
    typeof value[1] === 'number' &&
    Number.isFinite(value[1])
  );
}

function featureId(feature: BuildingFeature): string | number | null {
  const id = feature.id;
  if (typeof id === 'string') return id.length > 0 ? id : null;
  if (typeof id === 'number') return Number.isFinite(id) ? id : null;
  return null;
}

function numericProperty(
  properties: Record<string, unknown> | null | undefined,
  key: string,
): number | null {
  const value = properties?.[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function toLocal(
  lng: number,
  lat: number,
  originLng: number,
  originLat: number,
  sinBearing: number,
  cosBearing: number,
  metersPerLng: number,
): Point {
  const east = (lng - originLng) * metersPerLng;
  const north = (lat - originLat) * METERS_PER_DEGREE_LAT;
  return {
    x: east * cosBearing - north * sinBearing,
    y: east * sinBearing + north * cosBearing,
  };
}

function makeRing(
  ring: unknown,
  originLng: number,
  originLat: number,
  sinBearing: number,
  cosBearing: number,
  metersPerLng: number,
): RingBox | null {
  if (!Array.isArray(ring)) return null;
  const points: Point[] = [];
  for (const position of ring) {
    if (!isLngLat(position)) continue;
    points.push(
      toLocal(position[0], position[1], originLng, originLat, sinBearing, cosBearing, metersPerLng),
    );
  }
  if (points.length < 3) return null;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const point of points) {
    if (point.x < minX) minX = point.x;
    if (point.x > maxX) maxX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.y > maxY) maxY = point.y;
  }
  return { points, minX, maxX, minY, maxY };
}

function ringOuterRings(type: string | undefined, coordinates: unknown): unknown[] {
  if (!Array.isArray(coordinates)) return [];
  if (type === 'Polygon') {
    return coordinates.length > 0 ? [coordinates[0]] : [];
  }
  if (type === 'MultiPolygon') {
    const out: unknown[] = [];
    for (const polygon of coordinates) {
      if (Array.isArray(polygon) && polygon.length > 0) out.push(polygon[0]);
    }
    return out;
  }
  return [];
}

function prepareBuilding(
  feature: BuildingFeature,
  originLng: number,
  originLat: number,
  sinBearing: number,
  cosBearing: number,
  metersPerLng: number,
): PreparedBuilding | null {
  const id = featureId(feature);
  const type = feature.geometry?.type;
  if (id === null || !feature.geometry) return null;

  const renderHeight = numericProperty(feature.properties, 'render_height');
  const height =
    renderHeight !== null && renderHeight > 0 ? renderHeight : DEFAULT_BUILDING_HEIGHT_METERS;
  const renderBase = numericProperty(feature.properties, 'render_min_height');
  const base = renderBase !== null && renderBase > 0 ? renderBase : 0;
  if (height <= base) return null;

  const outerRings = ringOuterRings(type, feature.geometry.coordinates);
  const rings: RingBox[] = [];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const outer of outerRings) {
    const box = makeRing(outer, originLng, originLat, sinBearing, cosBearing, metersPerLng);
    if (!box) continue;
    rings.push(box);
    if (box.minX < minX) minX = box.minX;
    if (box.maxX > maxX) maxX = box.maxX;
    if (box.minY < minY) minY = box.minY;
    if (box.maxY > maxY) maxY = box.maxY;
  }
  if (rings.length === 0) return null;
  return { id, height, base, rings, minX, maxX, minY, maxY };
}

function sampleRouteAhead(
  routeCoordinates: readonly LngLat[],
  navPosition: LngLat,
  routeAheadMeters: number,
  stepMeters: number,
  upcomingTurn: LngLat | null | undefined,
  sinBearing: number,
  cosBearing: number,
  metersPerLng: number,
): Point[] | null {
  if (routeCoordinates.length < 2) return null;
  const originLng = navPosition[0];
  const originLat = navPosition[1];
  const local = routeCoordinates.map((point) =>
    toLocal(point[0], point[1], originLng, originLat, sinBearing, cosBearing, metersPerLng),
  );

  let startIndex = 0;
  let nearestSquared = Infinity;
  for (let i = 0; i < local.length; i += 1) {
    const distance = local[i].x * local[i].x + local[i].y * local[i].y;
    if (distance < nearestSquared) {
      nearestSquared = distance;
      startIndex = i;
    }
  }

  let lookAhead = routeAheadMeters;
  if (upcomingTurn) {
    const turn = toLocal(
      upcomingTurn[0],
      upcomingTurn[1],
      originLng,
      originLat,
      sinBearing,
      cosBearing,
      metersPerLng,
    );
    const turnDistance = Math.hypot(turn.x, turn.y);
    if (turnDistance > 0 && turnDistance < 700) {
      lookAhead = Math.max(lookAhead, Math.min(600, turnDistance + 60));
    }
  }

  const samples: Point[] = [];
  let travelled = 0;
  const step = Math.max(1, stepMeters);
  for (let i = startIndex; i < local.length - 1 && travelled < lookAhead; i += 1) {
    const from = local[i];
    const to = local[i + 1];
    const segmentLength = Math.hypot(to.x - from.x, to.y - from.y);
    if (segmentLength < 1e-6) continue;

    let along = 0;
    while (along <= segmentLength && travelled + along <= lookAhead) {
      const ratio = along / segmentLength;
      const x = from.x + (to.x - from.x) * ratio;
      const y = from.y + (to.y - from.y) * ratio;
      // Never let a route tail behind the camera mark a building as blocking
      // the road ahead.
      if (y > -4) samples.push({ x, y });
      along += step;
    }
    const endIsVisible = travelled + segmentLength <= lookAhead;
    if (endIsVisible) {
      if (to.y > -4) samples.push(to);
      travelled += segmentLength;
    } else {
      break;
    }
  }
  return samples.length > 0 ? samples : null;
}

function orientation(a: Point, b: Point, c: Point): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function onSegment(a: Point, b: Point, point: Point): boolean {
  const epsilon = 1e-7;
  return (
    point.x >= Math.min(a.x, b.x) - epsilon &&
    point.x <= Math.max(a.x, b.x) + epsilon &&
    point.y >= Math.min(a.y, b.y) - epsilon &&
    point.y <= Math.max(a.y, b.y) + epsilon
  );
}

function segmentsIntersect(a: Point, b: Point, c: Point, d: Point): boolean {
  const o1 = orientation(a, b, c);
  const o2 = orientation(a, b, d);
  const o3 = orientation(c, d, a);
  const o4 = orientation(c, d, b);
  const epsilon = 1e-9;

  if (
    ((o1 > epsilon && o2 < -epsilon) || (o1 < -epsilon && o2 > epsilon)) &&
    ((o3 > epsilon && o4 < -epsilon) || (o3 < -epsilon && o4 > epsilon))
  ) {
    return true;
  }
  if (Math.abs(o1) <= epsilon && onSegment(a, b, c)) return true;
  if (Math.abs(o2) <= epsilon && onSegment(a, b, d)) return true;
  if (Math.abs(o3) <= epsilon && onSegment(c, d, a)) return true;
  if (Math.abs(o4) <= epsilon && onSegment(c, d, b)) return true;
  return false;
}

function pointInRing(point: Point, ring: readonly Point[]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const a = ring[i];
    const b = ring[j];
    const intersects =
      a.y > point.y !== b.y > point.y &&
      point.x < ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x;
    if (intersects) inside = !inside;
  }
  return inside;
}

function segmentIntersectsRing(start: Point, end: Point, ring: RingBox): boolean {
  const minX = Math.min(start.x, end.x);
  const maxX = Math.max(start.x, end.x);
  const minY = Math.min(start.y, end.y);
  const maxY = Math.max(start.y, end.y);
  if (maxX < ring.minX || minX > ring.maxX || maxY < ring.minY || minY > ring.maxY) {
    return false;
  }
  if (pointInRing(start, ring.points) || pointInRing(end, ring.points)) return true;
  const points = ring.points;
  for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
    if (segmentsIntersect(start, end, points[j], points[i])) return true;
  }
  return false;
}

function occlusionInterval(
  building: PreparedBuilding,
  cameraAltitude: number,
): [number, number] | null {
  if (cameraAltitude <= 0) return null;
  const lower = building.height >= cameraAltitude ? 0 : 1 - building.height / cameraAltitude;
  const upper = building.base >= cameraAltitude ? 0 : 1 - building.base / cameraAltitude;
  const start = Math.max(0, lower);
  const end = Math.min(1, upper);
  if (start >= 1 || end <= 0 || start > end) return null;
  return [start, end];
}

/**
 * Returns the ids of query-visible buildings whose 3D volume intersects the
 * sightline from the pitched navigation camera to any sampled road point.
 */
export function selectOccludingBuildingIds(
  params: SelectOccludingBuildingsParams,
): Array<string | number> {
  const { buildings, routeCoordinates, navPosition, navBearing } = params;
  if (buildings.length === 0 || routeCoordinates.length < 2) return [];
  if (!isLngLat(navPosition) || !Number.isFinite(navBearing)) return [];

  const zoom = params.zoom ?? 17;
  const pitch = params.pitch ?? 55;
  const viewportHeight = params.viewportHeight ?? 800;
  const routeAheadMeters = params.routeAheadMeters ?? 320;
  const stepMeters = params.stepMeters ?? 3;
  if (viewportHeight <= 0) return [];

  const originLng = navPosition[0];
  const originLat = navPosition[1];
  const metersPerLng = METERS_PER_DEGREE_LNG_EQUATOR * Math.cos(originLat * DEG_TO_RAD);
  const bearingRad = navBearing * DEG_TO_RAD;
  const sinBearing = Math.sin(bearingRad);
  const cosBearing = Math.cos(bearingRad);

  const samples = sampleRouteAhead(
    routeCoordinates,
    navPosition,
    routeAheadMeters,
    stepMeters,
    params.upcomingTurn,
    sinBearing,
    cosBearing,
    metersPerLng,
  );
  if (!samples) return [];

  const prepared: PreparedBuilding[] = [];
  for (const feature of buildings) {
    const building = prepareBuilding(
      feature,
      originLng,
      originLat,
      sinBearing,
      cosBearing,
      metersPerLng,
    );
    if (building) prepared.push(building);
  }
  if (prepared.length === 0) return [];

  const metersPerPixel =
    (EARTH_CIRCUMFERENCE_METERS * Math.cos(originLat * DEG_TO_RAD)) / (512 * 2 ** zoom);
  const cameraDistance =
    (viewportHeight / 2 / Math.tan(NAV_CAMERA_FOV_RADIANS / 2)) * metersPerPixel;
  const pitchRad = pitch * DEG_TO_RAD;
  const cameraAltitude = cameraDistance * Math.cos(pitchRad);
  const cameraBehind = cameraDistance * Math.sin(pitchRad);
  if (cameraAltitude <= 0) return [];

  const camera: Point = { x: 0, y: -cameraBehind };
  // Every sightline lies inside the bounding box of the camera ground point
  // and the sampled road points. Footprints outside it cannot obstruct.
  let rayMinX = camera.x;
  let rayMaxX = camera.x;
  let rayMinY = camera.y;
  let rayMaxY = camera.y;
  for (const target of samples) {
    if (target.x < rayMinX) rayMinX = target.x;
    if (target.x > rayMaxX) rayMaxX = target.x;
    if (target.y < rayMinY) rayMinY = target.y;
    if (target.y > rayMaxY) rayMaxY = target.y;
  }
  const blocked: Array<string | number> = [];
  const seen = new Set<string | number>();

  for (const building of prepared) {
    if (
      building.maxX < rayMinX ||
      building.minX > rayMaxX ||
      building.maxY < rayMinY ||
      building.minY > rayMaxY
    ) {
      continue;
    }
    const interval = occlusionInterval(building, cameraAltitude);
    if (!interval) continue;
    const [rayStart, rayEnd] = interval;
    let obstructs = false;

    for (const target of samples) {
      const dx = target.x - camera.x;
      const dy = target.y - camera.y;
      if (dy <= 0) continue;
      const start: Point = {
        x: camera.x + dx * rayStart,
        y: camera.y + dy * rayStart,
      };
      const end: Point = {
        x: camera.x + dx * rayEnd,
        y: camera.y + dy * rayEnd,
      };
      for (const ring of building.rings) {
        if (segmentIntersectsRing(start, end, ring)) {
          obstructs = true;
          break;
        }
      }
      if (obstructs) break;
    }

    if (obstructs && !seen.has(building.id)) {
      seen.add(building.id);
      blocked.push(building.id);
    }
  }

  return blocked;
}

export interface NavBuildingRestoration {
  /** Merged native vector-tile feature ids that must be excluded. */
  hiddenGroupIds: Array<string | number>;
  /** Non-occluding polygons from those hidden groups, to draw instead. */
  restoreFeatures: Array<{
    geometry: { type: 'Polygon'; coordinates: unknown };
    properties: Record<string, unknown>;
  }>;
}

/**
 * The tile format merges many buildings of the same height into a single
 * feature. Hiding only the obstructing polygon is impossible with a native
 * `['id']` filter, so hide each affected merged group and restore every other
 * polygon it contains through an unfiltered GeoJSON overlay.
 */
export function buildNavBuildingRestoration(
  buildings: readonly BuildingFeature[],
  blockedPolygonIds: readonly (string | number)[],
): NavBuildingRestoration {
  const blocked = new Set(blockedPolygonIds);
  if (blocked.size === 0) return { hiddenGroupIds: [], restoreFeatures: [] };

  const hiddenGroups = new Set<string | number>();
  for (const building of buildings) {
    const polygonId = featureId(building);
    if (polygonId === null || !blocked.has(polygonId)) continue;
    const groupId = building.groupId ?? polygonId;
    hiddenGroups.add(groupId);
  }
  if (hiddenGroups.size === 0) return { hiddenGroupIds: [], restoreFeatures: [] };

  const restoreFeatures: NavBuildingRestoration['restoreFeatures'] = [];
  for (const building of buildings) {
    const polygonId = featureId(building);
    const geometry = building.geometry;
    if (
      polygonId === null ||
      blocked.has(polygonId) ||
      geometry?.type !== 'Polygon' ||
      !Array.isArray(geometry.coordinates)
    ) {
      continue;
    }
    const groupId = building.groupId ?? polygonId;
    if (!hiddenGroups.has(groupId)) continue;
    const properties: Record<string, unknown> = {};
    const height = building.properties?.render_height;
    const base = building.properties?.render_min_height;
    if (height !== undefined) properties.render_height = height;
    if (base !== undefined) properties.render_min_height = base;
    restoreFeatures.push({
      geometry: { type: 'Polygon', coordinates: geometry.coordinates },
      properties,
    });
  }
  return { hiddenGroupIds: Array.from(hiddenGroups), restoreFeatures };
}
