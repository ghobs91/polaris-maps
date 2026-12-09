import type {
  ConditionObservationSource,
  TimeBucket,
  TrafficAreaCondition,
  TrafficResolveSource,
  TrafficSourceBreakdown,
  WireConditionEntry,
} from '../../models/trafficHistory';
import { SOURCE_CONFIDENCE } from '../../models/trafficHistory';
import type { NormalizedTrafficSegment } from '../../models/traffic';
import { encode as geohashEncode, neighbors as geohashNeighbors } from '../../utils/geohash';
import { haversineMeters } from '../../utils/routeSnap';
import { TrafficHistoryService, type ConditionObservation } from './trafficHistoryService';
import { wireToEntry } from './p2pConditionWire';
import { getTomTomRequestsUsed as tomTomRequestsUsed } from './tomtomAccess';

/**
 * Layered traffic condition resolution.
 *
 * For each requested geohash5 cell (at a given time bucket) data is resolved
 * in this order — each tier only covers cells the earlier tiers missed, so the
 * optional TomTom cold-start bridge is only hit when nothing on the device, no
 * peer, and no open feed can answer:
 *
 *   1. local fresh       — observed within the current-fresh window
 *   2. local historical  — enough samples, within retention window
 *   3. saved upstream    — flow this device already fetched for this weekday +
 *                          hour bucket (up to a month old); TomTom's own
 *                          answers live here, which is what stops a repeat
 *                          request from costing money
 *   4. p2p               — fresh data from connected Hyperswarm peers
 *   5. open feed         — free open traffic feed (511 / DATEX II / NDW)
 *   6. tomtom            — optional cold-start seed (cached outside this module)
 *
 * Only tiers 1–3 write into the weekly condition index. Upstream tiers (open
 * feed, TomTom) answer the request but are cached by `trafficSeedCache`
 * instead: they are not probe-derived, so they cannot be republished, and
 * blending them into the weekly profile made the index both misattributed and
 * needlessly granular.
 *
 * Saved upstream data is *not* a last resort any more: it is ranked above the
 * paid bridge, because a flow observation for the same weekday + hour is the
 * answer the provider would return anyway. A resolution that used it is
 * labelled `saved-flow` so the UI can say where it came from.
 *
 * `breakdown.providerRequests` counts the requests the paid tier actually
 * issued during the resolution, so "we reused saved data" is verifiable rather
 * than inferred from the cell counts.
 */

export interface CascadePoint {
  lat: number;
  lng: number;
  /** geohash5 cell this point falls in. */
  cell: string;
}

export interface CascadeRequest {
  /** Unique cells to resolve, in priority order. */
  cells: string[];
  bucket: TimeBucket;
  /** Sample points used to synthesize route/viewport segments. */
  points: CascadePoint[];
  history: TrafficHistoryService;
  /**
   * Optional free open-feed tier (511 / DATEX II / NDW): returns observed
   * segments for cells still missing. Higher priority than the TomTom
   * cold-start bridge; failures are treated as no data.
   */
  openFeed?: (cells: string[]) => Promise<NormalizedTrafficSegment[]>;
  /**
   * Seed function for the TomTom tier: returns observed segments for the
   * cells that still need data (may return segments for other cells too).
   */
  seedFromTomTom: (cells: string[]) => Promise<NormalizedTrafficSegment[]>;
  /**
   * Saved upstream flow for these cells in the request's weekday + hour
   * bucket (see `trafficSavedFlowStore`). Ranked above the paid bridge, so a
   * repeat request inside the same bucket costs no provider call.
   */
  savedFlow?: (cells: string[], bucket: TimeBucket) => Promise<NormalizedTrafficSegment[]>;
  /** Request P2P data; injectable for tests. Defaults to the real bridge. */
  p2pQuery?: (cells: string[], bucket: TimeBucket) => Promise<WireConditionEntry[]>;
}
export interface CascadeResult {
  /** Highest tier used to satisfy any cell. */
  source: TrafficResolveSource;
  /** Cell → resolved condition. */
  conditions: Map<string, TrafficAreaCondition>;
  /**
   * Best available segments: fine-grained upstream observations forwarded as
   * they were measured, plus cell-condition segments for the sample points no
   * observation covers.
   */
  segments: NormalizedTrafficSegment[];
  /** Cells that no tier could satisfy. */
  unresolvedCells: string[];
  /** How many cells each tier actually answered (provenance for dev UI). */
  breakdown: TrafficSourceBreakdown;
}

