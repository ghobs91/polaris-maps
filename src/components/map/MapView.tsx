import React, {
  useRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  forwardRef,
  useMemo,
  useState,
} from 'react';
import MapLibreGL, { Logger } from '@maplibre/maplibre-react-native';
import { StyleSheet, View, Text, Dimensions, InteractionManager } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { DEFAULT_ROUTE_COLOR } from '../../services/traffic/routeTrafficService';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMapStore } from '../../stores/mapStore';
import { useOsmPoiStore } from '../../stores/osmPoiStore';
import { useParkingStore } from '../../stores/parkingStore';
import { fetchOsmPois, fetchNominatimPois } from '../../services/poi/osmFetcher';
import { getPlacesInBounds } from '../../services/poi/poiService';
import { fetchOverturePlaces } from '../../services/poi/overtureFetcher';
import { placeToOsmPoi } from '../../utils/placeToOsmPoi';
import { decodePolyline } from '../../utils/polyline';
import { colors } from '../../constants/theme';
import { useTheme } from '../../contexts/ThemeContext';
import { useMeasurableLayout } from '../../hooks/useMeasurableLayout';
import { TrafficOverlay } from './TrafficOverlay';
import { TrafficRouteLayer } from './TrafficRouteLayer';
import { TrafficControlLayer } from './TrafficControlLayer';
import {
  fetchTrafficDebounced,
  seedTrafficTilesForViewport,
} from '../../services/traffic/trafficFlowService';
import { onViewportChange } from '../../services/traffic/topicManager';
import { TransitLayer } from './TransitLayer';
import { POILayer } from './POILayer';
import { IncidentLayer } from './IncidentLayer';
import { StreetViewCoverageLayer } from './StreetViewCoverageLayer';
import { MapChrome } from './MapChrome';
import { MapAttribution } from './MapAttribution';
import { BASEMAP_ATTRIBUTIONS } from '../../services/map/basemapSource';
import { useReducedMotion } from '../../hooks/useReducedMotion';
import { consumeMapLongPress, consumeMapPress, extractScreenPoint } from './mapPressHandlers';
import { resolveMapStyle } from './mapStyleResolver';
import { applyNavigationFocus } from '../../services/map/navFocusStyle';
import {
  buildNavBuildingFilter,
  buildNavBuildingRestoration,
  extractNavBuildingLayer,
  selectOccludingBuildingIds,
  type NavBuildingRestoration,
} from '../../services/map/navBuildingVisibility';
import { loadNavBuildingFeatures } from '../../services/map/navBuildingTiles';
import { getRouteCoordinates } from '../../services/traffic/routeTrafficCache';
import { splitRouteAtRemaining } from './routeRibbon';
import { getDeviceLanguage } from '../../services/map/labelLanguage';
import { useSatelliteViewportStyle } from '../../hooks/useSatelliteViewportStyle';
import type { BBox } from '../../services/map/tileRouter';
import {
  getConnectivity,
  type ConnectionQuality,
} from '../../services/regions/connectivityService';
import {
  ensureOfflineTileServer,
  syncOfflineSources,
  getOfflinePackForPoint,
  type OfflinePack,
} from '../../services/map/offlineMapService';
import { buildOfflineStyle } from '../../services/map/offlineStyle';
import NetInfo from '@react-native-community/netinfo';
import type { OsmPoi } from '../../services/poi/osmFetcher';

// Suppress noisy MapLibre Native font-loading timeouts (e.g. missing glyph
// ranges on OpenFreeMap's CDN). These are non-fatal — the map still renders.
Logger.setLogCallback((log) => {
  if (log.message.includes('Failed to load glyph range')) return true;
  if (log.message.includes('/fonts/') && log.message.includes('timed out')) return true;
  return false;
});

// POIs appear from zoom 14+ to provide denser coverage at neighbourhood level.
// Below this the viewport covers too large an area to fetch meaningfully and
// the pill badges would be too sparse/cluttered to be useful.
const POI_MIN_ZOOM = 14;
// Bounded low-zoom tier: between these zooms we still fetch cached Overture
// places plus a capped online Overture page (no Overpass) so clusters render.
// Below POI_CLUSTER_MIN_ZOOM the viewport is too large to query at all.
const POI_CLUSTER_MIN_ZOOM = 11;
const LOW_ZOOM_CACHED_CAP = 300;
const LOW_ZOOM_ONLINE_CAP = 200;
/** Debounce for the POI fetch (Overpass is cached, so repeat visits are instant). */
const OSM_FETCH_DEBOUNCE_MS = 300;
/** How long the camera must hold still mid-gesture before warming POI caches. */
const POI_PREFETCH_DEBOUNCE_MS = 500;
const POI_ZOOM_REUSE_THRESHOLD = 0.35;
const NAVIGATION_CAMERA_PITCH = 55;
const NAV_BUILDING_DEBUG = __DEV__ || process.env.EXPO_PUBLIC_NAV_DEBUG === '1';
/**
 * Fraction of the screen height kept clear *above* the map centre. MapLibre
 * centres the camera in the unpadded rectangle, so the vehicle puck ends up at
 * `0.5 + TOP_PADDING / 2` of the screen height. 0.32 pins it around 66%, which
 * keeps the route ahead readable while leaving room between the puck, its road
 * pill and the floating ETA card at the bottom.
 */
const NAVIGATION_CAMERA_TOP_PADDING = 0.32;

/**
 * Screen-height fraction where the navigation puck is pinned. Screens that
 * anchor chrome to the puck (the current-road pill) must use this rather than
 * guessing, or the pill drifts off the arrow when the padding changes.
 */
export const NAVIGATION_PUCK_SCREEN_FRACTION = 0.5 + NAVIGATION_CAMERA_TOP_PADDING / 2;

/**
 * Gaps before retrying the user's map style while the raster fallback is
 * latched. Widening, and finite: a transient failure heals on its own, while a
 * style that is genuinely unreachable stops being retried instead of
 * repainting the map every few seconds. Changing the map type or the
 * connection quality restarts the sequence.
 */
const FALLBACK_RETRY_DELAYS_MS = [45_000, 120_000, 300_000];

/** ~30 m threshold for considering two POIs as duplicates. */
const DEDUP_THRESHOLD_DEG = 0.0003;

/**
 * Deduplicate POIs that are very close together and share similar names.
 * Earlier entries in the array take priority (Overture before OSM).
 *
 * Uses a spatial grid (cell size = DEDUP_THRESHOLD_DEG) so the average
 * complexity is O(n) instead of the previous O(n²) linear scan.
 */
function deduplicatePois(pois: OsmPoi[]): OsmPoi[] {
  const CELL = DEDUP_THRESHOLD_DEG;
  const grid = new Map<number, OsmPoi[]>();
  const result: OsmPoi[] = [];

  // Cantor-style pairing function — avoids string key allocation
  const pairKey = (a: number, b: number): number => {
    const ua = a >= 0 ? 2 * a : -2 * a - 1;
    const ub = b >= 0 ? 2 * b : -2 * b - 1;
    return ((ua + ub) * (ua + ub + 1)) / 2 + ub;
  };

  for (const poi of pois) {
    const cx = Math.floor(poi.lat / CELL);
    const cy = Math.floor(poi.lng / CELL);
    const nameLower = poi.name.toLowerCase();
    let isDup = false;

    // Check 3×3 neighbourhood
    outer: for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const cell = grid.get(pairKey(cx + dx, cy + dy));
        if (!cell) continue;
        for (const existing of cell) {
          if (
            Math.abs(existing.lat - poi.lat) < DEDUP_THRESHOLD_DEG &&
            Math.abs(existing.lng - poi.lng) < DEDUP_THRESHOLD_DEG &&
            existing.name.toLowerCase() === nameLower
          ) {
            isDup = true;
            break outer;
          }
        }
      }
    }

    if (!isDup) {
      const k = pairKey(cx, cy);
      const cell = grid.get(k);
      if (cell) cell.push(poi);
      else grid.set(k, [poi]);
      result.push(poi);
    }
  }
  return result;
}

interface PoiFetchBounds {
  minLat: number;
  minLng: number;
  maxLat: number;
  maxLng: number;
  zoom: number;
}

function boundsContain(outer: PoiFetchBounds | null, inner: Omit<PoiFetchBounds, 'zoom'>): boolean {
  if (!outer) return false;
  return (
    inner.minLat >= outer.minLat &&
    inner.minLng >= outer.minLng &&
    inner.maxLat <= outer.maxLat &&
    inner.maxLng <= outer.maxLng
  );
}

export interface MapViewHandle {
  flyTo: (lat: number, lng: number, zoom: number, bottomPadding?: number) => void;
}

interface MapViewProps {
  routeGeometry?: string;
  /** Encoded polylines for non-selected route alternatives (rendered muted beneath the primary). */
  alternateRouteGeometries?: string[];
  onMapPress?: (lat: number, lng: number) => void;
  onMapLongPress?: (lat: number, lng: number) => void;
  /** Called when a tap lands on a basemap address-number (housenumber) label. */
  onAddressPress?: (lat: number, lng: number) => void;
  /** Left inset for chrome that normally hugs the screen edge (large-display panel). */
  overlayLeftInset?: number;
  /** When true, tilts the camera, hides user dot, shows chevron at navPosition */
  navigationMode?: boolean;
  /** Current position of the navigation chevron [lng, lat] */
  navPosition?: [number, number] | null;
  /** Bearing in degrees (0 = north, 90 = east) for heading-up rotation */
  navBearing?: number;
  /** Called when camera follow state changes during navigation (user pan/zoom breaks follow) */
  onFollowCameraChange?: (following: boolean) => void;
  /** When true, camera will re-center on navPosition (set by re-center button) */
  followCamera?: boolean;
  /** Destination of the shown route; renders a flag marker (parity with CarPlay). */
  destination?: { lat: number; lng: number } | null;
  /**
   * Live distance left on the active route. The stretch already driven is
   * drawn dimmed so progress reads at a glance (Google/Apple Maps parity).
   */
  remainingDistanceMeters?: number | null;
  /** Next maneuver point [lng, lat], so its approach stays visible. */
  upcomingTurnCoordinate?: [number, number] | null;
}

