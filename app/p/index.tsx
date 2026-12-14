import React, { useEffect } from 'react';
import { useLocalSearchParams, Redirect } from 'expo-router';
import { useMapStore } from '../../src/stores/mapStore';

/**
 * Inbound coordinate place link (`https://app.polarismaps.app/p?lat=..&lng=..`) —
 * center the map on the place and fall through to the map tab.
 *
 * Optional `zoom` and `pitch` let a link open the camera pitched (e.g.
 * `&zoom=16&pitch=55`), which is what a QA/screenshot flow needs to exercise the
 * tilted-camera rendering without a two-finger gesture.
 */
export default function PlaceCoordsLinkScreen() {
  const { lat, lng, name, zoom, pitch } = useLocalSearchParams<{
    lat?: string;
    lng?: string;
    name?: string;
    zoom?: string;
    pitch?: string;
  }>();

  useEffect(() => {
    const latitude = Number(lat);
    const longitude = Number(lng);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return;

    const zoomParam = Number(zoom);
    const pitchParam = Number(pitch);
    useMapStore
      .getState()
      .setSelectedLocation({ lat: latitude, lng: longitude, name: name ?? undefined });
    useMapStore.getState().setViewport({
      lat: latitude,
      lng: longitude,
      zoom: Number.isFinite(zoomParam) && zoomParam > 0 ? zoomParam : 16,
      ...(Number.isFinite(pitchParam) ? { pitch: pitchParam } : {}),
    });
  }, [lat, lng, name, zoom, pitch]);

  return <Redirect href="/(tabs)" />;
}