/**
 * How close a direct (per-road / per-tile-point) observation must be to a
 * sample point for that point to stay on the observation instead of the cell
 * average. Matches the ETA calculator's own sample-to-sample propagation.
 */
const DIRECT_COVERAGE_RADIUS_METERS = 500;

/**
 * Index of direct observation coordinates so a sample point can ask "is there a
 * real measurement near me?" in a couple of geohash lookups.
 */
function indexObservationCoords(
  segments: NormalizedTrafficSegment[],
): Map<string, [number, number][]> {
  const index = new Map<string, [number, number][]>();
  for (const seg of segments) {
    for (const coord of seg.coordinates) {
      const hash = geohashEncode(coord[1], coord[0], 6);
      const bucket = index.get(hash);
      if (bucket) bucket.push(coord);
      else index.set(hash, [coord]);
    }
  }
  return index;
}

/** Whether a real observation sits within {@link DIRECT_COVERAGE_RADIUS_METERS} of a point. */
function hasObservationNear(
  point: { lat: number; lng: number },
  index: Map<string, [number, number][]>,
): boolean {
  const hash = geohashEncode(point.lat, point.lng, 6);
  const here: [number, number] = [point.lng, point.lat];
  for (const cell of [hash, ...geohashNeighbors(hash)]) {
    const bucket = index.get(cell);
    if (!bucket) continue;
    for (const coord of bucket) {
      if (haversineMeters(here, coord) <= DIRECT_COVERAGE_RADIUS_METERS) return true;
    }
  }
  return false;
}

/** Aggregate a set of observed segments into per-cell condition observations. */
export function observationsFromSegments(
  segments: NormalizedTrafficSegment[],
  cellFor: (lng: number, lat: number) => string,
): Map<string, ConditionObservation> {
  const byCell = new Map<string, NormalizedTrafficSegment[]>();
  for (const seg of segments) {
    const first = seg.coordinates[0];
    if (!first) continue;
    const cell = cellFor(first[0], first[1]);
    const list = byCell.get(cell);
    if (list) {
      list.push(seg);
    } else {
      byCell.set(cell, [seg]);
    }
  }

  const out = new Map<string, ConditionObservation>();
  for (const [cell, cellSegments] of byCell) {
    let speedSum = 0;
    let speedWeight = 0;
    let ratioSum = 0;
    let ratioWeight = 0;
    let freeFlowMax = 0;
    // Provenance travels with the aggregate, and only when every contributing
    // segment agrees. `recordObservation` uses it to decide whether the sample
    // is movement evidence (`probeSamples`), which is what lets a single slow
    // drive outrank a provider's cell answer — dropping it here silently made
    // every locally observed row look provider-derived, so one's own driving
    // could never win. Mixed provenance stays unclaimed.
    const sources = new Set<ConditionObservationSource>();
    for (const s of cellSegments) {
      if (s.source !== 'history') sources.add(s.source);
      const w = Math.max(0.05, s.confidence);
      // `currentSpeedMph: 0` is a "no speed, ratio only" sentinel (tile
      // sampler), not a stopped car. Averaging it as a real speed dilutes a
      // genuine measurement toward zero, and the diluted value is later
      // applied to every route point in the cell.
      if (s.currentSpeedMph > 0) {
        speedSum += s.currentSpeedMph * w;
        speedWeight += w;
      }
      // Same trap for the ratio: `congestionRatio: 0` now means "not known",
      // so a peer that only reports a measured speed must not drag the cell
      // average down to "gridlock" by voting zero.
      if (s.congestionRatio > 0) {
        ratioSum += s.congestionRatio * w;
        ratioWeight += w;
      }
      freeFlowMax = Math.max(freeFlowMax, s.freeFlowSpeedMph);
    }
    out.set(cell, {
      geohash5: cell,
      avgSpeedMph: speedWeight > 0 ? speedSum / speedWeight : 0,
      avgCongestionRatio: ratioWeight > 0 ? ratioSum / ratioWeight : 1,
      freeFlowSpeedMph: freeFlowMax,
      ...(sources.size === 1 ? { source: [...sources][0] } : {}),
    });
  }
  return out;
}

