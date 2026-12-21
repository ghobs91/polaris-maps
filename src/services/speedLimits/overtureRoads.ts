import { getDatabase } from '../database/init';
import { signLimitToMph, type SpeedUnit } from './mapillarySpeedSigns';

/**
 * Offline speed limits from Overture transportation segments shipped in the
 * region pack (`overture_roads` table, written by
 * `importRegionOvertureTransportationFromPack`).
 *
 * This is the first fallback for roads the router has no `maxspeed` for, and
 * works with no network and no Mapillary token. It is conservative: a segment
 * only contributes a limit when it carries an unconditional (or car-scoped)
 * `max_speed` rule. Conditional rules (time-of-day, heading, HGV-only,
 * permit-holders) and variable-speed corridors are ignored rather than guessed.
 */

export const DEFAULT_OVERTURE_ROAD_MATCH_METERS = 30;

export interface OvertureSpeedValue {
  value?: number | null;
  unit?: string | null;
}

export interface OvertureSpeedLimitRule {
  max_speed?: OvertureSpeedValue | null;
  min_speed?: OvertureSpeedValue | null;
  is_max_speed_variable?: boolean | null;
  when?: Record<string, unknown> | null;
  between?: number[] | null;
}

const CAR_MODES = new Set([
  'motor_vehicle',
  'motorcar',
  'motor_vehicle_and_pedestrian',
  'vehicle',
  'car',
]);
const NON_CONDITION_FIELDS = ['during', 'heading', 'using', 'recognized', 'vehicle'];

function isCarMode(mode: unknown): boolean {
  if (mode == null) return true;
  const modes = Array.isArray(mode) ? mode : [mode];
  if (modes.length === 0) return true;
  return modes.some((m) => typeof m === 'string' && CAR_MODES.has(m));
}

/** True when a rule applies to an ordinary car regardless of time/direction/status. */
export function isUnconditionalCarRule(when: unknown): boolean {
  if (when == null) return true;
  if (typeof when !== 'object' || Array.isArray(when)) return false;
  const record = when as Record<string, unknown>;
  for (const key of NON_CONDITION_FIELDS) {
    const value = record[key];
    if (value != null && !(Array.isArray(value) && value.length === 0)) return false;
  }
  return isCarMode(record.mode);
}

function toMph(speed: OvertureSpeedValue | null | undefined): number | null {
  const value = speed?.value;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const rawUnit = typeof speed?.unit === 'string' ? speed.unit.trim().toLowerCase() : '';
  let unit: SpeedUnit;
  if (rawUnit === 'mph') unit = 'mph';
  else if (rawUnit === 'km/h' || rawUnit === 'kmh' || rawUnit === 'kph') unit = 'km/h';
  else return null;
  return signLimitToMph(value, unit);
}

/**
 * Extract the posted car speed limit (in mph) from a segment's `speed_limits`
 * list. Accepts the parsed array or its JSON string form from SQLite.
 */
