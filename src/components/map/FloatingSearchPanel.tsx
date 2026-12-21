import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  FlatList,
  ScrollView,
  StyleSheet,
  Platform,
  Alert,
  Keyboard,
  ActivityIndicator,
  Switch,
  InteractionManager,
} from 'react-native';
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import * as Location from 'expo-location';
import { useTheme } from '../../contexts/ThemeContext';
import { useToast } from '../../contexts/ToastContext';
import { spacing, typography, borderRadius, sheet as sheetTokens } from '../../constants/theme';
import { GlassView } from '../common/GlassView';
import { type GeocodingResult } from '../../services/geocoding/geocodingService';
import type { UnifiedSearchResult } from '../../services/search/unifiedSearch';
import { SearchFilterSheet } from '../search/SearchFilterSheet';
import { SearchResultRow } from '../search/SearchResultRow';
import { useSearchViewStore } from '../../stores/searchViewStore';
import { isFilterEmpty, mergeFilters } from '../../services/search/searchFilters';
import { parseSearchQuery } from '../../services/search/queryParser';
import type { SearchStageMeta } from '../../services/search/searchSession';
import { usePlaceSearch } from '../../hooks/usePlaceSearch';
import { useGtfsLoadingBanner } from '../../hooks/useGtfsLoadingBanner';
import { useVoiceSearch } from '../../hooks/useVoiceSearch';
import { useOsmPoiStore } from '../../stores/osmPoiStore';
import {
  getSearchHistory,
  addSearchHistory,
  removeSearchHistory,
} from '../../services/search/searchHistoryService';
import {
  getFavorites,
  setFavorite,
  removeFavorite,
  type FavoriteLocation,
} from '../../services/favorites/favoritesService';
import { useMapStore } from '../../stores/mapStore';
import { useNavigationStore } from '../../stores/navigationStore';
import { useParkingStore } from '../../stores/parkingStore';
import { useTransitStore } from '../../stores/transitStore';
import { useStreetViewStore } from '../../stores/streetViewStore';
import { computeRoute } from '../../services/routing/routingService';
import { ensureOfflineRoutingForPoints } from '../../services/routing/offlineRouting';
import { buildRouteAlternatives } from '../../services/routing/routeAlternatives';
import type { ValhallaRoute } from '../../models/route';
import { planTransitTrip } from '../../services/transit/transitRoutingService';
import {
  localPreviewTrafficEta,
  seedRoutePreviewTrafficEta,
} from '../../services/traffic/routePreviewEta';
import { TransitDirectionsPanel } from './TransitDirectionsPanel';
import { TransportModeSelector, type TransportMode } from './TransportModeSelector';
import { CategoryPills } from './CategoryPills';
import { type OsmPoi } from '../../services/poi/osmFetcher';
import {
  fetchChargingStations,
  type ChargingStation,
} from '../../services/poi/openChargeMapService';
import {
  lookupOvertureChargingStationsNear,
  overtureChargingStationToOsmPoi,
} from '../../services/poi/overtureBaseInfrastructure';
import { resolveSearchCategories } from '../../services/poi/categoryResolver';
import { searchOtpStops, fetchOtpRoutesAtStop } from '../../services/transit/otpEndpointRegistry';
import { formatDistance } from '../../utils/units';
import { shouldOfferParkAndRide, planParkAndRide } from '../../services/routing/parkAndRideService';
import { decodePolyline } from '../../utils/polyline';
import { useTrafficStore } from '../../stores/trafficStore';
import { fetchRouteTrafficImmediate } from '../../services/traffic/trafficFlowService';
import { useSettingsStore } from '../../stores/settingsStore';
import { ETA_COLOR_GREEN } from '../../services/traffic/routeTrafficService';
import { getRouteTrafficColor } from '../../services/traffic/routeTrafficCache';
import type { GeocodingEntry } from '../../models/geocoding';
import type { ParkAndRideResult } from '../../services/routing/parkAndRideService';
import {
  applySearchView,
  destinationToGeocodingResult,
  geocodingResultToSearchResult,
  horizonFrameBounds,
  isSameDestination,
  preferNearbyResults,
  prioritizeTransitStations,
  selectSearchPins,
  shouldFrameResults,
} from './floatingSearchPanelHelpers';
import { createQueryPlan, type QueryPlan } from '../../services/search/queryPlan';
import { HORIZON_POLICIES, horizonFetchRadiusDeg } from '../../services/search/searchHorizon';
import { unifiedSearch } from '../../services/search/unifiedSearch';
import { resolveSearchCamera } from '../../utils/searchCamera';

/** Cap on POIs a quick-category pill returns (list rows + map pins). */
const CATEGORY_RESULT_LIMIT = 60;

/**
 * Stations asked of Open Charge Map for the EV pill.
 *
 * The API returns nearest-first and caps the response at `maxresults`, so the
 * old value of 100 meant "the 100 closest stations", which in a metro is only a
 * ~9 km disc — the map then showed a fraction of what Open Charge Map itself
 * paints across the same view. 500 keeps a metro viewport populated without
 * making the JSON payload unreasonable.
 */
const OCM_MAX_RESULTS = 500;

/** How long a GPS fix may be reused for search anchoring/promotion. */
const USER_LOCATION_MAX_AGE_MS = 5 * 60 * 1000;

/** Convert a UnifiedSearchResult into the GeocodingResult shape the results list expects. */
function unifiedToGeocodingResult(r: UnifiedSearchResult): GeocodingResult {
  const entry: GeocodingEntry = {
    // Deterministic id: a random one per emission breaks list identity and the
    // surface that lets rows show distance/rating from the ranked result.
    // Address rows get a synthetic negative id, the same space Overture/saved
    // places use, so they can never collide with a real OSM node id (history
    // dedupes by id).
    id: r.poi?.id ?? -(Math.abs(Math.round(r.lat * 1e6 + r.lng * 1e3)) + 1),
    text: r.name,
    type: r.type === 'address' ? 'address' : 'place',
    housenumber: r.poi?.tags['addr:housenumber'] ?? null,
    street: r.poi?.tags['addr:street'] ?? null,
    city: r.city ?? r.poi?.tags['addr:city'] ?? null,
    state: r.poi?.tags['addr:state'] ?? null,
    postcode: r.poi?.tags['addr:postcode'] ?? null,
    country: r.poi?.tags['addr:country'] ?? null,
    lat: r.lat,
    lng: r.lng,
  };
  return { entry, rank: r.score, poi: r.poi };
}

/**
 * Convert a GeocodingEntry (e.g. a geocoded address) into the OsmPoi shape
 * the place card expects, so tapping a plain address result opens the full
 * place card instead of jumping straight to the directions panel.
 */
function geocodingEntryToOsmPoi(entry: GeocodingEntry): OsmPoi {
  return {
    // Negative ID space so the card's "Update Place Info" (OSM edit)
    // affordance is not offered for a plain geocoded address.
    id: -Math.max(1, Math.abs(entry.id)),
    lat: entry.lat,
    lng: entry.lng,
    name: entry.text,
    type: 'place',
    subtype: 'address',
    tags: {
      'polaris:source': 'geocode',
      'addr:full': entry.text,
      ...(entry.street ? { 'addr:street': entry.street } : {}),
      ...(entry.housenumber ? { 'addr:housenumber': entry.housenumber } : {}),
      ...(entry.city ? { 'addr:city': entry.city } : {}),
      ...(entry.state ? { 'addr:state': entry.state } : {}),
      ...(entry.postcode ? { 'addr:postcode': entry.postcode } : {}),
      ...(entry.country ? { 'addr:country': entry.country } : {}),
    },
  };
}

// ─────────────────────────────────────────────
// Open Charge Map → OsmPoi conversion helpers
// ─────────────────────────────────────────────

/**
 * Convert an Open Charge Map charging station to an OsmPoi for display
 * alongside OSM results on the map.
 */
function chargingStationToOsmPoi(station: ChargingStation): OsmPoi {
  const tags: Record<string, string> = {
    amenity: 'charging_station',
    // The OCM id is what the POI card uses to fetch the full record (connectors,
    // power, bay count) — the negative display id is not a valid OCM lookup.
    'ocm:id': String(station.id),
    // Lets the card tell an OCM station from an OSM one without guessing from
    // the sign of the id.
    'polaris:source': 'openchargemap',
  };
  if (station.operator) tags['operator'] = station.operator;
  if (station.address) tags['addr:full'] = station.address;
  if (station.connectorCount > 0) {
    tags['capacity'] = String(station.connectorCount);
  }
  if (station.connections.length > 0) {
    tags['socket:type'] = station.connections.map((c) => c.type).join(';');
  }
  if (station.isOperational != null) {
    tags['ocm:operational'] = station.isOperational ? 'yes' : 'no';
  }
  const maxPower = station.connections.reduce((max, c) => Math.max(max, c.powerKW ?? 0), 0);
  if (maxPower > 0) tags['charging:max_power'] = `${maxPower} kW`;

  return {
    // Use negative IDs to distinguish OCM-sourced POIs from OSM ones
    id: -station.id,
    lat: station.lat,
    lng: station.lng,
    name: station.name || 'EV Charging Station',
    type: 'amenity',
    subtype: 'charging_station',
    tags,
  };
}

/**
 * Merge OSM POIs with Open Charge Map POIs. Open Charge Map is the primary
 * source for charging stations — OSM duplicates within ~30m of an OCM station
 * are filtered out to avoid clutter.
 */
function mergeChargingPois(osmPois: OsmPoi[], ocmPois: OsmPoi[]): OsmPoi[] {
  if (ocmPois.length === 0) return osmPois;

  const DEDUP_THRESHOLD_KM = 0.03; // 30 meters
  // Filter out OSM stations that already exist in Open Charge Map
  const filteredOsm = osmPois.filter((osm) => {
    return !ocmPois.some((ocm) => {
      const dlat = osm.lat - ocm.lat;
      const dlng = osm.lng - ocm.lng;
      const dist = Math.sqrt(dlat * dlat + dlng * dlng) * 111; // approx km
      return dist < DEDUP_THRESHOLD_KM;
    });
  });

  // OCM results first — primary data source for charging stations
  return [...ocmPois, ...filteredOsm];
}

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────
type PanelMode =
  | 'idle'
  | 'searching'
  | 'setting-home'
  | 'setting-work'
  | 'setting-pin'
  | 'location'
  | 'route-preview'
  | 'transit-preview';

interface FloatingSearchPanelProps {
  /** Extra bottom offset so it doesn't overlap the locate button */
  bottomInsetExtra?: number;
  /** Called when the user taps the settings icon */
  onProfilePress?: () => void;
  /**
   * Icon for the trailing button in the search pill.
   *
   * It used to always be a person, even where the action opens Settings — an icon
   * that says "account" and does "settings" is a small lie the user notices. The
   * map passes `settings` because that is what its button does.
   */
  profileIcon?: 'person' | 'settings';
  /** Called when the user taps the locate/find-me button */
  onLocatePress?: () => void;
  /** When true, renders as an embedded panel (no absolute positioning, no map controls, no profile/bookmark buttons) */
  embedded?: boolean;
}

// ─────────────────────────────────────────────
// Map controls column — layers toggle + locate button anchored above the panel
// ─────────────────────────────────────────────
function LayersCardContent({
  trafficVisible,
  onTrafficToggle,
  transitVisible,
  onTransitToggle,
  streetViewVisible,
  onStreetViewToggle,
  isDark,
}: {
  trafficVisible: boolean;
  onTrafficToggle: (v: boolean) => void;
  transitVisible: boolean;
  onTransitToggle: (v: boolean) => void;
  streetViewVisible: boolean;
  onStreetViewToggle: (v: boolean) => void;
  isDark: boolean;
}) {
  const { colors } = useTheme();
  const textColor = isDark ? '#EBEBF5' : colors.text;
  const subtextColor = isDark ? '#A0A0B8' : colors.textSecondary;
  const chipBg = isDark ? '#3A3A58' : '#E5E5EA';
  const chipActiveBg = '#007AFF';
  const mapStyle = useMapStore((s) => s.mapStyle);
  const setMapStyle = useMapStore((s) => s.setMapStyle);

  return (
    <>
      <Text style={[ctrlStyles.cardTitle, { color: textColor }]}>Map Layers</Text>

      {/* Map type selector */}
      <Text style={[ctrlStyles.sectionLabel, { color: subtextColor }]}>Map Type</Text>
      <View style={ctrlStyles.chipRow}>
        <TouchableOpacity
          style={[
            ctrlStyles.chip,
            { backgroundColor: mapStyle === 'default' ? chipActiveBg : chipBg },
          ]}
          onPress={() => setMapStyle('default')}
          activeOpacity={0.7}
        >
          <Ionicons
            name="map-outline"
            size={15}
            color={mapStyle === 'default' ? '#FFF' : textColor}
          />
          <Text
            style={[ctrlStyles.chipLabel, { color: mapStyle === 'default' ? '#FFF' : textColor }]}
          >
            Default
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[
            ctrlStyles.chip,
            { backgroundColor: mapStyle === 'satellite' ? chipActiveBg : chipBg },
          ]}
          onPress={() => setMapStyle('satellite')}
          activeOpacity={0.7}
        >
          <Ionicons
            name="earth-outline"
            size={15}
            color={mapStyle === 'satellite' ? '#FFF' : textColor}
          />
          <Text
            style={[ctrlStyles.chipLabel, { color: mapStyle === 'satellite' ? '#FFF' : textColor }]}
          >
            Satellite
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[
            ctrlStyles.chip,
            { backgroundColor: mapStyle === 'terrain' ? chipActiveBg : chipBg },
          ]}
          onPress={() => setMapStyle('terrain')}
          activeOpacity={0.7}
        >
          <Ionicons
            name="trail-sign-outline"
            size={15}
            color={mapStyle === 'terrain' ? '#FFF' : textColor}
          />
          <Text
            style={[ctrlStyles.chipLabel, { color: mapStyle === 'terrain' ? '#FFF' : textColor }]}
          >
            Terrain
          </Text>
        </TouchableOpacity>
      </View>

      {/* Traffic toggle */}
      <View style={ctrlStyles.cardDivider} />
      <View style={ctrlStyles.cardRow}>
        <Ionicons name="car" size={18} color="#FF9500" style={ctrlStyles.cardRowIcon} />
        <Text style={[ctrlStyles.cardRowLabel, { color: textColor }]}>Traffic</Text>
        <Switch
          value={trafficVisible}
          onValueChange={onTrafficToggle}
          trackColor={{ false: '#555', true: '#007AFF' }}
        />
      </View>

      {/* Transit toggle */}
      <View style={ctrlStyles.cardDivider} />
      <View style={ctrlStyles.cardRow}>
        <Ionicons name="bus" size={18} color="#1A5BA5" style={ctrlStyles.cardRowIcon} />
        <Text style={[ctrlStyles.cardRowLabel, { color: textColor }]}>Transit</Text>
        <Switch
          value={transitVisible}
          onValueChange={onTransitToggle}
          trackColor={{ false: '#555', true: '#007AFF' }}
        />
      </View>

      {/* Street View coverage toggle */}
      <View style={ctrlStyles.cardDivider} />
      <View style={ctrlStyles.cardRow}>
        <Ionicons
          name="binoculars-outline"
          size={18}
          color="#FF6F00"
          style={ctrlStyles.cardRowIcon}
        />
        <Text style={[ctrlStyles.cardRowLabel, { color: textColor }]}>Street View</Text>
        <Switch
          value={streetViewVisible}
          onValueChange={onStreetViewToggle}
          trackColor={{ false: '#555', true: '#007AFF' }}
        />
      </View>
    </>
  );
}

