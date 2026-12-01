import { create } from 'zustand';
import type {
  AggregatedTrafficState,
  NormalizedTrafficSegment,
  TrafficIncident,
  TrafficMode,
} from '../models/traffic';
import type { TrafficSourceBreakdown } from '../models/trafficHistory';

/**
 * How long a mesh segment stays in `segmentTraffic` without a fresh probe.
 *
 * The mesh broadcasts its whole aggregate on a 3 s cadence and this map used to
 * keep every segment it ever saw, so a long drive grew it without bound — and
 * every refresh turns the map into `normalizedSegments`, so the growth fed
 * straight into the per-route match scan. Ten minutes is well past the 5-minute
 * probe window: a segment with no update in that time is no longer observed by
 * anyone nearby.
 */
export const SEGMENT_RETENTION_MS = 10 * 60 * 1000;

/**
 * Timestamps on mesh traffic are epoch **seconds** (`trafficAggregator`), while
 * some producers hand the store epoch milliseconds. Normalise before comparing.
 * Anything below this bound cannot be a millisecond timestamp this century.
 */
const MILLIS_THRESHOLD = 1e12;

function toEpochMillis(timestamp: number): number {
  return timestamp < MILLIS_THRESHOLD ? timestamp * 1000 : timestamp;
}

interface TrafficState {
  segmentTraffic: Record<string, AggregatedTrafficState>;
  activeSubscriptionCount: number;
  isCollectingProbes: boolean;

  /** Number of directly connected Hyperswarm peers for current geohash topics. */
  swarmPeerCount: number;
  /** Number of Hyperswarm topics (geohash4 cells) currently joined. */
  swarmTopicCount: number;
  /** Number of aggregated traffic segments held by the worklet. */
  swarmSegmentCount: number;
  /** True when the mesh is client-only because the link is metered. */
  swarmMetered: boolean;
  /** Connections refused by the mesh density cap since the worklet started. */
  swarmPrunedConnections: number;
  /** Number of connected Nostr relays (fallback layer). */
  nostrRelayCount: number;
  /** Current traffic exchange mode (auto-selected based on swarm peer density). */
  trafficMode: TrafficMode;

  // External traffic API state
  normalizedSegments: NormalizedTrafficSegment[];
  isExternalFetchLoading: boolean;
  lastExternalFetchAt: number | null;

  // Historical condition index state
  historyEntryCount: number;
  lastResolveSource: string | null;
  /** Per-source cell counts of the last resolution (dev-mode provenance). */
  lastResolveBreakdown: TrafficSourceBreakdown | null;
  /** Bumped when new traffic tiles are seeded — cache-busts the raster source. */
  trafficTileSeedVersion: number;

  /** Accepted, unexpired crowd-reported incidents, newest last. */
  incidents: TrafficIncident[];

  updateSegment: (state: AggregatedTrafficState) => void;
  removeSegment: (segmentId: string) => void;
  bulkUpdateSegments: (states: AggregatedTrafficState[]) => void;
  setSubscriptionCount: (count: number) => void;
  setCollecting: (collecting: boolean) => void;
  setSwarmPeerCount: (count: number) => void;
  /** Replace the full mesh status snapshot (peer/topic/segment counts). */
  setSwarmStatus: (status: {
    peerCount: number;
    topicCount: number;
    segmentCount: number;
    metered?: boolean;
    prunedConnections?: number;
  }) => void;
  setNostrRelayCount: (count: number) => void;
  setTrafficMode: (mode: TrafficMode) => void;
  setNormalizedSegments: (segments: NormalizedTrafficSegment[]) => void;
  setExternalFetchLoading: (loading: boolean) => void;
  setHistoryEntryCount: (count: number) => void;
  setLastResolveSource: (source: string | null) => void;
  setLastResolveBreakdown: (breakdown: TrafficSourceBreakdown | null) => void;
  bumpTrafficTileSeedVersion: () => void;
  setIncidents: (incidents: TrafficIncident[]) => void;
  upsertIncident: (incident: TrafficIncident) => void;
  pruneExpiredIncidents: (now: number) => void;
  clearAll: () => void;
}