/** Turn one cell observation into the resolved condition row. */
function conditionFromObservation(
  cell: string,
  obs: ConditionObservation,
  bucket: TimeBucket,
): TrafficAreaCondition {
  return {
    geohash5: cell,
    dayOfWeek: bucket.dayOfWeek,
    halfHour: bucket.halfHour,
    avgSpeedMph: Math.round(obs.avgSpeedMph * 10) / 10,
    avgCongestionRatio: obs.avgCongestionRatio,
    freeFlowSpeedMph: obs.freeFlowSpeedMph,
    sampleCount: 1,
    probeSamples: 0,
    observedSpanDays: 0,
    lastObservedDay: Math.floor(Date.now() / 86_400_000),
    lastUpdated: Math.floor(Date.now() / 1000),
  };
}

/** Synthesize segments from resolved conditions at the sample points. */
export function segmentsFromConditions(
  points: CascadePoint[],
  conditions: Map<string, TrafficAreaCondition>,
  bucket: TimeBucket,
  source: TrafficResolveSource,
): NormalizedTrafficSegment[] {
  const confidence = SOURCE_CONFIDENCE[source] ?? 0.5;
  const segments: NormalizedTrafficSegment[] = [];

  for (const pt of points) {
    const cond = conditions.get(pt.cell);
    if (!cond) continue;
    // A condition is a ~5 km cell average, not a measurement at this point, so
    // it must never be forwarded as `currentSpeedMph` — that would apply a
    // single jam (or a diluted cell average) to every route segment in the
    // cell. The ratio carries the same information and is resolved against the
    // route segment's own free-flow speed by the ETA calculator.
    const ratio =
      cond.avgCongestionRatio > 0
        ? cond.avgCongestionRatio
        : cond.freeFlowSpeedMph > 0
          ? Math.min(1, Math.max(0, cond.avgSpeedMph / cond.freeFlowSpeedMph))
          : 0;

    segments.push({
      id: `hist:${pt.cell}:${bucket.dayOfWeek}:${bucket.halfHour}:${pt.lat.toFixed(4)},${pt.lng.toFixed(4)}`,
      coordinates: [[pt.lng, pt.lat]],
      currentSpeedMph: 0,
      freeFlowSpeedMph: cond.freeFlowSpeedMph,
      congestionRatio: ratio,
      confidence,
      source: 'history',
      timestamp: cond.lastUpdated,
    });
  }

  return segments;
}

/**
 * Resolve conditions for the requested cells using the local → P2P → TomTom
 * cascade. Each tier only fills in cells still missing.
 */
