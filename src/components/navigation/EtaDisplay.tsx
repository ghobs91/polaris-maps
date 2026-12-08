import React, { useMemo } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Share } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { formatDistance, formatDuration } from '../../utils/units';
import { useNavigationStore } from '../../stores/navigationStore';
import { useTrafficStore } from '../../stores/trafficStore';
import { computeRouteTrafficEta, computeRemainingTrafficEta } from '../../utils/etaCalculator';
import type { NextStop } from '../../utils/navigationStops';
import { nav } from '../../constants/theme';
import { ETA_COLOR_GREEN } from '../../services/traffic/routeTrafficService';
import { getRouteTrafficColor } from '../../services/traffic/routeTrafficCache';

interface EtaDisplayProps {
  etaSeconds: number | null;
  remainingDistanceMeters: number | null;
  onExit?: () => void;
  onAddDestination?: () => void;
  /** Destination name for share message */
  destinationName?: string;
  /** When set, the big ETA counts down to this intermediate stop. */
  nextStop?: NextStop | null;
  onSkipStop?: () => void;
}

export function EtaDisplay({
  etaSeconds,
  remainingDistanceMeters,
  onExit,
  onAddDestination,
  destinationName,
  nextStop,
  onSkipStop,
}: EtaDisplayProps) {
  const trafficEtaSeconds = useNavigationStore((s) => s.trafficEtaSeconds);
  const freeFlowEtaSeconds = useNavigationStore((s) => s.freeFlowEtaSeconds);
  const trafficMatchRatio = useNavigationStore((s) => s.trafficMatchRatio);
  const activeRoute = useNavigationStore((s) => s.activeRoute);
  const normalizedSegments = useTrafficStore((s) => s.normalizedSegments);

  // Compute overall traffic color from segments along the route. The scan is
  // memoised on (geometry, segments identity) and shared with the map layer and
  // the CarPlay bridge, so switching screens or re-rendering costs nothing.
  const activeGeometry = activeRoute?.geometry ?? '';
  const etaColor = useMemo(() => {
    if (activeGeometry.length === 0 || normalizedSegments.length === 0) return ETA_COLOR_GREEN;
    return getRouteTrafficColor(activeGeometry, normalizedSegments).color;
  }, [activeGeometry, normalizedSegments]);

  // Route-wide traffic factor (live ÷ free-flow), reused to adjust the next
  // leg's ETA with the same data that drives the whole-trip estimate.
  const trafficScale =
    trafficEtaSeconds != null && activeRoute != null && activeRoute.summary.durationSeconds > 0
      ? trafficEtaSeconds / activeRoute.summary.durationSeconds
      : null;

  // The store's traffic ETA is the whole route. Pricing the remaining road with
  // the same readings — instead of scaling the whole-trip number by the
  // remaining-distance fraction — is what keeps the countdown honest: with a
  // 3 km jam two thirds of the way along, linear scaling under-reported the last
  // stretch by up to 40 % and the number dropped while the driver approached the
  // jam. Recomputed at most every 100 m of travel.
  const totalMeters = activeRoute?.summary.distanceMeters ?? 0;
  const remainingMeters = remainingDistanceMeters ?? totalMeters;
  const completedMeters = Math.max(0, Math.min(totalMeters, totalMeters - remainingMeters));
  const completedBucket = Math.floor(completedMeters / 100) * 100;
  const stopBucket =
    nextStop?.distanceMeters != null ? Math.ceil(nextStop.distanceMeters / 100) * 100 : 0;

  const routeTraffic = useMemo(() => {
    if (activeRoute == null || normalizedSegments.length === 0) return null;
    return {
      remaining: computeRemainingTrafficEta(activeRoute, normalizedSegments, completedBucket),
      stop:
        stopBucket > 0
          ? computeRouteTrafficEta(activeRoute, normalizedSegments, {
              fromMeters: completedBucket,
              toMeters: completedBucket + stopBucket,
            })
          : null,
    };
    // Keyed on the 100 m buckets (not on `nextStop` identity) so a re-render
    // does not re-price the route; both calls walk every segment.
  }, [activeRoute, normalizedSegments, completedBucket, stopBucket]);

  // Without any traffic readings the only figure available is the provider's
  // whole-route estimate, so fall back to the distance fraction.
  const progress = totalMeters > 0 ? Math.min(1, Math.max(0, remainingMeters / totalMeters)) : 0;
  const scaledTrafficEta =
    trafficEtaSeconds == null || activeRoute == null
      ? null
      : routeTraffic != null
        ? Math.round(routeTraffic.remaining.totalSeconds)
        : Math.round(progress * trafficEtaSeconds);
  const remainingFreeFlowEta = routeTraffic?.remaining.freeFlowTotalSeconds ?? null;

  // When an intermediate stop is pending the big number counts down to it;
  // otherwise (single-destination route, or the stop was skipped) it shows the
  // whole trip. Either way the whole-trip figure stays visible beside it.
  const showingNextStop = nextStop != null;
  const tripEta = scaledTrafficEta ?? etaSeconds;
  const displayEta = showingNextStop
    ? routeTraffic?.stop != null
      ? Math.round(routeTraffic.stop.totalSeconds)
      : trafficScale != null
        ? Math.round(nextStop.etaSeconds * trafficScale)
        : nextStop.etaSeconds
    : tripEta;
  const displayDistance = showingNextStop ? nextStop.distanceMeters : remainingDistanceMeters;

  if (displayEta == null) return null;

  const arrival = new Date(Date.now() + displayEta * 1000);
  const arrivalStr = arrival.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const tripArrivalStr =
    tripEta != null
      ? new Date(Date.now() + tripEta * 1000).toLocaleTimeString([], {
          hour: 'numeric',
          minute: '2-digit',
        })
      : null;
  // "Live traffic" is a claim about the data, not about the number existing:
  // with nothing matched the ETA is the router's own free-flow estimate and
  // must not be presented as traffic-aware.
  const isTrafficAdjusted =
    (showingNextStop ? trafficScale != null : scaledTrafficEta != null) &&
    (trafficMatchRatio ?? 0) > 0;
  const delaySecs =
    !showingNextStop && isTrafficAdjusted
      ? Math.max(
          0,
          Math.round(displayEta - (remainingFreeFlowEta ?? freeFlowEtaSeconds ?? displayEta)),
        )
      : 0;

  const nextStopSuffix = showingNextStop ? ` to ${nextStop.name}` : '';
  const tripSuffix =
    showingNextStop && tripEta != null
      ? `, whole trip ${formatDuration(tripEta)}${tripArrivalStr ? ` arriving ${tripArrivalStr}` : ''}`
      : '';

  return (
    <View
      style={styles.container}
      accessibilityRole="summary"
      accessibilityLabel={`ETA ${formatDuration(displayEta)}${nextStopSuffix}${displayDistance != null ? `, ${formatDistance(displayDistance)}` : ''}, arriving at ${arrivalStr}${tripSuffix}`}
    >
      {showingNextStop && (
        <View style={styles.nextStopRow}>
          <Ionicons name="flag-outline" size={14} color={nav.warning} />
          <Text style={styles.nextStopLabel} numberOfLines={1}>
            Next · {nextStop.name}
          </Text>
          {onSkipStop && (
            <TouchableOpacity
              onPress={onSkipStop}
              style={styles.skipStopBtn}
              activeOpacity={0.7}
              accessibilityLabel="Skip stop"
              accessibilityHint="Skip the next waypoint and continue to the following stop"
              accessibilityRole="button"
            >
              <Text style={styles.skipStopText}>Skip</Text>
            </TouchableOpacity>
          )}
        </View>
      )}
      <View style={styles.mainRow}>
        <View style={styles.info}>
          <View style={styles.etaRow}>
            <Text
              style={[styles.eta, { color: etaColor }]}
              numberOfLines={1}
              adjustsFontSizeToFit
              minimumFontScale={0.6}
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
            >
              {formatDuration(displayEta)}
            </Text>
            {showingNextStop && tripEta != null && (
              <View
                style={styles.tripBlock}
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
              >
                <Text style={styles.tripLabel} numberOfLines={1}>
                  Trip
                </Text>
                <Text style={styles.tripValue} numberOfLines={1}>
                  {formatDuration(tripEta)}
                </Text>
                {tripArrivalStr != null && (
                  <Text style={styles.tripArrival} numberOfLines={1}>
                    {tripArrivalStr}
                  </Text>
                )}
              </View>
            )}
          </View>
          <Text
            style={styles.sub}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
          >
            {displayDistance != null ? `${formatDistance(displayDistance)} · ` : ''}
            {arrivalStr}
            {isTrafficAdjusted ? ' · Live traffic' : ''}
            {delaySecs > 60 ? ` (+${Math.round(delaySecs / 60)} min delay)` : ''}
          </Text>
        </View>
        <View style={styles.buttons}>
          {onAddDestination && (
            <TouchableOpacity
              style={styles.addDestBtn}
              onPress={onAddDestination}
              activeOpacity={0.85}
              accessibilityLabel="Add stop"
              accessibilityHint="Add an intermediate destination to your route"
              accessibilityRole="button"
            >
              <View style={styles.addDestIconContainer}>
                <Ionicons name="location-outline" size={18} color={nav.textPrimary} />
                <View style={styles.addDestPlusBadge}>
                  <Ionicons name="add" size={10} color={nav.textPrimary} />
                </View>
              </View>
            </TouchableOpacity>
          )}
          <TouchableOpacity
            style={styles.shareBtn}
            onPress={async () => {
              const dest = destinationName ?? 'destination';
              const arrival = new Date(Date.now() + (tripEta ?? displayEta ?? 0) * 1000);
              const arrivalStr = arrival.toLocaleTimeString([], {
                hour: 'numeric',
                minute: '2-digit',
              });
              try {
                await Share.share({
                  message: `I'm navigating to ${dest} — arriving around ${arrivalStr}`,
                });
              } catch {
                // User cancelled
              }
            }}
            activeOpacity={0.85}
            accessibilityLabel="Share trip"
            accessibilityHint="Share your destination and ETA"
            accessibilityRole="button"
          >
            <Ionicons name="share-outline" size={18} color={nav.textPrimary} />
          </TouchableOpacity>
          {onExit && (
            <TouchableOpacity
              style={styles.exitBtn}
              onPress={onExit}
              activeOpacity={0.85}
              accessibilityLabel="Exit navigation"
              accessibilityHint="End turn-by-turn navigation"
              accessibilityRole="button"
            >
              <Text style={styles.exitText}>Exit</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    paddingHorizontal: 20,
    paddingTop: 4,
    paddingBottom: 16,
  },
  nextStopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 4,
  },
  nextStopLabel: {
    flex: 1,
    color: nav.textPrimary,
    fontSize: 13,
    fontWeight: '600',
  },
  skipStopBtn: {
    paddingVertical: 2,
    paddingHorizontal: 8,
    borderRadius: 999,
    overflow: 'hidden',
    borderCurve: 'continuous',
  },
  skipStopText: {
    color: nav.accent,
    fontSize: 13,
    fontWeight: '600',
  },
  mainRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  info: {
    flex: 1,
  },
  etaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  eta: {
    // Tabular figures keep the countdown from jittering as the digits change.
    fontVariant: ['tabular-nums'],
    fontSize: 34,
    fontWeight: '700',
    color: ETA_COLOR_GREEN,
    lineHeight: 38,
    flexShrink: 1,
  },
  /** Whole-trip ETA beside the next-stop countdown. */
  tripBlock: {
    paddingLeft: 10,
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderLeftColor: 'rgba(255,255,255,0.18)',
  },
  tripLabel: {
    color: nav.textMuted,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
  },
  tripValue: {
    color: nav.textPrimary,
    fontSize: 17,
    fontWeight: '700',
    lineHeight: 21,
    fontVariant: ['tabular-nums'],
  },
  tripArrival: {
    color: nav.textMuted,
    fontSize: 11,
    marginTop: 1,
    fontVariant: ['tabular-nums'],
  },
  sub: {
    fontSize: 16,
    color: nav.textSecondary,
    marginTop: 3,
  },
  buttons: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  shareBtn: {
    width: 44,
    height: 44,
    borderRadius: 999,
    backgroundColor: nav.control,
    justifyContent: 'center',
    alignItems: 'center',
  },
  addDestBtn: {
    width: 44,
    height: 44,
    borderRadius: 999,
    backgroundColor: nav.control,
    justifyContent: 'center',
    alignItems: 'center',
  },
  addDestIconContainer: {
    position: 'relative',
    justifyContent: 'center',
    alignItems: 'center',
    width: 22,
    height: 22,
  },
  addDestPlusBadge: {
    position: 'absolute',
    bottom: -2,
    right: -4,
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: nav.accent,
    justifyContent: 'center',
    alignItems: 'center',
  },
  exitBtn: {
    backgroundColor: nav.danger,
    paddingHorizontal: 26,
    paddingVertical: 14,
    borderRadius: 999,
  },
  exitText: {
    fontSize: 16,
    fontWeight: '700',
    color: nav.textPrimary,
  },
});