function CtrlBtn({
  icon,
  onPress,
  isDark,
  active,
  label,
}: {
  icon: string;
  onPress: () => void;
  isDark: boolean;
  active?: boolean;
  label: string;
}) {
  const { colors } = useTheme();
  const iconColor = active ? '#0A84FF' : isDark ? '#EBEBF5' : colors.text;
  return (
    <GlassView material="regular" isInteractive style={ctrlStyles.btn}>
      <TouchableOpacity
        onPress={onPress}
        activeOpacity={0.7}
        style={ctrlStyles.btnInner}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ selected: !!active }}
      >
        <Ionicons name={icon as any} size={20} color={iconColor} />
      </TouchableOpacity>
    </GlassView>
  );
}

export function MapControlsColumn({
  onLocatePress,
  isDark,
}: {
  onLocatePress?: () => void;
  isDark: boolean;
}) {
  const [layersOpen, setLayersOpen] = useState(false);
  const trafficLayerVisible = useMapStore((s) => s.trafficLayerVisible);
  const setTrafficLayerVisible = useMapStore((s) => s.setTrafficLayerVisible);
  const transitLayerVisible = useTransitStore((s) => s.transitLayerVisible);
  const setTransitLayerVisible = useTransitStore((s) => s.setTransitLayerVisible);
  const streetViewLayerVisible = useStreetViewStore((s) => s.streetViewLayerVisible);
  const setStreetViewLayerVisible = useStreetViewStore((s) => s.setStreetViewLayerVisible);
  const parkingSpot = useParkingStore((s) => s.spot);
  const saveParking = useParkingStore((s) => s.saveCurrentLocation);
  const clearParking = useParkingStore((s) => s.clearSpot);

  const handleParkingPress = (): void => {
    if (parkingSpot) {
      Alert.alert('Parking spot', 'Clear your saved parking spot?', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Clear', style: 'destructive', onPress: () => clearParking() },
      ]);
    } else {
      void saveParking();
    }
  };

  return (
    <View style={ctrlStyles.column}>
      {/* Layers popup — floats above the buttons */}
      {layersOpen && (
        <GlassView material="regular" style={ctrlStyles.layersCard}>
          <LayersCardContent
            trafficVisible={trafficLayerVisible}
            onTrafficToggle={setTrafficLayerVisible}
            transitVisible={transitLayerVisible}
            onTransitToggle={setTransitLayerVisible}
            streetViewVisible={streetViewLayerVisible}
            onStreetViewToggle={setStreetViewLayerVisible}
            isDark={isDark}
          />
        </GlassView>
      )}

      {/* Stacked floating glass buttons */}
      <CtrlBtn
        isDark={isDark}
        icon="layers"
        label="Map layers and type"
        onPress={() => setLayersOpen((v) => !v)}
      />
      <CtrlBtn
        isDark={isDark}
        icon={parkingSpot ? 'car-sport' : 'car-outline'}
        active={!!parkingSpot}
        label={parkingSpot ? 'Clear saved parking spot' : 'Save parking spot'}
        onPress={handleParkingPress}
      />
      <CtrlBtn isDark={isDark} icon="locate" label="Locate me" onPress={() => onLocatePress?.()} />
    </View>
  );
}

const ctrlStyles = StyleSheet.create({
  column: {
    alignSelf: 'flex-end',
    alignItems: 'flex-end',
    marginBottom: 8,
    gap: 8,
  },
  btn: {
    width: 46,
    height: 46,
    borderRadius: borderRadius.control,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  btnInner: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  layersCard: {
    borderRadius: borderRadius.panel,
    borderCurve: 'continuous',
    paddingVertical: 12,
    paddingHorizontal: 16,
    minWidth: 190,
    overflow: 'hidden',
  },
  cardTitle: {
    fontSize: 14,
    fontWeight: '600',
    marginBottom: 8,
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: '500',
    marginBottom: 5,
  },
  chipRow: {
    flexDirection: 'row' as const,
    gap: 7,
    marginBottom: 4,
  },
  chip: {
    flexDirection: 'row' as const,
    alignItems: 'center' as const,
    paddingVertical: 5,
    paddingHorizontal: 10,
    borderRadius: borderRadius.md,
    gap: 4,
  },
  chipLabel: {
    fontSize: 12,
    fontWeight: '500' as const,
  },
  cardDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: 'rgba(128,128,128,0.3)',
    marginVertical: 8,
  },
  cardRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  cardRowIcon: {
    marginRight: 8,
  },
  cardRowLabel: {
    flex: 1,
    fontSize: 15,
  },
});

// ─────────────────────────────────────────────
// Glass container — wraps GlassView for regular floating panels
// ─────────────────────────────────────────────
function GlassPanel({ children, style }: { children: React.ReactNode; style?: object }) {
  return (
    <GlassView material="regular" style={[styles.glassPanel, style]}>
      {children}
    </GlassView>
  );
}

// ─────────────────────────────────────────────
// Favorite pill/icon button
// ─────────────────────────────────────────────
interface FavChipProps {
  icon: string;
  label: string;
  iconBg: string;
  subtitle?: string;
  onPress: () => void;
  onLongPress?: () => void;
  unset?: boolean;
  isDark: boolean;
}

function FavChip({
  icon,
  label,
  iconBg,
  subtitle,
  onPress,
  onLongPress,
  unset,
  isDark,
}: FavChipProps) {
  const { colors } = useTheme();
  const textColor = isDark ? '#F2F2F7' : colors.text;
  const subColor = isDark ? '#8E8E93' : colors.textSecondary;

  return (
    <TouchableOpacity
      onPress={onPress}
      onLongPress={onLongPress}
      activeOpacity={0.7}
      style={styles.favChip}
    >
      <View style={[styles.favIconCircle, { backgroundColor: iconBg, opacity: unset ? 0.55 : 1 }]}>
        <Ionicons name={icon as any} size={22} color="#fff" />
        {unset && (
          <View style={styles.favUnsetBadge}>
            <Ionicons name="add" size={10} color="#fff" />
          </View>
        )}
      </View>
      <Text style={[styles.favLabel, { color: textColor }]} numberOfLines={1}>
        {label}
      </Text>
      {subtitle ? (
        <Text style={[styles.favSub, { color: subColor }]} numberOfLines={1}>
          {subtitle}
        </Text>
      ) : null}
    </TouchableOpacity>
  );
}

/**
 * The camera the user is actually looking at.
 *
 * `mapStore.viewport` is a *command* channel for programmatic moves (locate,
 * result select, fitBounds) — it is never written back when the user pans. The
 * live camera only exists in the viewport bounds the map publishes on settle,
 * so every search that should happen "where the user is looking" must read it
 * here instead of from `mapStore.viewport`.
 */
function liveViewportContext(): { lat: number; lng: number; zoom: number } {
  const { viewportBounds, currentZoom } = useOsmPoiStore.getState();
  return resolveSearchCamera(useMapStore.getState().viewport, viewportBounds, currentZoom);
}

