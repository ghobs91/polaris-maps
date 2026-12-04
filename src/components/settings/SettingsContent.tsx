import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  Switch,
  TextInput,
  Linking,
  Alert,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import { useSettingsStore, type ThemeMode } from '../../stores/settingsStore';
import { useMatchPreferenceStore } from '../../stores/matchPreferenceStore';
import { MATCH_DOMAINS } from '../../services/match/matchCatalog';
import { configuredDomains } from '../../services/match/preferenceDocument';
import { useTrafficStore } from '../../stores/trafficStore';
import { summarizeTrafficBreakdown } from '../../services/traffic/trafficCoverage';
import {
  clearPlaceDetailCache,
  countPlaceDetailCache,
} from '../../services/places/placeDetailCache';
import { useAtprotoAuthStore } from '../../stores/atprotoAuthStore';
import { useModerationStore } from '../../stores/moderationStore';
import { deleteAllLocalData } from '../../services/privacy/dataDeletionService';
import { useOsmAuthStore } from '../../stores/osmAuthStore';
import { Button, SettingsChoiceRow, SettingsGroup, SettingsRow, SFSymbol } from '../common';
import { BottomSheet } from '../common/BottomSheet';
import { StreetViewSettings } from './StreetViewSettings';
import {
  derivedPackMirrorBase,
  discoverPackMirrorBase,
  resolvePackMirrorBase,
} from '../../services/regions/packMirrorSource';
import { DashCamSettings } from './DashCamSettings';
import { OfflineMapsSection } from './OfflineMapsSection';
import { SettingsSectionNav, type SettingsSection } from './SettingsSectionNav';
import { spacing, typography, iosListGroup } from '../../constants/theme';
import { PRIVACY_POLICY_URL, SUPPORT_URL, TERMS_OF_SERVICE_URL } from '../../constants/config';
import { useTheme } from '../../contexts/ThemeContext';

const THEME_OPTIONS: { label: string; value: ThemeMode }[] = [
  { label: 'System', value: 'system' },
  { label: 'Light', value: 'light' },
  { label: 'Dark', value: 'dark' },
];

const UNIT_OPTIONS: { label: string; metric: boolean }[] = [
  { label: 'Miles', metric: false },
  { label: 'Kilometres', metric: true },
];

/** Sections reachable from the "jump to" strip, in render order. */
const NAV_SECTIONS: SettingsSection[] = [
  { id: 'display', label: 'Display' },
  { id: 'offline-maps', label: 'Offline maps' },
  { id: 'navigation', label: 'Navigation' },
  { id: 'street-imagery', label: 'Street imagery' },
  { id: 'dash-cam', label: 'Dash cam' },
  { id: 'accounts', label: 'Accounts' },
  { id: 'match', label: 'Place matching' },
  { id: 'privacy', label: 'Privacy' },
  { id: 'developer', label: 'Developer' },
  { id: 'about', label: 'About' },
];

interface SettingsContentProps {
  showHeading?: boolean;
  /**
   * Render only these section ids, and drop the "jump to" strip.
   *
   * Used by the per-category settings screens: one category, one short page. Absent
   * means the whole list, which is what the in-map panel shows and what other
   * callers still get. Hidden groups are styled away rather than unmounted so this
   * stays a data change: the JSX below is a 700-line tree, and restructuring it to
   * conditionally mount each group would be a much larger diff for the same screen.
   */
  only?: readonly string[];
  /** Opens the regions manager in-place (floating panel); falls back to a route. */
  onOpenRegions?: () => void;
  /** Opens the node dashboard in-place (floating panel); falls back to a route. */
  onOpenNodeDashboard?: () => void;
}

