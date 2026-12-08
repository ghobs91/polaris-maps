import React, { useMemo } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useNavigationStore } from '../../stores/navigationStore';
import { useTrafficStore } from '../../stores/trafficStore';
import { computeRemainingTrafficEta } from '../../utils/etaCalculator';
import { MAX_FONT_SCALE_CHROME } from '../../constants/a11y';

/**
 * Developer-mode readout of the traffic ETA, mounted beside the map's traffic
 * badge while driving.
 *
 * An ETA that is too short cannot be told apart from a correct one by looking at
 * the number, so the inputs are shown: the whole-trip traffic figure against its
 * free-flow baseline, how much of the route actually matched a reading (a low
 * value means the ETA is mostly free flow, not traffic), and the remaining-route
 * figure the HUD is currently showing. This is the evidence a real drive needs.
 *
 * The remaining figure is computed the same way `EtaDisplay` computes it —
 * through `computeRemainingTrafficEta`, bucketed per 100 m of travel — so the
 * two can never disagree about the same route.
 */
export function EtaTrafficDiagnostic() {
  const activeRoute = useNavigationStore((s) => s.activeRoute);
  const trafficEtaSeconds = useNavigationStore((s) => s.trafficEtaSeconds);
  const freeFlowEtaSeconds = useNavigationStore((s) => s.freeFlowEtaSeconds);
  const matchRatio = useNavigationStore((s) => s.trafficMatchRatio);
  const remainingDistanceMeters = useNavigationStore((s) => s.remainingDistanceMeters);
  const normalizedSegments = useTrafficStore((s) => s.normalizedSegments);

  const totalMeters = activeRoute?.summary.distanceMeters ?? 0;
  const remainingMeters = remainingDistanceMeters ?? totalMeters;
  const completedBucket = Math.floor(Math.max(0, totalMeters - remainingMeters) / 100) * 100;
  const hasSegments = normalizedSegments.length > 0;

  const remaining = useMemo(() => {
    if (activeRoute == null || !hasSegments) return null;
    return computeRemainingTrafficEta(activeRoute, normalizedSegments, completedBucket);
  }, [activeRoute, normalizedSegments, hasSegments, completedBucket]);

  if (activeRoute == null || trafficEtaSeconds == null) return null;

  const minutes = (seconds: number) => `${Math.round(seconds / 60)}m`;
  const matchedPct = Math.round((matchRatio ?? 0) * 100);

  return (
    <View style={styles.badge} accessibilityRole="text">
      <Text style={styles.text} maxFontSizeMultiplier={MAX_FONT_SCALE_CHROME}>
        {`trip ${minutes(trafficEtaSeconds)} vs free flow ${
          freeFlowEtaSeconds != null ? minutes(freeFlowEtaSeconds) : '—'
        }`}
      </Text>
      <Text style={styles.detail} maxFontSizeMultiplier={MAX_FONT_SCALE_CHROME}>
        {remaining != null
          ? `left ${minutes(remaining.totalSeconds)} vs free flow ${minutes(
              remaining.freeFlowTotalSeconds,
            )}`
          : 'left — (no readings)'}
      </Text>
      <Text style={styles.detail} maxFontSizeMultiplier={MAX_FONT_SCALE_CHROME}>
        {`${matchedPct}% of route matched · ${normalizedSegments.length} readings`}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    alignItems: 'flex-start',
    alignSelf: 'flex-start',
    backgroundColor: 'rgba(28,28,30,0.82)',
    borderRadius: 12,
    paddingVertical: 4,
    paddingHorizontal: 10,
    gap: 1,
  },
  text: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '600',
  },
  detail: {
    color: '#A1A1AA',
    fontSize: 10,
    lineHeight: 13,
  },
});
