/**
 * Preference editor for one match domain and scope.
 *
 * The same component powers the onboarding questions and the settings editor:
 * onboarding passes `facetIds` to shorten the list, settings shows everything.
 * Questions are phrased as the user's own taste ("Which cuisines do you look
 * for?") because the answer is scored, not stored as a fact about a place.
 */

import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { MatchDomainId, MatchFacetDefinition, MatchVibeId } from '../../models/match';
import { EVERYDAY_VIBE, getMatchDomain } from '../../services/match/matchCatalog';
import { useDomainVibe, useMatchPreferenceStore } from '../../stores/matchPreferenceStore';
import { useTheme } from '../../contexts/ThemeContext';
import { borderRadius, spacing } from '../../constants/theme';
import { VibeSelector } from './VibeSelector';

export interface PreferenceEditorProps {
  domainId: MatchDomainId;
  /**
   * Scope being edited. When omitted the editor keeps the scope itself,
   * starting from the vibe the user last picked for this domain.
   */
  scopeId?: MatchVibeId;
  onScopeChange?: (scopeId: MatchVibeId) => void;
  /** Show the vibe chips above the questions. */
  showScopeTabs?: boolean;
  /** Restrict to a subset of facets (onboarding asks fewer questions). */
  facetIds?: string[];
  /** Render without the domain heading (caller supplies its own). */
  hideHeading?: boolean;
}

interface ChipProps {
  label: string;
  hint?: string;
  selected: boolean;
  role: 'radio' | 'checkbox';
  onPress: () => void;
}

function OptionChip({ label, hint, selected, role, onPress }: ChipProps) {
  const { colors, isDark } = useTheme();
  const background = selected
    ? isDark
      ? 'rgba(10,132,255,0.30)'
      : 'rgba(0,122,255,0.14)'
    : isDark
      ? 'rgba(118,118,128,0.22)'
      : 'rgba(118,118,128,0.10)';
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole={role}
      accessibilityState={role === 'radio' ? { selected } : { checked: selected }}
      accessibilityLabel={hint ? `${label}, ${hint}` : label}
      style={[styles.chip, { backgroundColor: background }]}
    >
      <Text style={[styles.chipLabel, { color: selected ? colors.primary : colors.text }]}>
        {label}
      </Text>
    </Pressable>
  );
}

function FacetQuestion({
  facet,
  values,
  onToggle,
}: {
  facet: MatchFacetDefinition;
  values: string[];
  onToggle: (value: string) => void;
}) {
  const { colors } = useTheme();
  const role = facet.kind === 'flag' || facet.kind === 'single' ? 'radio' : 'checkbox';
  return (
    <View style={styles.facet}>
      <Text style={[styles.question, { color: colors.text }]}>{facet.question}</Text>
      <View style={styles.chips}>
        {facet.options.map((option) => (
          <OptionChip
            key={option.id}
            label={option.label}
            hint={option.hint}
            selected={values.includes(option.id)}
            role={role}
            onPress={() => onToggle(option.id)}
          />
        ))}
      </View>
    </View>
  );
}

export function PreferenceEditor({
  domainId,
  scopeId,
  onScopeChange,
  showScopeTabs = false,
  facetIds,
  hideHeading = false,
}: PreferenceEditorProps) {
  const { colors } = useTheme();
  const domain = getMatchDomain(domainId);
  const preferences = useMatchPreferenceStore((state) => state.preferences);
  const toggleFacetOption = useMatchPreferenceStore((state) => state.toggleFacetOption);
  const copyEverydayToVibe = useMatchPreferenceStore((state) => state.copyEverydayToVibe);
  const setDomainVibe = useMatchPreferenceStore((state) => state.setDomainVibe);
  const storedVibe = useDomainVibe(domainId);
  const [ownScope, setOwnScope] = useState<MatchVibeId>(scopeId ?? storedVibe);
  const activeScope = scopeId ?? ownScope;

  const facets = facetIds
    ? domain.facets.filter((facet) => facetIds.includes(facet.id))
    : domain.facets.filter((facet) => !facet.vibes || facet.vibes.includes(activeScope));
  const scopeValues = preferences[domainId]?.[activeScope] ?? {};
  const scopeIsEmpty = Object.values(scopeValues).every((values) => values.length === 0);

  const handleScopeChange = (next: MatchVibeId) => {
    setOwnScope(next);
    setDomainVibe(domainId, next);
    onScopeChange?.(next);
  };

  return (
    <View style={styles.container}>
      {hideHeading ? null : (
        <View style={styles.heading}>
          <Text style={[styles.domainLabel, { color: colors.text }]}>{domain.label}</Text>
          <Text style={[styles.domainDescription, { color: colors.textSecondary }]}>
            {domain.description}
          </Text>
        </View>
      )}

      {showScopeTabs ? (
        <View style={styles.vibes}>
          <VibeSelector
            domain={domain}
            vibeId={activeScope}
            onChange={handleScopeChange}
            label="Vibe"
          />
        </View>
      ) : null}

      {activeScope !== EVERYDAY_VIBE.id && scopeIsEmpty ? (
        <Pressable
          onPress={() => copyEverydayToVibe(domainId, activeScope)}
          accessibilityRole="button"
          style={[styles.copyRow, { backgroundColor: 'rgba(118,118,128,0.10)' }]}
        >
          <Text style={[styles.copyLabel, { color: colors.primary }]}>
            Use my everyday {domain.label.toLowerCase()} preferences
          </Text>
        </Pressable>
      ) : null}

      {facets.map((facet) => (
        <FacetQuestion
          key={facet.id}
          facet={facet}
          values={scopeValues[facet.id] ?? []}
          onToggle={(value) => toggleFacetOption(domainId, activeScope, facet.id, value)}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: spacing.md,
  },
  heading: {
    gap: 2,
  },
  domainLabel: {
    fontSize: 17,
    fontWeight: '700',
  },
  domainDescription: {
    fontSize: 13,
    lineHeight: 18,
  },
  vibes: {
    marginBottom: spacing.xs,
  },
  facet: {
    gap: spacing.sm,
  },
  question: {
    fontSize: 14,
    fontWeight: '600',
  },
  chips: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.sm,
  },
  chip: {
    paddingHorizontal: 12,
    minHeight: 34,
    justifyContent: 'center',
    borderRadius: borderRadius.control,
  },
  chipLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  copyRow: {
    borderRadius: borderRadius.md,
    paddingVertical: 10,
    paddingHorizontal: spacing.md,
  },
  copyLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
});