export async function resolveTrafficConditions(req: CascadeRequest): Promise<CascadeResult> {
  const conditions = new Map<string, TrafficAreaCondition>();
  const requested = [...new Set(req.cells)];
  let missing = requested;
  let source: TrafficResolveSource = 'none';
  const breakdown: TrafficSourceBreakdown = {
    requestedCells: requested.length,
    localProbe: 0,
    localSeeded: 0,
    p2p: 0,
    openFeed: 0,
    savedFlow: 0,
    coldStart: 0,
    unresolved: 0,
    providerRequests: 0,
  };

  // Fine-grained upstream answers (one reading per road segment or per ~500 m
  // tile point). Flattening these into the ~5 km cell average below throws away
  // the shape of the congestion: on the 19 km Long Island Parkway fixture a
  // 3 km jam priced at 39 min through the readings came out at 26 min through
  // the cell average. They are forwarded as measured, and only sample points
  // with no observation within DIRECT_COVERAGE_RADIUS_METERS fall back to the
  // cell average (sparse saved data still covers the route).
  const directSegments: NormalizedTrafficSegment[] = [];
  const collectDirect = (segments: NormalizedTrafficSegment[], cells: Set<string>): void => {
    for (const seg of segments) {
      const coord = seg.coordinates[0];
      if (!coord) continue;
      if (!cells.has(geohash5ForCoord(coord[0], coord[1]))) continue;
      directSegments.push(seg);
    }
  };

  // Tier 1: local fresh
  if (missing.length > 0) {
    const fresh = await req.history.getFresh(missing, req.bucket);
    const found = new Set(fresh.map((c) => c.geohash5));
    for (const cond of fresh) conditions.set(cond.geohash5, cond);
    countLocalCells(fresh, breakdown);
    missing = missing.filter((c) => !found.has(c));
    if (fresh.length > 0) source = raiseSource(source, 'local-fresh');
  }

  // Tier 2: local historical average
  if (missing.length > 0) {
    const hist = await req.history.getHistorical(missing, req.bucket);
    const found = new Set(hist.map((c) => c.geohash5));
    for (const cond of hist) conditions.set(cond.geohash5, cond);
    countLocalCells(hist, breakdown);
    missing = missing.filter((c) => !found.has(c));
    if (hist.length > 0) source = raiseSource(source, 'local-history');
  }

  // Tier 3: saved upstream flow for this weekday + hour. The device already
  // paid for these observations, and they describe the same weekday + hour
  // bucket the request is for, so they answer before the mesh (and long before
  // the paid bridge). Only cells nothing local resolved are asked about.
  if (missing.length > 0 && typeof req.savedFlow === 'function') {
    const segments = await req
      .savedFlow(missing, req.bucket)
      .catch(() => [] as NormalizedTrafficSegment[]);
    if (segments.length > 0) {
      const observations = observationsFromSegments(segments, geohash5ForCoord);
      const resolvedCells = new Set<string>();
      for (const [cell, obs] of observations) {
        if (conditions.has(cell)) continue;
        conditions.set(cell, conditionFromObservation(cell, obs, req.bucket));
        resolvedCells.add(cell);
      }
      breakdown.savedFlow += resolvedCells.size;
      collectDirect(segments, resolvedCells);
      if (resolvedCells.size > 0) source = raiseSource(source, 'saved-flow');
      missing = missing.filter((c) => !conditions.has(c));
    }
  }

  // Tier 4: P2P peers
  if (missing.length > 0) {
    // Default query is lazy-required so this module stays testable without
    // the Bare worklet bridge (which pulls in native modules). The hybrid
    // query covers the Hyperswarm mesh and the Nostr relay profile store in
    // one call.
    const query =
      req.p2pQuery ??
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      (require('./trafficP2pQuery') as typeof import('./trafficP2pQuery')).queryConditionsHybrid;
    const entries = await query(missing, req.bucket);
    const pending = new Set(missing);
    for (const w of entries) {
      const entry = wireToEntry(w);
      // Peer answers originate from other devices' probe histories — count
      // toward the row's probe share so locally-merged peer data can later
      // be republished. Holiday-flagged answers are recorded into the
      // holiday table; answers without the flag (old peers) are regular
      // weekly data and land in the regular table even on a holiday.
      await req.history.recordObservation(
        { ...req.bucket, holiday: entry.holiday === true },
        { ...entry, source: 'p2p' },
      );
      conditions.set(entry.geohash5, {
        ...entry,
        probeSamples: w.p ?? 0,
        observedSpanDays: 0,
        lastObservedDay: Math.floor(Date.now() / 86_400_000),
      });
      if (pending.has(entry.geohash5)) breakdown.p2p += 1;
    }
    missing = missing.filter((c) => !conditions.has(c));
    if (entries.length > 0) source = raiseSource(source, 'p2p');
  }

  // Tier 5: free open traffic feeds (511 / DATEX II / NDW). Upstream data is
  // answered from here but never written into the weekly probe index.
  if (missing.length > 0 && typeof req.openFeed === 'function') {
    const segments = await req.openFeed(missing).catch(() => [] as NormalizedTrafficSegment[]);
    if (segments.length > 0) {
      const observations = observationsFromSegments(segments, geohash5ForCoord);
      const resolvedCells = new Set<string>();
      for (const [cell, obs] of observations) {
        if (conditions.has(cell)) continue;
        conditions.set(cell, conditionFromObservation(cell, obs, req.bucket));
        resolvedCells.add(cell);
      }
      breakdown.openFeed += resolvedCells.size;
      collectDirect(segments, resolvedCells);
      if (resolvedCells.size > 0) source = raiseSource(source, 'open_feed');
      missing = missing.filter((c) => !conditions.has(c));
    }
  }

  // Tier 6: TomTom cold-start seed (optional). Like the open feed, the answer
  // is cached by the caller (`trafficSeedCache`) and is never blended into the
  // weekly probe index. The request counter is read around this tier only, so
  // `breakdown.providerRequests` reports exactly what the paid bridge cost.
  if (missing.length > 0) {
    const requestsBefore = tomTomRequestsUsed();
    const segments = await req.seedFromTomTom(missing);
    breakdown.providerRequests += Math.max(0, tomTomRequestsUsed() - requestsBefore);
    if (segments.length > 0) {
      source = raiseSource(source, 'tomtom');
      const observations = observationsFromSegments(segments, geohash5ForCoord);

      const resolvedCells = new Set<string>();
      for (const [cell, obs] of observations) {
        if (conditions.has(cell)) continue;
        conditions.set(cell, conditionFromObservation(cell, obs, req.bucket));
        resolvedCells.add(cell);
      }
      breakdown.coldStart += resolvedCells.size;
      collectDirect(segments, resolvedCells);
      missing = missing.filter((c) => !conditions.has(c));
    }
  }

  breakdown.unresolved = missing.length;

  const observationIndex = indexObservationCoords(directSegments);
  const synthesizedPoints =
    directSegments.length === 0
      ? req.points
      : req.points.filter((pt) => !hasObservationNear(pt, observationIndex));

  return {
    source,
    conditions,
    segments: [
      ...directSegments,
      ...segmentsFromConditions(synthesizedPoints, conditions, req.bucket, source),
    ],
    unresolvedCells: missing,
    breakdown,
  };
}

