import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Stack } from 'expo-router';

import { ErrorBoundary } from '../../src/components/common';
import { PreferenceEditor } from '../../src/components/match/PreferenceEditor';
import { MATCH_DOMAINS } from '../../src/services/match/matchCatalog';
import {
  countConfiguredFacets,
  configuredDomains,
} from '../../src/services/match/preferenceDocument';
import { useMatchPreferenceStore } from '../../src/stores/matchPreferenceStore';
import { useTheme } from '../../src/contexts/ThemeContext';
import { borderRadius, spacing, typography } from '../../src/constants/theme';
import type { MatchDomainId, MatchVibeId } from '../../src/models/match';

/**
 * Preference editor for the match score.
 *
 * One page, one domain at a time: the domain list shows what is configured, and
 * opening a domain shows its facets for the everyday scope plus a vibe switcher
 * for the domains that have occasions. Preferences are optional everywhere —
 * with none set, no score is shown rather than a default one.
 */
export default function MatchPreferencesScreen() {
  const { colors, isDark } = useTheme();
  const preferences = useMatchPreferenceStore((state) => state.preferences);
  const onboarded = useMatchPreferenceStore((state) => state.onboarded);
  const markOnboarded = useMatchPreferenceStore((state) => state.markOnboarded);
  const resetPreferences = useMatchPreferenceStore((state) => state.resetPreferences);
  const [selected, setSelected] = useState<MatchDomainId | null>(null);
  const [scope, setScope] = useState<MatchVibeId>('everyday');
  const configured = configuredDomains(preferences);

  const surface = isDark ? '#1C1C1E' : '#FFFFFF';

  return (
    <ErrorBoundary>
      <Stack.Screen options={{ title: 'Match preferences' }} />
      <ScrollView
        style={{ flex: 1, backgroundColor: colors.background }}
        contentContainerStyle={styles.content}
      >
        <Text style={[styles.intro, { color: colors.textSecondary }]}>
          Places are scored against these answers using each place’s own listing data — cuisine,
          price range, amenities. Nothing leaves your device, and any question you skip simply isn’t
          scored.
        </Text>

        {selected == null ? (
          <View style={[styles.group, { backgroundColor: surface }]}>
            {MATCH_DOMAINS.map((domain, index) => {
              const count = countConfiguredFacets(preferences, domain.id);
              return (
                <View key={domain.id}>
                  {index > 0 ? (
                    <View style={[styles.separator, { backgroundColor: colors.border }]} />
                  ) : null}
                  <Pressable
                    onPress={() => {
                      setScope('everyday');
                      setSelected(domain.id);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={`${domain.label} preferences`}
                    accessibilityHint={domain.description}
                    style={({ pressed }) => [styles.row, { opacity: pressed ? 0.55 : 1 }]}
                  >
                    <View style={[styles.iconTile, { backgroundColor: colors.primary }]}>
                      <Ionicons name={domain.icon as never} size={17} color="#FFFFFF" />
                    </View>
                    <View style={styles.rowText}>
                      <Text style={[styles.rowTitle, { color: colors.text }]}>{domain.label}</Text>
                      <Text style={[styles.rowSubtitle, { color: colors.textSecondary }]}>
                        {count === 0
                          ? 'Not set up'
                          : `${count} preference${count === 1 ? '' : 's'} set`}
                        {domain.vibes.length > 1 ? ' · per occasion' : ''}
                      </Text>
                    </View>
                    <Ionicons name="chevron-forward" size={18} color={colors.textSecondary} />
                  </Pressable>
                </View>
              );
            })}
          </View>
        ) : (
          <View style={[styles.editor, { backgroundColor: surface }]}>
            <Pressable
              onPress={() => setSelected(null)}
              accessibilityRole="button"
              accessibilityLabel="Back to all categories"
              style={styles.backRow}
            >
              <Ionicons name="chevron-back" size={18} color={colors.primary} />
              <Text style={[styles.backLabel, { color: colors.primary }]}>All categories</Text>
            </Pressable>
            <PreferenceEditor
              domainId={selected}
              scopeId={scope}
              onScopeChange={setScope}
              showScopeTabs
            />
          </View>
        )}

        <View style={[styles.group, { backgroundColor: surface }]}>
          <Pressable
            onPress={onboarded ? resetPreferences : markOnboarded}
            accessibilityRole="button"
            style={({ pressed }) => [styles.row, { opacity: pressed ? 0.55 : 1 }]}
          >
            <View style={[styles.iconTile, { backgroundColor: colors.error }]}>
              <Ionicons name="refresh-outline" size={17} color="#FFFFFF" />
            </View>
            <View style={styles.rowText}>
              <Text style={[styles.rowTitle, { color: colors.error }]}>
                {onboarded ? 'Reset all preferences' : 'Finish setup'}
              </Text>
              <Text style={[styles.rowSubtitle, { color: colors.textSecondary }]}>
                {onboarded
                  ? `Clears ${configured.length} ${configured.length === 1 ? 'category' : 'categories'} and hides all match scores`
                  : 'Marks the onboarding questions as answered'}
              </Text>
            </View>
          </Pressable>
        </View>

        <Text style={[styles.footnote, { color: colors.textSecondary }]}>
          If there isn't enough data about a place to judge at least three of your answers, no score
          is shown at all — however far it is from what you like. Offline region packs already carry
          the tags used here.
        </Text>
      </ScrollView>
    </ErrorBoundary>
  );
}

const styles = StyleSheet.create({
  content: { padding: spacing.md, paddingBottom: spacing.xxl, gap: spacing.md },
  intro: { ...typography.bodySmall, lineHeight: 19 },
  group: { borderRadius: borderRadius.xl, overflow: 'hidden' },
  editor: { borderRadius: borderRadius.xl, overflow: 'hidden', padding: spacing.md },
  backRow: { flexDirection: 'row', alignItems: 'center', gap: 2, marginBottom: spacing.sm },
  backLabel: { fontSize: 15, fontWeight: '600' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: 11,
    minHeight: 52,
    gap: spacing.md,
  },
  iconTile: {
    width: 29,
    height: 29,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowText: { flex: 1 },
  rowTitle: { fontSize: 16, fontWeight: '500' },
  rowSubtitle: { fontSize: 12, marginTop: 1 },
  separator: { height: StyleSheet.hairlineWidth, marginLeft: spacing.md + 29 + spacing.md },
  footnote: { fontSize: 11, lineHeight: 15 },
});