export const MapView = forwardRef<MapViewHandle, MapViewProps>(function MapView(
  {
    routeGeometry,
    alternateRouteGeometries,
    onMapPress,
    onMapLongPress,
    onAddressPress,
    overlayLeftInset = 12,
    navigationMode,
    navPosition,
    navBearing = 0,
    onFollowCameraChange,
    followCamera = true,
    destination,
    remainingDistanceMeters,
    upcomingTurnCoordinate,
  },
  ref,
) {
  const mapRef = useRef<any>(null);
  const cameraRef = useRef<any>(null);

  // Muted polylines for the non-selected route alternatives.
  const alternateRoutesShape = useMemo(() => {
    if (!alternateRouteGeometries || alternateRouteGeometries.length === 0) return null;
    const features = alternateRouteGeometries
      .map((geometry) => decodePolyline(geometry))
      .filter((coordinates) => coordinates.length >= 2)
      .map((coordinates) => ({
        type: 'Feature' as const,
        properties: {},
        geometry: { type: 'LineString' as const, coordinates },
      }));
    if (features.length === 0) return null;
    return { type: 'FeatureCollection' as const, features };
  }, [alternateRouteGeometries]);

  useImperativeHandle(ref, () => ({
    flyTo(lat: number, lng: number, zoom: number, bottomPadding = 0) {
      if (!cameraRef.current) return;
      cameraRef.current.setCamera({
        centerCoordinate: [lng, lat],
        zoomLevel: zoom,
        animationDuration: 500,
        animationMode: 'flyTo',
        ...(bottomPadding > 0 && {
          padding: { paddingTop: 0, paddingBottom: bottomPadding, paddingLeft: 0, paddingRight: 0 },
        }),
      });
    },
  }));
  const { isDark } = useTheme();
  const [styleLoadFailed, setStyleLoadFailed] = useState(false);
  // Live connection quality: on poor/none we fall back to the lightweight
  // raster compat style (no glyph/font dependencies) instead of stalling on
  // vector tiles + fonts, and we skip competing POI/traffic network fetches.
  const [connectionQuality, setConnectionQuality] = useState<ConnectionQuality>(
    () => getConnectivity().quality,
  );
  const styleLoadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const styleLoadedRef = useRef(false);
  // How many times the raster fallback has been retried since it latched; the
  // gaps widen so a genuinely broken style isn't reloaded forever.
  const fallbackRetryAttemptRef = useRef(0);
  // Downloaded region pack serving the basemap while the link is weak, else null.
  const [offlinePack, setOfflinePack] = useState<OfflinePack | null>(null);
  // Rounded center cell driving offline-pack lookups (stable across GPS ticks).
  const [lookupCell, setLookupCell] = useState<string | null>(null);
  const viewport = useMapStore((s) => s.viewport);

  // Never create the native map view before the container has a real size.
  // A map mounted at 0x0 (a tab screen that stays mounted while hidden — the
  // CarPlay-initiated navigation screen is one) aborts inside
  // `mbgl::EdgeInsets` while applying its initial camera, and a map created
  // while empty never paints tiles once it grows.
  const { onLayout: handleLayout, isMeasurable: mapIsMeasurable } = useMeasurableLayout();
  const mapStylePref = useMapStore((s) => s.mapStyle);
  const selectedLocation = useMapStore((s) => s.selectedLocation);
  const stopSearchMarkers = useMapStore((s) => s.stopSearchMarkers);
  const parkingSpot = useParkingStore((s) => s.spot);
  // Track the last programmatic viewport change to fly to
  const lastProgrammaticMove = useRef(0);
  // Debounce timer for OSM POI fetching
  const poiFetchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Debounce timer + guard for mid-gesture cache warming
  const poiPrefetchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const poiPrefetchInFlight = useRef(false);
  // Abort controller to cancel stale in-flight fetches when viewport changes
  const abortRef = useRef<AbortController | null>(null);
  // Track the last loaded coverage separately from the current in-flight fetch
  // so overlapping pans can reuse already-fetched PMTiles/POI data.
  const lastLoadedFetchBounds = useRef<PoiFetchBounds | null>(null);
  const inFlightFetchBounds = useRef<PoiFetchBounds | null>(null);
  // Prevent redundant POI clears during a single zoom gesture
  const zoomClearedRef = useRef(false);
  // Track whether camera should follow nav position (breaks on user gesture)
  const followCameraRef = useRef(true);
  const suppressNextPressRef = useRef(false);
  // Keep arrow/map-circle sizing in sync as the user zooms.
  // Default to 17 because the puck only renders in navigation mode, where the
  // camera is locked to zoom 17 until a region event updates this value.
  const [currentZoom, setCurrentZoom] = useState(17);
  const insets = useSafeAreaInsets();
  // Live camera state for the compass / scale-bar chrome (updated on settle).
  const [camera, setCamera] = useState({ bearing: 0, pitch: 0, zoom: 17, lat: 0 });
  const reduceMotion = useReducedMotion();
  const poiCount = useOsmPoiStore((s) => s.pois.length);
  // True while a search-result override is replacing the viewport POIs.
  const categorySearchActive = useOsmPoiStore((s) => s.categorySearchResults != null);
  const lastZoomRef = useRef(17);
  // Latest satellite viewport update, assigned once the hook below is created.
  // Routed through a ref because the region handler is declared before it.
  const satelliteUpdateRef = useRef<(bbox: BBox, zoom: number) => void>(() => {});
  // Last settled viewport, so entering satellite mode applies the scoped style
  // immediately instead of waiting for the next pan.
  const lastSatelliteViewportRef = useRef<{ bbox: BBox; zoom: number } | null>(null);
  // Last settled camera center/zoom, so enabling the traffic layer seeds the
  // area already on screen instead of waiting for the next pan.
  const lastTrafficViewportRef = useRef<{ lat: number; lng: number; zoom: number } | null>(null);

  // Enabling the traffic layer used to seed nothing: raster tile seeding was
  // only triggered from the region-change handler, so the source mounted, every
  // tile 404'd against the local server and the layer stayed blank until the map
  // was moved. Seed from whatever viewport we can name — the last settled one,
  // or the store's camera on a cold start where no region event has fired yet.
  //
  // A cold start genuinely had no viewport: the layer toggle ran before the
  // first `onRegionDidChange`, so the effect returned early and nothing was
  // seeded until the user panned. The store's viewport is the camera we are
  // about to render, so it is a valid answer rather than a reason to skip.
  const seedTrafficForViewport = useCallback((lat: number, lng: number, zoom: number): void => {
    if (!useMapStore.getState().trafficLayerVisible) return;
    if (!getConnectivity().isConnected) return;
    const { width, height } = Dimensions.get('window');
    void seedTrafficTilesForViewport(lat, lng, zoom, width, height).catch(() => {});
  }, []);

  const trafficLayerVisible = useMapStore((s) => s.trafficLayerVisible);
  useEffect(() => {
    if (!trafficLayerVisible) return;
    const last = lastTrafficViewportRef.current ?? useMapStore.getState().viewport;
    seedTrafficForViewport(last.lat, last.lng, last.zoom);
  }, [trafficLayerVisible, seedTrafficForViewport]);

  // Sync external followCamera prop into ref
  useEffect(() => {
    followCameraRef.current = followCamera;
  }, [followCamera]);

  // In navigation mode, follow navPosition with tilt + heading.
  // paddingTop shifts the focal point downward in screen space so the marker
  // sits low in the viewport, showing more of the route ahead (Google Maps style).
  // followCamera is in the dep array so pressing re-center triggers immediately.
  useEffect(() => {
    if (!navigationMode || !navPosition || !cameraRef.current) return;
    if (!followCameraRef.current) return;
    const screenHeight = Dimensions.get('window').height;
    cameraRef.current.setCamera({
      centerCoordinate: navPosition,
      zoomLevel: 17,
      heading: navBearing,
      pitch: NAVIGATION_CAMERA_PITCH,
      padding: {
        paddingTop: screenHeight * NAVIGATION_CAMERA_TOP_PADDING,
        paddingBottom: 0,
        paddingLeft: 0,
        paddingRight: 0,
      },
      animationDuration: 800,
      animationMode: 'flyTo',
    });
  }, [navigationMode, navPosition, navBearing, followCamera]);

  // Listen for programmatic viewport changes (locate, search select) and fly to them
  useEffect(() => {
    const unsub = useMapStore.subscribe((state, prev) => {
      if (!cameraRef.current) return;

      // Handle fitBounds requests (route overview zoom).
      // Use asymmetric padding so the route appears fully above the directions
      // panel that covers the bottom ~60% of the screen.
      if (state.fitBounds && state.fitBounds !== prev.fitBounds) {
        const [minLng, minLat, maxLng, maxLat] = state.fitBounds;
        const sh = Dimensions.get('window').height;
        const padding =
          state.fitBoundsMode === 'search'
            ? [80, 40, Math.round(sh * 0.34), 40]
            : [80, 60, Math.round(sh * 0.62), 60];
        cameraRef.current.fitBounds(
          [maxLng, maxLat], // NE
          [minLng, minLat], // SW
          padding, // [top, right, bottom, left]
          500, // duration ms
        );
        // Clear after applying so it can be re-triggered
        useMapStore.getState().setFitBounds(null);
        return;
      }

      // locateTo always forces a fly (e.g. repeated taps after panning)
      if (state.locateTrigger !== prev.locateTrigger) {
        const v = state.viewport;
        lastProgrammaticMove.current = Date.now();
        cameraRef.current.setCamera({
          centerCoordinate: [v.lng, v.lat],
          zoomLevel: v.zoom,
          heading: v.bearing,
          pitch: v.pitch,
          animationDuration: 500,
          animationMode: 'flyTo',
        });
        return;
      }

      if (state.viewport !== prev.viewport) {
        // Only animate if this is a programmatic change (zoom/lat/lng changed materially)
        const v = state.viewport;
        const p = prev.viewport;
        const latChanged = Math.abs(v.lat - p.lat) > 0.0001;
        const lngChanged = Math.abs(v.lng - p.lng) > 0.0001;
        const zoomChanged = Math.abs(v.zoom - p.zoom) >= 0.5;
        if (latChanged || lngChanged || zoomChanged) {
          lastProgrammaticMove.current = Date.now();
          cameraRef.current.setCamera({
            centerCoordinate: [v.lng, v.lat],
            zoomLevel: v.zoom,
            heading: v.bearing,
            pitch: v.pitch,
            animationDuration: 500,
            animationMode: 'flyTo',
          });
        }
      }
    });
    return unsub;
  }, []);

  // Warm the Overpass bbox + Overture tile caches for a viewport without
  // touching the store. Runs when the camera holds still mid-gesture so the
  // fetch that follows the settle is served from cache. Fire-and-forget.
  const prefetchViewportPois = useCallback(
    (rawBounds: [[number, number], [number, number]], zoom: number) => {
      if (navigationMode || zoom < POI_CLUSTER_MIN_ZOOM) return;
      if (useOsmPoiStore.getState().categorySearchResults) return;
      if (!getConnectivity().isConnected) return;
      if (poiPrefetchInFlight.current) return;

      const [[maxLng, maxLat], [minLng, minLat]] = rawBounds;
      const MIN_FETCH_SPAN_DEG = 0.008;
      const latSpan = maxLat - minLat;
      const lngSpan = maxLng - minLng;
      const latPad = latSpan < MIN_FETCH_SPAN_DEG ? (MIN_FETCH_SPAN_DEG - latSpan) / 2 : 0;
      const lngPad = lngSpan < MIN_FETCH_SPAN_DEG ? (MIN_FETCH_SPAN_DEG - lngSpan) / 2 : 0;
      const south = minLat - latPad;
      const north = maxLat + latPad;
      const west = minLng - lngPad;
      const east = maxLng + lngPad;

      const lowZoom = zoom < POI_MIN_ZOOM;
      const work: Promise<unknown>[] = [
        fetchOverturePlaces(south, west, north, east, lowZoom ? LOW_ZOOM_ONLINE_CAP : 500).catch(
          () => [] as OsmPoi[],
        ),
      ];
      if (!lowZoom) {
        work.push(fetchOsmPois(south, west, north, east).catch(() => [] as OsmPoi[]));
      }

      poiPrefetchInFlight.current = true;
      void Promise.all(work).finally(() => {
        poiPrefetchInFlight.current = false;
      });
    },
    [navigationMode],
  );

  // Clear stale POI pills as soon as zoom changes significantly. Without this,
  // the old fixed-pixel pills converge and visually overlap during the animation
  // since onRegionDidChange only fires when the gesture fully settles.
  const handleRegionIsChanging = useCallback(
    (event: any) => {
      // Detect user gesture during navigation → break camera follow
      if (navigationMode && event?.properties?.isUserInteraction && followCameraRef.current) {
        followCameraRef.current = false;
        onFollowCameraChange?.(false);
      }
      const zoom: number = event?.properties?.zoomLevel ?? 0;
      if (zoom > 0 && Math.abs(zoom - lastZoomRef.current) >= 0.1) {
        lastZoomRef.current = zoom;
        setCurrentZoom(zoom);
      }
      if (navigationMode || zoomClearedRef.current) return;

      // Warm caches if the user holds the camera still during the gesture.
      const changingBounds: [[number, number], [number, number]] | undefined =
        event?.properties?.visibleBounds;
      if (changingBounds && event?.properties?.isUserInteraction) {
        if (poiPrefetchTimer.current) clearTimeout(poiPrefetchTimer.current);
        poiPrefetchTimer.current = setTimeout(() => {
          poiPrefetchTimer.current = null;
          prefetchViewportPois(changingBounds, zoom);
        }, POI_PREFETCH_DEBOUNCE_MS);
      }

      const { currentZoom, categorySearchResults } = useOsmPoiStore.getState();
      if (!categorySearchResults && Math.abs(zoom - currentZoom) >= 1) {
        useOsmPoiStore.getState().setPois([]);
        // Cancel the pending debounced fetch AND abort any in-flight request.
        // Without this, a still-running fetch from the previous viewport
        // re-populates lastFetchBounds after we clear it, causing the
        // subsequent handleRegionDidChange to skip the re-fetch.
        if (poiFetchTimer.current) {
          clearTimeout(poiFetchTimer.current);
          poiFetchTimer.current = null;
        }
        if (abortRef.current) {
          abortRef.current.abort();
          abortRef.current = null;
        }
        lastLoadedFetchBounds.current = null;
        inFlightFetchBounds.current = null;
        zoomClearedRef.current = true;
      }
    },
    [navigationMode, onFollowCameraChange, prefetchViewportPois],
  );

  // Loads the regular viewport POIs for a viewport. Extracted from
  // `handleRegionDidChange` so the same path can restore POIs when a
  // category/search override ends without moving the camera.
  const loadViewportPois = useCallback(
    (
      visibleBounds: { minLat: number; minLng: number; maxLat: number; maxLng: number },
      zoom: number,
    ) => {
      // At high zoom the viewport is very small (z=17.6 ≈ 250 m). Pad the
      // fetch bounds so we always query at least ~800 m in each direction.
      // This ensures POIs in adjacent buildings / across the street are
      // pre-loaded even when the user zooms tightly onto a single structure.
      // The spatial filter in POILayer already clips to the visible viewport.
      const MIN_FETCH_SPAN_DEG = 0.008; // ~890 m latitude
      const latSpan = visibleBounds.maxLat - visibleBounds.minLat;
      const lngSpan = visibleBounds.maxLng - visibleBounds.minLng;
      const latPad = latSpan < MIN_FETCH_SPAN_DEG ? (MIN_FETCH_SPAN_DEG - latSpan) / 2 : 0;
      const lngPad = lngSpan < MIN_FETCH_SPAN_DEG ? (MIN_FETCH_SPAN_DEG - lngSpan) / 2 : 0;
      const fetchMinLat = visibleBounds.minLat - latPad;
      const fetchMaxLat = visibleBounds.maxLat + latPad;
      const fetchMinLng = visibleBounds.minLng - lngPad;
      const fetchMaxLng = visibleBounds.maxLng + lngPad;
      const nextFetchBounds: PoiFetchBounds = {
        minLat: fetchMinLat,
        minLng: fetchMinLng,
        maxLat: fetchMaxLat,
        maxLng: fetchMaxLng,
        zoom,
      };

      // If a category search is active, show those results instead of the
      // default POI fetch. The category search already ran against the viewport
      // at search time — we don't re-fetch on every pan because the results
      // are bounded to the region the user was viewing when they searched.
      const { categorySearchResults } = useOsmPoiStore.getState();
      if (categorySearchResults) {
        useOsmPoiStore.getState().setPois(categorySearchResults);
        return;
      }

      // Below POI_CLUSTER_MIN_ZOOM the viewport covers too much ground to query.
      // Between there and POI_MIN_ZOOM, fall through to the bounded low-zoom
      // tier (cached Overture + a capped online Overture page, no Overpass).
      const lowZoom = zoom < POI_MIN_ZOOM;
      if (lowZoom && zoom < POI_CLUSTER_MIN_ZOOM) {
        useOsmPoiStore.getState().setPois([]);
        return;
      }

      // Debounce the combined fetch — Overpass is cached for repeat viewports, so
      // this is fast for areas the user has already visited. A single setPois call
      // avoids the double annotation teardown that triggers the MapLibre
      // "Unknown annotation found nearby tap" fault.
      //
      const canReuseLoadedBounds =
        lastLoadedFetchBounds.current &&
        Math.abs(zoom - lastLoadedFetchBounds.current.zoom) < POI_ZOOM_REUSE_THRESHOLD &&
        boundsContain(lastLoadedFetchBounds.current, visibleBounds);
      const canReuseInFlightBounds =
        inFlightFetchBounds.current &&
        Math.abs(zoom - inFlightFetchBounds.current.zoom) < POI_ZOOM_REUSE_THRESHOLD &&
        boundsContain(inFlightFetchBounds.current, visibleBounds);
      if (canReuseLoadedBounds || canReuseInFlightBounds) {
        if (__DEV__) console.warn('[POI] fetch skipped — viewport already covered');
        return;
      }
      if (__DEV__)
        console.warn(
          `[POI] fetch starting z=${zoom.toFixed(1)} bounds=${fetchMinLat.toFixed(4)},${fetchMinLng.toFixed(4)} → ${fetchMaxLat.toFixed(4)},${fetchMaxLng.toFixed(4)}`,
        );

      if (poiFetchTimer.current) clearTimeout(poiFetchTimer.current);
      // Cancel any in-flight fetch from a previous viewport — its results are
      // stale and would overwrite the data we're about to request.
      if (abortRef.current) abortRef.current.abort();

      poiFetchTimer.current = setTimeout(async () => {
        const controller = new AbortController();
        abortRef.current = controller;
        inFlightFetchBounds.current = nextFetchBounds;

        try {
          useOsmPoiStore.getState().setIsLoading(true);

          // Phase 1: Instant local results — SQLite cached Overture places.
          // Show these immediately so the map feels responsive even when the
          // network is slow.
          const cachedPlaces = await getPlacesInBounds(
            fetchMinLat,
            fetchMinLng,
            fetchMaxLat,
            fetchMaxLng,
            lowZoom ? LOW_ZOOM_CACHED_CAP : 500,
          ).catch(() => []);
          if (controller.signal.aborted) {
            if (__DEV__) console.warn('[POI] aborted after phase1');
            return;
          }

          const cachedOverturePois = cachedPlaces.map(placeToOsmPoi);
          if (cachedOverturePois.length > 0) {
            useOsmPoiStore.getState().setPois(cachedOverturePois);
          }

          // Offline: serve the SQLite cache only. Skipping phase-2 network
          // fetches keeps the basemap readable on weak links instead of
          // contending with it, and downloaded region packs stay usable.
          if (!getConnectivity().isConnected) {
            if (__DEV__)
              console.warn(`[POI] offline — serving ${cachedOverturePois.length} cached`);
            useOsmPoiStore.getState().setPois(cachedOverturePois);
            lastLoadedFetchBounds.current = nextFetchBounds;
            return;
          }

          // Phase 2: Parallel network fetches — OSM Overpass + online Overture.
          // At street level (zoom >= 17), always fetch Overture to fill in gaps
          // from OSM — Overture has much richer business/POI data for commercial
          // buildings (strip malls, office parks, etc.) that OSM often misses.
          // Low zoom skips Overpass/Nominatim entirely and only pulls a capped
          // Overture page so clusters stay cheap.
          const isStreetLevel = zoom >= 17;
          const skipOnlineOverture = !isStreetLevel && cachedPlaces.length >= 20;
          const onlineCap = lowZoom ? LOW_ZOOM_ONLINE_CAP : 500;
          const [osmPois, onlineOverture, nominatimPois] = await Promise.all([
            lowZoom
              ? ([] as OsmPoi[])
              : fetchOsmPois(fetchMinLat, fetchMinLng, fetchMaxLat, fetchMaxLng).catch(
                  () => [] as OsmPoi[],
                ),
            skipOnlineOverture
              ? ([] as OsmPoi[])
              : fetchOverturePlaces(fetchMinLat, fetchMinLng, fetchMaxLat, fetchMaxLng, onlineCap)
                  .then((places) => places.map(placeToOsmPoi))
                  .catch(() => [] as OsmPoi[]),
            isStreetLevel && !lowZoom
              ? fetchNominatimPois(fetchMinLat, fetchMinLng, fetchMaxLat, fetchMaxLng).catch(
                  () => [] as OsmPoi[],
                )
              : ([] as OsmPoi[]),
          ]);
          if (controller.signal.aborted) {
            if (__DEV__) console.warn('[POI] aborted after phase2');
            return;
          }

          if (__DEV__)
            console.warn(
              `[POI] phase1=${cachedOverturePois.length} osm=${osmPois.length} overture=${onlineOverture.length} nominatim=${nominatimPois.length}`,
            );
          let merged = deduplicatePois([
            ...cachedOverturePois,
            ...onlineOverture,
            ...osmPois,
            ...nominatimPois,
          ]);

          // If all sources returned nothing, try Nominatim with broader queries
          // (only if we didn't already run it above)
          if (merged.length === 0 && !isStreetLevel && !lowZoom) {
            const fallbackPois = await fetchNominatimPois(
              fetchMinLat,
              fetchMinLng,
              fetchMaxLat,
              fetchMaxLng,
            ).catch(() => []);
            if (controller.signal.aborted) return;
            merged = fallbackPois;
            if (__DEV__) console.warn(`[POI] nominatim fallback=${fallbackPois.length}`);
          }

          if (__DEV__) console.warn(`[POI] setPois merged=${merged.length}`);
          useOsmPoiStore.getState().setPois(merged);
          lastLoadedFetchBounds.current = nextFetchBounds;
        } catch (err) {
          if (__DEV__) console.warn('[POI] fetch error:', err);
        } finally {
          if (inFlightFetchBounds.current === nextFetchBounds) {
            inFlightFetchBounds.current = null;
          }
          useOsmPoiStore.getState().setIsLoading(false);
        }
      }, OSM_FETCH_DEBOUNCE_MS);
    },
    [],
  );

  const handleRegionDidChange = useCallback(
    (event: any) => {
      // Reset the zoom-clear guard so the next gesture can clear again.
      zoomClearedRef.current = false;

      // The gesture settled; the real fetch below supersedes any pending warm-up.
      if (poiPrefetchTimer.current) {
        clearTimeout(poiPrefetchTimer.current);
        poiPrefetchTimer.current = null;
      }

      // Don't fetch POIs while actively navigating — camera moves constantly and
      // POI annotations would fight the nav UI.
      const zoom: number = event?.properties?.zoomLevel ?? 0;
      if (zoom > 0 && Math.abs(zoom - lastZoomRef.current) >= 0.1) {
        lastZoomRef.current = zoom;
        setCurrentZoom(zoom);
      }

      // Track live camera orientation for the compass / scale-bar chrome.
      const props = event?.properties ?? {};
      const center = props.center as [number, number] | undefined;
      setCamera((prev) => ({
        bearing: typeof props.heading === 'number' ? props.heading : prev.bearing,
        pitch: typeof props.pitch === 'number' ? props.pitch : prev.pitch,
        zoom: zoom > 0 ? zoom : prev.zoom,
        lat: center ? center[1] : prev.lat,
      }));

      if (navigationMode) return;
      const rawBounds: [[number, number], [number, number]] | undefined =
        event?.properties?.visibleBounds;

      // Always update bounds so POILayer and category search always have them,
      // even when zoomed out below the fetch threshold.
      if (rawBounds) {
        const [[maxLng, maxLat], [minLng, minLat]] = rawBounds;
        useOsmPoiStore.getState().setZoomAndBounds(zoom, { minLat, minLng, maxLat, maxLng });

        // Fetch viewport traffic data so normalizedSegments are populated for
        // route-line traffic coloring even before a route is computed.
        // Skipped while offline so the basemap gets full bandwidth and the
        // cached map stays readable (P2P sync is cheap, keep it running).
        const centerLat = (minLat + maxLat) / 2;
        const centerLng = (minLng + maxLng) / 2;
        lastTrafficViewportRef.current = { lat: centerLat, lng: centerLng, zoom };
        // Rounded cell drives offline-pack lookups while the link is weak.
        setLookupCell(`${centerLat.toFixed(3)},${centerLng.toFixed(3)}`);
        const online = getConnectivity().isConnected;
        if (online) {
          fetchTrafficDebounced({ lat: centerLat, lng: centerLng, zoom });
        }

        // Sync the P2P traffic topic subscriptions (geohash4 cells) with the
        // visible area so probes/conditions flow for where the user is looking.
        onViewportChange(centerLat, centerLng);

        // Seed traffic raster tiles (disk → P2P → TomTom) for the visible area.
        // The helper re-checks the layer toggle and connectivity itself.
        if (online) seedTrafficForViewport(centerLat, centerLng, zoom);
      }

      if (!rawBounds) return;
      const [[maxLng, maxLat], [minLng, minLat]] = rawBounds;

      // Narrow the satellite regional layers to this viewport via the tile
      // router, and refresh OpenAerialMap coverage in the background.
      const satelliteBBox: BBox = [minLng, minLat, maxLng, maxLat];
      lastSatelliteViewportRef.current = { bbox: satelliteBBox, zoom };
      satelliteUpdateRef.current(satelliteBBox, zoom);

      const visibleBounds = { minLat, minLng, maxLat, maxLng };

      loadViewportPois(visibleBounds, zoom);
    },
    [navigationMode, loadViewportPois, seedTrafficForViewport],
  );

  // A search override replaces the viewport POIs without updating the fetch
  // bookkeeping. Once it ends, the POIs in the store no longer correspond to
  // `lastLoadedFetchBounds`, so invalidate the reuse guard — otherwise panning
  // back over an already-fetched area is skipped and shows no POIs.
  const prevCategorySearchActiveRef = useRef(categorySearchActive);
  useEffect(() => {
    const wasActive = prevCategorySearchActiveRef.current;
    prevCategorySearchActiveRef.current = categorySearchActive;
    // The search override owns the map; drop any pending cache warm-up.
    if (poiPrefetchTimer.current) {
      clearTimeout(poiPrefetchTimer.current);
      poiPrefetchTimer.current = null;
    }
    if (!wasActive || categorySearchActive) return;
    if (poiFetchTimer.current) {
      clearTimeout(poiFetchTimer.current);
      poiFetchTimer.current = null;
    }
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    lastLoadedFetchBounds.current = null;
    inFlightFetchBounds.current = null;
  }, [categorySearchActive]);

  // Reload the regular viewport POIs when an override ends. The camera does not
  // move when a category pill is toggled off, so no region event follows to
  // trigger the fetch on its own — without this the map keeps the (now stale)
  // search pins instead of returning to normal POIs.
  const viewportPoiRefreshToken = useOsmPoiStore((s) => s.viewportPoiRefreshToken);
  useEffect(() => {
    if (viewportPoiRefreshToken === 0) return;
    const { viewportBounds, currentZoom } = useOsmPoiStore.getState();
    if (!viewportBounds) return;
    loadViewportPois(viewportBounds, currentZoom || lastZoomRef.current);
  }, [viewportPoiRefreshToken, loadViewportPois]);

  // Clear pending POI timers on unmount so a late callback can't touch state.
  useEffect(
    () => () => {
      if (poiFetchTimer.current) clearTimeout(poiFetchTimer.current);
      if (poiPrefetchTimer.current) clearTimeout(poiPrefetchTimer.current);
    },
    [],
  );

  const handlePress = useCallback(
    async (event: any) => {
      const coordinates = consumeMapPress(event, suppressNextPressRef);
      if (!coordinates) {
        return;
      }

      // Address-number taps: a tap that lands on a basemap `housenumber` label
      // opens the place at that address instead of the generic pin behaviour.
      if (onAddressPress) {
        const screenPoint = extractScreenPoint(event);
        if (screenPoint && mapRef.current) {
          try {
            const hits = await mapRef.current.queryRenderedFeaturesAtPoint(screenPoint, undefined, [
              'housenumber',
            ]);
            const hitHousenumber = hits?.features?.some(
              (feature: any) => feature?.properties?.housenumber != null,
            );
            if (hitHousenumber) {
              onAddressPress(coordinates.lat, coordinates.lng);
              return;
            }
          } catch {
            // Styles without a `housenumber` layer (satellite/terrain/raster)
            // throw here — fall through to the normal map press.
          }
        }
      }

      onMapPress?.(coordinates.lat, coordinates.lng);
    },
    [onMapPress, onAddressPress],
  );

  const handleLongPress = useCallback(
    (event: any) => {
      const coordinates = consumeMapLongPress(event, suppressNextPressRef);
      onMapLongPress?.(coordinates.lat, coordinates.lng);
    },
    [onMapLongPress],
  );

  // Subscribe to connection quality so a weak/slow link falls back to the
  // lightweight raster style instead of stalling on vector tiles + fonts.
  useEffect(() => {
    const unsub = NetInfo.addEventListener((state) => {
      const connected = state.isConnected ?? true;
      if (!connected || state.isInternetReachable === false) {
        setConnectionQuality('none');
      } else if (state.type === 'cellular') {
        const gen = (state.details as { cellularGeneration?: string } | null)?.cellularGeneration;
        setConnectionQuality(gen === '2g' || gen === '3g' ? 'poor' : 'good');
      } else if (state.type === 'wifi' || state.type === 'ethernet') {
        setConnectionQuality('good');
      } else if (state.type === 'unknown' || state.type === 'none') {
        setConnectionQuality('poor');
      }
    });
    return () => unsub();
  }, []);

  // Start the loopback tile server after first paint so downloaded region
  // packs can be served to MapLibre while the link is weak. Deferred past
  // interactions so the map's first paint isn't delayed.
  useEffect(() => {
    const task = InteractionManager.runAfterInteractions(() => {
      void ensureOfflineTileServer()
        .then(() => syncOfflineSources())
        .catch(() => {});
    });
    return () => task.cancel();
  }, []);

  // While navigating, the camera follows navPosition (region events are
  // suppressed), so drive offline-pack lookups off the puck instead.
  // Rounded to ~111 m cells so 1 Hz GPS ticks don't re-query the database.
  useEffect(() => {
    if (!navigationMode || !navPosition) return;
    setLookupCell(`${navPosition[1].toFixed(3)},${navPosition[0].toFixed(3)}`);
  }, [navigationMode, navPosition]);

  // Resolve the downloaded pack covering the viewport whenever the link is
  // weak. Cleared as soon as the link recovers — online vector wins then.
  useEffect(() => {
    if (connectionQuality === 'good' || !lookupCell) {
      if (connectionQuality === 'good') setOfflinePack(null);
      return;
    }
    let cancelled = false;
    const [lat, lng] = lookupCell.split(',').map(Number);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    void getOfflinePackForPoint(lat, lng).then((pack) => {
      if (!cancelled) {
        // Re-resolve when font availability changes (labels can appear
        // without the covered region changing).
        setOfflinePack((prev) =>
          prev?.sourceId === pack?.sourceId && prev?.glyphsUrl === pack?.glyphsUrl ? prev : pack,
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [lookupCell, connectionQuality]);

  // Fully offline is distinct from a weak link: the raster compat style needs
  // the network too, so switching to it just overzooms a cached parent tile
  // into a blur that never re-renders on zoom. Only fall back to raster on an
  // actual style failure or a poor-but-connected link; offline keeps the
  // vector style (plus any downloaded pack) so cached tiles stay crisp.
  const offline = connectionQuality === 'none';
  const useOfflineFallback = styleLoadFailed || connectionQuality === 'poor';

  // Place labels follow the user's device language (OpenMapTiles `name:<lang>`),
  // not the language of the country being viewed. Resolved once per session.
  const labelLanguage = useMemo(() => getDeviceLanguage(), []);

  // Viewport-scoped satellite style: the tile router narrows the mounted
  // regional providers to those serving the current viewport (plus any
  // OpenAerialMap coverage), instead of mounting all of them statically.
  const {
    style: satelliteViewportStyle,
    attributions: satelliteAttributions,
    latestScene: satelliteLatestScene,
    update: updateSatelliteViewportStyle,
  } = useSatelliteViewportStyle({
    // Satellite imagery is a network raster source — pointless offline.
    enabled: mapStylePref === 'satellite' && !useOfflineFallback && !navigationMode && !offline,
    language: labelLanguage,
  });

  useEffect(() => {
    satelliteUpdateRef.current = updateSatelliteViewportStyle;
  }, [updateSatelliteViewportStyle]);

  /**
   * The basemap credit is always present; satellite sources are appended when
   * that style is mounted. MapLibre's own attribution control is disabled, so
   * this is the only place the ODbL credit is rendered next to the map.
   */
  const mapAttributions = useMemo(
    () =>
      mapStylePref === 'satellite'
        ? [...BASEMAP_ATTRIBUTIONS, ...satelliteAttributions]
        : [...BASEMAP_ATTRIBUTIONS],
    [mapStylePref, satelliteAttributions],
  );

  // Apply the scoped style as soon as satellite mode turns on, using the last
  // settled viewport (the region handler may not fire again until a pan).
  useEffect(() => {
    if (mapStylePref !== 'satellite' || useOfflineFallback || navigationMode) return;
    const last = lastSatelliteViewportRef.current;
    if (last) satelliteUpdateRef.current(last.bbox, last.zoom);
  }, [mapStylePref, useOfflineFallback, navigationMode]);

  // Downloaded packs win over the raster fallback: full vector detail from
  // localhost with zero network. Null when the link is good (online vector
  // wins), no pack covers the viewport, or the server is unavailable.
  const offlineMapStyle = useMemo(() => {
    if (!offlinePack) return null;
    try {
      let base = resolveMapStyle({
        mapStylePref,
        isDark,
        styleLoadFailed: false,
        language: labelLanguage,
      });
      if (navigationMode) {
        base = applyNavigationFocus(base, isDark);
      }
      return buildOfflineStyle(base, {
        sourceId: offlinePack.sourceId,
        tileBaseUrl: offlinePack.tileBaseUrl,
        fallbackBackground: isDark ? '#18262E' : '#F4F1E9',
        glyphsUrl: offlinePack.glyphsUrl ?? undefined,
      });
    } catch {
      return null;
    }
  }, [offlinePack, mapStylePref, isDark, navigationMode, labelLanguage]);

  // Resolve the map style based on user preference and dark mode.
  // Navigation derives a focus variant that hides context labels and fades
  // ground cover so the route stays the only high-chroma object on screen.
  const vectorOrRasterStyle = useMemo(() => {
    let style = resolveMapStyle({
      mapStylePref,
      isDark,
      styleLoadFailed: useOfflineFallback,
      language: labelLanguage,
    });
    if (navigationMode) {
      style = applyNavigationFocus(style, isDark);
    }
    return style;
  }, [mapStylePref, isDark, useOfflineFallback, navigationMode, labelLanguage]);

  const resolvedMapStyle = offlineMapStyle ?? satelliteViewportStyle ?? vectorOrRasterStyle;

  // Navigation mounts its own solid extrusion layer over the style source.
  // The original `building-3d` layer is hidden by applyNavigationFocus; this
  // copy can filter out only the buildings hiding the road ahead.
  const navBuildingSpec = useMemo(
    () => (navigationMode ? extractNavBuildingLayer(resolvedMapStyle) : null),
    [navigationMode, resolvedMapStyle],
  );

  const navRouteAhead = useMemo(() => {
    if (!navigationMode || !routeGeometry) return null;
    if (remainingDistanceMeters != null && remainingDistanceMeters <= 0) return null;
    const coordinates = getRouteCoordinates(routeGeometry);
    const split = splitRouteAtRemaining(coordinates, remainingDistanceMeters);
    const ahead = split?.remaining ?? coordinates;
    return ahead.length >= 2 ? ahead : null;
  }, [navigationMode, routeGeometry, remainingDistanceMeters]);

  const [navBuildingRestoration, setNavBuildingRestoration] = useState<NavBuildingRestoration>({
    hiddenGroupIds: [],
    restoreFeatures: [],
  });
  const navBuildingRestorationKeyRef = useRef('');
  const navBuildingInputRef = useRef<{
    route: [number, number][] | null;
    position: [number, number] | null;
    bearing: number;
    upcomingTurn: [number, number] | null;
  }>({ route: null, position: null, bearing: 0, upcomingTurn: null });

  useEffect(() => {
    navBuildingInputRef.current = {
      route: navRouteAhead,
      position: navPosition ?? null,
      bearing: navBearing,
      upcomingTurn: upcomingTurnCoordinate ?? null,
    };
  }, [navRouteAhead, navPosition, navBearing, upcomingTurnCoordinate]);

  // Fetch and decode building vector tiles directly in JS. Native
  // `queryRenderedFeaturesInRect` calls serialise every matched feature across
  // the bridge and visibly stall navigation, so occluders are computed from
  // the same tile source with a small tile cache instead. Debounced because
  // route/pose props update about once a second.
  const navBuildingLayerActive = !!navigationMode && !!navBuildingSpec;
  useEffect(() => {
    if (!navBuildingLayerActive || !mapIsMeasurable || !navBuildingSpec) {
      navBuildingRestorationKeyRef.current = '';
      setNavBuildingRestoration((prev) =>
        prev.hiddenGroupIds.length > 0 || prev.restoreFeatures.length > 0
          ? { hiddenGroupIds: [], restoreFeatures: [] }
          : prev,
      );
      return;
    }

    let cancelled = false;
    const timer = setTimeout(async () => {
      const input = navBuildingInputRef.current;
      if (!input.route || !input.position) {
        navBuildingRestorationKeyRef.current = '';
        setNavBuildingRestoration((prev) =>
          prev.hiddenGroupIds.length > 0 || prev.restoreFeatures.length > 0
            ? { hiddenGroupIds: [], restoreFeatures: [] }
            : prev,
        );
        return;
      }
      const startedAt = Date.now();
      try {
        const { buildings, tileCount } = await loadNavBuildingFeatures(
          {
            routeCoordinates: input.route,
            navPosition: input.position,
            upcomingTurn: input.upcomingTurn,
          },
          navBuildingSpec,
        );
        if (cancelled) return;
        const ids = selectOccludingBuildingIds({
          buildings,
          routeCoordinates: input.route,
          navPosition: input.position,
          navBearing: input.bearing,
          upcomingTurn: input.upcomingTurn,
          viewportHeight: Dimensions.get('window').height,
        });
        const restoration = buildNavBuildingRestoration(buildings, ids);
        let restoredVertices = 0;
        for (const feature of restoration.restoreFeatures) {
          const ring = (feature.geometry.coordinates as unknown[])[0];
          if (Array.isArray(ring)) restoredVertices += ring.length;
        }
        const restorationKey = `${restoration.hiddenGroupIds.join(',')}|${ids.join(',')}|${restoration.restoreFeatures.length}|${restoredVertices}`;
        if (restorationKey !== navBuildingRestorationKeyRef.current) {
          navBuildingRestorationKeyRef.current = restorationKey;
          setNavBuildingRestoration(restoration);
        }
        if (NAV_BUILDING_DEBUG) {
          const computeMs = Date.now() - startedAt;
          console.log(
            `[Map] nav building occluders: ${ids.length}/${buildings.length}`,
            `groups ${restoration.hiddenGroupIds.length}`,
            `restore ${restoration.restoreFeatures.length}`,
            `tiles ${tileCount}`,
            `compute ${computeMs}ms`,
            ids.length > 0 ? ids.slice(0, 12) : '',
          );
          const debugUrl = process.env.EXPO_PUBLIC_NAV_DEBUG_URL;
          if (debugUrl) {
            const detail = `occluders=${ids.length}/${buildings.length}&groups=${restoration.hiddenGroupIds.length}&restore=${restoration.restoreFeatures.length}&tiles=${tileCount}&computeMs=${computeMs}&ids=${ids.slice(0, 12).join(',')}`;
            void fetch(`${debugUrl}?${detail}`).catch(() => {});
          }
        }
      } catch (error) {
        if (NAV_BUILDING_DEBUG) {
          console.warn('[Map] nav building load failed', error);
          const debugUrl = process.env.EXPO_PUBLIC_NAV_DEBUG_URL;
          if (debugUrl) {
            void fetch(`${debugUrl}?error=${encodeURIComponent(String(error))}`).catch(() => {});
          }
        }
      }
    }, 250);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    navBuildingLayerActive,
    mapIsMeasurable,
    navBuildingSpec,
    navRouteAhead,
    navPosition,
    navBearing,
    upcomingTurnCoordinate,
  ]);

  const navBuildingFilter = useMemo(
    () => buildNavBuildingFilter(navBuildingRestoration.hiddenGroupIds),
    [navBuildingRestoration.hiddenGroupIds],
  );

  const navBuildingRestoreShape = useMemo(
    () => ({
      type: 'FeatureCollection' as const,
      features: navBuildingRestoration.restoreFeatures.map((feature) => ({
        type: 'Feature' as const,
        properties: feature.properties,
        geometry: feature.geometry as any,
      })),
    }),
    [navBuildingRestoration.restoreFeatures],
  );

  const handleMapLoadFail = useCallback(() => {
    if (styleLoadTimer.current) {
      clearTimeout(styleLoadTimer.current);
      styleLoadTimer.current = null;
    }
    // MapLibre reports a map-load failure for any resource error, not just a
    // broken style: a single failed tile or glyph after the style has loaded
    // must not tear down a working map and pin the raster fallback.
    if (styleLoadedRef.current) return;
    if (!styleLoadFailed) {
      setStyleLoadFailed(true);
      if (__DEV__) {
        console.warn('[Map] Style load failed, switching to compatibility raster style');
      }
    }
  }, [styleLoadFailed]);

  const handleMapLoadSuccess = useCallback(() => {
    styleLoadedRef.current = true;
    if (styleLoadTimer.current) {
      clearTimeout(styleLoadTimer.current);
      styleLoadTimer.current = null;
    }
    // The map is ready to draw, which is the first moment seeding can produce
    // something visible. `onRegionDidChange` may not fire until the user moves
    // the camera, so this is what makes traffic appear on a cold start.
    const seeded = lastTrafficViewportRef.current ?? useMapStore.getState().viewport;
    seedTrafficForViewport(seeded.lat, seeded.lng, seeded.zoom);
  }, [seedTrafficForViewport]);

  // If the vector style stalls (slow link), fall back to raster after a
  // timeout instead of leaving a half-painted map. Poor links get a shorter
  // fuse since the raster style is very likely to win there.
  useEffect(() => {
    styleLoadedRef.current = false;
    if (styleLoadTimer.current) clearTimeout(styleLoadTimer.current);
    if (useOfflineFallback || offline) return;
    const timeoutMs = connectionQuality === 'good' ? 8000 : 4000;
    styleLoadTimer.current = setTimeout(() => {
      if (!styleLoadedRef.current) {
        setStyleLoadFailed(true);
        if (__DEV__) {
          console.warn('[Map] Style load timed out, switching to compatibility raster style');
        }
      }
    }, timeoutMs);
    return () => {
      if (styleLoadTimer.current) {
        clearTimeout(styleLoadTimer.current);
        styleLoadTimer.current = null;
      }
    };
  }, [resolvedMapStyle, connectionQuality, useOfflineFallback, offline]);

  // A style-load failure latches the raster compat style so the user is never
  // stranded on a blank map, but the latch must stay recoverable: a single
  // transient timeout would otherwise pin the compat style and disable
  // map-type switching for the rest of the session. Retry whenever the user
  // changes the map type or the connection quality changes.
  useEffect(() => {
    fallbackRetryAttemptRef.current = 0;
    setStyleLoadFailed(false);
  }, [mapStylePref, connectionQuality]);

  // …and retry on its own too. While the latch is on, every map-type choice
  // resolves to the same compatibility raster, so the map reads as "stuck" and
  // the chips look broken until the user toggles something. Widening gaps keep
  // the retries from becoming a reload loop when the preferred style really is
  // unreachable (each attempt repaints the map from scratch).
  useEffect(() => {
    if (!styleLoadFailed) return;
    const delayMs = FALLBACK_RETRY_DELAYS_MS[fallbackRetryAttemptRef.current];
    if (delayMs == null) return;
    const timer = setTimeout(() => {
      fallbackRetryAttemptRef.current += 1;
      setStyleLoadFailed(false);
    }, delayMs);
    return () => clearTimeout(timer);
  }, [styleLoadFailed]);

  // Build the nav puck shapes in map-plane coordinates.  Memoizing avoids
  // re-computing the GeoJSON on every render while still reacting to zoom,
  // bearing and position changes.
  const navPuckShapes = useMemo(() => {
    if (!navigationMode || !navPosition) return null;
    const lat = navPosition[1];
    return {
      glow: buildNavPuckGlowGeoJSON(navPosition, navBearing, lat, currentZoom),
      halo: buildNavPuckHaloGeoJSON(navPosition, navBearing, lat, currentZoom),
      shadow: buildNavPuckShadowGeoJSON(navPosition, navBearing, lat, currentZoom),
      arrowBody: buildNavPuckArrowBodyGeoJSON(navPosition, navBearing, lat, currentZoom),
      arrowTop: buildNavPuckArrowTopGeoJSON(navPosition, navBearing, lat, currentZoom),
    };
  }, [navigationMode, navPosition, navBearing, currentZoom]);

  if (!mapIsMeasurable) {
    return <View style={styles.container} onLayout={handleLayout} />;
  }

  return (
    <View style={styles.container} onLayout={handleLayout}>
      <MapLibreGL.MapView
        ref={mapRef}
        style={styles.map}
        mapStyle={resolvedMapStyle}
        attributionEnabled={false}
        onDidFailLoadingMap={handleMapLoadFail}
        onDidFinishLoadingMap={handleMapLoadSuccess}
        // `onDidFinishLoadingMap` fires once for the initial map load, but the
        // satellite viewport style is rebuilt on camera settle, so its later
        // loads would never clear the stall timer and the map would latch to
        // the compat raster style. The per-style event fires on every load.
        onDidFinishLoadingStyle={handleMapLoadSuccess}
        onPress={handlePress}
        onLongPress={handleLongPress}
        onRegionIsChanging={handleRegionIsChanging}
        onRegionDidChange={handleRegionDidChange}
      >
        <MapLibreGL.Camera
          ref={cameraRef}
          defaultSettings={{
            centerCoordinate: [viewport.lng, viewport.lat],
            zoomLevel: viewport.zoom,
            heading: viewport.bearing,
            pitch: viewport.pitch,
          }}
        />

        {navBuildingSpec && navigationMode && (
          <MapLibreGL.FillExtrusionLayer
            id="nav-buildings-3d"
            sourceID={navBuildingSpec.source}
            sourceLayerID={navBuildingSpec.sourceLayer}
            aboveLayerID={navBuildingSpec.aboveLayerID}
            minZoomLevel={navBuildingSpec.minZoomLevel}
            maxZoomLevel={navBuildingSpec.maxZoomLevel}
            filter={navBuildingFilter as MapLibreGL.Expression | undefined}
            style={navBuildingSpec.style as MapLibreGL.FillExtrusionLayerStyle}
          />
        )}

        {navBuildingSpec && navigationMode && navBuildingRestoration.restoreFeatures.length > 0 && (
          <MapLibreGL.ShapeSource id="nav-buildings-restore" shape={navBuildingRestoreShape}>
            <MapLibreGL.FillExtrusionLayer
              id="nav-buildings-3d-restore"
              aboveLayerID="nav-buildings-3d"
              minZoomLevel={navBuildingSpec.minZoomLevel}
              maxZoomLevel={navBuildingSpec.maxZoomLevel}
              style={navBuildingSpec.style as MapLibreGL.FillExtrusionLayerStyle}
            />
          </MapLibreGL.ShapeSource>
        )}

        <MapLibreGL.UserLocation visible={!navigationMode} showsUserHeadingIndicator />

        {/* Suppress raster overlay when traffic is shown on the route line instead */}
        <TrafficOverlay suppressRaster={!!routeGeometry} />

        {selectedLocation && (
          <MapLibreGL.ShapeSource
            id="selectedLocation"
            shape={{
              type: 'Feature',
              properties: {},
              geometry: {
                type: 'Point',
                coordinates: [selectedLocation.lng, selectedLocation.lat],
              },
            }}
          >
            <MapLibreGL.CircleLayer
              id="selectedLocationPin"
              style={{
                circleRadius: 10,
                circleColor: colors.primary,
                circleStrokeWidth: 3,
                circleStrokeColor: colors.white,
              }}
            />
          </MapLibreGL.ShapeSource>
        )}

        {alternateRoutesShape && (
          <MapLibreGL.ShapeSource id="route-alternates" shape={alternateRoutesShape}>
            <MapLibreGL.LineLayer
              id="route-alternates-line"
              style={{
                lineColor: '#8E8E93',
                lineWidth: ['interpolate', ['linear'], ['zoom'], 10, 2, 14, 4, 17, 6] as any,
                lineCap: 'round',
                lineJoin: 'round',
                lineOpacity: 0.6,
              }}
            />
          </MapLibreGL.ShapeSource>
        )}

        {routeGeometry && (
          <TrafficRouteLayer
            geometry={routeGeometry}
            navigationMode={navigationMode}
            remainingDistanceMeters={remainingDistanceMeters}
          />
        )}

        {/* Stop signs / traffic lights from Mapillary detections, navigation only. */}
        {routeGeometry && (
          <TrafficControlLayer
            geometry={routeGeometry}
            position={navPosition}
            enabled={!!navigationMode}
          />
        )}

        {/* Destination flag — parity with the CarPlay map's checkered flag. */}
        {destination && (
          <MapLibreGL.MarkerView
            coordinate={[destination.lng, destination.lat]}
            anchor={{ x: 0.5, y: 1 }}
            allowOverlap
          >
            <Ionicons
              name="flag"
              size={22}
              color={DEFAULT_ROUTE_COLOR}
              style={styles.destinationFlag}
            />
          </MapLibreGL.MarkerView>
        )}

        {/* Nav puck rendered as map layers so it tilts with the 3D map view.
            The halo, shadow and arrow each live in their own ShapeSource so the
            FillLayers only see the polygon features (avoids extra geometry from
            mixed point/polygon features in one layer). */}
        {navigationMode && navPosition && navPuckShapes && (
          <>
            {/* Soft outer glow, behind the halo so the halo's hard rim sits on
                top of a falloff instead of meeting the basemap directly. */}
            <MapLibreGL.ShapeSource id="navPuckGlow" shape={navPuckShapes.glow}>
              <MapLibreGL.FillLayer
                id="navPuckGlowFill"
                style={
                  {
                    fillColor: HALO_GLOW_COLOR,
                  } as any
                }
              />
            </MapLibreGL.ShapeSource>

            {/* Halo: map-plane ellipse so it foreshortens/rotates with the 3D map
                 alongside the arrow (unlike a screen-space CircleLayer, which
                 stays a flat disc). Drawn behind everything else. */}
            <MapLibreGL.ShapeSource id="navPuckHalo" shape={navPuckShapes.halo}>
              <MapLibreGL.FillLayer
                id="navPuckHaloRim"
                style={
                  {
                    fillColor: '#65D8FF',
                  } as any
                }
              />
              <MapLibreGL.FillLayer
                id="navPuckHaloFill"
                style={
                  {
                    fillColor: 'rgba(0, 145, 214, 0.38)',
                  } as any
                }
              />
            </MapLibreGL.ShapeSource>

            {/* Cast shadow on the disc behind the puck. */}
            <MapLibreGL.ShapeSource id="navPuckShadow" shape={navPuckShapes.shadow}>
              <MapLibreGL.FillLayer
                id="navPuckShadowFill"
                style={
                  {
                    fillColor: ['get', 'fillColor'],
                  } as any
                }
              />
            </MapLibreGL.ShapeSource>

            {/* 3D arrow: soft light-gray body shifted back, bright white top face. */}
            <MapLibreGL.ShapeSource id="navPuckArrowBody" shape={navPuckShapes.arrowBody}>
              <MapLibreGL.FillLayer
                id="navPuckArrowBodyFill"
                style={
                  {
                    fillColor: '#C7D0DB',
                  } as any
                }
              />
            </MapLibreGL.ShapeSource>

            <MapLibreGL.ShapeSource id="navPuckArrowTop" shape={navPuckShapes.arrowTop}>
              <MapLibreGL.FillLayer
                id="navPuckArrowTopFill"
                style={
                  {
                    fillColor: '#FFFFFF',
                  } as any
                }
              />
            </MapLibreGL.ShapeSource>
          </>
        )}

        {/* Stop search markers — shown during add-stop flow when user submits search */}
        {stopSearchMarkers.length > 0 && (
          <MapLibreGL.ShapeSource
            id="stopSearchMarkers"
            shape={{
              type: 'FeatureCollection',
              features: stopSearchMarkers.map((m, i) => ({
                type: 'Feature' as const,
                properties: { name: m.name, index: i },
                geometry: {
                  type: 'Point' as const,
                  coordinates: [m.lng, m.lat],
                },
              })),
            }}
            onPress={(e: any) => {
              const feature = e.features?.[0];
              if (feature?.geometry?.coordinates) {
                const [lng, lat] = feature.geometry.coordinates;
                const marker = stopSearchMarkers.find(
                  (m) => Math.abs(m.lng - lng) < 0.0001 && Math.abs(m.lat - lat) < 0.0001,
                );
                if (marker) {
                  useMapStore.getState().setPendingStopSelection(marker);
                }
              }
            }}
            hitbox={{ width: 30, height: 30 }}
          >
            <MapLibreGL.CircleLayer
              id="stopSearchMarkersCircle"
              style={{
                circleRadius: 10,
                circleColor: '#FF9500',
                circleStrokeWidth: 3,
                circleStrokeColor: '#fff',
              }}
            />
            <MapLibreGL.SymbolLayer
              id="stopSearchMarkersLabel"
              style={
                {
                  textField: ['get', 'name'],
                  textSize: 11,
                  textOffset: [0, 1.5],
                  textAnchor: 'top',
                  textColor: '#FFFFFF',
                  textHaloColor: 'rgba(0,0,0,0.8)',
                  textHaloWidth: 1.5,
                  textMaxWidth: 12,
                  textAllowOverlap: true,
                  textIgnorePlacement: true,
                } as any
              }
            />
          </MapLibreGL.ShapeSource>
        )}

        {/* Saved parking spot — persistent blue P marker */}
        {parkingSpot && (
          <MapLibreGL.ShapeSource
            id="parkingSpot"
            shape={{
              type: 'Feature',
              properties: {},
              geometry: {
                type: 'Point',
                coordinates: [parkingSpot.lng, parkingSpot.lat],
              },
            }}
          >
            <MapLibreGL.CircleLayer
              id="parkingSpotCircle"
              style={{
                circleRadius: 12,
                circleColor: '#0A84FF',
                circleStrokeWidth: 3,
                circleStrokeColor: '#fff',
              }}
            />
            <MapLibreGL.SymbolLayer
              id="parkingSpotLabel"
              style={{
                textField: 'P',
                textSize: 14,
                textColor: '#fff',
                textAllowOverlap: true,
                textIgnorePlacement: true,
              }}
            />
          </MapLibreGL.ShapeSource>
        )}

        <TransitLayer />

        {/* POI badges are hidden while navigating: the focus style strips the
            basemap's own POI labels, and pills on top of the route would
            undo that. Transit stays mounted (toggled by style visibility) to
            avoid a GPU re-upload.
            Pitch/bearing come from the live camera: a tilted camera compresses
            depth, so plan-view pin spacing would otherwise pile badges up in
            the horizon band. */}
        {!navigationMode && <POILayer pitch={camera.pitch} bearing={camera.bearing} />}

        {/* Street-view coverage overlay — tapping a covered area opens the 3D
            viewer. Hidden while navigating, like the POI pills. */}
        {!navigationMode && <StreetViewCoverageLayer />}

        <IncidentLayer />
      </MapLibreGL.MapView>

      {!navigationMode && (
        <MapChrome
          bearing={camera.bearing}
          pitch={camera.pitch}
          zoom={camera.zoom}
          lat={camera.lat}
          leftInset={overlayLeftInset}
          bottomInset={insets.bottom + 12}
          onReset={() =>
            cameraRef.current?.setCamera({
              heading: 0,
              pitch: 0,
              animationDuration: reduceMotion ? 0 : 300,
            })
          }
        />
      )}

      {/* Basemap + imagery attribution (MapLibre's own control is disabled
          app-wide). Tapping reveals the visible sources. */}
      {!navigationMode && (
        <MapAttribution
          attributions={mapAttributions}
          latestScene={mapStylePref === 'satellite' ? satelliteLatestScene : null}
          bottomInset={insets.bottom + 12}
        />
      )}

      {!navigationMode && offline && !offlinePack && !styleLoadFailed && (
        <View
          style={[styles.limitedCoverage, { top: insets.top + 8, left: overlayLeftInset }]}
          testID="map-offline-coverage"
          accessibilityRole="text"
          accessibilityLabel="Offline. No downloaded map covers this area."
        >
          <View style={styles.limitedCoverageDot} />
          <Text style={styles.limitedCoverageText}>No offline map for this area</Text>
        </View>
      )}

      {styleLoadFailed && (
        <View
          style={[styles.limitedCoverage, { top: insets.top + 8, left: overlayLeftInset }]}
          testID="map-limited-coverage"
          accessibilityRole="text"
          accessibilityLabel="Limited map detail. Using the offline-compatible map style."
        >
          <View style={styles.limitedCoverageDot} />
          <Text style={styles.limitedCoverageText}>Limited map detail</Text>
        </View>
      )}

      <Text style={styles.srSummary} accessibilityRole="text">
        {navigationMode ? 'Map view. Navigating.' : `Map view. ${poiCount} nearby places visible.`}
      </Text>
    </View>
  );
});

// Screen-pixel sizes for the nav puck arrow.  They are converted to meters at
// the current zoom/latitude so the arrow stays proportionate to the halo
// ellipse behind it.  The halo is elongated along the travel bearing (same
// angle as the arrow) and narrowed laterally; the arrow spans most of its
// length and is centered on the halo's own center.
const ARROW_TIP_PX = 12;
const ARROW_BASE_PX = -10;
const ARROW_HALF_WIDTH_PX = 9;
const ARROW_NOTCH_PX = -6;
const ARROW_TIP_RADIUS_PX = 4;
const ARROW_BASE_RADIUS_PX = 3;
const ARROW_NOTCH_RADIUS_PX = 2;
const ARROW_CENTERING_PX = 1.5;
const BODY_SHIFT_PX = 2;
const BODY_SCALE = 1.06;
const SHADOW_SHIFT_PX = 2;
// Halo ellipse semi-axes in screen px.  Forward > lateral so the halo reads
// as a narrow oval pointing the same way as the arrow, instead of a wide
// disc.  Rim vs fill differ by 2px to leave a light-blue edge.  Sized so the
// halo diameter stays ~1.8× the arrow's length/width (Apple/Google-style
// puck instead of a ring hugging the triangle).
const HALO_RIM_FORWARD_PX = 20;
const HALO_RIM_LATERAL_PX = 16;
const HALO_FILL_FORWARD_PX = 18;
const HALO_FILL_LATERAL_PX = 14;
// Soft outer glow. The rim/fill pair gives a hard edge where it meets the map;
// one larger ellipse at low opacity fakes a falloff so the puck reads as lit
// rather than stuck onto the basemap.
const HALO_GLOW_FORWARD_PX = 27;
const HALO_GLOW_LATERAL_PX = 21;
/** The halo fill's colour, dialled down until it reads as falloff. */
const HALO_GLOW_COLOR = 'rgba(0, 145, 214, 0.16)';

/**
 * Centre of the halo group: the nav position shifted back so the halo sits on
 * the arrow's bounding-box centre rather than on the GPS fix. Shared by the
 * glow and the rim/fill pair so they stay concentric.
 */
function haloCenter(
  position: [number, number],
  bearing: number,
  lat: number,
  zoom: number,
): { lng: number; lat: number } {
  const [lng] = position;
  const m = getMetersPerDegree(lat);
  const haloShiftPx = ARROW_CENTERING_PX - (ARROW_TIP_PX + ARROW_BASE_PX) / 2;
  const haloShiftM = pxToMeters(haloShiftPx, lat, zoom);
  const rad = (bearing * Math.PI) / 180;
  return {
    lng: lng - (haloShiftM * Math.sin(rad)) / m.lng,
    lat: lat - (haloShiftM * Math.cos(rad)) / m.lat,
  };
}

/**
 * The soft glow ellipse behind the puck. Kept out of the halo's own
 * FeatureCollection on purpose: every FillLayer over a collection paints *all*
 * of its features, so a third larger ellipse there would be lit up at full rim
 * brightness by the rim layer instead of staying a falloff.
 */
function buildNavPuckGlowGeoJSON(
  position: [number, number],
  bearing: number,
  lat: number,
  zoom: number,
): {
  type: 'Feature';
  properties: Record<string, never>;
  geometry: { type: 'Polygon'; coordinates: [Array<[number, number]>] };
} {
  const center = haloCenter(position, bearing, lat, zoom);
  return {
    type: 'Feature',
    properties: {},
    geometry: {
      type: 'Polygon',
      coordinates: [
        buildEllipseRing(
          center.lng,
          center.lat,
          bearing,
          zoom,
          HALO_GLOW_FORWARD_PX,
          HALO_GLOW_LATERAL_PX,
        ),
      ],
    },
  };
}

/**
 * Convert a screen-pixel dimension to ground meters at the given zoom/latitude.
 * This lets map-layer shapes stay a constant screen size as the user zooms.
 */
function pxToMeters(px: number, lat: number, zoom: number): number {
  const metersPerPixel = (156543.03 * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom);
  return px * metersPerPixel;
}

function getMetersPerDegree(lat: number): { lat: number; lng: number } {
  const latRad = (lat * Math.PI) / 180;
  const mPerDegLat = 111320;
  return { lat: mPerDegLat, lng: mPerDegLat * Math.cos(latRad) };
}

function buildArrowRing(
  centerLng: number,
  centerLat: number,
  bearing: number,
  zoom: number,
  scale: number,
): [number, number][] {
  const m = getMetersPerDegree(centerLat);

  const rad = (bearing * Math.PI) / 180;
  const perpRad = rad + Math.PI / 2;
  // Chunky GPS-cursor arrow: isosceles triangle with a shallow concave V-notch
  // cut into the base, every corner heavily rounded for a pillowy look.
  const arrowPoints: Array<[number, number]> = [
    [ARROW_TIP_PX, 0],
    [ARROW_BASE_PX, ARROW_HALF_WIDTH_PX],
    [ARROW_NOTCH_PX, 0],
    [ARROW_BASE_PX, -ARROW_HALF_WIDTH_PX],
  ];
  const cornerRadii = [
    ARROW_TIP_RADIUS_PX,
    ARROW_BASE_RADIUS_PX,
    ARROW_NOTCH_RADIUS_PX,
    ARROW_BASE_RADIUS_PX,
  ];
  const roundedPoints = roundedPolygonRing(arrowPoints, cornerRadii);

  const ring = roundedPoints.map(([forwardPx, lateralPx]) => {
    const forwardM = pxToMeters((forwardPx - ARROW_CENTERING_PX) * scale, centerLat, zoom);
    const lateralM = pxToMeters(lateralPx * scale, centerLat, zoom);
    return [
      centerLng + (forwardM * Math.sin(rad) + lateralM * Math.sin(perpRad)) / m.lng,
      centerLat + (forwardM * Math.cos(rad) + lateralM * Math.cos(perpRad)) / m.lat,
    ] as [number, number];
  });

  // Close the ring explicitly for native MapLibre renderers.
  return [...ring, ring[0]];
}

/**
 * Round each corner of a polygon with a quadratic Bezier fillet.  Works for
 * convex corners (tip, base) and concave ones (the tail notch) alike.
 */
function roundedPolygonRing(
  points: Array<[number, number]>,
  radii: number[],
  samplesPerCorner = 6,
): Array<[number, number]> {
  const ring: Array<[number, number]> = [];
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const [prevX, prevY] = points[(i - 1 + n) % n];
    const [curX, curY] = points[i];
    const [nextX, nextY] = points[(i + 1) % n];
    const prevDist = Math.hypot(prevX - curX, prevY - curY);
    const nextDist = Math.hypot(nextX - curX, nextY - curY);
    const r = Math.min(radii[i], prevDist / 2, nextDist / 2);
    const p0x = curX + ((prevX - curX) / prevDist) * r;
    const p0y = curY + ((prevY - curY) / prevDist) * r;
    const p1x = curX + ((nextX - curX) / nextDist) * r;
    const p1y = curY + ((nextY - curY) / nextDist) * r;
    for (let s = 0; s <= samplesPerCorner; s++) {
      const t = s / samplesPerCorner;
      const mt = 1 - t;
      ring.push([
        mt * mt * p0x + 2 * mt * t * curX + t * t * p1x,
        mt * mt * p0y + 2 * mt * t * curY + t * t * p1y,
      ]);
    }
  }
  return ring;
}

function buildEllipseRing(
  centerLng: number,
  centerLat: number,
  bearing: number,
  zoom: number,
  forwardSemiPx: number,
  lateralSemiPx: number,
): [number, number][] {
  const m = getMetersPerDegree(centerLat);
  const rad = (bearing * Math.PI) / 180;
  const perpRad = rad + Math.PI / 2;
  const steps = 32;
  const ring: [number, number][] = [];
  for (let i = 0; i < steps; i++) {
    const theta = (i / steps) * 2 * Math.PI;
    const forwardPx = forwardSemiPx * Math.cos(theta);
    const lateralPx = lateralSemiPx * Math.sin(theta);
    const forwardM = pxToMeters(forwardPx, centerLat, zoom);
    const lateralM = pxToMeters(lateralPx, centerLat, zoom);
    ring.push([
      centerLng + (forwardM * Math.sin(rad) + lateralM * Math.sin(perpRad)) / m.lng,
      centerLat + (forwardM * Math.cos(rad) + lateralM * Math.cos(perpRad)) / m.lat,
    ]);
  }
  ring.push(ring[0]);
  return ring;
}

/**
 * Build a soft, diffuse elliptical shadow cast onto the disc below the arrow.
 * Two nested ellipses at decreasing opacity fake a gaussian falloff.
 */
function buildNavPuckShadowGeoJSON(
  position: [number, number],
  bearing: number,
  lat: number,
  zoom: number,
): {
  type: 'FeatureCollection';
  features: Array<{
    type: 'Feature';
    properties: { fillColor: string };
    geometry: { type: 'Polygon'; coordinates: [Array<[number, number]>] };
  }>;
} {
  const [lng] = position;
  const m = getMetersPerDegree(lat);

  const shadowShiftM = pxToMeters(SHADOW_SHIFT_PX, lat, zoom);
  const rad = (bearing * Math.PI) / 180;
  const shadowCenterLng = lng - (shadowShiftM * Math.sin(rad)) / m.lng;
  const shadowCenterLat = lat - (shadowShiftM * Math.cos(rad)) / m.lat;

  const ellipseFeature = (forwardSemiPx: number, lateralSemiPx: number, fillColor: string) => ({
    type: 'Feature' as const,
    properties: { fillColor },
    geometry: {
      type: 'Polygon' as const,
      coordinates: [
        buildEllipseRing(
          shadowCenterLng,
          shadowCenterLat,
          bearing,
          zoom,
          forwardSemiPx,
          lateralSemiPx,
        ),
      ] as [[number, number][]],
    },
  });

  return {
    type: 'FeatureCollection',
    features: [
      ellipseFeature(12, 9, 'rgba(26, 39, 61, 0.14)'),
      ellipseFeature(9, 7, 'rgba(26, 39, 61, 0.2)'),
    ],
  };
}

/**
 * Build the map-plane halo ellipse behind the arrow.  It is centered on the
 * arrow's own visual center (nav position shifted back by the arrow centering
 * offset, corrected for the arrow bounding-box midpoint) and lies flat on the
 * map, so it foreshortens and rotates with the pitched/rotated camera exactly
 * like the arrow's own map-plane rendering.  The ellipse is narrower across
 * the travel direction than along it, with its long axis on the same bearing
 * as the arrow.  Two nested ellipses recreate the translucent blue fill with
 * the light-blue rim of the old CircleLayer.
 */
function buildNavPuckHaloGeoJSON(
  position: [number, number],
  bearing: number,
  lat: number,
  zoom: number,
): {
  type: 'FeatureCollection';
  features: Array<{
    type: 'Feature';
    properties: { fillColor: string };
    geometry: { type: 'Polygon'; coordinates: [Array<[number, number]>] };
  }>;
} {
  // Centre the halo on the arrow's bounding-box centre so the triangle sits
  // evenly inside it, rather than on the raw GPS fix.
  const { lng: haloLng, lat: haloLat } = haloCenter(position, bearing, lat, zoom);

  const rim = {
    type: 'Feature' as const,
    properties: { fillColor: '#65D8FF' },
    geometry: {
      type: 'Polygon' as const,
      coordinates: [
        buildEllipseRing(haloLng, haloLat, bearing, zoom, HALO_RIM_FORWARD_PX, HALO_RIM_LATERAL_PX),
      ] as [[number, number][]],
    },
  };

  const fill = {
    type: 'Feature' as const,
    properties: { fillColor: 'rgba(0, 145, 214, 0.38)' },
    geometry: {
      type: 'Polygon' as const,
      coordinates: [
        buildEllipseRing(
          haloLng,
          haloLat,
          bearing,
          zoom,
          HALO_FILL_FORWARD_PX,
          HALO_FILL_LATERAL_PX,
        ),
      ] as [[number, number][]],
    },
  };

  return {
    type: 'FeatureCollection',
    features: [rim, fill],
  };
}

/**
 * Build the soft light-gray body polygon of the 3D nav puck arrow.  It is the same
 * shape as the top face but shifted slightly backward so it peeks out as the
 * side/back faces.  Map-plane coordinates keep it tilted with the map, and
 * pxToMeters keeps the screen size constant as the user zooms.
 */
function buildNavPuckArrowBodyGeoJSON(
  position: [number, number],
  bearing: number,
  lat: number,
  zoom: number,
): {
  type: 'Feature';
  properties: Record<string, never>;
  geometry: { type: 'Polygon'; coordinates: [Array<[number, number]>] };
} {
  const [lng] = position;
  const m = getMetersPerDegree(lat);

  const bodyShiftM = pxToMeters(BODY_SHIFT_PX, lat, zoom);
  const rad = (bearing * Math.PI) / 180;
  const bodyCenterLng = lng - (bodyShiftM * Math.sin(rad)) / m.lng;
  const bodyCenterLat = lat - (bodyShiftM * Math.cos(rad)) / m.lat;
  const bodyRing = buildArrowRing(bodyCenterLng, bodyCenterLat, bearing, zoom, BODY_SCALE);

  return {
    type: 'Feature',
    properties: {},
    geometry: { type: 'Polygon', coordinates: [bodyRing] },
  };
}

/**
 * Build the white top-face polygon of the 3D nav puck arrow.
 */
function buildNavPuckArrowTopGeoJSON(
  position: [number, number],
  bearing: number,
  lat: number,
  zoom: number,
): {
  type: 'Feature';
  properties: Record<string, never>;
  geometry: { type: 'Polygon'; coordinates: [Array<[number, number]>] };
} {
  const [lng] = position;
  const topRing = buildArrowRing(lng, lat, bearing, zoom, 1);

  return {
    type: 'Feature',
    properties: {},
    geometry: { type: 'Polygon', coordinates: [topRing] },
  };
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  map: { flex: 1 },
  // Visible limited-coverage indicator when imagery/style fails to load.
  limitedCoverage: {
    position: 'absolute',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: 'rgba(28,28,30,0.82)',
    borderRadius: 12,
    paddingVertical: 4,
    paddingHorizontal: 10,
  },
  limitedCoverageDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#FF9F0A',
  },
  limitedCoverageText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '600',
  },
  // Destination flag: route-blue flag with a soft shadow so it reads on light maps.
  destinationFlag: {
    textShadowColor: 'rgba(0, 0, 0, 0.45)',
    textShadowRadius: 2,
    textShadowOffset: { width: 0, height: 1 },
  },
  // Visually-hidden screen-reader summary of the map (VoiceOver).
  srSummary: {
    position: 'absolute',
    width: 1,
    height: 1,
    opacity: 0.01,
    overflow: 'hidden',
    left: 0,
    bottom: 0,
  },
});
