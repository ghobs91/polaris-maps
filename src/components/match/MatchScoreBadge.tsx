/**
 * The match score pill.
 *
 * One component renders the score everywhere (map sheet, place detail, search
 * row) so the number, its colour and its explanation can never disagree.
 *
 * A place that cannot be scored renders nothing at all — no empty pill, no
 * "no score" placeholder. The absence is the message; the surfaces hide their
 * whole match block so there is never a label without a number behind it.
 */

import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type {
  MatchBand,
  MatchDomainDefinition,
  MatchVibeId,
  PlaceMatchResult,
} from '../../models/match';
import { MATCH_BAND_LABELS } from '../../services/match/matchScore';
import { useTheme } from '../../contexts/ThemeContext';
import { borderRadius } from '../../constants/theme';

export interface MatchScoreBadgeProps {
  domain: MatchDomainDefinition | null;
  vibeId: MatchVibeId;
  result: PlaceMatchResult | null;
  onPress?: () => void;
  /** Smaller type for list rows. */
  compact?: boolean;
  /** Show the vibe label next to the score ("Quick bite"). */
  showVibe?: boolean;
}

type Tone = 'great' | 'good' | 'fair' | 'poor' | 'muted';

function toneFor(band: MatchBand | null): Tone {
  if (!band) return 'muted';
  return band;
}

/** A one-line accessibility description of the score. */
export function describeMatchForAccessibility(
  result: PlaceMatchResult | null,
  vibeLabel?: string,
): string | null {
  if (!result) return null;
  if (result.score == null) {
    return `Match score unavailable — not enough data about this place${
      vibeLabel ? ` for ${vibeLabel.toLowerCase()}` : ''
    }`;
  }
  const band = MATCH_BAND_LABELS[result.band ?? 'fair'].toLowerCase();
  return `Match score ${result.score} percent, ${band}${vibeLabel ? ` for ${vibeLabel.toLowerCase()}` : ''}`;
}

export function MatchScoreBadge({
  domain,
  vibeId,
  result,
  onPress,
  compact = false,
  showVibe = false,
}: MatchScoreBadgeProps) {
  const { colors, isDark } = useTheme();
  if (!domain || !result || result.score == null) return null;

  const tone = toneFor(result.band);
  const toneColor =
    tone === 'great'
      ? colors.success
      : tone === 'good'
        ? colors.primary
        : tone === 'fair'
          ? colors.warning
          : tone === 'poor'
            ? colors.error
            : colors.textSecondary;

  const vibe = domain.vibes.find((candidate) => candidate.id === vibeId);
  const showVibeLabel = showVibe && vibe != null && vibeId !== 'everyday';

  const content = (
    <View
      style={[
        styles.pill,
        compact && styles.pillCompact,
        { backgroundColor: isDark ? `${toneColor}2E` : `${toneColor}1F` },
      ]}
    >
      <Text
        style={[styles.score, compact && styles.scoreCompact, { color: toneColor }]}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
      >
        {result.score}%
      </Text>
      <Text style={[styles.label, compact && styles.labelCompact, { color: toneColor }]}>
        match
        {showVibeLabel ? ` · ${vibe.label}` : ''}
      </Text>
    </View>
  );

  const accessibilityLabel =
    describeMatchForAccessibility(result, showVibeLabel ? vibe?.label : undefined) ??
    MATCH_BAND_LABELS[result.band ?? 'fair'];

  if (!onPress) {
    return (
      <View accessible accessibilityLabel={accessibilityLabel}>
        {content}
      </View>
    );
  }

  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityHint="Shows why this place matches your preferences"
      hitSlop={8}
    >
      {content}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pill: {
    flexDirection: 'row',
    alignItems: 'baseline',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: borderRadius.control,
    alignSelf: 'flex-start',
  },
  pillCompact: {
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  score: {
    fontSize: 15,
    fontWeight: '600',
  },
  scoreCompact: {
    fontSize: 13,
  },
  label: {
    fontSize: 12,
    fontWeight: '500',
    marginLeft: 4,
  },
  labelCompact: {
    fontSize: 11,
  },
});