// ─────────────────────────────────────────────
// Main component
// ─────────────────────────────────────────────
export function FloatingSearchPanel({
  bottomInsetExtra = 0,
  onProfilePress,
  profileIcon = 'person',
  onLocatePress,
  embedded = false,
}: FloatingSearchPanelProps) {
  const { colors, isDark } = useTheme();
  const { showToast } = useToast();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const setViewport = useMapStore((s) => s.setViewport);
  const setSelectedLocation = useMapStore((s) => s.setSelectedLocation);
  const setFitBounds = useMapStore((s) => s.setFitBounds);
  const pendingDirectionsTarget = useMapStore((s) => s.pendingDirectionsTarget);
  const setPendingDirectionsTarget = useMapStore((s) => s.setPendingDirectionsTarget);
  const pendingSearchQuery = useMapStore((s) => s.pendingSearchQuery);
  const setPendingSearchQuery = useMapStore((s) => s.setPendingSearchQuery);
  const routePreview = useNavigationStore((s) => s.routePreview);
  const setRoutePreview = useNavigationStore((s) => s.setRoutePreview);
  const routePreviewAlternates = useNavigationStore((s) => s.routePreviewAlternates);
  const clearRoutePreview = useNavigationStore((s) => s.clearRoutePreview);
  const startNavigation = useNavigationStore((s) => s.startNavigation);
  const routePreviewTrafficEta = useNavigationStore((s) => s.routePreviewTrafficEta);
  const routePreviewCosting = useNavigationStore((s) => s.routePreviewCosting);
  const normalizedSegments = useTrafficStore((s) => s.normalizedSegments);

  // Shared with the map layer, CarPlay and the ETA readout via the route
  // traffic cache — the scan only reruns when the route or the feed changes.
  const routePreviewGeometry = routePreview?.geometry ?? '';
  const routePreviewEtaColor = useMemo(() => {
    if (routePreviewGeometry.length === 0 || normalizedSegments.length === 0)
      return ETA_COLOR_GREEN;
    return getRouteTrafficColor(routePreviewGeometry, normalizedSegments).color;
  }, [routePreviewGeometry, normalizedSegments]);
  const routePreviewWaypoints = useNavigationStore((s) => s.routePreviewWaypoints);
  const setRoutePreviewWaypoints = useNavigationStore((s) => s.setRoutePreviewWaypoints);
  const transitDirectionsActive = useTransitStore((s) => s.directionsActive);
  const transitLayerVisible = useTransitStore((s) => s.transitLayerVisible);
  const isLoadingLines = useTransitStore((s) => s.isLoadingLines);
  // Transit GTFS loading banner, auto-dismissed after 15s.
  const gtfsLoadingAgency = useGtfsLoadingBanner();

  const [mode, setMode] = useState<PanelMode>('idle');
  const [results, setResults] = useState<GeocodingResult[]>([]);
  const [history, setHistory] = useState<GeocodingResult[]>([]);
  const [favorites, setFavorites] = useState<FavoriteLocation[]>([]);
  const [selectedResult, setSelectedResult] = useState<GeocodingResult | null>(null);
  const [isRouting, setIsRouting] = useState(false);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [isTransitRouting, setIsTransitRouting] = useState(false);
  // The sidebar starts with Recents expanded (it has the room); phones keep the
  // collapsed one-row list.
  const [recentsExpanded, setRecentsExpanded] = useState(embedded);
  const [transportMode, setTransportMode] = useState<TransportMode>('drive');
  const [showParkAndRide, setShowParkAndRide] = useState(false);
  const [parkAndRideResult, setParkAndRideResult] = useState<ParkAndRideResult | null>(null);
  const [showSearchThisArea, setShowSearchThisArea] = useState(false);
  const [addingStop, setAddingStop] = useState(false);
  const [stopSearchResults, setStopSearchResults] = useState<UnifiedSearchResult[]>([]);
  const [showFilters, setShowFilters] = useState(false);
  const searchFilters = useSearchViewStore((s) => s.filters);
  const searchSort = useSearchViewStore((s) => s.sort);
  /** Unfiltered merge for the current query, so a filter change re-applies locally. */
  const mergedRowsRef = useRef<GeocodingResult[]>([]);
  /** Query the merged rows were built from (filters re-apply against it). */
  const viewQueryRef = useRef('');
  const activeFilterCount =
    (searchFilters.openNow != null ? 1 : 0) +
    (searchFilters.minRating != null ? 1 : 0) +
    (searchFilters.maxPriceLevel != null ? 1 : 0) +
    (searchFilters.maxDistanceKm != null ? 1 : 0) +
    ((searchFilters.categories?.length ?? 0) > 0 ? 1 : 0);
  const [activeCategory, setActiveCategory] = useState<string | null>(null);
  const activeCategoryQueryRef = useRef('');
  const searchAnchorRef = useRef<{ lat: number; lng: number } | null>(null);
  // True while waiting for the camera to settle after a search fit, so the
  // anchor is captured at the fitted viewport rather than mid-animation.
  const anchorPendingRef = useRef(false);
  // Whether the next result emission should move the camera. Only an explicit
  // submit sets this; live autosuggest typing must leave the map where it is.
  const fitResultsOnEmitRef = useRef(false);
  // Where the user was looking when they submitted, and how far the camera may
  // travel: a "nearby" query (bagels, coffee…) must never fly to a far cluster.
  // The camera — not GPS — because a submit answers the area on screen; using
  // the user's position picked pins from the map's old centre after a pan.
  const fitAnchorRef = useRef<{ lat: number; lng: number } | null>(null);
  /** The query plan built for the submitted text (camera framing + pin policy). */
  const fitPlanRef = useRef<QueryPlan | null>(null);
  /**
   * The area the current answer covers, from the search engine's horizon
   * decision (`searchHorizon.ts`): the radius that trimmed the result list and
   * the anchor it was measured from. The camera frames *this* circle instead of
   * the bounding box of whichever pins happened to arrive — otherwise a
   * "whole foods" answer with two branches either side of the user frames a
   * sliver, and a single branch frames a street corner.
   */
  const horizonRef = useRef<{ radiusKm: number; anchor: { lat: number; lng: number } } | null>(
    null,
  );
  const categorySearchResults = useOsmPoiStore((s) => s.categorySearchResults);
  const isCategorySearching = useOsmPoiStore((s) => s.isCategorySearching);
  const pendingStopSelection = useMapStore((s) => s.pendingStopSelection);
  const setPendingStopSelection = useMapStore((s) => s.setPendingStopSelection);
  const setStopSearchMarkers = useMapStore((s) => s.setStopSearchMarkers);

  const viewportBounds = useOsmPoiStore((s) => s.viewportBounds);

  const inputRef = useRef<TextInput>(null);
  const stopSearchInputRef = useRef<TextInput>(null);
  const fadeAnim = useSharedValue(0);
  const userLocationRef = useRef<{ lat: number; lng: number; at: number } | null>(null);
  /** Guards against overlapping GPS fixes while one is in flight. */
  const userLocationPendingRef = useRef(false);

  // ── Unified search (shared session hook) ────────────────────────────────
  /** Latest staged unified results (local first, then the full merge). */
  const unifiedResultsRef = useRef<UnifiedSearchResult[]>([]);
  /** Ranked result per row id, so rows keep distance/rating/open-now. */
  const searchMetaRef = useRef<Map<string, UnifiedSearchResult>>(new Map());
  const stationResultsRef = useRef<GeocodingResult[]>([]);
  /** Query whose auxiliary transit (OTP) search is active. */
  const auxQueryRef = useRef('');
  const auxAbortRef = useRef<AbortController | null>(null);
  /** Generation counter for the direct Overpass category-pill flow. */
  const categorySearchGenRef = useRef(0);
  /** Aborts the in-flight category-pill search when it is superseded. */
  const categoryAbortRef = useRef<AbortController | null>(null);

  /**
   * Apply the search filter/sort view to merged rows — the same layer
   * `usePlaceSearch` applies for the Search tab. Without it the panel's filter
   * sheet was cosmetic (only the category filter reached the engine).
   */
  const orderForView = useCallback((rows: GeocodingResult[]): GeocodingResult[] => {
    if (rows.length === 0) return rows;
    const { filters, sort } = useSearchViewStore.getState();
    const effective = mergeFilters(parseSearchQuery(viewQueryRef.current), filters);
    const bounds = useOsmPoiStore.getState().viewportBounds;
    const anchor = bounds
      ? { lat: (bounds.minLat + bounds.maxLat) / 2, lng: (bounds.minLng + bounds.maxLng) / 2 }
      : userLocationRef.current;
    return prioritizeTransitStations(
      applySearchView(rows, searchMetaRef.current, anchor, effective, sort),
      sort,
    );
  }, []);

  const applyMergedResults = useCallback(
    (updateMap: boolean) => {
      const unifiedResults = unifiedResultsRef.current.map(unifiedToGeocodingResult);
      // Ranked payload per row id, so rows keep distance/rating/open-now.
      searchMetaRef.current = new Map(
        unifiedResults.map((converted, i) => [
          String(converted.entry.id),
          unifiedResultsRef.current[i],
        ]),
      );
      const stationResults = stationResultsRef.current;
      const stationNames = new Set(stationResults.map((s) => s.entry.text.toLowerCase()));
      const filteredUnified = unifiedResults.filter(
        (r) => !stationNames.has(r.entry.text.toLowerCase()),
      );

      // Ranked order, best first: transit stations are a deliberate boost, then
      // the place rows ordered around where the user is looking. Proximity
      // ordering puts the local branches first and drops the distant tail.
      const bounds = useOsmPoiStore.getState().viewportBounds;
      const anchor = bounds
        ? { lat: (bounds.minLat + bounds.maxLat) / 2, lng: (bounds.minLng + bounds.maxLng) / 2 }
        : userLocationRef.current;
      const displayedResults = [
        ...stationResults,
        ...preferNearbyResults(
          filteredUnified,
          anchor,
          fitPlanRef.current ?? createQueryPlan(viewQueryRef.current),
        ),
      ];
      // Keep the unfiltered merge: a filter/sort change re-applies locally (see
      // the effect below) instead of re-running the search.
      mergedRowsRef.current = displayedResults;
      setResults(orderForView(displayedResults));

      const mapPois: OsmPoi[] = displayedResults
        .filter((result) => result.entry.type !== 'station')
        .map(
          (result) =>
            result.poi ?? {
              id: result.entry.id,
              lat: result.entry.lat,
              lng: result.entry.lng,
              name: result.entry.text,
              type: 'amenity',
              subtype: 'place',
              tags: {
                ...(result.entry.street ? { 'addr:street': result.entry.street } : {}),
                ...(result.entry.housenumber
                  ? { 'addr:housenumber': result.entry.housenumber }
                  : {}),
                ...(result.entry.city ? { 'addr:city': result.entry.city } : {}),
                ...(result.entry.state ? { 'addr:state': result.entry.state } : {}),
                ...(result.entry.postcode ? { 'addr:postcode': result.entry.postcode } : {}),
                ...(result.entry.country ? { 'addr:country': result.entry.country } : {}),
              },
            },
        );

      if (mapPois.length > 0) {
        // Always refresh the suggestion pins so the list and map stay in sync.
        // The camera only moves when the search was explicitly committed
        // (`updateMap`); live autosuggest typing must never pan the map.
        // On submit, pins are ordered nearest to where the user searched from so
        // a dense far-away cluster can't take over the map.
        const plan = fitPlanRef.current ?? createQueryPlan(viewQueryRef.current);
        const pinAnchor = updateMap ? fitAnchorRef.current : null;
        const fitPois = selectSearchPins(mapPois, pinAnchor, plan);
        useOsmPoiStore.getState().setCategorySearch([], fitPois, false);

        // Frame the area the query was answered in, not the pins' own box. The
        // engine already trimmed the list to that radius (`searchHorizon.ts`),
        // so the camera lands on the same area the rows cover: the
        // neighbourhood for a dense "coffee" search, the metro for a sparse
        // "whole foods" one. Falls back to the pins' bounds when the query had
        // no horizon (nothing was a strong enough match to size an area).
        const horizon = horizonRef.current;
        const fitBounds = horizonFrameBounds(fitPois, horizon?.anchor, horizon?.radiusKm);
        // A nearby-intent query (category/cuisine) is answered by the places
        // around the user: if every match is a long way off, keep the camera
        // where it is instead of yanking the map to another city. Place/brand/
        // address searches may still frame a distant result (that is the intent).
        const mayFrame = shouldFrameResults(fitPois, fitAnchorRef.current, plan);

        if (updateMap && fitBounds && mayFrame) {
          const live = liveViewportContext();
          useOsmPoiStore.getState().setZoomAndBounds(live.zoom, fitBounds);
          useMapStore
            .getState()
            .setFitBounds(
              [fitBounds.minLng, fitBounds.minLat, fitBounds.maxLng, fitBounds.maxLat],
              'search',
            );
          anchorPendingRef.current = true;
        } else {
          // No camera move: anchor "Search this area" to the current viewport so
          // panning after an autosuggest search still offers a re-search.
          anchorPendingRef.current = false;
          const bounds = useOsmPoiStore.getState().viewportBounds;
          if (bounds) {
            searchAnchorRef.current = {
              lat: (bounds.minLat + bounds.maxLat) / 2,
              lng: (bounds.minLng + bounds.maxLng) / 2,
            };
          }
        }
      } else {
        useOsmPoiStore.getState().clearCategorySearch();
      }
    },
    [orderForView],
  );

  // A filter/sort change re-applies to the rows already on screen, matching the
  // Search tab (no search is re-run for rating/price/open-now/distance).
  useEffect(() => {
    if (mergedRowsRef.current.length === 0) return;
    setResults(orderForView(mergedRowsRef.current));
  }, [searchFilters, searchSort, orderForView]);

  // Keep the route preview header priced by the same on-device traffic model
  // as its option rows. Provider whole-route ETAs used to overwrite the header
  // for the primary only, so every option changed the moment one was selected
  // (the alternate never got the same provider answer).
  useEffect(() => {
    if (mode !== 'route-preview' || routePreviewCosting !== 'auto' || !routePreview) return;
    if (parkAndRideResult) return;
    const eta = localPreviewTrafficEta(routePreview, normalizedSegments);
    useNavigationStore.getState().setRoutePreviewTrafficEta(eta.seconds, eta.matchRatio);
  }, [mode, routePreview, routePreviewCosting, normalizedSegments, parkAndRideResult]);

  const startAuxiliarySearch = useCallback(
    (text: string) => {
      auxAbortRef.current?.abort();
      const controller = new AbortController();
      auxAbortRef.current = controller;
      // Transit stops are viewport-dependent: query them around the camera, not
      // the last programmatic move. Apple Maps POIs now come from the unified
      // engine (source `mapkit`) so every consumer ranks the same candidates.
      const { lat, lng } = liveViewportContext();

      void searchOtpStops(text, lat, lng)
        .catch(() => [] as Array<{ name: string; lat: number; lon: number; id: string }>)
        .then((otpStops) => {
          if (auxAbortRef.current !== controller || controller.signal.aborted) return;

          stationResultsRef.current = otpStops.map((s, i) => ({
            entry: {
              id: -(1_000_000 + i),
              text: s.name,
              type: 'station' as const,
              housenumber: null,
              street: null,
              city: null,
              state: null,
              postcode: null,
              country: null,
              lat: s.lat,
              lng: s.lon,
              otpStopId: s.id,
            },
            rank: 100 + i,
          }));

          applyMergedResults(fitResultsOnEmitRef.current);
        });
    },
    [applyMergedResults],
  );

  const handleUnifiedEmission = useCallback(
    (emitted: UnifiedSearchResult[], meta: SearchStageMeta) => {
      const text = meta.query;

      if (text.length < 2) {
        unifiedResultsRef.current = [];
        stationResultsRef.current = [];
        auxQueryRef.current = '';
        mergedRowsRef.current = [];
        viewQueryRef.current = '';
        horizonRef.current = null;
        setResults([]);
        if (meta.final) applyMergedResults(fitResultsOnEmitRef.current);
        useOsmPoiStore.getState().setIsCategorySearching(false);
        return;
      }

      unifiedResultsRef.current = emitted;
      viewQueryRef.current = text;
      // The engine reports the area this answer covers; the camera frames it on
      // submit. Later emissions may narrow or widen it, so always take the
      // newest. `undefined` means the query had no strong match to size an area
      // (or this emission was a local fallback), in which case the framing
      // falls back to the pins' own bounds.
      if (meta.horizon) horizonRef.current = meta.horizon;

      // First emission for a new query starts the auxiliary transit search so
      // it runs alongside the rest of the unified pipeline.
      if (text !== auxQueryRef.current) {
        auxQueryRef.current = text;
        stationResultsRef.current = [];
        startAuxiliarySearch(text);
      }

      if (!meta.final) {
        // Staged rows go through the same proximity + filter view as the final
        // emission, but pins wait for the final merge so a fast intermediate
        // stage cannot thrash the map annotations.
        const staged = emitted.map(unifiedToGeocodingResult);
        searchMetaRef.current = new Map(
          staged.map((converted, i) => [String(converted.entry.id), emitted[i]]),
        );
        const bounds = useOsmPoiStore.getState().viewportBounds;
        const anchor = bounds
          ? { lat: (bounds.minLat + bounds.maxLat) / 2, lng: (bounds.minLng + bounds.maxLng) / 2 }
          : userLocationRef.current;
        const rows = preferNearbyResults(staged, anchor, createQueryPlan(text));
        mergedRowsRef.current = rows;
        setResults(orderForView(rows));
        useOsmPoiStore.getState().setIsCategorySearching(true);
        return;
      }

      applyMergedResults(fitResultsOnEmitRef.current);
      // A submit frames the results once; later emissions (aux transit/MapKit
      // results, refetches) must not move the camera again.
      fitResultsOnEmitRef.current = false;
      useOsmPoiStore.getState().setIsCategorySearching(false);
    },
    [applyMergedResults, startAuxiliarySearch],
  );

  const {
    query,
    setQuery,
    submit: submitSearch,
    refetch,
    clear: clearSearch,
  } = usePlaceSearch({
    limit: 20,
    getContext: () => {
      const live = liveViewportContext();
      const vb = useOsmPoiStore.getState().viewportBounds;
      return {
        lat: live.lat,
        lng: live.lng,
        zoom: live.zoom,
        viewportBounds: vb
          ? { south: vb.minLat, north: vb.maxLat, west: vb.minLng, east: vb.maxLng }
          : undefined,
        userLocation: userLocationRef.current ?? undefined,
      };
    },
    onResults: handleUnifiedEmission,
  });

  // Progressive disclosure for the results list.
  const [visibleCount, setVisibleCount] = useState(20);
  useEffect(() => {
    setVisibleCount(20);
  }, [query]);
  const visibleResults = useMemo(() => results.slice(0, visibleCount), [results, visibleCount]);
  const loadMoreResults = useCallback(() => setVisibleCount((count) => count + 20), []);
  const hasMoreResults = visibleCount < results.length;

  // ── Stop search (shared session hook; adds debounce + abort) ─────────────
  const {
    query: stopSearchQuery,
    setQuery: setStopSearchQuery,
    clear: clearStopSearch,
  } = usePlaceSearch({
    limit: 8,
    getContext: () => {
      const live = liveViewportContext();
      return { lat: live.lat, lng: live.lng, zoom: live.zoom };
    },
    onResults: (emitted) => {
      // Sort by distance to the route polyline when a preview exists.
      const preview = useNavigationStore.getState().routePreview;
      if (preview?.geometry && emitted.length > 0) {
        const routeCoords = decodePolyline(preview.geometry);
        // Sample every Nth point for performance
        const step = Math.max(1, Math.floor(routeCoords.length / 50));
        const sampled = routeCoords.filter((_, i) => i % step === 0);
        const withDist = emitted.map((r) => {
          let minDist = Infinity;
          for (const [lng, lat] of sampled) {
            const dlat = r.lat - lat;
            const dlng = r.lng - lng;
            const d = dlat * dlat + dlng * dlng;
            if (d < minDist) minDist = d;
          }
          return { r, minDist };
        });
        withDist.sort((a, b) => a.minDist - b.minDist);
        setStopSearchResults(withDist.map((w) => w.r));
      } else {
        setStopSearchResults(emitted);
      }
    },
  });

  // ── Minimized state (drag-to-collapse, like Google/Apple Maps) ──
  const [minimized, setMinimized] = useState(false);

  const expandPanel = useCallback(() => {
    setMinimized(false);
  }, []);

  const collapsePanel = useCallback(() => {
    Keyboard.dismiss();
    setMinimized(true);
  }, []);

  // Shared Reanimated + Gesture Handler collapse (replaces the legacy
  // PanResponder). Thresholds come from the sheet design tokens.
  const collapseGesture = useMemo(
    () =>
      Gesture.Pan().onEnd((event) => {
        if (
          event.translationY > sheetTokens.collapseDownPx ||
          event.velocityY > sheetTokens.dismissVelocity
        ) {
          runOnJS(collapsePanel)();
        } else if (event.translationY < -sheetTokens.collapseUpPx) {
          runOnJS(expandPanel)();
        }
      }),
    [collapsePanel, expandPanel],
  );

  // Track keyboard height so the panel stays above the keyboard
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSub = Keyboard.addListener(showEvent, (e) => {
      setKeyboardHeight(e.endCoordinates.height);
    });
    const hideSub = Keyboard.addListener(hideEvent, () => {
      setKeyboardHeight(0);
    });
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  // Load data on mount
  useEffect(() => {
    setHistory(getSearchHistory());
    setFavorites(getFavorites());
  }, []);

  // Animate results list in/out
  useEffect(() => {
    fadeAnim.value = withTiming(mode !== 'idle' ? 1 : 0, { duration: 200 });
  }, [mode, fadeAnim]);

  const fadeStyle = useAnimatedStyle(() => ({ opacity: fadeAnim.value }));

  // Show "Search this area" when the map is panned away from the last search location.
  // The live camera centre comes from viewportBounds (updated on every region change),
  // since mapStore.viewport only tracks programmatic moves. The anchor is captured
  // once the camera settles after fitting results, so the fit itself is not a pan.
  useEffect(() => {
    const hasResults = results.length > 0 || (categorySearchResults?.length ?? 0) > 0;
    if (mode !== 'searching' || !hasResults || minimized || keyboardHeight > 0) {
      setShowSearchThisArea(false);
      return;
    }
    if (!viewportBounds) return;

    if (anchorPendingRef.current) {
      const settleTimer = setTimeout(() => {
        const bounds = useOsmPoiStore.getState().viewportBounds;
        if (!bounds) return;
        searchAnchorRef.current = {
          lat: (bounds.minLat + bounds.maxLat) / 2,
          lng: (bounds.minLng + bounds.maxLng) / 2,
        };
        anchorPendingRef.current = false;
        setShowSearchThisArea(false);
      }, 700);
      return () => clearTimeout(settleTimer);
    }

    const anchor = searchAnchorRef.current;
    if (!anchor) return;
    const lat = (viewportBounds.minLat + viewportBounds.maxLat) / 2;
    const lng = (viewportBounds.minLng + viewportBounds.maxLng) / 2;
    const dlat = lat - anchor.lat;
    const dlng = lng - anchor.lng;
    setShowSearchThisArea(Math.sqrt(dlat * dlat + dlng * dlng) > 0.015); // ~1.5 km
  }, [viewportBounds, mode, results.length, categorySearchResults, minimized, keyboardHeight]);

  // ── Search ──────────────────────────────────

  /**
   * Lazily resolve the user's location so nearby places can be promoted.
   *
   * Cached with an age limit: the ref used to be filled once for the panel's
   * whole lifetime, so after a drive every "near me" ranking, density estimate
   * and the 10 km Overture-nearby box were still centred on the old town.
   */
  const ensureUserLocation = useCallback(() => {
    const cached = userLocationRef.current;
    if (cached && Date.now() - cached.at < USER_LOCATION_MAX_AGE_MS) return;
    if (userLocationPendingRef.current) return;
    userLocationPendingRef.current = true;
    void (async () => {
      try {
        const { status } = await Location.getForegroundPermissionsAsync();
        if (status !== 'granted') return;
        const pos = await Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Balanced,
        });
        userLocationRef.current = {
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          at: Date.now(),
        };
      } catch {
        // Ignore GPS failures during search.
      } finally {
        userLocationPendingRef.current = false;
      }
    })();
  }, []);

  const handleQueryChange = useCallback(
    (text: string) => {
      ensureUserLocation();
      // Live autosuggest typing must never move the camera; only an explicit
      // submit re-enables the result fit (see handleSearchSubmit).
      fitResultsOnEmitRef.current = false;
      // Clear active category if user manually typed something different
      if (activeCategory && text !== activeCategory) {
        setActiveCategory(null);
      }

      if (text.length < 2) {
        setResults([]);
        mergedRowsRef.current = [];
        useOsmPoiStore.getState().clearCategorySearch();
        useOsmPoiStore.getState().setIsCategorySearching(false);
        setQuery(text);
        return;
      }

      setResults([]);
      mergedRowsRef.current = [];
      useOsmPoiStore.getState().clearCategorySearch();
      useOsmPoiStore.getState().setIsCategorySearching(true);
      setQuery(text);
    },
    [setQuery, activeCategory, ensureUserLocation],
  );

  // Voice search — fills the input and runs the search. Falls back to the
  // keyboard when permission is denied (isAvailable === false hides the mic).
  const {
    isListening,
    isAvailable,
    toggle: toggleVoiceSearch,
  } = useVoiceSearch({
    onTranscript: (transcript) => {
      setMode('searching');
      handleQueryChange(transcript);
    },
  });

  const handleMicPress = useCallback(() => {
    void toggleVoiceSearch();
  }, [toggleVoiceSearch]);

  const handleSearchSubmit = useCallback(() => {
    const text = query.trim();
    if (text.length < 2) return;
    ensureUserLocation();
    // An explicit submit may frame the results on the map (unlike typing).
    fitResultsOnEmitRef.current = true;
    // Only a place/brand/address lookup may move the camera to a distant
    // match; "bagels"/"coffee near me" are answered where the user is.
    // The shared query plan owns that classification (one copy for the
    // engine and this panel); the plan also drives pin selection below.
    const plan = createQueryPlan(text);
    fitPlanRef.current = plan;
    // A new submit starts with no answer area; the engine reports one as soon
    // as it has candidates.
    horizonRef.current = null;
    const live = liveViewportContext();
    // Pins are ordered and framed around the area the user is searching, so a
    // pan away from GPS must not pull the results back to the user's position.
    fitAnchorRef.current = { lat: live.lat, lng: live.lng };
    setResults([]);
    useOsmPoiStore.getState().clearCategorySearch();
    useOsmPoiStore.getState().setIsCategorySearching(true);
    void submitSearch(text);
  }, [query, submitSearch, ensureUserLocation]);

  const handleFocus = useCallback(() => {
    if (mode === 'idle') setMode('searching');
  }, [mode]);

  const dismissSearch = useCallback(() => {
    Keyboard.dismiss();
    setMode('idle');
    auxAbortRef.current?.abort();
    // `handleUnifiedEmission` only re-runs the auxiliary (transit/MapKit) search
    // when the query text changes. Clearing it here means searching the same
    // words again after a dismiss fetches transit stops for the current viewport
    // instead of reusing the ones from wherever the last search ran.
    auxQueryRef.current = '';
    clearSearch();
    setResults([]);
    mergedRowsRef.current = [];
    viewQueryRef.current = '';
    setActiveCategory(null);
    searchAnchorRef.current = null;
    anchorPendingRef.current = false;
    fitPlanRef.current = null;
    horizonRef.current = null;
    setShowSearchThisArea(false);
    useOsmPoiStore.getState().clearCategorySearch();
  }, [clearSearch]);

  // Runs (or re-runs) a quick-category POI search in an adaptive area around the
  // anchor. `fit` is false for "Search this area", which must keep the panned
  // camera.
  //
  // The pill goes through the unified engine — the same pipeline typing the
  // phrase would use — instead of querying the category source alone. Two
  // reasons: the category source only knows the local index and Overpass (six
  // cafés where the engine finds thirty across Photon/MapKit/Overture), and
  // only the engine ranks them. A pill is a search, so it must answer the same.
  const runCategorySearch = useCallback((categoryId: string, categoryQuery: string, fit = true) => {
    setActiveCategory(categoryId);
    activeCategoryQueryRef.current = categoryQuery;
    const gen = ++categorySearchGenRef.current;
    // Supersede any in-flight pill search (switching pills, or toggling off):
    // the network calls are abort-aware, so the old work stops instead of
    // finishing late and holding the throttle for the next search.
    categoryAbortRef.current?.abort();
    const controller = new AbortController();
    categoryAbortRef.current = controller;

    setResults([]);
    useOsmPoiStore.getState().clearCategorySearch();
    useOsmPoiStore.getState().setIsCategorySearching(true);

    // A pill is a bare category phrase, so it is answered around the anchor —
    // never inside the rectangle the camera happens to show. The anchor is
    // where the user is looking now, matching how a submitted search anchors.
    const live = liveViewportContext();
    const anchor = { lat: live.lat, lng: live.lng };
    // Resolve up front: the EV pill needs the category list for its Open
    // Charge Map fan-out.
    const categories = resolveSearchCategories(categoryQuery);

    void (async () => {
      try {
        // The engine already ranks, trims to the area it decided on, and reports
        // that area — so the pill reads its answer instead of re-deriving one.
        let horizonRadiusKm: number | null = null;
        const results = await unifiedSearch(categoryQuery, {
          lat: anchor.lat,
          lng: anchor.lng,
          zoom: live.zoom,
          limit: CATEGORY_RESULT_LIMIT,
          signal: controller.signal,
          onStage: (_stageResults, meta) => {
            if (meta.final) horizonRadiusKm = meta.horizon?.radiusKm ?? null;
          },
        });

        if (gen !== categorySearchGenRef.current || controller.signal.aborted) return;

        let pois = results
          .map((result) => result.poi)
          .filter((poi): poi is NonNullable<typeof poi> => poi != null);

        // For EV charging, also query Open Charge Map for richer station data.
        if (categories?.includes('ev_charging')) {
          const fetchRadiusKm = horizonFetchRadiusDeg(HORIZON_POLICIES.nearby) * 111.32;
          if (__DEV__) {
            console.log(
              `[search] ocm branch r=${fetchRadiusKm.toFixed(0)}km max=${OCM_MAX_RESULTS}`,
            );
          }
          const stations = await fetchChargingStations(
            anchor.lat,
            anchor.lng,
            fetchRadiusKm,
            OCM_MAX_RESULTS,
          ).catch((error: unknown) => {
            if (__DEV__) {
              console.warn(`[search] ocm fetch failed: ${String(error)}`);
            }
            return [] as ChargingStation[];
          });
          if (gen !== categorySearchGenRef.current || controller.signal.aborted) return;
          if (stations.length > 0) {
            // Merge every station OCM returned and let the map's own viewport
            // culling decide what is on screen. Pre-clipping to one radius
            // (first the engine's POI horizon, then a viewport estimate) is what
            // made a wide camera look nearly empty: the pins were dropped before
            // the layer ever saw them, and they could not come back by scrolling.
            if (__DEV__) {
              console.log(
                `[search] ocm ${stations.length} stations merged ` +
                  `(r=${fetchRadiusKm.toFixed(0)}km, max=${OCM_MAX_RESULTS})`,
              );
            }
            pois = mergeChargingPois(pois, stations.map(chargingStationToOsmPoi));
          } else {
            // Open Charge Map needs an API key and returns nothing when keyless
            // or offline. Fall back to Overture's base infrastructure layer — one
            // z13 tile around the anchor carries charging stations with
            // operator/capacity/socket tags, so the EV search still has pins.
            try {
              const features = await lookupOvertureChargingStationsNear(anchor.lat, anchor.lng, {
                signal: controller.signal,
              });
              if (gen !== categorySearchGenRef.current || controller.signal.aborted) return;
              if (features.length > 0) {
                if (__DEV__) {
                  console.log(
                    `[search] overture base ${features.length} charging stations merged keyless`,
                  );
                }
                pois = mergeChargingPois(pois, features.map(overtureChargingStationToOsmPoi));
              }
            } catch (error) {
              if (__DEV__) {
                console.warn(`[search] overture base charging failed: ${String(error)}`);
              }
            }
          }
        }

        useOsmPoiStore.getState().setIsCategorySearching(false);

        if (pois.length === 0 || !categories) {
          useOsmPoiStore.getState().clearCategorySearch();
          return;
        }

        // Rank order is the engine's (best match first) — the list and the pins
        // must lead with the best answer, not the closest building. The engine
        // already trimmed the set to the answer area, and `POILayer` clusters
        // whatever arrives, so the whole answer can be shown rather than a
        // nearest-N slice of it.
        const pins = pois;
        if (__DEV__) {
          console.log(
            `[search] pill "${categoryQuery}" ${horizonRadiusKm ?? 'no'}km ` +
              `(${pins.length}/${results.length} places, anchor ${anchor.lat.toFixed(4)},${anchor.lng.toFixed(4)})`,
          );
        }

        useOsmPoiStore.getState().setCategorySearch(categories, pins, false);
        if (!fit) {
          // "Search this area": the camera stays exactly where the user panned
          // and the anchor moves with it, so a further pan offers the button again.
          anchorPendingRef.current = false;
          const viewport = useOsmPoiStore.getState().viewportBounds;
          if (viewport) {
            searchAnchorRef.current = {
              lat: (viewport.minLat + viewport.maxLat) / 2,
              lng: (viewport.minLng + viewport.maxLng) / 2,
            };
          }
          return;
        }
        // Frame the area the engine answered in (see `searchHorizon.ts`): the
        // neighbourhood for a dense category, the metro for a sparse one.
        const bounds = horizonFrameBounds(pins, anchor, horizonRadiusKm);
        if (bounds) {
          useMapStore
            .getState()
            .setFitBounds([bounds.minLng, bounds.minLat, bounds.maxLng, bounds.maxLat], 'search');
        }
        anchorPendingRef.current = true;
      } catch {
        if (gen !== categorySearchGenRef.current || controller.signal.aborted) return;
        useOsmPoiStore.getState().setIsCategorySearching(false);
        useOsmPoiStore.getState().clearCategorySearch();
      }
    })();
  }, []);

  const handleSearchThisArea = useCallback(() => {
    setShowSearchThisArea(false);
    searchAnchorRef.current = null;
    anchorPendingRef.current = false;
    // Re-running the same query must not refit the camera (the user picked the
    // area) and must invalidate the viewport-dependent auxiliary results
    // (transit stops, MapKit nearby) instead of reusing the previous area's.
    fitResultsOnEmitRef.current = false;
    auxQueryRef.current = '';
    if (activeCategory && activeCategoryQueryRef.current) {
      runCategorySearch(activeCategory, activeCategoryQueryRef.current, false);
      return;
    }
    refetch();
  }, [refetch, activeCategory, runCategorySearch]);

  // ── Dismiss location / route view ────────────
  const dismissLocation = useCallback(() => {
    setMode('idle');
    setSelectedResult(null);
    setSelectedLocation(null);
    clearRoutePreview();
    useTransitStore.getState().clearTransitPlan();
    setRouteError(null);
  }, [setSelectedLocation, clearRoutePreview]);

  // ── Selecting a result ──────────────────────
  const navigateToResult = useCallback(
    (result: GeocodingResult) => {
      setViewport({ lat: result.entry.lat, lng: result.entry.lng, zoom: 16 });
      setSelectedLocation({
        lat: result.entry.lat,
        lng: result.entry.lng,
        name: result.entry.text,
      });
    },
    [setViewport, setSelectedLocation],
  );

  const handleSelectResult = useCallback(
    (result: GeocodingResult) => {
      if (mode === 'setting-home') {
        const fav: FavoriteLocation = {
          id: 'home',
          kind: 'home',
          label: 'Home',
          entry: result.entry,
        };
        setFavorite(fav);
        setFavorites(getFavorites());
        dismissSearch();
        navigateToResult(result);
        return;
      }
      if (mode === 'setting-work') {
        const fav: FavoriteLocation = {
          id: 'work',
          kind: 'work',
          label: 'Work',
          entry: result.entry,
        };
        setFavorite(fav);
        setFavorites(getFavorites());
        dismissSearch();
        navigateToResult(result);
        return;
      }
      if (mode === 'setting-pin') {
        // Prompt user for a label name
        Alert.prompt(
          'Name this place',
          result.entry.text,
          [
            { text: 'Cancel', style: 'cancel' },
            {
              text: 'Save',
              onPress: (label?: string) => {
                const trimmed = (label ?? '').trim();
                if (!trimmed) return;
                const fav: FavoriteLocation = {
                  id: `pin-${Date.now()}`,
                  kind: 'pin',
                  label: trimmed,
                  entry: result.entry,
                };
                setFavorite(fav);
                setFavorites(getFavorites());
                dismissSearch();
                navigateToResult(result);
              },
            },
          ],
          'plain-text',
          '',
          'default',
        );
        return;
      }
      // Normal search selection — show the place card for the selected result
      addSearchHistory(result, query);
      setHistory(getSearchHistory());
      Keyboard.dismiss();
      clearSearch();
      setResults([]);
      // Selecting a match ends the search session. Without clearing this, the
      // store keeps overriding the viewport POIs and MapView skips every fetch.
      useOsmPoiStore.getState().clearCategorySearch();

      // Transit station — open the transit stop card directly
      if (result.entry.type === 'station') {
        navigateToResult(result);
        // Fetch routes from OTP so the stop card shows route badges + departures
        const otpId = result.entry.otpStopId;
        const routesPromise = otpId
          ? fetchOtpRoutesAtStop(otpId, result.entry.lat, result.entry.lng)
          : Promise.resolve([]);
        routesPromise
          .then((routes) => {
            useTransitStore.getState().setSelectedStop({
              name: result.entry.text,
              lat: result.entry.lat,
              lon: result.entry.lng,
              routes,
            });
          })
          .catch(() => {
            useTransitStore.getState().setSelectedStop({
              name: result.entry.text,
              lat: result.entry.lat,
              lon: result.entry.lng,
              routes: [],
            });
          });
        setMode('idle');
        return;
      }

      navigateToResult(result);

      // Always open the place card for a selected result. Directions are only
      // shown when the user taps the card's own Directions action (which sets
      // pendingDirectionsTarget and triggers performDirections below).
      const poi = result.poi ?? geocodingEntryToOsmPoi(result.entry);
      useOsmPoiStore.getState().setSelectedPoi(poi);
      setSelectedResult(null);
      setRouteError(null);
      clearRoutePreview();
      setMode('idle');
    },
    [mode, dismissSearch, navigateToResult, clearRoutePreview, clearSearch, query],
  );

  // ── Routing ──────────────────────────────────
  const performDirections = useCallback(
    async (
      dest: { lat: number; lng: number; name: string },
      costingOverride?: 'auto' | 'pedestrian' | 'bicycle',
    ) => {
      const costing = costingOverride ?? 'auto';
      setSelectedResult((prev) =>
        isSameDestination(prev, dest) ? prev : destinationToGeocodingResult(dest),
      );
      setMode('location');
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
        const currentWaypoints = useNavigationStore.getState().routePreviewWaypoints;
        const allPoints = [origin, ...currentWaypoints, dest];

        // Load the downloaded routing graph covering this route first, so the
        // native engine serves it instead of a slow online request.
        await ensureOfflineRoutingForPoints(allPoints);

        const routePrefs = useSettingsStore.getState().routePreferences;
        const routes = await computeRoute(allPoints, costing, {
          avoidTolls: routePrefs.avoidTolls,
          avoidHighways: routePrefs.avoidHighways,
          avoidFerries: routePrefs.avoidFerries,
          alternates: 2,
        });

        if (!routes.length) {
          setRouteError('No route found between these points');
          return;
        }

        setRoutePreview(routes[0], routes.slice(1), dest, costing, currentWaypoints);
        if (routes[0].boundingBox) setFitBounds(routes[0].boundingBox);
        setMode('route-preview');

        // Seed the header ETA from on-device traffic straight away, so the
        // preview and the navigation HUD it starts share one computation. Do
        // NOT overwrite it with a provider whole-route ETA: that answer only
        // covered the primary, so rows disagreed and jumped when an option was
        // selected.
        if (costing === 'auto') seedRoutePreviewTrafficEta(routes[0]);

        // Fetch traffic data along the route for color-coded segments
        const routeCoords = decodePolyline(routes[0].geometry);
        fetchRouteTrafficImmediate(routeCoords);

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
    [setRoutePreview, setFitBounds],
  );

  // ── Transit Directions ───────────────────────
  const handleTransitDirections = useCallback(async () => {
    if (!selectedResult) return;
    setIsTransitRouting(true);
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
        lat: selectedResult.entry.lat,
        lng: selectedResult.entry.lng,
        name: selectedResult.entry.text,
      };

      const timeState = useTransitStore.getState();
      const itineraries = await planTransitTrip({
        from: origin,
        to: dest,
        modes: timeState.enabledModes,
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

      // Fit map to first itinerary
      const it = itineraries[0];
      let minLat = 90,
        maxLat = -90,
        minLng = 180,
        maxLng = -180;
      for (const leg of it.legs) {
        for (const place of [leg.from, leg.to]) {
          if (place.lat < minLat) minLat = place.lat;
          if (place.lat > maxLat) maxLat = place.lat;
          if (place.lon < minLng) minLng = place.lon;
          if (place.lon > maxLng) maxLng = place.lon;
        }
      }
      setFitBounds([minLng, minLat, maxLng, maxLat]);
      setMode('transit-preview');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setRouteError(msg || 'Transit routing failed');
    } finally {
      setIsTransitRouting(false);
    }
  }, [selectedResult, setFitBounds]);

  // ── Park-and-ride routing ────────────────────
  const handleParkAndRide = useCallback(async () => {
    if (!selectedResult) return;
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
        selectedResult.entry.lat,
        selectedResult.entry.lng,
      );
      setParkAndRideResult(result);

      // Show the driving leg on the map as route preview
      const dest = {
        lat: selectedResult.entry.lat,
        lng: selectedResult.entry.lng,
        name: selectedResult.entry.text,
      };
      setRoutePreview(result.drivingLeg, [], dest, 'auto');
      if (result.drivingLeg.boundingBox) setFitBounds(result.drivingLeg.boundingBox);
      setMode('route-preview');

      // Fetch traffic data for the park-and-ride driving leg
      const routeCoords = decodePolyline(result.drivingLeg.geometry);
      fetchRouteTrafficImmediate(routeCoords);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setRouteError(msg || 'Park & Ride routing failed');
    } finally {
      setIsRouting(false);
    }
  }, [selectedResult, setRoutePreview, setFitBounds]);

  // ── Transport mode change handler ──────────
  const handleTransportModeChange = useCallback(
    (newMode: TransportMode) => {
      setTransportMode(newMode);
      if (!selectedResult) return;
      const dest = {
        lat: selectedResult.entry.lat,
        lng: selectedResult.entry.lng,
        name: selectedResult.entry.text,
      };

      clearRoutePreview();
      setRouteError(null);
      setParkAndRideResult(null);

      switch (newMode) {
        case 'drive':
          performDirections(dest, 'auto');
          break;
        case 'walk':
          performDirections(dest, 'pedestrian');
          break;
        case 'bicycle':
          performDirections(dest, 'bicycle');
          break;
        case 'transit':
          handleTransitDirections();
          break;
        case 'park-and-ride':
          handleParkAndRide();
          break;
      }
    },
    [
      selectedResult,
      performDirections,
      handleTransitDirections,
      handleParkAndRide,
      clearRoutePreview,
    ],
  );

  // Handle directions triggered from the POI detail screen
  useEffect(() => {
    if (!pendingDirectionsTarget) return;
    const target = pendingDirectionsTarget;
    setPendingDirectionsTarget(null);
    performDirections(target);
  }, [pendingDirectionsTarget, setPendingDirectionsTarget, performDirections]);

  // Handle search pre-fill triggered from My Places (place with no coordinates)
  useEffect(() => {
    if (!pendingSearchQuery) return;
    setPendingSearchQuery(null);
    setMode('searching');
    handleQueryChange(pendingSearchQuery);
    setTimeout(() => inputRef.current?.focus(), 80);
  }, [pendingSearchQuery, setPendingSearchQuery, handleQueryChange]);

  // ── Waypoint management for multi-stop routing ──
  const rerouteWithWaypoints = useCallback(
    async (
      waypoints: Array<{ lat: number; lng: number; name?: string }>,
      destOverride?: { lat: number; lng: number; name: string },
    ) => {
      if (!selectedResult && !destOverride) return;
      const dest = destOverride ?? {
        lat: selectedResult!.entry.lat,
        lng: selectedResult!.entry.lng,
        name: selectedResult!.entry.text,
      };
      const costing = useNavigationStore.getState().routePreviewCosting;
      setIsRouting(true);
      setRouteError(null);
      try {
        const pos = await Location.getCurrentPositionAsync({
          accuracy: Location.Accuracy.Balanced,
        });
        const allPoints = [
          { lat: pos.coords.latitude, lng: pos.coords.longitude },
          ...waypoints,
          dest,
        ];
        const routePrefs = useSettingsStore.getState().routePreferences;
        const routes = await computeRoute(allPoints, costing, {
          avoidTolls: routePrefs.avoidTolls,
          avoidHighways: routePrefs.avoidHighways,
          avoidFerries: routePrefs.avoidFerries,
          alternates: 2,
        });
        if (!routes.length) {
          setRouteError('No route found');
          return;
        }
        setRoutePreview(routes[0], routes.slice(1), dest, costing, waypoints);
        if (routes[0].boundingBox) setFitBounds(routes[0].boundingBox);

        // This path never asks the provider, so the seeded local ETA is the
        // only traffic-aware number the preview will have.
        if (costing === 'auto') seedRoutePreviewTrafficEta(routes[0]);

        // Fetch traffic data along the rerouted path
        const routeCoords = decodePolyline(routes[0].geometry);
        fetchRouteTrafficImmediate(routeCoords);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        setRouteError(msg || 'Could not compute route');
      } finally {
        setIsRouting(false);
      }
    },
    [selectedResult, setRoutePreview, setFitBounds],
  );

  const handleAddStop = useCallback(() => {
    setAddingStop(true);
    clearStopSearch();
    setStopSearchResults([]);
  }, [clearStopSearch]);

  // Focus stop search input after layout settles (avoids lag from simultaneous re-render + keyboard)
  useEffect(() => {
    if (addingStop) {
      const handle = InteractionManager.runAfterInteractions(() => {
        stopSearchInputRef.current?.focus();
      });
      return () => handle.cancel();
    }
  }, [addingStop]);

  // Clear stop search markers when add-stop flow ends
  useEffect(() => {
    if (!addingStop) {
      setStopSearchMarkers([]);
    }
  }, [addingStop, setStopSearchMarkers]);

  const handleStopSearchSubmit = useCallback(() => {
    if (stopSearchResults.length > 0) {
      setStopSearchMarkers(
        stopSearchResults.map((r) => ({ lat: r.lat, lng: r.lng, name: r.name })),
      );
      setStopSearchResults([]);
      Keyboard.dismiss();
    }
  }, [stopSearchResults, setStopSearchMarkers]);

  const handleSelectStop = useCallback(
    (result: UnifiedSearchResult) => {
      const wp = {
        lat: result.lat,
        lng: result.lng,
        name: result.name,
        subtitle: result.subtitle || result.city || undefined,
      };
      const updated = [...routePreviewWaypoints, wp];
      setRoutePreviewWaypoints(updated);
      setAddingStop(false);
      clearStopSearch();
      setStopSearchResults([]);
      if (mode === 'route-preview') rerouteWithWaypoints(updated);
    },
    [routePreviewWaypoints, setRoutePreviewWaypoints, rerouteWithWaypoints, mode, clearStopSearch],
  );

  // Handle tap on a stop search marker on the map
  useEffect(() => {
    if (!pendingStopSelection || !addingStop) return;
    handleSelectStop({
      name: pendingStopSelection.name,
      lat: pendingStopSelection.lat,
      lng: pendingStopSelection.lng,
      type: 'place',
      score: 1,
    } as UnifiedSearchResult);
    setPendingStopSelection(null);
  }, [pendingStopSelection, addingStop, handleSelectStop, setPendingStopSelection]);

  const handleRemoveStop = useCallback(
    (index: number) => {
      const updated = routePreviewWaypoints.filter((_, i) => i !== index);
      setRoutePreviewWaypoints(updated);
      if (mode === 'route-preview') rerouteWithWaypoints(updated);
    },
    [routePreviewWaypoints, setRoutePreviewWaypoints, rerouteWithWaypoints, mode],
  );

  const handleMoveStop = useCallback(
    (fromIndex: number, direction: 'up' | 'down') => {
      const toIndex = direction === 'up' ? fromIndex - 1 : fromIndex + 1;
      if (toIndex < 0 || toIndex >= routePreviewWaypoints.length) return;
      const updated = [...routePreviewWaypoints];
      [updated[fromIndex], updated[toIndex]] = [updated[toIndex], updated[fromIndex]];
      setRoutePreviewWaypoints(updated);
      if (mode === 'route-preview') rerouteWithWaypoints(updated);
    },
    [routePreviewWaypoints, setRoutePreviewWaypoints, rerouteWithWaypoints, mode],
  );

  /**
   * Reorder the unified list of ALL destinations (intermediate stops + final).
   * If the final destination shifts position, selectedResult is updated accordingly.
   */
  const handleMoveAllDest = useCallback(
    (fromIndex: number, direction: 'up' | 'down') => {
      if (!selectedResult) return;
      const finalEntry = selectedResult.entry;
      const allDests = [
        ...routePreviewWaypoints,
        {
          lat: finalEntry.lat,
          lng: finalEntry.lng,
          name: finalEntry.text,
          subtitle: [finalEntry.city, finalEntry.state].filter(Boolean).join(', ') || undefined,
        },
      ];
      const toIndex = direction === 'up' ? fromIndex - 1 : fromIndex + 1;
      if (toIndex < 0 || toIndex >= allDests.length) return;
      const reordered = [...allDests];
      [reordered[fromIndex], reordered[toIndex]] = [reordered[toIndex], reordered[fromIndex]];

      const newWaypoints = reordered.slice(0, -1);
      const newFinal = reordered[reordered.length - 1];

      setRoutePreviewWaypoints(newWaypoints);

      // If the final destination changed, update selectedResult and location pin
      if (newFinal.lat !== finalEntry.lat || newFinal.lng !== finalEntry.lng) {
        const newResult = destinationToGeocodingResult({
          lat: newFinal.lat,
          lng: newFinal.lng,
          name: newFinal.name ?? '',
        });
        setSelectedResult(newResult);
        setSelectedLocation({ lat: newFinal.lat, lng: newFinal.lng, name: newFinal.name });
        if (mode === 'route-preview')
          rerouteWithWaypoints(newWaypoints, {
            lat: newFinal.lat,
            lng: newFinal.lng,
            name: newFinal.name ?? '',
          });
      } else {
        if (mode === 'route-preview') rerouteWithWaypoints(newWaypoints);
      }
    },
    [
      selectedResult,
      routePreviewWaypoints,
      setRoutePreviewWaypoints,
      setSelectedResult,
      setSelectedLocation,
      rerouteWithWaypoints,
      mode,
    ],
  );

  const handleStartNavigation = useCallback(() => {
    if (!routePreview) return;
    const {
      routePreviewAlternates,
      routePreviewDestination,
      routePreviewCosting,
      routePreviewWaypoints,
    } = useNavigationStore.getState();
    startNavigation(
      routePreview,
      routePreviewAlternates,
      routePreviewDestination,
      routePreviewCosting,
      routePreviewWaypoints,
    );
    dismissLocation();
    router.push('/(tabs)/navigation');
  }, [routePreview, startNavigation, dismissLocation, router]);

  // Promote a road alternative to the primary preview route.
  const handleSelectAlternate = useCallback(
    (alt: ValhallaRoute) => {
      const nav = useNavigationStore.getState();
      const primary = nav.routePreview;
      if (!primary || !nav.routePreviewDestination) return;
      const others = [primary, ...nav.routePreviewAlternates].filter((r) => r !== alt);
      setRoutePreview(
        alt,
        others,
        nav.routePreviewDestination,
        nav.routePreviewCosting,
        nav.routePreviewWaypoints,
      );
      if (alt.boundingBox) setFitBounds(alt.boundingBox);
      // Adopting an alternative used to lose the header ETA entirely, leaving
      // the router's free-flow duration on screen.
      if (nav.routePreviewCosting === 'auto') seedRoutePreviewTrafficEta(alt);
      fetchRouteTrafficImmediate(decodePolyline(alt.geometry));
    },
    [setRoutePreview, setFitBounds],
  );

  // ── Favorites shortcuts ──────────────────────
  const homeEntry = favorites.find((f) => f.kind === 'home');
  const workEntry = favorites.find((f) => f.kind === 'work');
  const pinnedEntries = favorites.filter((f) => f.kind === 'pin');

  const handleHomeTap = useCallback(() => {
    if (homeEntry) {
      navigateToResult({ entry: homeEntry.entry, rank: 0 });
      setSelectedResult({ entry: homeEntry.entry, rank: 0 });
      setRouteError(null);
      clearRoutePreview();
      setMode('location');
    } else {
      // No address set yet — enter set-home search mode so the selected
      // result is saved as the Home address.
      setMode('setting-home');
      clearSearch();
      setResults([]);
      setTimeout(() => inputRef.current?.focus(), 80);
    }
  }, [homeEntry, navigateToResult, clearRoutePreview, clearSearch]);

  const handleWorkTap = useCallback(() => {
    if (workEntry) {
      navigateToResult({ entry: workEntry.entry, rank: 0 });
      setSelectedResult({ entry: workEntry.entry, rank: 0 });
      setRouteError(null);
      clearRoutePreview();
      setMode('location');
    } else {
      // No address set yet — enter set-work search mode so the selected
      // result is saved as the Work address.
      setMode('setting-work');
      clearSearch();
      setResults([]);
      setTimeout(() => inputRef.current?.focus(), 80);
    }
  }, [workEntry, navigateToResult, clearRoutePreview, clearSearch]);

  const handleHomeHold = useCallback(() => {
    if (!homeEntry) return;
    Alert.alert('Home', homeEntry.entry.text, [
      {
        text: 'Change Home',
        onPress: () => {
          setMode('setting-home');
          setTimeout(() => inputRef.current?.focus(), 80);
        },
      },
      { text: 'Cancel', style: 'cancel' },
    ]);
  }, [homeEntry]);

  const handleWorkHold = useCallback(() => {
    if (!workEntry) return;
    Alert.alert('Work', workEntry.entry.text, [
      {
        text: 'Change Work',
        onPress: () => {
          setMode('setting-work');
          setTimeout(() => inputRef.current?.focus(), 80);
        },
      },
      { text: 'Cancel', style: 'cancel' },
    ]);
  }, [workEntry]);

  // ── Derive placeholder ──────────────────────
  const placeholder = useMemo(() => {
    if (mode === 'setting-home') return 'Search for your home address…';
    if (mode === 'setting-work') return 'Search for your work address…';
    if (mode === 'setting-pin') return 'Search for a place to save…';
    return 'Search';
  }, [mode]);

  // ── Styles ──────────────────────────────────
  const st = useMemo(() => createStyles(colors, isDark), [colors, isDark]);

  const panelBottom =
    keyboardHeight > 0 ? keyboardHeight + 12 : insets.bottom + 12 + bottomInsetExtra;

  const rootStyle = embedded
    ? [styles.rootEmbedded, st.embeddedRoot]
    : [styles.root, { bottom: panelBottom }];

  const textColor = isDark ? '#F2F2F7' : colors.text;
  const subColor = isDark ? '#8E8E93' : colors.textSecondary;

  /** Sidebar shows a short recents list; phones show one row until expanded. */
  const visibleRecents = recentsExpanded
    ? embedded
      ? history.slice(0, 5)
      : history
    : history.slice(0, 1);

  // ── Render results list (search or history) ──
  const showResults =
    mode !== 'idle' &&
    (isCategorySearching ||
      results.length > 0 ||
      (categorySearchResults?.length ?? 0) > 0 ||
      // Keep the list surface open for an empty final result so the
      // "nothing nearby" state can render instead of silently collapsing.
      query.trim().length >= 2);
  const showHistory = mode === 'searching' && query.length < 2 && history.length > 0;

  const renderResultItem = useCallback(
    ({ item }: { item: GeocodingResult }) => {
      // Prefer the ranked result so the row can show distance, rating and
      // open-now exactly as the search engine scored them.
      const ranked = searchMetaRef.current.get(String(item.entry.id));
      return (
        <SearchResultRow
          result={ranked ?? geocodingResultToSearchResult(item)}
          onPress={() => handleSelectResult(item)}
        />
      );
    },
    [handleSelectResult],
  );

  const renderHistoryItem = useCallback(
    ({ item }: { item: GeocodingResult }) => (
      <TouchableOpacity
        style={st.resultRow}
        onPress={() => handleSelectResult(item)}
        activeOpacity={0.65}
      >
        <View style={st.resultIconWrap}>
          <Ionicons name="time-outline" size={18} color={subColor} />
        </View>
        <View style={st.resultText}>
          <Text style={[st.resultName, { color: textColor }]} numberOfLines={1}>
            {item.entry.text}
          </Text>
          <Text style={[st.resultSub, { color: subColor }]} numberOfLines={1}>
            {[item.entry.city, item.entry.state].filter(Boolean).join(', ')}
          </Text>
        </View>
        <TouchableOpacity
          hitSlop={10}
          onPress={() => {
            removeSearchHistory(item.entry.id);
            setHistory(getSearchHistory());
          }}
        >
          <Ionicons name="close-circle" size={18} color={subColor} />
        </TouchableOpacity>
      </TouchableOpacity>
    ),
    [st, textColor, subColor, handleSelectResult],
  );

  // Must be declared before any early returns so hooks are always called in the same order
  const handleFocusExpanding = useCallback(() => {
    if (minimized) expandPanel();
    handleFocus();
  }, [minimized, expandPanel, handleFocus]);

  // ── Hide when transit directions panel is active ──
  if (transitDirectionsActive) return null;

  // ── Location detail view (Apple Maps style) ──
  if (mode === 'location' && selectedResult) {
    const entry = selectedResult.entry;
    const subtitle = [entry.city, entry.state, entry.country].filter(Boolean).join(', ');
    return (
      <View style={rootStyle} pointerEvents="box-none">
        {!embedded && <MapControlsColumn isDark={isDark} onLocatePress={onLocatePress} />}
        <GlassPanel style={[st.panel, embedded && st.embeddedPanel]}>
          {/* Location header */}
          <View style={st.locHeader}>
            <View style={st.locTitleBlock}>
              <Text style={[st.locTitle, { color: textColor }]} numberOfLines={2}>
                {entry.text}
              </Text>
              {subtitle ? (
                <Text style={[st.locSubtitle, { color: subColor }]} numberOfLines={1}>
                  {subtitle}
                </Text>
              ) : null}
            </View>
            <TouchableOpacity onPress={dismissLocation} style={st.locCloseBtn} hitSlop={10}>
              <GlassView material="clear" isInteractive style={st.locCloseCircle}>
                <Ionicons name="close" size={16} color={isDark ? '#EBEBF5' : '#3A3A3C'} />
              </GlassView>
            </TouchableOpacity>
          </View>

          {/* Transport mode selector */}
          <View style={{ paddingHorizontal: spacing.md }}>
            <TransportModeSelector
              selected={transportMode}
              onSelect={handleTransportModeChange}
              showParkAndRide={showParkAndRide}
              isDark={isDark}
            />
          </View>

          {/* Waypoints / stops (add before computing directions) */}
          <View style={styles.waypointSection}>
            {routePreviewWaypoints.map((wp, i) => (
              <View key={`wp-${i}`} style={styles.waypointRow}>
                <View style={styles.waypointDot}>
                  <Ionicons name="location" size={16} color={colors.primary} />
                </View>
                <Text style={[styles.waypointName, { color: textColor }]} numberOfLines={1}>
                  {wp.name ?? `Stop ${i + 1}`}
                </Text>
                <View style={styles.waypointActions}>
                  {i > 0 && (
                    <TouchableOpacity onPress={() => handleMoveStop(i, 'up')} hitSlop={8}>
                      <Ionicons name="chevron-up" size={18} color={subColor} />
                    </TouchableOpacity>
                  )}
                  {i < routePreviewWaypoints.length - 1 && (
                    <TouchableOpacity onPress={() => handleMoveStop(i, 'down')} hitSlop={8}>
                      <Ionicons name="chevron-down" size={18} color={subColor} />
                    </TouchableOpacity>
                  )}
                  <TouchableOpacity onPress={() => handleRemoveStop(i)} hitSlop={8}>
                    <Ionicons name="close-circle" size={18} color={colors.error ?? '#FF3B30'} />
                  </TouchableOpacity>
                </View>
              </View>
            ))}
            {addingStop ? (
              <View style={styles.stopSearchWrap}>
                <TextInput
                  style={[styles.stopSearchInput, { color: textColor, borderColor: colors.border }]}
                  placeholder="Search for a stop…"
                  placeholderTextColor={subColor}
                  value={stopSearchQuery}
                  onChangeText={setStopSearchQuery}
                  ref={stopSearchInputRef}
                  returnKeyType="search"
                  onSubmitEditing={handleStopSearchSubmit}
                />
                {stopSearchResults.length > 0 && (
                  <View style={[styles.stopResultsList, { borderColor: colors.border }]}>
                    {stopSearchResults.slice(0, 5).map((r, i) => (
                      <TouchableOpacity
                        key={`stop-${i}`}
                        style={styles.stopResultRow}
                        onPress={() => handleSelectStop(r)}
                        activeOpacity={0.7}
                      >
                        <Ionicons name="location-outline" size={16} color={colors.primary} />
                        <View style={styles.stopResultInfo}>
                          <Text
                            style={[styles.stopResultText, { color: textColor }]}
                            numberOfLines={1}
                          >
                            {r.name}
                          </Text>
                          {r.subtitle || r.city ? (
                            <Text
                              style={[styles.stopResultSub, { color: subColor }]}
                              numberOfLines={1}
                            >
                              {r.subtitle || r.city}
                            </Text>
                          ) : null}
                        </View>
                      </TouchableOpacity>
                    ))}
                  </View>
                )}
                <TouchableOpacity
                  onPress={() => {
                    setAddingStop(false);
                    clearStopSearch();
                    setStopSearchResults([]);
                  }}
                  style={styles.stopCancelBtn}
                >
                  <Text style={{ color: colors.primary, fontSize: 13 }}>Cancel</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <TouchableOpacity
                style={styles.addStopBtn}
                onPress={handleAddStop}
                activeOpacity={0.7}
              >
                <Ionicons name="add-circle-outline" size={18} color={colors.primary} />
                <Text style={[styles.addStopText, { color: colors.primary }]}>Add stop</Text>
              </TouchableOpacity>
            )}
          </View>

          {/* Directions button */}
          <View style={st.locActions}>
            <TouchableOpacity
              style={st.directionsBtn}
              onPress={() => handleTransportModeChange(transportMode)}
              disabled={isRouting || isTransitRouting}
              activeOpacity={0.85}
            >
              {isRouting || isTransitRouting ? (
                <ActivityIndicator color="#fff" size="small" />
              ) : (
                <Ionicons name="navigate" size={20} color="#fff" />
              )}
              <Text style={st.directionsBtnText}>
                {isRouting || isTransitRouting ? 'Routing…' : 'Directions'}
              </Text>
            </TouchableOpacity>
          </View>

          {routeError ? (
            <Text style={[st.routeError, { color: colors.error }]}>{routeError}</Text>
          ) : null}
        </GlassPanel>
      </View>
    );
  }

  // ── Route preview view ────────────────────────
  if (mode === 'route-preview' && routePreview && selectedResult) {
    const entry = selectedResult.entry;
    // The TomTom traffic ETA is car-only; walking/cycling/transit must use the
    // mode's own duration instead.
    const displayEtaSeconds = parkAndRideResult
      ? parkAndRideResult.totalDurationSeconds
      : routePreviewCosting === 'auto'
        ? (routePreviewTrafficEta ?? routePreview.summary.durationSeconds)
        : routePreview.summary.durationSeconds;

    // Price each option independently with its own traffic match instead of
    // scaling every route by the selected route's ratio (which made all rows
    // move whenever an option was selected).
    const previewDurationFor =
      routePreviewCosting === 'auto'
        ? (route: ValhallaRoute) => localPreviewTrafficEta(route, normalizedSegments).seconds
        : undefined;

    return (
      <View style={rootStyle} pointerEvents="box-none">
        {!embedded && <MapControlsColumn isDark={isDark} onLocatePress={onLocatePress} />}
        <GlassPanel style={[st.panel, embedded && st.embeddedPanel]}>
          {!embedded && <View style={styles.handle} />}

          {/* Header */}
          <View style={st.locHeader}>
            <View style={st.locTitleBlock}>
              <Text style={[st.locTitle, { color: textColor }]} numberOfLines={1}>
                {entry.text}
              </Text>
              <View style={st.routeSummaryRow}>
                <Ionicons name="time-outline" size={13} color={routePreviewEtaColor} />
                <Text style={[st.routeSummaryText, { color: routePreviewEtaColor }]}>
                  {formatDuration(displayEtaSeconds)}
                </Text>
                <Text style={[st.routeSummaryDot, { color: subColor }]}>·</Text>
                <Ionicons name="navigate-outline" size={13} color={subColor} />
                <Text style={[st.routeSummaryText, { color: subColor }]}>
                  {formatDistance(routePreview.summary.distanceMeters)}
                </Text>
              </View>
            </View>
            <TouchableOpacity onPress={dismissLocation} style={st.locCloseBtn} hitSlop={10}>
              <GlassView material="clear" isInteractive style={st.locCloseCircle}>
                <Ionicons name="close" size={16} color={isDark ? '#EBEBF5' : '#3A3A3C'} />
              </GlassView>
            </TouchableOpacity>
          </View>

          {/* Transport mode selector */}
          <View style={{ paddingHorizontal: spacing.md }}>
            <TransportModeSelector
              selected={transportMode}
              onSelect={handleTransportModeChange}
              showParkAndRide={showParkAndRide}
              isDark={isDark}
            />
          </View>

          {/* Route alternatives — pick a different path before starting */}
          {routePreview && routePreviewAlternates.length > 0 && (
            <View style={{ paddingHorizontal: spacing.md, marginTop: spacing.sm, gap: 6 }}>
              {buildRouteAlternatives(routePreview, routePreviewAlternates, previewDurationFor).map(
                (option, idx) => {
                  const isPrimary = option.route === routePreview;
                  const accent = isDark ? '#409CFF' : '#007AFF';
                  return (
                    <TouchableOpacity
                      key={`${idx}-${option.durationSeconds}`}
                      activeOpacity={0.7}
                      onPress={() => handleSelectAlternate(option.route)}
                      accessibilityRole="button"
                      accessibilityLabel={
                        isPrimary
                          ? 'Selected route'
                          : `Alternative route, ${formatDuration(option.durationSeconds)}, ${
                              option.delaySeconds > 0
                                ? `${formatDuration(option.delaySeconds)} slower`
                                : 'similar time'
                            }`
                      }
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 8,
                        paddingVertical: 8,
                        paddingHorizontal: 10,
                        borderRadius: borderRadius.md,
                        borderWidth: 1,
                        borderColor: isPrimary ? accent : subColor + '33',
                        backgroundColor: isPrimary
                          ? isDark
                            ? 'rgba(64,156,255,0.15)'
                            : 'rgba(0,122,255,0.10)'
                          : 'transparent',
                      }}
                    >
                      <Ionicons
                        name={isPrimary ? 'checkmark-circle' : 'git-branch-outline'}
                        size={16}
                        color={isPrimary ? accent : subColor}
                      />
                      <Text style={[st.routeSummaryText, { color: textColor, flex: 1 }]}>
                        {formatDuration(option.durationSeconds)} ·{' '}
                        {formatDistance(option.distanceMeters)}
                      </Text>
                      <Text style={[st.routeSummaryText, { color: isPrimary ? accent : subColor }]}>
                        {option.delaySeconds > 0
                          ? `+${formatDuration(option.delaySeconds)}`
                          : isPrimary
                            ? 'Fastest'
                            : 'Similar'}
                      </Text>
                    </TouchableOpacity>
                  );
                },
              )}
            </View>
          )}

          {/* Park-and-ride summary */}
          {parkAndRideResult && transportMode === 'park-and-ride' && (
            <View style={st.parkAndRideSummary}>
              <View style={st.parkAndRideLeg}>
                <Ionicons name="car" size={14} color={isDark ? '#409CFF' : '#007AFF'} />
                <Text style={[st.parkAndRideText, { color: textColor }]}>
                  Drive to {parkAndRideResult.stationName} (
                  {formatDuration(parkAndRideResult.drivingLeg.summary.durationSeconds)})
                </Text>
              </View>
              <Ionicons name="chevron-forward" size={12} color={subColor} />
              <View style={st.parkAndRideLeg}>
                <Ionicons name="train" size={14} color={isDark ? '#409CFF' : '#007AFF'} />
                <Text style={[st.parkAndRideText, { color: textColor }]}>
                  Transit ({formatDuration(parkAndRideResult.transitLeg.duration)})
                </Text>
              </View>
            </View>
          )}

          {/* Waypoints / stops */}
          <View style={styles.waypointSection}>
            {[
              ...routePreviewWaypoints,
              {
                lat: entry.lat,
                lng: entry.lng,
                name: entry.text,
                subtitle: [entry.city, entry.state].filter(Boolean).join(', ') || undefined,
                isFinal: true,
              },
            ].map((wp, i, all) => (
              <View key={`wp-${i}`} style={styles.waypointRow}>
                <View style={styles.waypointDot}>
                  <Ionicons name="location" size={16} color={colors.primary} />
                </View>
                <View style={styles.waypointLabel}>
                  <Text style={[styles.waypointName, { color: textColor }]} numberOfLines={1}>
                    {wp.name ?? `Stop ${i + 1}`}
                  </Text>
                  {wp.subtitle ? (
                    <Text style={[styles.waypointSubtitle, { color: subColor }]} numberOfLines={1}>
                      {wp.subtitle}
                    </Text>
                  ) : null}
                </View>
                <View style={styles.waypointActions}>
                  {i > 0 && (
                    <TouchableOpacity onPress={() => handleMoveAllDest(i, 'up')} hitSlop={8}>
                      <Ionicons name="chevron-up" size={18} color={subColor} />
                    </TouchableOpacity>
                  )}
                  {i < all.length - 1 && (
                    <TouchableOpacity onPress={() => handleMoveAllDest(i, 'down')} hitSlop={8}>
                      <Ionicons name="chevron-down" size={18} color={subColor} />
                    </TouchableOpacity>
                  )}
                  {!('isFinal' in wp) && (
                    <TouchableOpacity onPress={() => handleRemoveStop(i)} hitSlop={8}>
                      <Ionicons name="close-circle" size={18} color={colors.error ?? '#FF3B30'} />
                    </TouchableOpacity>
                  )}
                </View>
              </View>
            ))}
            {addingStop ? (
              <View style={styles.stopSearchWrap}>
                <TextInput
                  style={[styles.stopSearchInput, { color: textColor, borderColor: colors.border }]}
                  placeholder="Search for a stop…"
                  placeholderTextColor={subColor}
                  value={stopSearchQuery}
                  onChangeText={setStopSearchQuery}
                  ref={stopSearchInputRef}
                  returnKeyType="search"
                  onSubmitEditing={handleStopSearchSubmit}
                />
                {stopSearchResults.length > 0 && (
                  <View style={[styles.stopResultsList, { borderColor: colors.border }]}>
                    {stopSearchResults.slice(0, 5).map((r, i) => (
                      <TouchableOpacity
                        key={`stop-${i}`}
                        style={styles.stopResultRow}
                        onPress={() => handleSelectStop(r)}
                        activeOpacity={0.7}
                      >
                        <Ionicons name="location-outline" size={16} color={colors.primary} />
                        <View style={styles.stopResultInfo}>
                          <Text
                            style={[styles.stopResultText, { color: textColor }]}
                            numberOfLines={1}
                          >
                            {r.name}
                          </Text>
                          {r.subtitle || r.city ? (
                            <Text
                              style={[styles.stopResultSub, { color: subColor }]}
                              numberOfLines={1}
                            >
                              {r.subtitle || r.city}
                            </Text>
                          ) : null}
                        </View>
                      </TouchableOpacity>
                    ))}
                  </View>
                )}
                <TouchableOpacity
                  onPress={() => {
                    setAddingStop(false);
                    clearStopSearch();
                    setStopSearchResults([]);
                  }}
                  style={styles.stopCancelBtn}
                >
                  <Text style={{ color: colors.primary, fontSize: 13 }}>Cancel</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <TouchableOpacity
                style={styles.addStopBtn}
                onPress={handleAddStop}
                activeOpacity={0.7}
              >
                <Ionicons name="add-circle-outline" size={18} color={colors.primary} />
                <Text style={[styles.addStopText, { color: colors.primary }]}>Add stop</Text>
              </TouchableOpacity>
            )}
          </View>

          {/* Steps — hidden while searching for a stop so the panel fits on screen */}
          {!addingStop && (
            <FlatList
              data={routePreview.legs.flatMap((l) => l.maneuvers)}
              keyExtractor={(_, i) => String(i)}
              style={st.stepsList}
              renderItem={({ item, index }) => (
                <View style={st.stepRow}>
                  <View
                    style={[
                      st.stepBadge,
                      { backgroundColor: isDark ? 'rgba(64,156,255,0.2)' : 'rgba(0,122,255,0.1)' },
                    ]}
                  >
                    <Text style={[st.stepBadgeText, { color: colors.primary }]}>{index + 1}</Text>
                  </View>
                  <View style={st.stepContent}>
                    <Text style={[st.stepInstruction, { color: textColor }]} numberOfLines={2}>
                      {item.instruction}
                    </Text>
                    <Text style={[st.stepDistance, { color: subColor }]}>
                      {formatDistance(item.distanceMeters)}
                    </Text>
                  </View>
                </View>
              )}
            />
          )}

          {/* Navigate CTA */}
          <View style={st.locActions}>
            <TouchableOpacity
              style={st.directionsBtn}
              onPress={handleStartNavigation}
              activeOpacity={0.85}
            >
              <Ionicons name="navigate" size={20} color="#fff" />
              <Text style={st.directionsBtnText}>Navigate</Text>
            </TouchableOpacity>
          </View>
        </GlassPanel>
      </View>
    );
  }

  // ── Transit preview view ────────────────────
  if (mode === 'transit-preview') {
    return (
      <View style={rootStyle} pointerEvents="box-none">
        {!embedded && <MapControlsColumn isDark={isDark} onLocatePress={onLocatePress} />}
        <GlassPanel style={[st.panel, embedded && st.embeddedPanel]}>
          {!embedded && <View style={styles.handle} />}
          <TransitDirectionsPanel
            onClose={() => {
              useTransitStore.getState().clearTransitPlan();
              setMode('idle');
            }}
          />
        </GlassPanel>
      </View>
    );
  }

  // ── Minimized pill (Apple Maps style) ──────────
  if (minimized && !embedded) {
    return (
      <View style={[styles.root, { bottom: panelBottom }]} pointerEvents="box-none">
        <MapControlsColumn isDark={isDark} onLocatePress={onLocatePress} />
        {gtfsLoadingAgency && (
          <View style={styles.gtfsLoadingBanner} pointerEvents="none">
            <ActivityIndicator size="small" color="#FFFFFF" />
            <Text style={styles.gtfsLoadingText}>
              Loading transit data from {gtfsLoadingAgency}…
            </Text>
          </View>
        )}
        {transitLayerVisible && isLoadingLines && !gtfsLoadingAgency && (
          <View style={styles.gtfsLoadingBanner} pointerEvents="none">
            <ActivityIndicator size="small" color="#FFFFFF" />
            <Text style={styles.gtfsLoadingText}>Loading transit...</Text>
          </View>
        )}
        <GestureDetector gesture={collapseGesture}>
          <View>
            {/* Subtle handle above the pill */}
            <View style={styles.miniHandleRow}>
              <View style={styles.miniHandle} />
            </View>
            <TouchableOpacity activeOpacity={0.85} onPress={expandPanel}>
              <GlassPanel style={styles.miniPill}>
                <Ionicons name="search" size={18} color={subColor} style={styles.miniSearchIcon} />
                <Text style={[styles.miniPlaceholder, { color: subColor }]}>Search</Text>
                <TouchableOpacity
                  onPress={(e) => {
                    e.stopPropagation?.();
                    (onProfilePress ?? (() => router.push('/settings')))();
                  }}
                  activeOpacity={0.7}
                  style={styles.miniProfileBtn}
                >
                  <GlassView material="clear" isInteractive style={styles.miniProfileCircle}>
                    <Ionicons
                      name={profileIcon === 'settings' ? 'settings-outline' : 'person'}
                      size={16}
                      color="#EBEBF0"
                    />
                  </GlassView>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={(e) => {
                    e.stopPropagation?.();
                    router.push('/(tabs)/places');
                  }}
                  activeOpacity={0.7}
                  style={styles.miniProfileBtn}
                >
                  <GlassView material="clear" isInteractive style={styles.miniProfileCircle}>
                    <Ionicons name="bookmark" size={16} color="#EBEBF0" />
                  </GlassView>
                </TouchableOpacity>
              </GlassPanel>
            </TouchableOpacity>
          </View>
        </GestureDetector>
      </View>
    );
  }

  // One copy of the shortcut chips: a wrapped row in the sidebar (no clipped
  // horizontal scroller), a scroller on phones.
  const favoriteChips = (
    <>
      <FavChip
        icon="home"
        label="Home"
        iconBg="#30C7E0"
        subtitle={homeEntry ? shorten(homeEntry.entry.text, 12) : undefined}
        onPress={handleHomeTap}
        onLongPress={handleHomeHold}
        unset={!homeEntry}
        isDark={isDark}
      />
      <FavChip
        icon="briefcase"
        label="Work"
        iconBg="#A47455"
        subtitle={workEntry ? shorten(workEntry.entry.text, 12) : undefined}
        onPress={handleWorkTap}
        onLongPress={handleWorkHold}
        unset={!workEntry}
        isDark={isDark}
      />
      {pinnedEntries.map((fav) => (
        <FavChip
          key={fav.id}
          icon="bookmark"
          label={fav.label}
          iconBg="#6246EA"
          subtitle={shorten(fav.entry.text, 12)}
          onPress={() => {
            navigateToResult({ entry: fav.entry, rank: 0 });
            setSelectedResult({ entry: fav.entry, rank: 0 });
            setRouteError(null);
            clearRoutePreview();
            setMode('location');
          }}
          onLongPress={() => {
            Alert.alert('Remove Place', `Remove "${fav.label}"?`, [
              { text: 'Cancel', style: 'cancel' },
              {
                text: 'Remove',
                style: 'destructive',
                onPress: () => {
                  removeFavorite(fav.id);
                  setFavorites(getFavorites());
                  showToast({
                    message: `Removed "${fav.label}"`,
                    actionLabel: 'Undo',
                    onAction: () => {
                      setFavorite(fav);
                      setFavorites(getFavorites());
                    },
                  });
                },
              },
            ]);
          }}
          isDark={isDark}
        />
      ))}
      <FavChip
        icon="add"
        label="Add Place"
        iconBg="#8E8E93"
        onPress={() => {
          setMode('setting-pin');
          clearSearch();
          setResults([]);
          Keyboard.dismiss();
          setTimeout(() => inputRef.current?.focus(), 150);
        }}
        isDark={isDark}
      />
    </>
  );

  return (
    <>
      {!embedded && showSearchThisArea && (
        <View pointerEvents="box-none" style={[styles.searchThisAreaWrap, { top: insets.top + 8 }]}>
          <TouchableOpacity onPress={handleSearchThisArea} activeOpacity={0.85}>
            <GlassView material="regular" isInteractive style={styles.searchThisAreaBtn}>
              <Ionicons name="search" size={14} color={colors.text} />
              <Text style={[styles.searchThisAreaText, { color: colors.text }]}>
                Search this area
              </Text>
            </GlassView>
          </TouchableOpacity>
        </View>
      )}
      <View style={rootStyle} pointerEvents="box-none">
        {!embedded && <MapControlsColumn isDark={isDark} onLocatePress={onLocatePress} />}
        {gtfsLoadingAgency && (
          <View style={styles.gtfsLoadingBanner} pointerEvents="none">
            <ActivityIndicator size="small" color="#FFFFFF" />
            <Text style={styles.gtfsLoadingText}>
              Loading transit data from {gtfsLoadingAgency}…
            </Text>
          </View>
        )}
        {transitLayerVisible && isLoadingLines && !gtfsLoadingAgency && (
          <View style={styles.gtfsLoadingBanner} pointerEvents="none">
            <ActivityIndicator size="small" color="#FFFFFF" />
            <Text style={styles.gtfsLoadingText}>Loading transit...</Text>
          </View>
        )}

        {/* ── Category pills — floating quick search shortcuts ── */}
        {mode === 'idle' && !minimized && !embedded && (
          <CategoryPills
            activeCategory={activeCategory}
            loading={isCategorySearching}
            onCategoryPress={(categoryId, query) => {
              // Toggle off if already selected
              if (categoryId === activeCategory) {
                setActiveCategory(null);
                activeCategoryQueryRef.current = '';
                ++categorySearchGenRef.current;
                // Stop an in-flight pill search: its late result must not
                // re-pin the category the user just dismissed.
                categoryAbortRef.current?.abort();
                categoryAbortRef.current = null;
                useOsmPoiStore.getState().setIsCategorySearching(false);
                useOsmPoiStore.getState().clearCategorySearch();
                setResults([]);
                return;
              }
              runCategorySearch(categoryId, query);
            }}
          />
        )}

        <GlassPanel style={[st.panel, embedded && st.embeddedPanel]}>
          {/* ── Handle bar — drag down to minimize, drag up / tap to expand ── */}
          {!embedded && (
            <GestureDetector gesture={collapseGesture}>
              <View style={styles.handleZone} hitSlop={{ top: 8, bottom: 8 }}>
                <View style={styles.handle} />
              </View>
            </GestureDetector>
          )}

          {/* ── Search row ── */}
          <View style={styles.searchRow}>
            <Ionicons name="search" size={18} color={subColor} style={styles.searchIcon} />
            <TextInput
              ref={inputRef}
              style={[styles.searchInput, { color: textColor }]}
              value={query}
              onChangeText={handleQueryChange}
              onFocus={handleFocusExpanding}
              onSubmitEditing={handleSearchSubmit}
              placeholder={placeholder}
              placeholderTextColor={subColor}
              autoCorrect={false}
              returnKeyType="search"
              clearButtonMode="while-editing"
            />
            {isAvailable && (mode === 'idle' || mode === 'searching') && (
              <TouchableOpacity
                onPress={handleMicPress}
                hitSlop={10}
                style={[styles.micBtn, isListening && styles.micBtnActive]}
                activeOpacity={0.7}
                accessibilityRole="button"
                accessibilityLabel={isListening ? 'Stop voice search' : 'Voice search'}
                accessibilityHint="Tap to search by voice"
              >
                <Ionicons
                  name={isListening ? 'mic' : 'mic-outline'}
                  size={18}
                  color={isListening ? colors.error : subColor}
                />
              </TouchableOpacity>
            )}
            {mode !== 'idle' ? (
              <TouchableOpacity onPress={dismissSearch} hitSlop={10} style={styles.cancelBtn}>
                <Text style={[styles.cancelText, { color: colors.primary }]}>Cancel</Text>
              </TouchableOpacity>
            ) : !embedded ? (
              <View style={styles.headerButtons}>
                <TouchableOpacity
                  onPress={() => router.push('/(tabs)/places')}
                  activeOpacity={0.7}
                  style={styles.placesBtn}
                >
                  <GlassView material="clear" isInteractive style={styles.profileCircle}>
                    <Ionicons name="bookmark" size={18} color={isDark ? '#EBEBF0' : colors.text} />
                  </GlassView>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={onProfilePress ?? (() => router.push('/(tabs)/profile'))}
                  activeOpacity={0.7}
                  style={styles.profileBtn}
                >
                  <GlassView material="clear" isInteractive style={styles.profileCircle}>
                    <Ionicons
                      name={profileIcon === 'settings' ? 'settings-outline' : 'person'}
                      size={18}
                      color={isDark ? '#EBEBF0' : colors.text}
                    />
                  </GlassView>
                </TouchableOpacity>
              </View>
            ) : null}
          </View>

          {/* ── Body ── */}
          <>
            {/* ── Results / history ── */}
            {(showResults || showHistory) && (
              <Animated.View style={fadeStyle}>
                <View style={st.divider} />
                <FlatList
                  data={
                    showHistory
                      ? history
                      : activeCategory && categorySearchResults?.length
                        ? categorySearchResults.map((poi) => ({
                            entry: {
                              id: poi.id,
                              text: poi.name,
                              type: 'place' as const,
                              housenumber: poi.tags['addr:housenumber'] ?? null,
                              street: poi.tags['addr:street'] ?? null,
                              city: poi.tags['addr:city'] ?? null,
                              state: poi.tags['addr:state'] ?? null,
                              postcode: poi.tags['addr:postcode'] ?? null,
                              country: poi.tags['addr:country'] ?? null,
                              lat: poi.lat,
                              lng: poi.lng,
                            },
                            rank: 50,
                            poi,
                          }))
                        : visibleResults
                  }
                  keyExtractor={(item) => String(item.entry.id)}
                  renderItem={showHistory ? renderHistoryItem : renderResultItem}
                  keyboardShouldPersistTaps="handled"
                  scrollEnabled
                  onEndReached={hasMoreResults ? loadMoreResults : undefined}
                  onEndReachedThreshold={0.4}
                  ListFooterComponent={
                    hasMoreResults ? (
                      <ActivityIndicator
                        color={colors.primary}
                        size="small"
                        style={{ paddingVertical: 12 }}
                      />
                    ) : null
                  }
                  style={st.resultList}
                  ListHeaderComponent={
                    showHistory ? (
                      <Text style={[st.sectionHeader, { color: subColor }]}>Recents</Text>
                    ) : (
                      <View
                        style={{
                          flexDirection: 'row',
                          justifyContent: 'flex-end',
                          paddingHorizontal: 4,
                          paddingBottom: 6,
                        }}
                      >
                        <TouchableOpacity
                          style={{
                            flexDirection: 'row',
                            alignItems: 'center',
                            gap: 4,
                            paddingVertical: 4,
                            paddingHorizontal: 10,
                            borderRadius: borderRadius.md,
                            backgroundColor: 'rgba(142,142,147,0.18)',
                          }}
                          onPress={() => setShowFilters(true)}
                          accessibilityRole="button"
                          accessibilityLabel={`Filters and sort${
                            activeFilterCount > 0 ? `, ${activeFilterCount} active` : ''
                          }`}
                        >
                          <Ionicons name="options-outline" size={15} color={subColor} />
                          <Text style={{ color: subColor, fontSize: 13, fontWeight: '600' }}>
                            Filters{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
                          </Text>
                        </TouchableOpacity>
                      </View>
                    )
                  }
                  ListEmptyComponent={
                    !showHistory && isCategorySearching ? (
                      <View style={styles.searchLoadingRow}>
                        <ActivityIndicator color="#fff" size="small" />
                        <Text style={[styles.searchLoadingText, { color: textColor }]}>
                          Searching nearby...
                        </Text>
                      </View>
                    ) : !showHistory && !isFilterEmpty(searchFilters) ? (
                      <View style={styles.searchLoadingRow}>
                        <Text style={[styles.searchLoadingText, { color: textColor }]}>
                          No results match your filters
                        </Text>
                        <TouchableOpacity
                          onPress={() => useSearchViewStore.getState().clearFilters()}
                          accessibilityRole="button"
                          accessibilityLabel="Clear filters"
                        >
                          <Text style={{ color: colors.primary, fontWeight: '600' }}>
                            Clear filters
                          </Text>
                        </TouchableOpacity>
                      </View>
                    ) : !showHistory && query.trim().length >= 2 ? (
                      <View style={styles.searchLoadingRow}>
                        <Text style={[styles.searchLoadingText, { color: textColor }]}>
                          No places match “{query.trim()}” nearby
                        </Text>
                        <Text style={{ color: subColor, fontSize: 12, textAlign: 'center' }}>
                          Add a city to search elsewhere, e.g. “{query.trim()} boston”.
                        </Text>
                      </View>
                    ) : null
                  }
                />
              </Animated.View>
            )}

            <SearchFilterSheet visible={showFilters} onClose={() => setShowFilters(false)} />

            {/* ── Idle: Favorites + Recents ── */}
            {mode === 'idle' && (
              <>
                {/* Favorites row */}
                <View style={st.divider} />
                <TouchableOpacity
                  style={st.sectionHeaderRow}
                  onPress={() => router.push('/(tabs)/places')}
                  activeOpacity={0.7}
                >
                  <Text style={[st.sectionTitle, { color: textColor }]}>Places</Text>
                  <Ionicons name="chevron-forward" size={15} color={subColor} />
                </TouchableOpacity>

                {embedded ? (
                  <View style={styles.favRowEmbedded}>{favoriteChips}</View>
                ) : (
                  <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    contentContainerStyle={styles.favRow}
                  >
                    {favoriteChips}
                  </ScrollView>
                )}

                {/* ── Saved Places link (embedded/sidebar mode only) ── */}
                {embedded && (
                  <TouchableOpacity
                    style={st.recentRow}
                    onPress={() => router.push('/(tabs)/places')}
                    activeOpacity={0.65}
                  >
                    <View style={st.recentIcon}>
                      <Ionicons name="bookmark" size={18} color={colors.primary} />
                    </View>
                    <View style={st.resultText}>
                      <Text style={[st.resultName, { color: textColor }]}>My Places</Text>
                      <Text style={[st.resultSub, { color: subColor }]}>
                        Saved places and guides
                      </Text>
                    </View>
                    <Ionicons name="chevron-forward" size={16} color={subColor} />
                  </TouchableOpacity>
                )}

                {/* Recents — collapsed to 1 item by default */}
                {history.length > 0 && (
                  <>
                    <View style={st.divider} />
                    <TouchableOpacity
                      style={st.sectionHeaderRow}
                      onPress={() => setRecentsExpanded((v) => !v)}
                      activeOpacity={0.7}
                    >
                      <Text style={[st.sectionTitle, { color: textColor }]}>Recents</Text>
                      <Ionicons
                        name={recentsExpanded ? 'chevron-down' : 'chevron-forward'}
                        size={15}
                        color={subColor}
                      />
                    </TouchableOpacity>
                    {visibleRecents.map((item) => (
                      <TouchableOpacity
                        key={item.entry.id}
                        style={st.recentRow}
                        onPress={() => handleSelectResult(item)}
                        activeOpacity={0.65}
                      >
                        <View style={st.recentIcon}>
                          <Ionicons name="time-outline" size={18} color={subColor} />
                        </View>
                        <View style={st.resultText}>
                          <Text style={[st.resultName, { color: textColor }]} numberOfLines={1}>
                            {item.entry.text}
                          </Text>
                          <Text style={[st.resultSub, { color: subColor }]} numberOfLines={1}>
                            {[item.entry.city, item.entry.state].filter(Boolean).join(', ')}
                          </Text>
                        </View>
                      </TouchableOpacity>
                    ))}
                  </>
                )}
              </>
            )}

            {/* Setting-home/work/pin header when no results yet */}
            {(mode === 'setting-home' || mode === 'setting-work' || mode === 'setting-pin') &&
              !showResults && (
                <Animated.View style={fadeStyle}>
                  <View style={st.divider} />
                  <Text style={[st.settingHint, { color: subColor }]}>
                    {mode === 'setting-home'
                      ? 'Type your home address to save it'
                      : mode === 'setting-work'
                        ? 'Type your work address to save it'
                        : 'Search for a place, then give it a name'}
                  </Text>
                </Animated.View>
              )}
          </>
        </GlassPanel>
      </View>
    </>
  );
}