export function SettingsContent({
  showHeading = true,
  only,
  onOpenRegions,
  onOpenNodeDashboard,
}: SettingsContentProps) {
  /** Style that hides a group outside the current category. */
  const groupStyle = (id: string) =>
    only == null || only.includes(id) ? undefined : styles.hidden;
  const permissions = useSettingsStore((s) => s.permissions);
  const themeMode = useSettingsStore((s) => s.themeMode);
  const useMetric = useSettingsStore((s) => s.useMetric);
  const voiceGuidanceEnabled = useSettingsStore((s) => s.voiceGuidanceEnabled);
  const routePreferences = useSettingsStore((s) => s.routePreferences);
  const setPermissions = useSettingsStore((s) => s.setPermissions);
  const setRoutePreferences = useSettingsStore((s) => s.setRoutePreferences);
  const setThemeMode = useSettingsStore((s) => s.setThemeMode);
  const setUseMetric = useSettingsStore((s) => s.setUseMetric);
  const setVoiceGuidanceEnabled = useSettingsStore((s) => s.setVoiceGuidanceEnabled);
  const showOnboardingOnLaunch = useSettingsStore((s) => s.showOnboardingOnLaunch);
  const setShowOnboardingOnLaunch = useSettingsStore((s) => s.setShowOnboardingOnLaunch);
  const devMode = useSettingsStore((s) => s.devMode);
  const setDevMode = useSettingsStore((s) => s.setDevMode);
  const devPackMirrorBase = useSettingsStore((s) => s.devPackMirrorBase);
  const setDevPackMirrorBase = useSettingsStore((s) => s.setDevPackMirrorBase);
  const clearPackSourcePreferences = useSettingsStore((s) => s.clearPackSourcePreferences);
  const { colors, isDark } = useTheme();
  const router = useRouter();
  const styles = useMemo(() => createStyles(isDark), [isDark]);
  const matchPreferences = useMatchPreferenceStore((state) => state.preferences);
  const configuredMatchDomains = configuredDomains(matchPreferences).length;
  /**
   * Keep the pack mirror base filled without asking. The Archive item rolls over
   * monthly (`polaris-maps-map-data-YYYY-MM`), so a value the developer typed
   * once goes stale; this seeds this month's item immediately and then replaces
   * it with whatever is actually published once the lookup answers.
   */
  useEffect(() => {
    if (!devMode || devPackMirrorBase.trim().length > 0) return;
    setDevPackMirrorBase(derivedPackMirrorBase());
    let cancelled = false;
    void discoverPackMirrorBase().then((base) => {
      if (!cancelled && base) setDevPackMirrorBase(base);
    });
    return () => {
      cancelled = true;
    };
  }, [devMode, devPackMirrorBase, setDevPackMirrorBase]);

  const [cachedPlaceCount, setCachedPlaceCount] = useState<number | null>(null);
  const [identityPubkey, setIdentityPubkey] = useState<string | null>(null);
  /** Content offsets of each settings group, for the "jump to" strip. */
  const [sectionOffsets, setSectionOffsets] = useState<Record<string, number>>({});
  const blockedAuthors = useModerationStore((state) => state.blockedAuthors);
  const unblockAuthor = useModerationStore((state) => state.unblockAuthor);
  const [blockedSheetVisible, setBlockedSheetVisible] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [activeSection, setActiveSection] = useState<string>(NAV_SECTIONS[0].id);
  const scrollRef = useRef<ScrollView>(null);

  const handleSectionLayout = useCallback(
    (id: string) => (event: LayoutChangeEvent) => {
      const { y } = event.nativeEvent.layout;
      setSectionOffsets((prev) => (prev[id] === y ? prev : { ...prev, [id]: y }));
    },
    [],
  );

  const jumpToSection = useCallback(
    (id: string) => {
      setActiveSection(id);
      const offset = sectionOffsets[id];
      if (offset == null) return;
      scrollRef.current?.scrollTo({ y: Math.max(offset - spacing.sm, 0), animated: true });
    },
    [sectionOffsets],
  );

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      // Treat a group as active once its header is near the top of the viewport.
      const y = event.nativeEvent.contentOffset.y + 24;
      let current = NAV_SECTIONS[0].id;
      for (const section of NAV_SECTIONS) {
        const offset = sectionOffsets[section.id];
        if (offset != null && offset <= y) current = section.id;
      }
      setActiveSection((prev) => (prev === current ? prev : current));
    },
    [sectionOffsets],
  );

  const diagnosticsVisible = devMode || __DEV__;

  const runDelete = useCallback(async () => {
    setDeleting(true);
    try {
      const report = await deleteAllLocalData();
      const lines = [
        `${report.storageKeysRemoved} stored settings and history entries`,
        `${report.databasesRemoved.length} local databases`,
        `${report.directoriesRemoved.length} media folders`,
      ];
      const failures =
        report.failures.length > 0 ? `\n\nCould not remove:\n${report.failures.join('\n')}` : '';
      Alert.alert(
        'Data deleted',
        `Removed ${lines.join(', ')}.${failures}\n\nRestart the app to finish clearing what is still in memory.`,
      );
    } catch (error) {
      Alert.alert('Delete failed', error instanceof Error ? error.message : String(error));
    } finally {
      setDeleting(false);
    }
  }, []);

  const handleDeleteMyData = useCallback(() => {
    Alert.alert(
      'Delete all local data?',
      'This removes saved places and lists, reviews kept on this device and their photos, search history, recorded traffic incidents, dashcam clips and street-level captures. Reviews already published to Mangrove Reviews cannot be recalled from here, and traffic probes already shared with peers cannot be withdrawn. This cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Delete', style: 'destructive', onPress: () => void runDelete() },
      ],
    );
  }, [runDelete]);

  useEffect(() => {
    countPlaceDetailCache()
      .then(setCachedPlaceCount)
      .catch(() => setCachedPlaceCount(null));
  }, []);

  // Dev-only: surface the app identity public key so it can be added to the
  // trusted region-manifest publisher allowlist.
  useEffect(() => {
    if (!diagnosticsVisible) return;
    let cancelled = false;
    import('../../services/identity/keypair')
      .then((identity) => identity.getOrCreateKeypair())
      .then(({ publicKey }) => {
        if (!cancelled) setIdentityPubkey(publicKey);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [diagnosticsVisible]);

  const bskySession = useAtprotoAuthStore((s) => s.session);
  const bskyError = useAtprotoAuthStore((s) => s.error);
  const bskyIsLoading = useAtprotoAuthStore((s) => s.isLoading);
  const bskyLogin = useAtprotoAuthStore((s) => s.login);
  const bskyLogout = useAtprotoAuthStore((s) => s.logout);
  const osmUser = useOsmAuthStore((s) => s.user);
  const osmAccessToken = useOsmAuthStore((s) => s.accessToken);
  const osmIsLoggingIn = useOsmAuthStore((s) => s.isLoggingIn);
  const osmLogin = useOsmAuthStore((s) => s.login);
  const osmLogout = useOsmAuthStore((s) => s.logout);
  const swarmPeerCount = useTrafficStore((s) => s.swarmPeerCount);
  const swarmTopicCount = useTrafficStore((s) => s.swarmTopicCount);
  const swarmSegmentCount = useTrafficStore((s) => s.swarmSegmentCount);
  const swarmMetered = useTrafficStore((s) => s.swarmMetered);
  const swarmPrunedConnections = useTrafficStore((s) => s.swarmPrunedConnections);
  const nostrRelayCount = useTrafficStore((s) => s.nostrRelayCount);
  const trafficMode = useTrafficStore((s) => s.trafficMode);
  const isCollectingProbes = useTrafficStore((s) => s.isCollectingProbes);
  const lastResolveBreakdown = useTrafficStore((s) => s.lastResolveBreakdown);
  const historyEntryCount = useTrafficStore((s) => s.historyEntryCount);
  const trafficSourceSummary = lastResolveBreakdown
    ? summarizeTrafficBreakdown(lastResolveBreakdown)
    : '';

  const trackColor = {
    false: isDark ? '#39393D' : '#E5E5EA',
    true: colors.primary + 'CC',
  };
  const rowIcon = (name: React.ComponentProps<typeof Ionicons>['name']) => (
    <Ionicons name={name} size={15} color={colors.textSecondary} />
  );

  return (
    <View style={styles.root}>
      {showHeading && (
        <View style={styles.headerArea}>
          <Text style={styles.heading}>Settings</Text>
        </View>
      )}
      {only != null ? null : (
        <SettingsSectionNav
          sections={NAV_SECTIONS}
          activeId={activeSection}
          onSelect={jumpToSection}
        />
      )}
      <ScrollView
        ref={scrollRef}
        style={styles.container}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        scrollEventThrottle={32}
        onScroll={handleScroll}
      >
        <View onLayout={handleSectionLayout('display')} style={groupStyle('display')}>
          <SettingsGroup header="Display" icon={rowIcon('color-palette-outline')}>
            <SettingsChoiceRow
              title="Theme"
              options={THEME_OPTIONS.map((opt) => ({ label: opt.label, value: opt.value }))}
              value={themeMode}
              onChange={setThemeMode}
            />
            <SettingsChoiceRow
              title="Units"
              options={UNIT_OPTIONS.map((opt) => ({ label: opt.label, value: opt.metric }))}
              value={useMetric}
              onChange={setUseMetric}
            />
          </SettingsGroup>
        </View>

        <View onLayout={handleSectionLayout('offline-maps')} style={groupStyle('offline-maps')}>
          <OfflineMapsSection
            onOpenRegions={onOpenRegions}
            icon={rowIcon('cloud-download-outline')}
          />
        </View>

        <View onLayout={handleSectionLayout('navigation')} style={groupStyle('navigation')}>
          <SettingsGroup header="Navigation" icon={rowIcon('navigate-outline')}>
            <SettingsRow
              title="Voice guidance"
              rightAdornment={
                <Switch
                  value={voiceGuidanceEnabled}
                  onValueChange={setVoiceGuidanceEnabled}
                  trackColor={trackColor}
                />
              }
            />
            <SettingsRow
              title="Avoid tolls"
              rightAdornment={
                <Switch
                  value={routePreferences.avoidTolls}
                  onValueChange={(v) => setRoutePreferences({ avoidTolls: v })}
                  trackColor={trackColor}
                />
              }
            />
            <SettingsRow
              title="Avoid highways"
              rightAdornment={
                <Switch
                  value={routePreferences.avoidHighways}
                  onValueChange={(v) => setRoutePreferences({ avoidHighways: v })}
                  trackColor={trackColor}
                />
              }
            />
            <SettingsRow
              title="Avoid ferries"
              rightAdornment={
                <Switch
                  value={routePreferences.avoidFerries}
                  onValueChange={(v) => setRoutePreferences({ avoidFerries: v })}
                  trackColor={trackColor}
                />
              }
            />
            <SettingsRow title="CarPlay" value="Automatic when connected" />
          </SettingsGroup>
        </View>

        <View onLayout={handleSectionLayout('street-imagery')} style={groupStyle('street-imagery')}>
          <StreetViewSettings />
        </View>

        <View onLayout={handleSectionLayout('dash-cam')} style={groupStyle('dash-cam')}>
          <DashCamSettings />
        </View>

        <View onLayout={handleSectionLayout('accounts')} style={groupStyle('accounts')}>
          <SettingsGroup
            header="Accounts"
            icon={rowIcon('person-circle-outline')}
            footer="Sign in to edit map data or leave reviews."
          >
            <View style={styles.accountCard}>
              {osmAccessToken && osmUser ? (
                <>
                  <View style={styles.accountRow}>
                    <View style={[styles.accountIcon, { backgroundColor: '#7EBC6F' }]}>
                      <MaterialCommunityIcons name="map" size={16} color="#FFFFFF" />
                    </View>
                    <View style={styles.accountTextCol}>
                      <Text style={styles.accountName} numberOfLines={1}>
                        {osmUser.displayName}
                      </Text>
                      <Text style={styles.accountCaption} numberOfLines={1}>
                        Signed in to edit map data
                      </Text>
                    </View>
                  </View>
                  <SettingsRow
                    title="View Latest Contributions"
                    onPress={() => {
                      Linking.openURL(
                        `https://www.openstreetmap.org/user/${encodeURIComponent(osmUser.displayName)}/history`,
                      );
                    }}
                  />
                  <SettingsRow title="Sign Out" onPress={osmLogout} />
                </>
              ) : (
                <View style={styles.signinBlock}>
                  <View style={styles.accountRow}>
                    <View style={[styles.accountIcon, { backgroundColor: '#7EBC6F' }]}>
                      <MaterialCommunityIcons name="map" size={16} color="#FFFFFF" />
                    </View>
                    <View style={styles.accountTextCol}>
                      <Text style={styles.accountName}>OpenStreetMap</Text>
                      <Text style={styles.accountCaption}>Edit map data</Text>
                    </View>
                  </View>
                  <Button
                    title={osmIsLoggingIn ? 'Signing in…' : 'Sign in with OpenStreetMap'}
                    variant="primary"
                    onPress={() => osmLogin().catch(() => {})}
                    disabled={osmIsLoggingIn}
                    style={styles.signinBtn}
                  />
                </View>
              )}
            </View>

            <View style={styles.accountCard}>
              {bskySession ? (
                <>
                  <View style={styles.accountRow}>
                    <View style={[styles.accountIcon, { backgroundColor: '#0085FF' }]}>
                      <MaterialCommunityIcons name="butterfly" size={16} color="#FFFFFF" />
                    </View>
                    <View style={styles.accountTextCol}>
                      <Text style={styles.accountName} numberOfLines={1}>
                        @{bskySession.handle}
                      </Text>
                      <Text style={styles.accountCaption} numberOfLines={1}>
                        Signed in to leave reviews
                      </Text>
                    </View>
                  </View>
                  <SettingsRow title="Disconnect" onPress={bskyLogout} destructive />
                </>
              ) : (
                <View style={styles.signinBlock}>
                  <View style={styles.accountRow}>
                    <View style={[styles.accountIcon, { backgroundColor: '#0085FF' }]}>
                      <MaterialCommunityIcons name="butterfly" size={16} color="#FFFFFF" />
                    </View>
                    <View style={styles.accountTextCol}>
                      <Text style={styles.accountName}>Bluesky</Text>
                      <Text style={styles.accountCaption}>Leave place reviews</Text>
                    </View>
                  </View>
                  {bskyError ? <Text style={styles.errorText}>{bskyError}</Text> : null}
                  <Button
                    title={bskyIsLoading ? 'Signing in…' : 'Sign in with Bluesky'}
                    variant="primary"
                    onPress={() => bskyLogin().catch(() => {})}
                    disabled={bskyIsLoading}
                    style={styles.signinBtn}
                  />
                </View>
              )}
            </View>
          </SettingsGroup>
        </View>

        <View onLayout={handleSectionLayout('match')} style={groupStyle('match')}>
          <SettingsGroup
            header="Place matching"
            icon={rowIcon('sparkles-outline')}
            footer="Scores a place against your own tastes using its listing data. Category by category, and per occasion for restaurants."
          >
            <SettingsRow
              title="Match preferences"
              value={
                configuredMatchDomains === 0
                  ? 'Not set up'
                  : `${configuredMatchDomains} of ${MATCH_DOMAINS.length} categories`
              }
              onPress={() => router.push('/settings/match-preferences')}
            />
          </SettingsGroup>
        </View>

        <View onLayout={handleSectionLayout('privacy')} style={groupStyle('privacy')}>
          <SettingsGroup
            header="Privacy"
            icon={rowIcon('shield-checkmark-outline')}
            footer="What this device shares with the network."
          >
            <SettingsRow
              title="Location Access"
              rightAdornment={
                <Switch
                  value={permissions.locationEnabled}
                  onValueChange={(v) => setPermissions({ locationEnabled: v })}
                  trackColor={trackColor}
                />
              }
            />
            <SettingsRow
              title="Traffic Telemetry"
              rightAdornment={
                <Switch
                  value={permissions.trafficTelemetryEnabled}
                  onValueChange={(v) => setPermissions({ trafficTelemetryEnabled: v })}
                  trackColor={trackColor}
                />
              }
            />
            <SettingsRow
              title="POI Contributions"
              rightAdornment={
                <Switch
                  value={permissions.poiContributionsEnabled}
                  onValueChange={(v) => setPermissions({ poiContributionsEnabled: v })}
                  trackColor={trackColor}
                />
              }
            />
            <SettingsRow
              title="Imagery Sharing"
              rightAdornment={
                <Switch
                  value={permissions.imagerySharingEnabled}
                  onValueChange={(v) => setPermissions({ imagerySharingEnabled: v })}
                  trackColor={trackColor}
                />
              }
            />
            <SettingsRow
              title="Review Photo Sharing"
              rightAdornment={
                <Switch
                  value={permissions.reviewPhotoSharingEnabled}
                  onValueChange={(v) => setPermissions({ reviewPhotoSharingEnabled: v })}
                  trackColor={trackColor}
                />
              }
            />
            <SettingsRow
              title="Review Privacy Choices"
              rightAdornment={
                <Ionicons name="chevron-forward" size={16} color={colors.textSecondary} />
              }
              onPress={() => router.push('/onboarding?step=1')}
            />
            <SettingsRow
              title="Blocked reviewers"
              value={blockedAuthors.length === 0 ? 'None' : String(blockedAuthors.length)}
              onPress={() => setBlockedSheetVisible(true)}
            />
            <SettingsRow
              title="Community guidelines & support"
              rightAdornment={
                <Ionicons name="chevron-forward" size={16} color={colors.textSecondary} />
              }
              onPress={() => {
                Linking.openURL(SUPPORT_URL).catch(() => {
                  Alert.alert('Could not open the support page', SUPPORT_URL);
                });
              }}
            />
            <SettingsRow
              title={deleting ? 'Deleting…' : 'Delete my data'}
              destructive
              onPress={deleting ? undefined : handleDeleteMyData}
            />
          </SettingsGroup>

          <BottomSheet visible={blockedSheetVisible} onClose={() => setBlockedSheetVisible(false)}>
            <View style={styles.blockedSheet}>
              <Text style={styles.blockedTitle}>Blocked reviewers</Text>
              {blockedAuthors.length === 0 ? (
                <Text style={styles.blockedEmpty}>
                  You have not blocked anyone. Block a reviewer from their review card.
                </Text>
              ) : (
                blockedAuthors.map((author) => (
                  <View key={author} style={styles.blockedRow}>
                    <Text style={styles.blockedId} numberOfLines={1}>
                      {shortenId(author)}
                    </Text>
                    <Button
                      title="Unblock"
                      variant="secondary"
                      onPress={() => unblockAuthor(author)}
                    />
                  </View>
                ))
              )}
            </View>
          </BottomSheet>
        </View>

        <View onLayout={handleSectionLayout('developer')} style={groupStyle('developer')}>
          <SettingsGroup
            header="Developer"
            icon={rowIcon('construct-outline')}
            footer="Diagnostics and test toggles."
          >
            <SettingsRow
              title="Dev mode"
              rightAdornment={
                <Switch value={devMode} onValueChange={setDevMode} trackColor={trackColor} />
              }
            />
            {/*
              Lets the developer Source picker reach a mirror the catalogue does
              not advertise yet. Without it the picker can only choose among
              origins already published, so verifying the mirror before flipping
              POLARIS_PACK_MIRROR_BASES is circular.
            */}
            {devMode && (
              <>
                <View style={styles.devField}>
                  <Text style={styles.devFieldLabel}>Pack mirror base</Text>
                  <TextInput
                    style={styles.devFieldInput}
                    value={devPackMirrorBase}
                    onChangeText={setDevPackMirrorBase}
                    placeholder="https://archive.org/download/<item>"
                    placeholderTextColor={colors.textSecondary}
                    autoCapitalize="none"
                    autoCorrect={false}
                    keyboardType="url"
                    returnKeyType="done"
                  />
                  <Text style={styles.devFieldHint}>
                    Used by the Source picker on Download More Maps, so a mirror can be tested
                    before every client is pointed at it. Autofilled from the newest published item;
                    clear it to fall back to this month.
                  </Text>
                </View>
                <SettingsRow
                  title="Find Newest Pack Mirror"
                  value={resolvePackMirrorBase(devPackMirrorBase).replace(
                    'https://archive.org/download/',
                    '',
                  )}
                  onPress={() => {
                    void discoverPackMirrorBase().then((base) => {
                      if (base) {
                        setDevPackMirrorBase(base);
                        Alert.alert('Mirror base updated', base);
                      } else {
                        Alert.alert(
                          'Lookup failed',
                          'Could not reach the Internet Archive. Using the value already set.',
                        );
                      }
                    });
                  }}
                />
                <SettingsRow
                  title="Reset Pack Source Choices"
                  onPress={() => {
                    clearPackSourcePreferences();
                    Alert.alert('Reset', 'Every pack download is back to Auto.');
                  }}
                />
              </>
            )}
            <SettingsRow
              title="Clear Cached Place Details"
              value={cachedPlaceCount != null ? `${cachedPlaceCount} cached` : undefined}
              onPress={() => {
                clearPlaceDetailCache()
                  .then(() => {
                    setCachedPlaceCount(0);
                    Alert.alert('Cleared', 'Cached place details were removed.');
                  })
                  .catch(() => {});
              }}
            />
            {diagnosticsVisible ? (
              <>
                <SettingsRow
                  title="Node Dashboard"
                  value="Peers, feeds, network"
                  onPress={onOpenNodeDashboard ?? (() => router.push('/(tabs)/profile'))}
                />
                <SettingsRow
                  title="Transport"
                  value={trafficMode === 'hyperswarm' ? 'Hyperswarm' : 'Nostr fallback'}
                />
                <SettingsRow title="Peers" value={String(swarmPeerCount)} />
                <SettingsRow title="Topics Joined" value={String(swarmTopicCount)} />
                <SettingsRow title="Traffic Segments" value={String(swarmSegmentCount)} />
                <SettingsRow
                  title="Traffic Sources"
                  value={trafficSourceSummary || 'No resolution yet'}
                />
                <SettingsRow title="On-device History Rows" value={String(historyEntryCount)} />
                <SettingsRow
                  title="Link Profile"
                  value={swarmMetered ? 'Metered (client-only)' : 'Unmetered'}
                />
                {swarmPrunedConnections > 0 ? (
                  <SettingsRow
                    title="Density-cap Rejections"
                    value={String(swarmPrunedConnections)}
                  />
                ) : null}
                <SettingsRow title="Nostr Relays" value={String(nostrRelayCount)} />
                <SettingsRow
                  title="Contributing Probes"
                  value={
                    isCollectingProbes
                      ? 'Yes'
                      : permissions.trafficTelemetryEnabled
                        ? 'Paused'
                        : 'Off'
                  }
                />
                <SettingsRow
                  title="Identity Public Key"
                  value={identityPubkey ? `${identityPubkey.slice(0, 12)}…` : 'Unavailable'}
                  onPress={() =>
                    identityPubkey ? Alert.alert('Identity public key', identityPubkey) : undefined
                  }
                />
                <SettingsRow
                  title="Export Diagnostics"
                  value="Redacted network + mesh log"
                  onPress={() => {
                    void (async () => {
                      try {
                        const { exportDiagnostics } =
                          await import('../../services/diagnostics/diagnosticsExport');
                        await exportDiagnostics();
                      } catch (error) {
                        Alert.alert(
                          'Export failed',
                          error instanceof Error ? error.message : 'Unknown error',
                        );
                      }
                    })();
                  }}
                />
                <SettingsRow
                  title="Show Onboarding on Launch"
                  rightAdornment={
                    <Switch
                      value={showOnboardingOnLaunch}
                      onValueChange={(enabled) => {
                        setShowOnboardingOnLaunch(enabled);
                        if (enabled) {
                          Alert.alert(
                            'Onboarding will replay',
                            'It will appear the next time the app is cold started.',
                          );
                        }
                      }}
                      trackColor={trackColor}
                    />
                  }
                />
                <SettingsRow
                  title="Publish Region Manifest"
                  value="latest downloaded region"
                  onPress={() => {
                    void (async () => {
                      try {
                        const [fs, { publishRegionPack }, { getDownloadedRegions }] =
                          await Promise.all([
                            import('expo-file-system/legacy'),
                            import('../../services/regions/regionManifestPublisher'),
                            import('../../services/regions/regionRepository'),
                          ]);

                        const regions = await getDownloadedRegions();
                        if (regions.length === 0) {
                          Alert.alert(
                            'No downloaded region',
                            'Download a region first, then publish its manifest.',
                          );
                          return;
                        }

                        const region = regions[0];
                        const manifest = await publishRegionPack({
                          regionId: region.id,
                          filesDir: `${fs.documentDirectory}regions/${region.id}/`,
                          version: region.version ?? '1.0',
                          overtureRelease: null,
                        });
                        console.log(`[region-manifest] ${JSON.stringify(manifest)}`);
                        Alert.alert(
                          `Region manifest (${region.id})`,
                          JSON.stringify(manifest, null, 2),
                        );
                      } catch (err) {
                        Alert.alert(
                          'Publish failed',
                          err instanceof Error ? err.message : String(err),
                        );
                      }
                    })();
                  }}
                />
              </>
            ) : null}
          </SettingsGroup>
        </View>

        <View onLayout={handleSectionLayout('about')} style={groupStyle('about')}>
          <SettingsGroup header="About" icon={rowIcon('information-circle-outline')}>
            <SettingsRow
              title="Map Data & Attributions"
              rightAdornment={
                <Ionicons name="chevron-forward" size={16} color={colors.textSecondary} />
              }
              onPress={() =>
                Alert.alert(
                  'Map Data & Attributions',
                  'Map data © OpenStreetMap contributors (ODbL).\n\n' +
                    'Satellite imagery: USGS The National Map (NAIP, public domain) and Sentinel-2 cloudless by EOX (CC BY-SA).\n\n' +
                    'Places: Overture Maps Foundation (CDLA-Permissive-2.0).\n\n' +
                    'Transit data: respective agencies via GTFS/GTFS-RT.',
                )
              }
            />
            <SettingsRow
              title="Privacy Policy"
              rightAdornment={
                <Ionicons name="chevron-forward" size={16} color={colors.textSecondary} />
              }
              onPress={() => Linking.openURL(PRIVACY_POLICY_URL)}
            />
            <SettingsRow
              title="Terms of Service"
              rightAdornment={
                <Ionicons name="chevron-forward" size={16} color={colors.textSecondary} />
              }
              onPress={() => Linking.openURL(TERMS_OF_SERVICE_URL)}
            />
          </SettingsGroup>
        </View>
      </ScrollView>
    </View>
  );
}

function shortenId(id: string): string {
  const prefix = 'did:key:';
  const body = id.startsWith(prefix) ? id.slice(prefix.length) : id;
  return body.length > 20 ? `${body.slice(0, 10)}…${body.slice(-6)}` : body;
}

const createStyles = (isDark: boolean) => {
  const pageBg = isDark ? iosListGroup.pageBackground : '#F2F2F7';
  const headingColor = isDark ? '#FFFFFF' : '#000000';
  const captionColor = isDark ? '#8E8E93' : '#6C6C70';
  const primaryTextColor = isDark ? '#FFFFFF' : '#000000';
  return StyleSheet.create({
    root: { flex: 1, backgroundColor: pageBg },
    container: { flex: 1 },
    // A group outside the current category: keeps the tree structure (and the
    // section offset bookkeeping) without rendering anything.
    hidden: { display: 'none' },
    blockedSheet: {
      padding: spacing.lg,
      gap: spacing.sm,
    },
    blockedTitle: {
      ...typography.subtitle,
      color: isDark ? '#FFFFFF' : '#000000',
    },
    blockedEmpty: {
      ...typography.caption,
      color: captionColor,
    },
    blockedRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: spacing.md,
      paddingVertical: spacing.xs,
    },
    blockedId: {
      ...typography.caption,
      color: primaryTextColor,
      fontFamily: 'monospace',
      flexShrink: 1,
    },
    content: {
      paddingHorizontal: spacing.md,
      paddingTop: spacing.sm,
      paddingBottom: spacing.xxl,
    },
    headerArea: { paddingHorizontal: spacing.md },
    heading: {
      ...typography.largeTitle,
      color: headingColor,
      marginTop: spacing.md,
      marginBottom: spacing.xs,
      marginLeft: spacing.sm,
    },
    accountCard: {
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm,
      gap: spacing.xs,
    },
    accountRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingVertical: spacing.sm,
      gap: spacing.md,
    },
    accountIcon: {
      width: 28,
      height: 28,
      borderRadius: 6,
      borderCurve: 'continuous',
      alignItems: 'center',
      justifyContent: 'center',
    },
    accountTextCol: { flex: 1 },
    accountName: { ...typography.body, fontSize: 16, fontWeight: '500', color: primaryTextColor },
    accountCaption: { ...typography.caption, fontSize: 12, color: captionColor, marginTop: 1 },
    signinBtn: { alignSelf: 'stretch' },
    signinBlock: { paddingVertical: spacing.sm, gap: spacing.sm },
    devField: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm, gap: 4 },
    devFieldLabel: { ...typography.caption, color: captionColor, fontWeight: '600' },
    devFieldInput: {
      ...typography.body,
      fontSize: 13,
      color: primaryTextColor,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: captionColor,
      borderRadius: 8,
      paddingHorizontal: spacing.sm,
      paddingVertical: spacing.xs,
    },
    devFieldHint: { ...typography.caption, fontSize: 11, color: captionColor },
    errorText: { ...typography.caption, color: '#FF453A' },
  });
};

// Re-export SFSymbol so consumers don't have to import it separately.
export { SFSymbol };
