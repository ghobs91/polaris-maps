/**
 * Onboarding questions for the match score.
 *
 * Kept deliberately short. The user picks which kinds of places they want
 * scored, answers the short facet list for each, and — for restaurants only —
 * answers the two-or-three extra questions that each occasion needs. Everything
 * here is optional: skipping leaves the score off rather than guessing.
 */

import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import type { MatchDomainId, MatchVibeId } from '../../models/match';
import { MATCH_DOMAINS, getMatchDomain } from '../../services/match/matchCatalog';
import { useTheme } from '../../contexts/ThemeContext';
import { borderRadius, spacing } from '../../constants/theme';
import { PreferenceEditor } from './PreferenceEditor';
import { VibeSelector } from './VibeSelector';

const RESTAURANT_VIBE_SCOPES: MatchVibeId[] = ['quick_bite', 'special_occasion', 'group_fun'];

export interface MatchPreferencesStepProps {
  /** Domains pre-selected before the user touches anything. */
  initialDomains?: MatchDomainId[];
}

export function MatchPreferencesStep({
  initialDomains = ['restaurant'],
}: MatchPreferencesStepProps) {
  const { colors, isDark } = useTheme();
  const [selected, setSelected] = useState<MatchDomainId[]>(initialDomains);
  const [restaurantVibe, setRestaurantVibe] = useState<MatchVibeId>('quick_bite');

  const toggleDomain = (domainId: MatchDomainId) => {
    setSelected((current) =>
      current.includes(domainId)
        ? current.filter((entry) => entry !== domainId)
        : [...current, domainId],
    );
  };

  const orderedSelection = MATCH_DOMAINS.filter((domain) => selected.includes(domain.id));

  return (
    <View style={styles.container}>
      <Text style={[styles.title, { color: colors.text }]}>What do you usually like?</Text>
      <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
        Pick the kinds of places you want matched. We compare each place’s own listing data —
        cuisine, price range, amenities — against these answers. Nothing leaves your device.
      </Text>

      <View style={styles.domainChips}>
        {MATCH_DOMAINS.map((domain) => {
          const active = selected.includes(domain.id);
          return (
            <Pressable
              key={domain.id}
              onPress={() => toggleDomain(domain.id)}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: active }}
              accessibilityLabel={domain.label}
              style={[
                styles.domainChip,
                {
                  backgroundColor: active
                    ? isDark
                      ? 'rgba(10,132,255,0.30)'
                      : 'rgba(0,122,255,0.14)'
                    : isDark
                      ? 'rgba(118,118,128,0.22)'
                      : 'rgba(118,118,128,0.10)',
                },
              ]}
            >
              <Ionicons
                name={domain.icon as never}
                size={16}
                color={active ? colors.primary : colors.textSecondary}
              />
              <Text
                style={[styles.domainChipLabel, { color: active ? colors.primary : colors.text }]}
              >
                {domain.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {orderedSelection.length === 0 ? (
        <Text style={[styles.empty, { color: colors.textSecondary }]}>
          No categories selected — you can set this up later in Settings.
        </Text>
      ) : null}

      {orderedSelection.map((domain) => (
        <View key={domain.id} style={styles.section}>
          <PreferenceEditor domainId={domain.id} facetIds={domain.onboardingFacets} hideHeading />
          {domain.id === 'restaurant' ? (
            <View style={styles.vibeBlock}>
              <Text style={[styles.vibeCaption, { color: colors.text }]}>
                When you’re in the mood for something specific
              </Text>
              <Text style={[styles.vibeSubcaption, { color: colors.textSecondary }]}>
                These change the score for the same place — a quick bite and a special occasion ask
                different things of it.
              </Text>
              <VibeSelector
                domain={getMatchDomain('restaurant')}
                vibeId={restaurantVibe}
                onChange={setRestaurantVibe}
                label="Occasion"
              />
              <PreferenceEditor
                domainId="restaurant"
                scopeId={restaurantVibe}
                facetIds={
                  RESTAURANT_VIBE_SCOPES.includes(restaurantVibe)
                    ? (getMatchDomain('restaurant').vibeOnboardingFacets?.[restaurantVibe] ??
                      domain.onboardingFacets)
                    : domain.onboardingFacets
                }
                hideHeading
              />
            </View>
          ) : null}
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: spacing.lg,
  },
  title: {
    fontSize: 24,
    fontWeight: '700',
  },
  subtitle: {
    fontSize: 14,
    lineHeight: 20,
    marginTop: -spacing.sm,
  },
  domainChips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  domainChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    minHeight: 38,
    borderRadius: borderRadius.control,
  },
  domainChipLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  empty: {
    fontSize: 13,
    fontStyle: 'italic',
  },
  section: {
    gap: spacing.md,
    paddingTop: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(118,118,128,0.24)',
  },
  vibeBlock: {
    gap: spacing.sm,
    marginTop: spacing.xs,
  },
  vibeCaption: {
    fontSize: 15,
    fontWeight: '600',
  },
  vibeSubcaption: {
    fontSize: 12,
    lineHeight: 17,
    marginBottom: spacing.xs,
  },
});
