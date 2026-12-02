/**
 * Why a place matched.
 *
 * The score alone invites the question "why?", and a rating-style number with
 * no explanation is exactly the kind of opaque personalisation this app should
 * not ship. Every scored facet is listed with the place's own data as the
 * reason, ordered best-first, with unknown facets kept at the bottom and
 * labelled as missing data rather than as a miss.
 */

import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import type { MatchDomainDefinition, MatchVibeId, PlaceMatchResult } from '../../models/match';
import { MATCH_BAND_LABELS, MIN_KNOWN_FACETS } from '../../services/match/matchScore';
import { useTheme } from '../../contexts/ThemeContext';
import { borderRadius, spacing } from '../../constants/theme';
import { VibeSelector } from './VibeSelector';

export interface MatchBreakdownProps {
  domain: MatchDomainDefinition;
  vibeId: MatchVibeId;
  result: PlaceMatchResult;
  onVibeChange?: (vibeId: MatchVibeId) => void;
  onEditPreferences?: () => void;
}

function iconFor(compatibility: number | null): {
  name: string;
  colorKey: 'success' | 'warning' | 'error' | 'textSecondary';
} {
  if (compatibility == null) return { name: 'help-circle-outline', colorKey: 'textSecondary' };
  if (compatibility >= 0.99) return { name: 'checkmark-circle', colorKey: 'success' };
  if (compatibility > 0) return { name: 'remove-circle', colorKey: 'warning' };
  return { name: 'close-circle', colorKey: 'error' };
}

export function MatchBreakdown({
  domain,
  vibeId,
  result,
  onVibeChange,
  onEditPreferences,
}: MatchBreakdownProps) {
  const { colors } = useTheme();
  const vibe = domain.vibes.find((candidate) => candidate.id === vibeId);
  const scored = result.facets.filter((facet) => facet.compatibility != null);
  const unknown = result.facets.filter((facet) => facet.compatibility == null);

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Ionicons name={domain.icon as never} size={20} color={colors.primary} />
        <Text style={[styles.title, { color: colors.text }]}>
          {result.score == null
            ? 'Not enough data yet'
            : `${result.score}% ${MATCH_BAND_LABELS[result.band ?? 'fair'].toLowerCase()}`}
        </Text>
      </View>
      <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
        {result.score == null
          ? `A match score needs at least ${MIN_KNOWN_FACETS} of your preferences to be checkable here — ${scored.length} can be.`
          : `${scored.length} of your ${result.facets.length} preferences could be checked against this place${
              vibe && vibe.id !== 'everyday' ? ` for ${vibe.label.toLowerCase()}` : ''
            }.`}
      </Text>

      {onVibeChange ? (
        <View style={styles.vibe}>
          <VibeSelector domain={domain} vibeId={vibeId} onChange={onVibeChange} label="Occasion" />
        </View>
      ) : null}

      <View style={styles.rows}>
        {[...scored, ...unknown].map((facet) => {
          const icon = iconFor(facet.compatibility);
          return (
            <View key={facet.facetId} style={styles.row}>
              <Ionicons name={icon.name as never} size={18} color={colors[icon.colorKey]} />
              <View style={styles.rowText}>
                <Text style={[styles.rowLabel, { color: colors.text }]}>{facet.label}</Text>
                <Text style={[styles.rowReason, { color: colors.textSecondary }]}>
                  {facet.reason}
                </Text>
              </View>
            </View>
          );
        })}
      </View>

      <Text style={[styles.footnote, { color: colors.textSecondary }]}>
        {unknown.length > 0
          ? 'Items marked with a question mark are unknown for this place, so they are left out of the score.'
          : 'Scored from this place’s own listing data.'}
      </Text>

      {onEditPreferences ? (
        <Text
          style={[styles.link, { color: colors.primary }]}
          accessibilityRole="button"
          onPress={onEditPreferences}
        >
          Edit {domain.label.toLowerCase()} preferences
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    paddingBottom: spacing.sm,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
  },
  title: {
    fontSize: 20,
    fontWeight: '700',
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 18,
    marginTop: spacing.xs,
  },
  vibe: {
    marginTop: spacing.md,
  },
  rows: {
    marginTop: spacing.md,
    gap: spacing.sm,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    backgroundColor: 'rgba(118,118,128,0.08)',
    borderRadius: borderRadius.md,
    paddingVertical: 10,
    paddingHorizontal: spacing.md,
  },
  rowText: {
    flex: 1,
  },
  rowLabel: {
    fontSize: 14,
    fontWeight: '600',
  },
  rowReason: {
    fontSize: 12,
    lineHeight: 17,
    marginTop: 1,
  },
  footnote: {
    fontSize: 11,
    lineHeight: 15,
    marginTop: spacing.sm,
  },
  link: {
    fontSize: 14,
    fontWeight: '600',
    marginTop: spacing.md,
  },
});