/**
 * Split local-tier rows by provenance: rows with probe samples are the real
 * on-device flow history; rows without them were seeded by an upstream
 * provider before the index stopped accepting upstream observations.
 */
function countLocalCells(rows: TrafficAreaCondition[], breakdown: TrafficSourceBreakdown): void {
  for (const row of rows) {
    if ((row.probeSamples ?? 0) > 0) breakdown.localProbe += 1;
    else breakdown.localSeeded += 1;
  }
}

/**
 * How authoritative a tier is, for the single `source` label on a mixed
 * resolution. Local data outranks saved upstream data, which outranks the mesh
 * and the free feeds, which outrank the paid bridge — the same order the tiers
 * are consulted in, so the label always names the best tier that answered
 * rather than the last one that ran.
 */
const SOURCE_RANK: Record<TrafficResolveSource, number> = {
  'local-fresh': 60,
  'local-history': 55,
  'saved-flow': 50,
  p2p: 40,
  open_feed: 30,
  tomtom: 20,
  none: 0,
};

/** Adopt `candidate` as the label when it outranks the current one. */
function raiseSource(
  current: TrafficResolveSource,
  candidate: TrafficResolveSource,
): TrafficResolveSource {
  return SOURCE_RANK[candidate] > SOURCE_RANK[current] ? candidate : current;
}

/** Map a coordinate to its geohash5 cell (independent of the sample points). */
function geohash5ForCoord(lng: number, lat: number): string {
  return geohashEncode(lat, lng, 5);
}