export const useTrafficStore = create<TrafficState>()((set) => ({
  segmentTraffic: {},
  activeSubscriptionCount: 0,
  isCollectingProbes: false,
  swarmPeerCount: 0,
  swarmTopicCount: 0,
  swarmSegmentCount: 0,
  swarmMetered: false,
  swarmPrunedConnections: 0,
  nostrRelayCount: 0,
  trafficMode: 'hyperswarm',

  normalizedSegments: [],
  isExternalFetchLoading: false,
  lastExternalFetchAt: null,

  historyEntryCount: 0,
  lastResolveSource: null,
  lastResolveBreakdown: null,
  trafficTileSeedVersion: 0,
  incidents: [],

  updateSegment: (state) =>
    set((prev) => ({
      segmentTraffic: { ...prev.segmentTraffic, [state.segmentId]: state },
    })),
  removeSegment: (segmentId) =>
    set((prev) => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { [segmentId]: _, ...rest } = prev.segmentTraffic;
      return { segmentTraffic: rest };
    }),
  bulkUpdateSegments: (states) =>
    set((prev) => {
      const current = prev.segmentTraffic;
      const cutoff = Date.now() - SEGMENT_RETENTION_MS;

      // One pass over the existing map for the count, the newest timestamp and
      // how many entries have aged out.
      let currentCount = 0;
      let newestCurrent = 0;
      let staleCount = 0;
      for (const segmentId in current) {
        const entry = current[segmentId];
        currentCount += 1;
        const updatedAt = toEpochMillis(entry.lastUpdated);
        if (updatedAt > newestCurrent) newestCurrent = updatedAt;
        if (updatedAt < cutoff) staleCount += 1;
      }

      let newestIncoming = 0;
      for (const s of states) {
        const updatedAt = toEpochMillis(s.lastUpdated);
        if (updatedAt > newestIncoming) newestIncoming = updatedAt;
      }

      // Nothing new arrived and nothing aged out: the mesh re-broadcasts an
      // unchanged snapshot every 3 s, so return the state object untouched.
      // (Object.is short-circuits before zustand notifies any subscriber.)
      // Count + newest timestamp are the O(1) gate; the per-id compare keeps a
      // same-size, same-newest replacement set from being mistaken for a no-op.
      if (!(staleCount > 0 || currentCount !== states.length || newestIncoming !== newestCurrent)) {
        let unchanged = true;
        for (const s of states) {
          const entry = current[s.segmentId];
          if (
            entry === undefined ||
            entry.lastUpdated !== s.lastUpdated ||
            entry.avgSpeedMph !== s.avgSpeedMph ||
            entry.sampleCount !== s.sampleCount ||
            entry.congestionLevel !== s.congestionLevel
          ) {
            unchanged = false;
            break;
          }
        }
        if (unchanged) return prev;
      }

      const updated: Record<string, AggregatedTrafficState> = {};
      for (const segmentId in current) {
        const entry = current[segmentId];
        if (toEpochMillis(entry.lastUpdated) >= cutoff) updated[segmentId] = entry;
      }
      for (const s of states) {
        updated[s.segmentId] = s;
      }
      return { segmentTraffic: updated };
    }),
  setSubscriptionCount: (activeSubscriptionCount) => set({ activeSubscriptionCount }),
  setCollecting: (isCollectingProbes) => set({ isCollectingProbes }),
  setSwarmPeerCount: (swarmPeerCount) => set({ swarmPeerCount }),
  setSwarmStatus: ({ peerCount, topicCount, segmentCount, metered, prunedConnections }) =>
    set({
      swarmPeerCount: peerCount,
      swarmTopicCount: topicCount,
      swarmSegmentCount: segmentCount,
      swarmMetered: metered ?? false,
      swarmPrunedConnections: prunedConnections ?? 0,
    }),
  setNostrRelayCount: (nostrRelayCount) => set({ nostrRelayCount }),
  setTrafficMode: (trafficMode) => set({ trafficMode }),
  setNormalizedSegments: (normalizedSegments) =>
    set({ normalizedSegments, lastExternalFetchAt: Math.floor(Date.now() / 1000) }),
  setExternalFetchLoading: (isExternalFetchLoading) => set({ isExternalFetchLoading }),
  setHistoryEntryCount: (historyEntryCount) => set({ historyEntryCount }),
  setLastResolveSource: (lastResolveSource) => set({ lastResolveSource }),
  setLastResolveBreakdown: (lastResolveBreakdown) => set({ lastResolveBreakdown }),
  bumpTrafficTileSeedVersion: () =>
    set((s) => ({ trafficTileSeedVersion: s.trafficTileSeedVersion + 1 })),
  setIncidents: (incidents) => set({ incidents }),
  upsertIncident: (incident) =>
    set((prev) => {
      const existing = prev.incidents.findIndex((i) => i.id === incident.id);
      if (existing === -1) return { incidents: [...prev.incidents, incident] };
      const next = [...prev.incidents];
      next[existing] = incident;
      return { incidents: next };
    }),
  pruneExpiredIncidents: (now) =>
    set((prev) => ({ incidents: prev.incidents.filter((i) => i.expiresAt > now) })),
  clearAll: () =>
    set({
      segmentTraffic: {},
      activeSubscriptionCount: 0,
      normalizedSegments: [],
      isExternalFetchLoading: false,
      lastExternalFetchAt: null,
      lastResolveSource: null,
      lastResolveBreakdown: null,
      swarmPeerCount: 0,
      swarmTopicCount: 0,
      swarmSegmentCount: 0,
      swarmMetered: false,
      swarmPrunedConnections: 0,
      nostrRelayCount: 0,
      incidents: [],
    }),
}));