export function parseOvertureSpeedLimitMph(value: unknown): number | null {
  let rules: unknown = value;
  if (typeof rules === 'string') {
    try {
      rules = JSON.parse(rules);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(rules)) return null;

  for (const entry of rules) {
    if (!entry || typeof entry !== 'object') continue;
    const rule = entry as OvertureSpeedLimitRule;
    if (rule.is_max_speed_variable === true) continue;
    if (!isUnconditionalCarRule(rule.when)) continue;
    const mph = toMph(rule.max_speed);
    if (mph != null) return mph;
  }
  return null;
}

type Ring = [number, number][];

/** Normalize a GeoJSON geometry into arrays of [lng, lat] lines. */
export function geometryToLines(geometry: unknown): Ring[] {
  let geom: unknown = geometry;
  if (typeof geom === 'string') {
    try {
      geom = JSON.parse(geom);
    } catch {
      return [];
    }
  }
  if (!geom || typeof geom !== 'object') return [];
  const { type, coordinates } = geom as { type?: string; coordinates?: unknown };
  const isLine = (line: unknown): line is Ring =>
    Array.isArray(line) &&
    line.length >= 2 &&
    line.every(
      (p) =>
        Array.isArray(p) &&
        p.length >= 2 &&
        typeof p[0] === 'number' &&
        typeof p[1] === 'number' &&
        Number.isFinite(p[0]) &&
        Number.isFinite(p[1]),
    );

  if (type === 'LineString' && isLine(coordinates)) return [coordinates];
  if (type === 'MultiLineString' && Array.isArray(coordinates)) {
    return coordinates.filter(isLine);
  }
  return [];
}

const METERS_PER_DEG_LAT = 111_320;

function toMeters(
  lat: number,
  lng: number,
  originLat: number,
  originLng: number,
): [number, number] {
  const cosLat = Math.cos((originLat * Math.PI) / 180);
  return [(lng - originLng) * METERS_PER_DEG_LAT * cosLat, (lat - originLat) * METERS_PER_DEG_LAT];
}

function pointToSegmentMeters(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

/** Shortest distance in meters from (lat, lng) to any line in `lines`. */
export function distanceToLinesMeters(lat: number, lng: number, lines: Ring[]): number | null {
  let best: number | null = null;
  for (const line of lines) {
    for (let i = 0; i < line.length - 1; i++) {
      const [ax, ay] = toMeters(line[i][1], line[i][0], lat, lng);
      const [bx, by] = toMeters(line[i + 1][1], line[i + 1][0], lat, lng);
      const d = pointToSegmentMeters(0, 0, ax, ay, bx, by);
      if (best == null || d < best) best = d;
    }
  }
  return best;
}

export interface OvertureRoadRow {
  id: string;
  name: string | null;
  road_class: string | null;
  subtype: string | null;
  speed_limits: string | null;
  geometry: string;
}

export interface OvertureSpeedMatch {
  id: string;
  name: string | null;
  limitMph: number;
  distanceMeters: number;
}

/** Pick the nearest non-footway segment with a usable limit within `maxMeters`. */
export function pickNearestOvertureSpeedLimit(
  rows: OvertureRoadRow[],
  lat: number,
  lng: number,
  maxMeters: number = DEFAULT_OVERTURE_ROAD_MATCH_METERS,
): OvertureSpeedMatch | null {
  let best: OvertureSpeedMatch | null = null;
  for (const row of rows) {
    if (
      row.road_class === 'footway' ||
      row.road_class === 'cycleway' ||
      row.road_class === 'path'
    ) {
      continue;
    }
    const limitMph = parseOvertureSpeedLimitMph(row.speed_limits);
    if (limitMph == null) continue;
    const lines = geometryToLines(row.geometry);
    const distance = distanceToLinesMeters(lat, lng, lines);
    if (distance == null || distance > maxMeters) continue;
    if (!best || distance < best.distanceMeters) {
      best = { id: row.id, name: row.name, limitMph, distanceMeters: distance };
    }
  }
  return best;
}

/**
 * Look up the nearest Overture speed limit around a position using the offline
 * `overture_roads` table. Returns null when no region pack covering the
 * position has been downloaded, or no speed-limit segment is close enough.
 */
export async function findNearestOvertureSpeedLimit(
  lat: number,
  lng: number,
  options: { maxMeters?: number } = {},
): Promise<OvertureSpeedMatch | null> {
  const maxMeters = options.maxMeters ?? DEFAULT_OVERTURE_ROAD_MATCH_METERS;
  const db = await getDatabase();
  const dLat = maxMeters / METERS_PER_DEG_LAT;
  const cosLat = Math.max(0.05, Math.cos((lat * Math.PI) / 180));
  const dLng = dLat / cosLat;
  const rows = await db.getAllAsync<OvertureRoadRow>(
    `SELECT id, name, road_class, subtype, speed_limits, geometry
     FROM overture_roads
     WHERE bbox_max_lat >= ? AND bbox_min_lat <= ?
       AND bbox_max_lon >= ? AND bbox_min_lon <= ?`,
    [lat - dLat, lat + dLat, lng - dLng, lng + dLng],
  );
  return pickNearestOvertureSpeedLimit(rows, lat, lng, maxMeters);
}
