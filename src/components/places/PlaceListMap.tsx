import React, { useCallback, useEffect, useMemo, useRef, useState, memo } from 'react';
import type { LayoutChangeEvent } from 'react-native';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import MapLibreGL from '@maplibre/maplibre-react-native';
import { Ionicons } from '@expo/vector-icons';
import { useMapStore } from '../../stores/mapStore';
import { useTheme } from '../../contexts/ThemeContext';
import { useMeasurableLayout } from '../../hooks/useMeasurableLayout';
import { resolveMapStyle } from '../map/mapStyleResolver';
import { getDeviceLanguage } from '../../services/map/labelLanguage';
import { boundsForPlaces, placesWithCoordinates } from '../../utils/placeListBounds';
import { spacing, typography } from '../../constants/theme';
import type { SavedPlace } from '../../models/placeList';

/** Padding (points) kept around the fitted bounds so edge pins stay tappable. */
const FIT_PADDING = [44, 44, 44, 44];
/** A single place is framed at neighbourhood zoom rather than street zoom. */
const DEFAULT_ZOOM = 13;
const PIN_ANCHOR = { x: 0.5, y: 0.5 } as const;
const PIN_SIZE = 22;
const PIN_SELECTED_SIZE = 30;

interface PlaceListMapProps {
  /** Places to pin, in list order. Places without a coordinate are skipped. */
  places: SavedPlace[];
  /** Place currently called out in the list, emphasised on the map. */
  selectedPlaceId?: string | null;
  /** A pin was tapped — the caller highlights and scrolls that row into view. */
  onSelectPlace: (place: SavedPlace) => void;
}

interface PlacePinProps {
  place: SavedPlace;
  selected: boolean;
  onPress: () => void;
}

/**
 * Map dot for one saved place.
 *
 * `MarkerView` pins its child at a fixed anchor, so the selected dot keeps the
 * same coordinate and simply grows — no label pill means no anchor maths and no
 * overlapping names on a half-height map. The selected place's name is shown by
 * the list row scrolling into view.
 */
const PlacePin = memo(function PlacePin({ place, selected, onPress }: PlacePinProps) {
  const { colors } = useTheme();
  const size = selected ? PIN_SELECTED_SIZE : PIN_SIZE;

  return (
    <Pressable
      onPress={onPress}
      hitSlop={8}
      accessibilityRole="button"
      accessibilityLabel={`Show ${place.name} in the list`}
      style={[
        styles.pin,
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: selected ? colors.primary : colors.surface,
          borderColor: selected ? colors.surface : colors.primary,
        },
      ]}
    >
      {selected ? (
        <Ionicons name="bookmark" size={12} color={colors.surface} />
      ) : (
        <View style={[styles.pinDot, { backgroundColor: colors.primary }]} />
      )}
    </Pressable>
  );
});

/**
 * Compact map for one saved list: pins every located place and frames them in
 * view. Deliberately independent of `components/map/MapView` — that one owns the
 * app-wide viewport, traffic, POI fetching and navigation layers, none of which
 * belong in a list header pane.
 */
