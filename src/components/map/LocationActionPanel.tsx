import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  Platform,
  ActivityIndicator,
  FlatList,
} from 'react-native';
import { GlassView } from '../common/GlassView';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Location from 'expo-location';
import { useRouter } from 'expo-router';
import { useMapStore } from '../../stores/mapStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { useTransitStore } from '../../stores/transitStore';
import { useTrafficStore } from '../../stores/trafficStore';
import { computeRoute } from '../../services/routing/routingService';
import { ensureOfflineRoutingForPoints } from '../../services/routing/offlineRouting';
import { planTransitTrip } from '../../services/transit/transitRoutingService';
import {
  localPreviewTrafficEta,
  seedRoutePreviewTrafficEta,
} from '../../services/traffic/routePreviewEta';
import { colors, spacing, typography, borderRadius, shadow } from '../../constants/theme';
import { formatDistance } from '../../utils/units';
import { decodePolyline } from '../../utils/polyline';
import { ETA_COLOR_GREEN } from '../../services/traffic/routeTrafficService';
import { getRouteTrafficColor } from '../../services/traffic/routeTrafficCache';
import { fetchRouteTrafficImmediate } from '../../services/traffic/trafficFlowService';
import { TransportModeSelector, type TransportMode } from './TransportModeSelector';
import {
  shouldOfferParkAndRide,
  planParkAndRide,
  type ParkAndRideResult,
} from '../../services/routing/parkAndRideService';

