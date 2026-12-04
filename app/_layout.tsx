import { Stack } from 'expo-router';
import { hideAsync, preventAutoHideAsync } from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import * as ScreenOrientation from 'expo-screen-orientation';
import React, { useEffect, useMemo, useState } from 'react';
import { AppState, InteractionManager, type AppStateStatus } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { ColdOpenSplash, ConnectivityBanner } from '@/components/common';
import { OnboardingFlow } from '@/components/onboarding/OnboardingFlow';
import { ThemeProvider, useTheme } from '@/contexts/ThemeContext';
import { ToastProvider } from '@/contexts/ToastContext';
import { hasCompletedConsent } from '@/services/identity/consent';
import { revokeBlueskyAccountAccess } from '@/services/atproto/atprotoAuthService';
import { setSessionRevoker } from '@/services/privacy/dataDeletionService';
import { useSettingsStore } from '@/stores/settingsStore';
import { initCarPlay } from '@/services/carplay/carPlayManager';
import { initNavigationVoice } from '@/services/tts/navigationVoice';
import { initNavigationBackgroundSession } from '@/services/navigation/backgroundSessionCoordinator';
import { initArrivalCoordinator } from '@/services/navigation/arrivalCoordinator';
import {
  initFixDrivenRefresh,
  teardownFixDrivenRefresh,
} from '@/services/navigation/fixDrivenRefresh';
import { initDownloadLiveActivity } from '@/services/regions/downloadLiveActivity';
import { StreetViewContribution } from '@/components/imagery/StreetViewContribution';
// Dev-only runtime probe for the search pipeline (see the module docstring).
// Imported for its side effects: it publishes `globalThis.__polarisSearchProbe`.
if (__DEV__) {
  void import('@/services/search/devSearchProbe');
}
// The place-card lag probe compiles into a build only when
// `EXPO_PUBLIC_RATINGS_LAG_PROBE` is set — which is how a release/TestFlight
// build gets instrumented. Unset (every shipping build) it installs nothing.
// Imported for its side effects: publishes `globalThis.__polarisRatingsLag`.
void import('@/services/poi/externalRatings/devRatingsLagProbe').then((m) =>
  m.installRatingsLagProbe(),
);
import {
  initTrafficP2P,
  disposeTrafficP2P,
  suspendTrafficP2P,
  resumeTrafficP2P,
} from '@/services/traffic/trafficFlowService';
import {
  initProbeCollection,
  disposeProbeCollection,
} from '@/services/traffic/probeCollectionCoordinator';
import { initRerouteMonitor, disposeRerouteMonitor } from '@/services/traffic/rerouteCoordinator';
import { startSeedInstrumentation, stopSeedInstrumentation } from '@/services/sync/seedDiagnostics';
import {
  initAutoRegionDownload,
  disposeAutoRegionDownload,
} from '@/services/regions/autoRegionDownloadCoordinator';
import {
  initIncidentExchange,
  disposeIncidentExchange,
} from '@/services/traffic/incidentExchangeService';
import { startMonitoring as startConnectivityMonitoring } from '@/services/regions/connectivityService';
import {
  initRemoteConfig,
  isFeatureEnabled,
  subscribeRemoteConfig,
} from '@/services/config/remoteConfig';
import { logDiagnostic } from '@/services/diagnostics/diagnosticsLog';
import { scheduleGeonamesDownload } from '@/services/geocoding/geonamesDownloadScheduler';
import { useAtprotoAuthStore } from '@/stores/atprotoAuthStore';
import { useOsmAuthStore } from '@/stores/osmAuthStore';
import { useICloudSync } from '@/hooks/useICloudSync';

// Keep the native launch screen up until the branded cold-open overlay is on
// screen, then hand off to it (see RootLayout) without a flash.
preventAutoHideAsync().catch(() => {});

