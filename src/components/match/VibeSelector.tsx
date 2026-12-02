/**
 * Vibe chips for a match domain.
 *
 * A vibe is a different target profile over the same facets — "quick bite"
 * reweights price and takeaway, "special occasion" reweights reservation and
 * cuisine — so switching vibes must be obvious and cheap. Restaurant is the
 * only domain with more than one today, and this component renders nothing
 * when there is nothing to switch.
 */

import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import type { MatchDomainDefinition, MatchVibeId } from '../../models/match';
import { useTheme } from '../../contexts/ThemeContext';
import { borderRadius, spacing } from '../../constants/theme';

export interface VibeSelectorProps {
  domain: MatchDomainDefinition | null;
  vibeId: MatchVibeId;
  onChange: (vibeId: MatchVibeId) => void;
  /** Accessible group name, e.g. "Occasion". */
  label?: string;
  /** Hide the leading caption. */
  hideCaption?: boolean;
}

export function VibeSelector({ domain, vibeId, onChange, label, hideCaption }: VibeSelectorProps) {
  const { colors, isDark } = useTheme();
  if (!domain || domain.vibes.length < 2) return null;

  return (
    <View>
      {hideCaption ? null : (
        <Text style={[styles.caption, { color: colors.textSecondary }]}>{label ?? 'Occasion'}</Text>
      )}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.row}
        accessibilityRole="radiogroup"
        accessibilityLabel={label ?? 'Occasion'}
      >
        {domain.vibes.map((vibe) => {
          const selected = vibe.id === vibeId;
          const background = selected
            ? isDark
              ? 'rgba(10,132,255,0.28)'
              : 'rgba(0,122,255,0.14)'
            : isDark
              ? 'rgba(118,118,128,0.24)'
              : 'rgba(118,118,128,0.12)';
          const tint = selected ? colors.primary : colors.textSecondary;
          return (
            <Pressable
              key={vibe.id}
              onPress={() => onChange(vibe.id)}
              accessibilityRole="radio"
              accessibilityState={{ selected }}
              accessibilityLabel={vibe.label}
              accessibilityHint={vibe.tagline}
              style={[styles.chip, { backgroundColor: background }]}
            >
              <Ionicons name={vibe.icon as never} size={14} color={tint} />
              <Text style={[styles.chipLabel, { color: tint }]} numberOfLines={1}>
                {vibe.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  caption: {
    fontSize: 12,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
    marginBottom: spacing.xs,
    marginLeft: 2,
  },
  row: {
    gap: spacing.sm,
    paddingRight: spacing.sm,
  },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    minHeight: 34,
    borderRadius: borderRadius.control,
  },
  chipLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
});