// ─────────────────────────────────────────────
// Helper
// ─────────────────────────────────────────────
function shorten(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

// ─────────────────────────────────────────────
// Styles
// ─────────────────────────────────────────────
const createStyles = (colors: ReturnType<typeof useTheme>['colors'], isDark: boolean) =>
  StyleSheet.create({
    panel: {
      overflow: 'hidden',
      borderCurve: 'continuous',
    },
    embeddedRoot: {
      flex: 1,
    },
    embeddedPanel: {
      // The sidebar is a floating card, not a full-height column: hug the
      // content (capped by the overlay wrapper) so an empty Places drawer does
      // not leave a screen of glass under the last row.
      maxHeight: '100%',
    },
    divider: {
      height: StyleSheet.hairlineWidth,
      backgroundColor: isDark ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.1)',
      marginHorizontal: spacing.md,
    },
    sectionHeaderRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.md,
      paddingTop: spacing.sm,
      paddingBottom: 2,
    },
    sectionTitle: {
      ...typography.subtitle,
      flex: 1,
    },
    sectionHeader: {
      ...typography.label,
      paddingHorizontal: spacing.md,
      paddingTop: spacing.sm,
      paddingBottom: 4,
      textTransform: 'uppercase',
      letterSpacing: 0.5,
    },
    resultList: {
      maxHeight: 300,
    },
    resultRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm + 2,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.07)',
    },
    recentRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: spacing.md,
      paddingVertical: spacing.sm + 1,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.07)',
    },
    resultIconWrap: {
      width: 32,
      height: 32,
      borderRadius: borderRadius.control,
      borderCurve: 'continuous',
      backgroundColor: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.06)',
      justifyContent: 'center',
      alignItems: 'center',
      marginRight: spacing.sm,
    },
    recentIcon: {
      width: 32,
      height: 32,
      borderRadius: borderRadius.control,
      borderCurve: 'continuous',
      backgroundColor: isDark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.06)',
      justifyContent: 'center',
      alignItems: 'center',
      marginRight: spacing.sm,
    },
    resultText: {
      flex: 1,
      marginRight: spacing.xs,
    },
    resultName: {
      ...typography.body,
      fontWeight: '500',
    },
    resultSub: {
      ...typography.caption,
      marginTop: 1,
    },
    settingHint: {
      ...typography.bodySmall,
      textAlign: 'center',
      paddingVertical: spacing.md,
      paddingHorizontal: spacing.lg,
    },
    // ── Location detail styles ──
    locHeader: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      paddingHorizontal: spacing.md,
      paddingTop: spacing.xs,
      paddingBottom: spacing.sm,
      gap: spacing.sm,
    },
    locTitleBlock: {
      flex: 1,
    },
    locTitle: {
      ...typography.h3,
      fontWeight: '700',
    },
    locSubtitle: {
      ...typography.caption,
      marginTop: 3,
    },
    locCloseBtn: {
      marginTop: 2,
    },
    locCloseCircle: {
      width: 28,
      height: 28,
      borderRadius: borderRadius.control,
      borderCurve: 'continuous',
      justifyContent: 'center',
      alignItems: 'center',
      overflow: 'hidden',
    },
    locActions: {
      paddingHorizontal: spacing.md,
      paddingBottom: spacing.sm,
    },
    directionsBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      backgroundColor: colors.primary,
      borderRadius: borderRadius.control,
      borderCurve: 'continuous',
      paddingVertical: spacing.md - 2,
      paddingHorizontal: spacing.xl,
    },
    directionsBtnText: {
      ...typography.subtitle,
      color: '#fff',
      fontWeight: '700',
    },
    routeError: {
      ...typography.caption,
      paddingHorizontal: spacing.md,
      paddingBottom: spacing.xs,
    },
    locSecondaryRow: {
      flexDirection: 'row',
      paddingHorizontal: spacing.md,
      paddingBottom: spacing.md,
      gap: spacing.sm,
    },
    locSecondaryBtn: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 5,
      paddingVertical: spacing.xs,
    },
    locSecondaryLabel: {
      ...typography.label,
    },
    routeSummaryRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
      marginTop: 3,
    },
    routeSummaryText: {
      ...typography.caption,
      fontWeight: '600',
    },
    routeSummaryDot: {
      ...typography.caption,
    },
    stepsList: {
      maxHeight: 200,
      marginHorizontal: spacing.md,
      marginBottom: spacing.sm,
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
      borderRadius: borderRadius.control,
      borderCurve: 'continuous',
      justifyContent: 'center',
      alignItems: 'center',
      marginTop: 1,
    },
    stepBadgeText: {
      fontSize: 11,
      fontWeight: '700',
    },
    stepContent: {
      flex: 1,
    },
    stepInstruction: {
      ...typography.caption,
    },
    stepDistance: {
      ...typography.caption,
      fontSize: 11,
      marginTop: 1,
    },
    parkAndRideSummary: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      marginHorizontal: spacing.md,
      marginBottom: spacing.xs,
      paddingVertical: spacing.xs,
      paddingHorizontal: spacing.sm,
      borderRadius: borderRadius.md,
      borderCurve: 'continuous',
      backgroundColor: isDark ? 'rgba(64,156,255,0.1)' : 'rgba(0,122,255,0.06)',
    },
    parkAndRideLeg: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 4,
    },
    parkAndRideText: {
      ...typography.caption,
      fontWeight: '500',
    },
  });