function RootLayoutInner() {
  const { isDark, colors } = useTheme();

  // Sync place lists + favorites with iCloud for the whole app lifetime.
  // Previously this only ran while the My Places tab was mounted, so edits
  // made elsewhere (e.g. Home/Work favorites) never synced.
  useICloudSync();

  // "Delete my data" revokes the Bluesky session through this hook instead of
  // importing the ESM-only OAuth client from every Settings screen.
  useEffect(() => {
    setSessionRevoker(revokeBlueskyAccountAccess);
    return () => setSessionRevoker(null);
  }, []);

  useEffect(() => {
    // Portrait-first app: only the navigation screen unlocks landscape.
    void ScreenOrientation.lockAsync(ScreenOrientation.OrientationLock.PORTRAIT_UP).catch(() => {});
    useAtprotoAuthStore.getState().restore();
    // Restore the persisted OSM session so a signed-in user is recognized
    // app-wide (auto-seeding gates on it) instead of only on the edit screen.
    void useOsmAuthStore.getState().hydrate();
    // Track connectivity for the banner, offline gating, and map fallback.
    // Previously never started, so isOnline() was stuck at its optimistic
    // default and the map never knew the connection was weak.
    startConnectivityMonitoring();
    // Keep the iOS background navigation session in sync with navigation
    // state (starts/stops it wherever navigation is triggered from).
    initNavigationBackgroundSession();
    // Speak turn-by-turn prompts even when the navigation screen isn't mounted
    // (e.g. a trip started from CarPlay).
    initNavigationVoice();
    // Detect arrival / advance waypoints headlessly, so auto-end and the
    // arrival card work on every surface, not only while the screen is mounted.
    initArrivalCoordinator();
    // Keep traffic/ETA and congestion reroutes fresh on a locked phone, where
    // the periodic setInterval monitors don't fire (driven off location fixes).
    initFixDrivenRefresh();
    // Show aggregate offline-download progress in a Live Activity while the
    // app is backgrounded during an active region download.
    initDownloadLiveActivity();
    // Load the signed kill-switch config in the background. Defaults apply if
    // the static file is unreachable; a verified config can disable features
    // without an App Store release.
    void initRemoteConfig();
  }, []);

  useEffect(() => {
    // Defer CarPlay init until after the initial render & layout pass completes.
    // This avoids interfering with MapLibre's first camera setup. On a CarPlay
    // cold launch (no phone window) this effect and its timer never run, so
    // `index.js` boots CarPlay at bundle load instead and this call no-ops.
    const task = InteractionManager.runAfterInteractions(() => {
      initCarPlay();
    });
    return () => task.cancel();
  }, []);

  useEffect(() => {
    // Download the offline GeoNames city database opportunistically (Wi-Fi
    // preferred, silent no-op when no URL is configured).
    return scheduleGeonamesDownload();
  }, []);

  useEffect(() => {
    // Start the P2P traffic mesh (Hyperswarm worklet + Nostr fallback) after
    // initial interactions so the map's first paint isn't delayed. A verified
    // remote config can keep it off (or turn it off later) without a release.
    let cancelled = false;
    let trafficStarted = false;

    const startTraffic = () => {
      if (cancelled || trafficStarted) return;
      trafficStarted = true;
      void initTrafficP2P().catch((error) => {
        logDiagnostic('traffic-mesh', 'error', 'P2P init failed', {
          message: error instanceof Error ? error.message : String(error),
        });
      });
      // Consent-gated probe contribution. The coordinator owns its own
      // foreground/background lifecycle and reacts to consent changes.
      initProbeCollection();
      // Receive, verify, and persist crowd-reported incidents.
      initIncidentExchange();
    };

    const stopTraffic = () => {
      if (!trafficStarted) return;
      trafficStarted = false;
      disposeProbeCollection();
      disposeIncidentExchange();
      disposeTrafficP2P();
    };

    const applyTrafficFlag = () => {
      if (isFeatureEnabled('trafficP2P')) startTraffic();
      else stopTraffic();
    };

    const task = InteractionManager.runAfterInteractions(() => {
      if (cancelled) return;
      void initRemoteConfig().finally(() => {
        if (!cancelled) applyTrafficFlag();
      });
    });

    // Congestion rerouting follows the navigation lifecycle and only reads
    // whatever traffic data is available.
    initRerouteMonitor();

    // Download the offline pack for whatever region the map is looking at, so
    // a first open (panned to the user's location) renders from local bytes
    // instead of the shared tile servers.
    initAutoRegionDownload();

    const unsubscribeConfig = subscribeRemoteConfig(applyTrafficFlag);

    // Suspend/resume the mesh with the app lifecycle to save battery.
    // Seed instrumentation samples the Hyperdrive swarm while foregrounded so
    // seeding availability is measured rather than assumed (iOS suspends
    // backgrounded apps, so a phone is a weak seed).
    const onAppStateChange = (state: AppStateStatus) => {
      if (state === 'active') {
        resumeTrafficP2P();
        startSeedInstrumentation();
      } else if (state === 'background') {
        suspendTrafficP2P();
        stopSeedInstrumentation();
      }
    };
    const sub = AppState.addEventListener('change', onAppStateChange);

    return () => {
      cancelled = true;
      task.cancel();
      sub.remove();
      unsubscribeConfig();
      stopTraffic();
      stopSeedInstrumentation();
      disposeAutoRegionDownload();
      disposeRerouteMonitor();
      teardownFixDrivenRefresh();
    };
  }, []);

  useEffect(() => {
    // Discover region manifests peer-to-peer over Gun.js and feed verified ones
    // into the resolver, so canonical-pack discovery no longer needs the CDN.
    let stop: (() => void) | undefined;
    const task = InteractionManager.runAfterInteractions(() => {
      void (async () => {
        try {
          const [{ getGun }, { startRelayAwareManifestGossip }] = await Promise.all([
            import('@/services/gun/init'),
            import('@/services/regions/regionManifestGossip'),
          ]);
          stop = startRelayAwareManifestGossip(getGun());
        } catch {
          // Gun unavailable — gossip is best-effort.
        }
      })();
    });
    return () => {
      task.cancel();
      stop?.();
    };
  }, []);

  useEffect(() => {
    // Discover desktop-relay announcements over the same Gun.js channel used for
    // manifests. Verified coverage is what lets the download path prefer a relay
    // over HTTP and lets `autoSeedRegion` decline to seed a pack that an
    // always-on machine already serves.
    let stop: (() => void) | undefined;
    const task = InteractionManager.runAfterInteractions(() => {
      void (async () => {
        try {
          const [{ getGun }, { subscribeRelayAnnouncements }] = await Promise.all([
            import('@/services/gun/init'),
            import('@/services/relay/relayAnnouncements'),
          ]);
          stop = subscribeRelayAnnouncements(getGun());
        } catch {
          // Gun unavailable — relay discovery is best-effort.
        }
      })();
    });
    return () => {
      task.cancel();
      stop?.();
    };
  }, []);

  // Theme-aware header chrome so the nav bar matches dark/light Settings.
  const screenOptions = useMemo(
    () => ({
      headerStyle: { backgroundColor: colors.background },
      headerTintColor: colors.primary,
      headerTitleStyle: { color: colors.text, fontWeight: '600' as const },
      headerShadowVisible: false,
      headerBackVisible: true,
      // Show only the chevron: the previous route is the "(tabs)" group, whose
      // title otherwise leaks into every back button as "(tabs)".
      headerBackButtonDisplayMode: 'minimal' as const,
      contentStyle: { backgroundColor: colors.background },
    }),
    [colors.background, colors.primary, colors.text],
  );

  return (
    <>
      <StatusBar style={isDark ? 'light' : 'dark'} />
      <ConnectivityBanner />
      <Stack screenOptions={screenOptions}>
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="onboarding/index" options={{ headerShown: false }} />
        <Stack.Screen name="poi/[id]" options={{ title: 'Place Details' }} />
        <Stack.Screen name="poi/edit" options={{ title: 'Edit Place' }} />
        <Stack.Screen name="poi/osm-edit" options={{ title: 'Update Place Info' }} />
        <Stack.Screen name="poi/reviews" options={{ title: 'Reviews' }} />
        <Stack.Screen name="regions/index" options={{ title: 'Download Regions' }} />
        <Stack.Screen name="regions/offline" options={{ title: 'Offline Regions' }} />
        <Stack.Screen name="imagery/viewer" options={{ title: 'Street View' }} />
        <Stack.Screen
          name="imagery/street-view"
          options={{ title: 'Street View 3D', gestureEnabled: false }}
        />
        <Stack.Screen name="imagery/capture" options={{ title: 'Capture' }} />
        <Stack.Screen name="dashcam/index" options={{ title: 'Dash cam' }} />
        <Stack.Screen name="settings/index" options={{ title: '' }} />
        <Stack.Screen name="places/list" options={{ headerShown: false }} />
      </Stack>
      <StreetViewContribution />
    </>
  );
}

export default function RootLayout() {
  useEffect(() => {
    // The cold-open overlay is painted in this first commit, so the native
    // launch screen can be removed now without a flash.
    hideAsync().catch(() => {});
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <ThemeProvider>
        <ToastProvider>
          <ConsentGate />
        </ToastProvider>
      </ThemeProvider>
      <ColdOpenSplash />
    </GestureHandlerRootView>
  );
}

/**
 * Blocks the tab stack (and every map/network effect it owns) until the user
 * has completed the consent flow, so no collector or P2P mesh starts before
 * consent exists. Re-consent after a version change re-enters this gate.
 */
function ConsentGate() {
  // `showOnboardingOnLaunch` was gated on `__DEV__`, so the setting did nothing
  // in a TestFlight or App Store build — flipping it appeared to have no effect
  // on a cold start because it genuinely had none. It is a user-facing preview
  // switch, so it has to work in release builds too.
  const [consentComplete, setConsentComplete] = useState(
    () => hasCompletedConsent() && !useSettingsStore.getState().showOnboardingOnLaunch,
  );

  if (!consentComplete) {
    return <OnboardingFlow onComplete={() => setConsentComplete(true)} />;
  }

  return <RootLayoutInner />;
}