export function PlaceListMap({ places, selectedPlaceId = null, onSelectPlace }: PlaceListMapProps) {
  const { colors, isDark } = useTheme();
  const { onLayout, isMeasurable } = useMeasurableLayout();
  const mapStylePref = useMapStore((s) => s.mapStyle);

  const cameraRef = useRef<MapLibreGL.CameraRef>(null);
  // Latest places for the imperative fit, without making `fitToPlaces` a new
  // function on every list update.
  const placesRef = useRef(places);
  placesRef.current = places;
  const [styleLoadFailed, setStyleLoadFailed] = useState(false);
  const [styleReady, setStyleReady] = useState(false);

  const located = useMemo(() => placesWithCoordinates(places), [places]);
  const locatedRef = useRef<{ name: string; lat: number; lng: number }[]>([]);
  locatedRef.current = located;
  const bounds = useMemo(() => boundsForPlaces(places), [places]);
  // Primitive key so the fit effect only reruns when the framed area changes,
  // not on every store update that hands us a new array.
  const boundsKey = bounds ? bounds.map((value) => value.toFixed(5)).join(',') : '';

  const labelLanguage = useMemo(() => getDeviceLanguage(), []);
  const resolvedMapStyle = useMemo(
    () => resolveMapStyle({ mapStylePref, isDark, styleLoadFailed, language: labelLanguage }),
    [mapStylePref, isDark, styleLoadFailed, labelLanguage],
  );

  // The pane's laid-out size. `fitBounds` bakes the view size into the camera it
  // computes, so a fit issued before the pane reached its final height is stale
  // — the outermost pins land outside the frame. Keying the fit on the size is
  // what keeps them on screen, including on the first place added to a list.
  const [paneViewport, setPaneViewport] = useState('');
  const [framingInfo, setFramingInfo] = useState('framing=?');
  const mapRef = useRef<MapLibreGL.MapViewRef>(null);

  const handlePaneLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width, height } = event.nativeEvent.layout;
      if (width > 0 && height > 0) setPaneViewport(`${Math.round(width)}x${Math.round(height)}`);
      onLayout(event);
    },
    [onLayout],
  );

  const fitToPlaces = useCallback(() => {
    const camera = cameraRef.current;
    const box = boundsForPlaces(placesRef.current);
    if (!camera || !box) return;
    camera.fitBounds(
      [box[2], box[3]], // north-east
      [box[0], box[1]], // south-west
      FIT_PADDING,
      300,
    );
  }, []);

  // One refit path for every input the camera depends on: style readiness (a fit
  // against an unloaded style is dropped by MapLibre), the framed box, and the
  // viewport it has to fit into.
  useEffect(() => {
    if (!styleReady || !boundsKey || !paneViewport) return;
    fitToPlaces();
    const timer = setTimeout(() => {
      const map = mapRef.current;
      if (!map) return;
      Promise.all([
        map.getVisibleBounds(),
        map.getZoom(),
        Promise.all(locatedRef.current.map((p) => map.getPointInView([p.lng, p.lat]))),
      ])
        .then(([visible, zoom, points]) =>
          setFramingInfo(
            `DBG visible=${visible
              .flat()
              .map((v) => v.toFixed(5))
              .join(',')} zoom=${zoom.toFixed(3)} pane=${paneViewport} pts=${locatedRef.current
              .map(
                (p, i) =>
                  `${p.name.slice(0, 6)}@${Math.round(points[i][0])},${Math.round(points[i][1])}`,
              )
              .join(' ')}`,
          ),
        )
        .catch((error: unknown) => setFramingInfo(`DBG error=${String(error)}`));
    }, 900);
    return () => clearTimeout(timer);
  }, [styleReady, boundsKey, paneViewport, fitToPlaces]);

  // The fallback latch is deliberately not cleared here: a style that failed
  // would immediately fail again on reload and loop.
  const handleStyleLoad = useCallback(() => {
    setStyleReady(true);
  }, []);

  if (located.length === 0) {
    return (
      <View style={styles.mapPane} onLayout={handlePaneLayout}>
        <View style={[styles.empty, { backgroundColor: colors.background }]}>
          <Ionicons name="map-outline" size={22} color={colors.textSecondary} />
          <Text style={[styles.emptyText, { color: colors.textSecondary }]}>
            Places with a location will be marked here.
          </Text>
        </View>
      </View>
    );
  }

  const initialCenter: [number, number] = bounds
    ? [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2]
    : [0, 0];

  return (
    <View style={styles.mapPane} onLayout={handlePaneLayout}>
      {isMeasurable ? (
        <MapLibreGL.MapView
          ref={mapRef}
          style={styles.map}
          mapStyle={resolvedMapStyle}
          logoEnabled={false}
          attributionEnabled={false}
          rotateEnabled={false}
          pitchEnabled={false}
          onDidFinishLoadingStyle={handleStyleLoad}
          onDidFailLoadingMap={() => setStyleLoadFailed(true)}
        >
          <MapLibreGL.Camera
            ref={cameraRef}
            defaultSettings={{ centerCoordinate: initialCenter, zoomLevel: DEFAULT_ZOOM }}
          />
          {located.map((place) => (
            <MapLibreGL.MarkerView
              key={place.id}
              coordinate={[place.lng, place.lat]}
              anchor={PIN_ANCHOR}
              // Every saved place must be visible: without this MapLibre hides a
              // marker that collides with a map label (Joe's Pizza vanished
              // under the Broadway/40th label), and a list preview that silently
              // drops pins is worse than a crowded one.
              allowOverlap
              isSelected={place.id === selectedPlaceId}
              // `onSelected` is implemented natively but missing from the
              // package's TS props (same cast as components/map/POILayer.tsx).
              {...({ onSelected: () => onSelectPlace(place) } as any)}
            >
              <PlacePin
                place={place}
                selected={place.id === selectedPlaceId}
                onPress={() => onSelectPlace(place)}
              />
            </MapLibreGL.MarkerView>
          ))}
        </MapLibreGL.MapView>
      ) : null}
      <View style={styles.debugOverlay}>
        <Text
          style={styles.debugText}
        >{`${framingInfo} pins=${located.length} ${located.map((p) => p.name).join('|')}`}</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  mapPane: { flex: 1, overflow: 'hidden' },
  map: { flex: 1 },
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.lg,
  },
  emptyText: {
    ...typography.caption,
    textAlign: 'center',
  },
  pin: {
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 2,
    shadowColor: '#000000',
    shadowOpacity: 0.28,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
    elevation: 4,
  },
  pinDot: { width: 6, height: 6, borderRadius: 3 },
  debugOverlay: { position: 'absolute', top: 2, left: 2, right: 2, backgroundColor: '#000000dd' },
  debugText: { color: '#ffffff', fontSize: 8 },
});