const styles = StyleSheet.create({
  root: {
    position: 'absolute',
    left: 12,
    right: 12,
  },
  rootEmbedded: {
    alignSelf: 'stretch',
  },
  searchThisAreaWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    zIndex: 999,
  },
  searchThisAreaBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: borderRadius.control,
    borderCurve: 'continuous',
    paddingVertical: 9,
    paddingHorizontal: 18,
  },
  searchThisAreaText: {
    fontSize: 14,
    fontWeight: '600',
  },
  glassPanel: {
    borderRadius: borderRadius.panel,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  handle: {
    alignSelf: 'center',
    width: 36,
    height: 4,
    borderRadius: 2,
    borderCurve: 'continuous',
    backgroundColor: 'rgba(120,120,128,0.3)',
    marginTop: 8,
    marginBottom: 4,
  },
  handleZone: {
    // Larger tap/drag target around the handle pill
    paddingBottom: 4,
    alignItems: 'center',
  },
  // ── Minimized Apple Maps-style pill ──
  miniHandleRow: {
    alignItems: 'center',
    paddingBottom: 4,
  },
  miniHandle: {
    width: 36,
    height: 4,
    borderRadius: 2,
    borderCurve: 'continuous',
    backgroundColor: 'rgba(120,120,128,0.3)',
  },
  miniPill: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: borderRadius.control,
    borderCurve: 'continuous',
    paddingVertical: 10,
    paddingLeft: 14,
    paddingRight: 6,
  },
  miniSearchIcon: {
    marginRight: 8,
  },
  miniPlaceholder: {
    flex: 1,
    fontSize: 17,
    fontWeight: '400',
  },
  miniProfileBtn: {
    marginLeft: 8,
  },
  miniProfileCircle: {
    width: 32,
    height: 32,
    borderRadius: borderRadius.control,
    borderCurve: 'continuous',
    justifyContent: 'center',
    alignItems: 'center',
    overflow: 'hidden',
  },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
  },
  searchIcon: {
    marginRight: 6,
  },
  searchInput: {
    ...typography.body,
    flex: 1,
    fontSize: 17,
    paddingVertical: 4,
  },
  cancelBtn: {
    paddingLeft: spacing.sm,
  },
  micBtn: {
    width: 36,
    height: 36,
    borderRadius: borderRadius.control,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: spacing.xs,
  },
  micBtnActive: {
    backgroundColor: 'rgba(239,68,68,0.12)',
  },
  searchLoadingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.md,
  },
  searchLoadingText: {
    ...typography.body,
    fontSize: 14,
  },
  cancelText: {
    ...typography.body,
    fontSize: 16,
  },
  profileBtn: {
    marginLeft: spacing.sm,
  },
  placesBtn: {
    marginLeft: spacing.sm,
  },
  headerButtons: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  profileCircle: {
    width: 34,
    height: 34,
    borderRadius: borderRadius.control,
    borderCurve: 'continuous',
    justifyContent: 'center',
    alignItems: 'center',
    overflow: 'hidden',
  },
  favRow: {
    flexDirection: 'row',
    paddingHorizontal: spacing.md - 4,
    paddingVertical: spacing.sm + 2,
    gap: 6,
  },
  /** Sidebar shortcuts share a wrapped row instead of a clipped scroller. */
  favRowEmbedded: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    paddingHorizontal: spacing.md - 4,
    paddingVertical: spacing.sm + 2,
    gap: 6,
  },
  favChip: {
    alignItems: 'center',
    width: 72,
    marginHorizontal: 4,
  },
  favIconCircle: {
    width: 56,
    height: 56,
    borderRadius: borderRadius.control,
    borderCurve: 'continuous',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 5,
  },
  favUnsetBadge: {
    position: 'absolute',
    bottom: 2,
    right: 2,
    width: 16,
    height: 16,
    borderRadius: borderRadius.control,
    borderCurve: 'continuous',
    backgroundColor: '#8E8E93',
    justifyContent: 'center',
    alignItems: 'center',
  },
  favLabel: {
    ...typography.caption,
    fontSize: 11,
    fontWeight: '500',
    textAlign: 'center',
  },
  favSub: {
    fontSize: 10,
    textAlign: 'center',
    marginTop: 1,
  },
  // ── Waypoint / multi-stop styles ──
  waypointSection: {
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  waypointRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 6,
    gap: 8,
  },
  waypointDot: {
    width: 20,
    alignItems: 'center',
  },
  waypointLabel: {
    flex: 1,
    justifyContent: 'center',
  },
  waypointName: {
    fontSize: 14,
    fontWeight: '500',
  },
  waypointSubtitle: {
    fontSize: 12,
    marginTop: 1,
  },
  waypointActions: {
    flexDirection: 'row',
    gap: 6,
    alignItems: 'center',
  },
  addStopBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 8,
    borderRadius: borderRadius.md,
    borderCurve: 'continuous',
  },
  addStopText: {
    fontSize: 14,
    fontWeight: '500',
  },
  stopSearchWrap: {
    paddingVertical: 6,
  },
  stopSearchInput: {
    fontSize: 14,
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: borderRadius.md,
    borderCurve: 'continuous',
  },
  stopResultsList: {
    marginTop: 4,
    borderRadius: borderRadius.md,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  stopResultRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 10,
    paddingHorizontal: 10,
  },
  stopResultInfo: {
    flex: 1,
  },
  stopResultText: {
    fontSize: 14,
  },
  stopResultSub: {
    fontSize: 12,
    marginTop: 1,
  },
  stopCancelBtn: {
    alignSelf: 'flex-end',
    paddingVertical: 6,
    paddingHorizontal: 4,
  },
  gtfsLoadingBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: 'rgba(0,0,0,0.72)',
    borderRadius: borderRadius.md,
    borderCurve: 'continuous',
    paddingHorizontal: 14,
    paddingVertical: 8,
    marginBottom: 6,
    alignSelf: 'stretch',
  },
  gtfsLoadingText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '500',
  },
});