export function LocationActionPanel() {
  const selectedLocation = useMapStore((s) => s.selectedLocation);
  const setSelectedLocation = useMapStore((s) => s.setSelectedLocation);
  const setFitBounds = useMapStore((s) => s.setFitBounds);
  const routePreview = useNavigationStore((s) => s.routePreview);
  const routePreviewTrafficEta = useNavigationStore((s) => s.routePreviewTrafficEta);
  const normalizedSegments = useTrafficStore((s) => s.normalizedSegments);

  // Shared with the map layer, CarPlay and the ETA readout via the route
  // traffic cache — the scan only reruns when the route or the feed changes.
  const routePreviewGeometry = routePreview?.geometry ?? '';
  const etaDisplayColor = useMemo(() => {
    if (routePreviewGeometry.length === 0 || normalizedSegments.length === 0)
      return ETA_COLOR_GREEN;
    return getRouteTrafficColor(routePreviewGeometry, normalizedSegments).color;
  }, [routePreviewGeometry, normalizedSegments]);
  const setRoutePreview = useNavigationStore((s) => s.setRoutePreview);
  const clearRoutePreview = useNavigationStore((s) => s.clearRoutePreview);
  const startNavigation = useNavigationStore((s) => s.startNavigation);
  const routePreviewCosting = useNavigationStore((s) => s.routePreviewCosting);
  const { bottom: safeBottom } = useSafeAreaInsets();
  const [isRouting, setIsRouting] = useState(false);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [transportMode, setTransportMode] = useState<TransportMode>('drive');
  const [showParkAndRide, setShowParkAndRide] = useState(false);
  const [parkAndRideResult, setParkAndRideResult] = useState<ParkAndRideResult | null>(null);
  const router = useRouter();

  // Keep the preview header priced by on-device traffic as the feed updates
  // (no provider overwrite: provider ETAs were whole-route and inflated).
  useEffect(() => {
    if (routePreviewCosting !== 'auto' || !routePreview || parkAndRideResult) return;
    const eta = localPreviewTrafficEta(routePreview, normalizedSegments);
    useNavigationStore.getState().setRoutePreviewTrafficEta(eta.seconds, eta.matchRatio);
  }, [routePreview, routePreviewCosting, normalizedSegments, parkAndRideResult]);

  const handleDismiss = useCallback(() => {
    setSelectedLocation(null);
    clearRoutePreview();
    setRouteError(null);
  }, [setSelectedLocation, clearRoutePreview]);

  /** Compute route and show it on the map (directions preview) */
  const handleDirections = useCallback(
    async (costingOverride?: 'auto' | 'pedestrian') => {
      const costing = costingOverride ?? 'auto';
      if (!selectedLocation) return;
      setIsRouting(true);
      setRouteError(null);
      setParkAndRideResult(null);
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== 'granted') {
          setRouteError('Location permission required');
          return;
        }
        const pos = await Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.High,
        });

        const origin = { lat: pos.coords.latitude, lng: pos.coords.longitude };
        const destination = { lat: selectedLocation.lat, lng: selectedLocation.lng };

        // Load the downloaded routing graph covering this route first, so the
        // native engine serves it instead of a slow online request.
        await ensureOfflineRoutingForPoints([origin, destination]);

        const routes = await computeRoute([origin, destination], costing);

        if (!routes.length) {
          setRouteError('No route found between these points');
          return;
        }

        // Store as preview (not active navigation)
        setRoutePreview(routes[0], routes.slice(1), selectedLocation, costing);

        // Seed the header ETA from on-device traffic so the preview and the
        // navigation HUD it starts share one computation.
        if (costing === 'auto') seedRoutePreviewTrafficEta(routes[0]);

        // Fetch traffic data along the route so the route line shows
        // color-coded congestion segments immediately.
        const routeCoords = decodePolyline(routes[0].geometry);
        fetchRouteTrafficImmediate(routeCoords);

        // Zoom map to show the entire route
        if (routes[0].boundingBox) {
          setFitBounds(routes[0].boundingBox);
        }

        // Check if park-and-ride should be offered (runs in background)
        shouldOfferParkAndRide(pos.coords.latitude, pos.coords.longitude)
          .then((result) => setShowParkAndRide(result.offered))
          .catch(() => setShowParkAndRide(false));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        setRouteError(msg || 'Could not compute route');
      } finally {
        setIsRouting(false);
      }
    },
    [selectedLocation, setRoutePreview, setFitBounds],
  );

  /** Start turn-by-turn navigation from the previewed route */
  const handleStartNavigation = useCallback(() => {
    if (!routePreview) return;
    const { routePreviewAlternates, routePreviewDestination, routePreviewCosting } =
      useNavigationStore.getState();
    startNavigation(
      routePreview,
      routePreviewAlternates,
      routePreviewDestination,
      routePreviewCosting,
    );
    setSelectedLocation(null);
    // Switch to the navigation tab
    router.push('/(tabs)/navigation');
  }, [routePreview, startNavigation, setSelectedLocation, router]);

  /** Handle transit directions */
  const handleTransitDirections = useCallback(async () => {
    if (!selectedLocation) return;
    setIsRouting(true);
    setRouteError(null);
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') {
        setRouteError('Location permission required');
        return;
      }
      const pos = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.Balanced,
      });
      const origin = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      const dest = {
        lat: selectedLocation.lat,
        lng: selectedLocation.lng,
        name: selectedLocation.name,
      };

      const enabledModes = useTransitStore.getState().enabledModes;
      const timeState = useTransitStore.getState();
      const itineraries = await planTransitTrip({
        from: origin,
        to: dest,
        modes: enabledModes,
        departureTime: timeState.departureTime?.toISOString(),
        isDepartAt: timeState.isDepartAt,
      });

      if (itineraries.length === 0) {
        setRouteError('No transit routes found');
        return;
      }
      useTransitStore.getState().setTransitOrigin(origin);
      useTransitStore.getState().setTransitDestination(dest);
      useTransitStore.getState().setItineraries(itineraries);
      useTransitStore.getState().setTransitLayerVisible(true);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setRouteError(msg || 'Transit routing failed');
    } finally {
      setIsRouting(false);
    }
  }, [selectedLocation]);

  /** Handle park-and-ride routing */
  const handleParkAndRide = useCallback(async () => {
    if (!selectedLocation) return;
    setIsRouting(true);
    setRouteError(null);
    setParkAndRideResult(null);
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status !== 'granted') {
        setRouteError('Location permission required');
        return;
      }
      const pos = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.Balanced,
      });
      const result = await planParkAndRide(
        pos.coords.latitude,
        pos.coords.longitude,
        selectedLocation.lat,
        selectedLocation.lng,
      );
      setParkAndRideResult(result);
      setRoutePreview(result.drivingLeg, [], selectedLocation, 'auto');
      if (result.drivingLeg.boundingBox) setFitBounds(result.drivingLeg.boundingBox);

      // Fetch traffic data for the park-and-ride driving leg
      const routeCoords = decodePolyline(result.drivingLeg.geometry);
      fetchRouteTrafficImmediate(routeCoords);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setRouteError(msg || 'Park & Ride routing failed');
    } finally {
      setIsRouting(false);
    }
  }, [selectedLocation, setRoutePreview, setFitBounds]);

  /** Handle transport mode change */
  const handleTransportModeChange = useCallback(
    (newMode: TransportMode) => {
      setTransportMode(newMode);
      clearRoutePreview();
      setRouteError(null);
      setParkAndRideResult(null);
      switch (newMode) {
        case 'drive':
          handleDirections('auto');
          break;
        case 'walk':
          handleDirections('pedestrian');
          break;
        case 'transit':
          handleTransitDirections();
          break;
        case 'park-and-ride':
          handleParkAndRide();
          break;
      }
    },
    [handleDirections, handleTransitDirections, handleParkAndRide, clearRoutePreview],
  );

  if (!selectedLocation && !routePreview) return null;

  const displayLocation =
    (selectedLocation ?? routePreview)
      ? (selectedLocation ?? useNavigationStore.getState().routePreviewDestination)
      : null;

  const panelContent = routePreview ? (
    // ── Phase 2: Route preview with directions ──
    <View style={styles.inner}>
      <View style={styles.header}>
        <View style={styles.titleRow}>
          <Ionicons
            name="map-outline"
            size={18}
            color={colors.primary}
            style={styles.locationIcon}
          />
          <Text style={styles.name} numberOfLines={1}>
            {displayLocation?.name ??
              `${displayLocation?.lat.toFixed(5)}, ${displayLocation?.lng.toFixed(5)}`}
          </Text>
        </View>
        <TouchableOpacity onPress={handleDismiss} style={styles.closeBtn} hitSlop={8}>
          <Ionicons name="close" size={20} color={colors.textSecondary} />
        </TouchableOpacity>
      </View>

      {/* Route summary */}
      <View style={styles.routeSummary}>
        <View style={styles.summaryItem}>
          <Ionicons name="time-outline" size={14} color={etaDisplayColor} />
          <Text style={[styles.summaryText, { color: etaDisplayColor }]}>
            {formatDuration(
              parkAndRideResult
                ? parkAndRideResult.totalDurationSeconds
                : (routePreviewTrafficEta ?? routePreview.summary.durationSeconds),
            )}
          </Text>
        </View>
        <View style={styles.summaryItem}>
          <Ionicons name="speedometer-outline" size={14} color={colors.textSecondary} />
          <Text style={styles.summaryText}>
            {formatDistance(routePreview.summary.distanceMeters)}
          </Text>
        </View>
      </View>

      {/* Transport mode selector */}
      <TransportModeSelector
        selected={transportMode}
        onSelect={handleTransportModeChange}
        showParkAndRide={showParkAndRide}
        isDark={false}
      />

      {/* Park-and-ride summary */}
      {parkAndRideResult && transportMode === 'park-and-ride' && (
        <View style={styles.parkAndRideSummary}>
          <View style={styles.parkAndRideLeg}>
            <Ionicons name="car" size={14} color={colors.primary} />
            <Text style={styles.parkAndRideText}>
              Drive to {parkAndRideResult.stationName} (
              {formatDuration(parkAndRideResult.drivingLeg.summary.durationSeconds)})
            </Text>
          </View>
          <Ionicons name="chevron-forward" size={12} color={colors.textSecondary} />
          <View style={styles.parkAndRideLeg}>
            <Ionicons name="train" size={14} color={colors.primary} />
            <Text style={styles.parkAndRideText}>
              Transit ({formatDuration(parkAndRideResult.transitLeg.duration)})
            </Text>
          </View>
        </View>
      )}

      {/* Direction steps */}
      <FlatList
        data={routePreview.legs.flatMap((l) => l.maneuvers)}
        keyExtractor={(_, i) => String(i)}
        style={styles.stepsList}
        renderItem={({ item, index }) => (
          <View style={styles.stepRow}>
            <View style={styles.stepBadge}>
              <Text style={styles.stepBadgeText}>{index + 1}</Text>
            </View>
            <View style={styles.stepContent}>
              <Text style={styles.stepInstruction} numberOfLines={2}>
                {item.instruction}
              </Text>
              <Text style={styles.stepDistance}>{formatDistance(item.distanceMeters)}</Text>
            </View>
          </View>
        )}
      />

      {/* Navigate button */}
      <View style={styles.actions}>
        <TouchableOpacity
          style={[styles.actionBtn, styles.primaryBtn]}
          onPress={handleStartNavigation}
          activeOpacity={0.8}
        >
          <Ionicons name="navigate" size={18} color={colors.white} />
          <Text style={styles.primaryBtnText}>Navigate</Text>
        </TouchableOpacity>
      </View>
    </View>
  ) : (
    // ── Phase 1: Initial location card ──
    <View style={styles.inner}>
      <View style={styles.header}>
        <View style={styles.titleRow}>
          <Ionicons name="location" size={18} color={colors.primary} style={styles.locationIcon} />
          <Text style={styles.name} numberOfLines={2}>
            {selectedLocation?.name ??
              `${selectedLocation?.lat.toFixed(5)}, ${selectedLocation?.lng.toFixed(5)}`}
          </Text>
        </View>
        <TouchableOpacity onPress={handleDismiss} style={styles.closeBtn} hitSlop={8}>
          <Ionicons name="close" size={20} color={colors.textSecondary} />
        </TouchableOpacity>
      </View>

      {selectedLocation?.name && (
        <Text style={styles.coords}>
          {selectedLocation.lat.toFixed(5)}, {selectedLocation.lng.toFixed(5)}
        </Text>
      )}

      {routeError && <Text style={styles.error}>{routeError}</Text>}

      {/* Transport mode selector */}
      <TransportModeSelector
        selected={transportMode}
        onSelect={handleTransportModeChange}
        showParkAndRide={showParkAndRide}
        isDark={false}
      />

      <View style={styles.actions}>
        <TouchableOpacity
          style={[styles.actionBtn, styles.primaryBtn]}
          onPress={() => handleTransportModeChange(transportMode)}
          disabled={isRouting}
          activeOpacity={0.8}
        >
          {isRouting ? (
            <ActivityIndicator color={colors.white} size="small" />
          ) : (
            <Ionicons name="navigate" size={18} color={colors.white} />
          )}
          <Text style={styles.primaryBtnText}>{isRouting ? 'Routing…' : 'Directions'}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );

  return (
    <View style={[styles.container, { bottom: safeBottom + 200 }]}>
      {Platform.OS === 'ios' ? (
        <GlassView material="regular" style={styles.blurCard}>
          {panelContent}
        </GlassView>
      ) : (
        <View style={[styles.blurCard, styles.androidCard]}>{panelContent}</View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: 'absolute',
    bottom: 0,
    left: spacing.md,
    right: spacing.md,
  },
  blurCard: {
    borderRadius: borderRadius.xl,
    overflow: 'hidden',
    ...shadow.md,
  },
  androidCard: {
    backgroundColor: 'rgba(255,255,255,0.96)',
  },
  inner: {
    padding: spacing.md,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: spacing.sm,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    flex: 1,
    gap: spacing.xs,
  },
  locationIcon: {
    marginTop: 2,
  },
  name: {
    ...typography.subtitle,
    color: colors.text,
    flex: 1,
  },
  closeBtn: {
    padding: 4,
  },
  coords: {
    ...typography.caption,
    color: colors.textSecondary,
    marginTop: spacing.xs,
    marginLeft: 26,
  },
  error: {
    ...typography.caption,
    color: colors.error,
    marginTop: spacing.xs,
  },
  actions: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginTop: spacing.md,
  },
  actionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    paddingVertical: spacing.sm,
    borderRadius: borderRadius.lg,
  },
  primaryBtn: {
    backgroundColor: colors.primary,
  },
  primaryBtnText: {
    ...typography.label,
    color: colors.white,
    fontWeight: '600',
  },
  secondaryBtn: {
    backgroundColor: 'rgba(0,122,255,0.1)',
  },
  secondaryBtnText: {
    ...typography.label,
    color: colors.primary,
    fontWeight: '600',
  },
  routeSummary: {
    flexDirection: 'row',
    gap: spacing.md,
    marginTop: spacing.sm,
    marginLeft: 26,
  },
  summaryItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  summaryText: {
    ...typography.caption,
    color: colors.textSecondary,
    fontWeight: '600',
  },
  stepsList: {
    maxHeight: 200,
    marginTop: spacing.sm,
  },
  stepRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: spacing.sm,
    paddingVertical: spacing.xs,
  },
  stepBadge: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: 'rgba(0,122,255,0.12)',
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 1,
  },
  stepBadgeText: {
    fontSize: 11,
    fontWeight: '700',
    color: colors.primary,
  },
  stepContent: {
    flex: 1,
  },
  stepInstruction: {
    ...typography.caption,
    color: colors.text,
  },
  stepDistance: {
    ...typography.caption,
    color: colors.textSecondary,
    fontSize: 11,
    marginTop: 1,
  },
  parkAndRideSummary: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: spacing.xs,
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.sm,
    borderRadius: borderRadius.md,
    backgroundColor: 'rgba(0,122,255,0.06)',
  },
  parkAndRideLeg: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  parkAndRideText: {
    ...typography.caption,
    color: colors.text,
    fontWeight: '500',
  },
});

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}
