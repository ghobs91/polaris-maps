import React, { useEffect, useCallback, useState, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  Linking,
  Pressable,
  Alert,
  ActivityIndicator,
} from 'react-native';
import { FlashList } from '@shopify/flash-list';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { usePOIStore } from '../../src/stores/poiStore';
import { useMapStore } from '../../src/stores/mapStore';
import { useOsmAuthStore } from '../../src/stores/osmAuthStore';
import { useSettingsStore } from '../../src/stores/settingsStore';
import { getPlaceById } from '../../src/services/poi/poiService';
import { getReviewsForPlace } from '../../src/services/poi/reviewService';
import { placeOsmIdFromUuid } from '../../src/services/mangrove/mangroveSubject';
import type { Place } from '../../src/models/poi';
import type { PlaceReviewContext } from '../../src/models/review';
import { getPendingEdits } from '../../src/services/poi/editService';
import { attestPOI } from '../../src/services/poi/attestationService';
import { getImageryNearby } from '../../src/services/imagery/browseService';
import { ReviewCard } from '../../src/components/poi/ReviewCard';
import { ExternalRatingsSection } from '../../src/components/map/ExternalRatingsSection';
import { HiddenRatingsBrowserHost } from '../../src/components/map/HiddenRatingsBrowserHost';
import { Button, LoadingSpinner, ErrorBoundary, Modal } from '../../src/components/common';
import { MatchScoreBadge } from '../../src/components/match/MatchScoreBadge';
import { MatchBreakdown } from '../../src/components/match/MatchBreakdown';
import { VibeSelector } from '../../src/components/match/VibeSelector';
import { usePlaceMatch } from '../../src/hooks/usePlaceMatch';
import { getCachedPlaceMatchAttributes } from '../../src/services/match/placeMatchSessionCache';
import { useMatchPreferenceStore } from '../../src/stores/matchPreferenceStore';
import { SaveToListSheet } from '../../src/components/places';
import { spacing, typography, borderRadius } from '../../src/constants/theme';
import { useTheme } from '../../src/contexts/ThemeContext';
import { useThemedStyles, type Theme } from '../../src/hooks/useThemedStyles';
import { placeToOsmPoi, placeToOsmTags } from '../../src/utils/placeToOsmPoi';
import {
  markPlaceHandled,
  placeSeedKey,
  seedPlaceToOsm,
} from '../../src/services/osm/placeSeedService';
import type { StreetImagery } from '../../src/models/imagery';
import {
  findChargingStationNear,
  type ChargingStation,
} from '../../src/services/poi/openChargeMapService';
import { groupChargingConnections } from '../../src/utils/chargingPoi';
import { openInAppBrowser } from '../../src/utils/inAppBrowser';
import {
  lookupOvertureBuildingAt,
  snapToOvertureBuildingCentroid,
  type OvertureBuildingInfo,
} from '../../src/services/poi/overtureBuildings';
import { formatBuildingSummary } from '../../src/utils/buildingInfo';

const SAFE_URL_SCHEMES = ['https:', 'http:'];

/**
 * Mangrove addresses places by coordinates, so the review screen needs the
 * place's position (and its name, which forms part of the subject URI) — the
 * route only carries the id.
 */
function reviewRouteParams(place: Place) {
  const osmId = placeOsmIdFromUuid(place.uuid);
  return {
    id: place.uuid,
    name: place.name,
    lat: String(place.lat),
    lng: String(place.lng),
    ...(osmId ? { osmId } : {}),
  };
}

function buildReviewContext(placeUuid: string, place: Place | null): PlaceReviewContext {
  return {
    poiUuid: placeUuid,
    source: placeUuid.startsWith('osm:') ? 'osm' : 'polaris',
    osmId: placeOsmIdFromUuid(placeUuid),
    name: place?.name,
    lat: place?.lat,
    lng: place?.lng,
  };
}

function safeOpenURL(raw: string): void {
  try {
    const u = new URL(raw);
    if (SAFE_URL_SCHEMES.includes(u.protocol)) void openInAppBrowser(raw);
  } catch {
    /* malformed — ignore */
  }
}

function safePhone(raw: string): void {
  const cleaned = raw.replace(/[^0-9+#*]/g, '');
  if (cleaned.length > 0) Linking.openURL(`tel:${cleaned}`);
}

export default function POIDetailScreen() {
  const { colors } = useTheme();
  const styles = useThemedStyles(createStyles);
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const setPendingDirectionsTarget = useMapStore((s) => s.setPendingDirectionsTarget);
  const accessToken = useOsmAuthStore((s) => s.accessToken);
  const login = useOsmAuthStore((s) => s.login);
  const contributionsEnabled = useSettingsStore((s) => s.permissions.poiContributionsEnabled);
  // Auto-seed runs whenever the user has an OSM session and contributions are
  // enabled; otherwise we keep the manual "Add to OpenStreetMap" button.
  const canAutoSeed = !!accessToken && contributionsEnabled;
  // Keyed on the place so navigating between places can seed each once, while
  // a React Strict Mode double-mount only seeds the current place once.
  const autoSeedKeyRef = useRef<string | null>(null);
  // Tracks the place currently loaded so a late background Mangrove review
  // merge cannot overwrite the reviews state with a previous place's results.
  const activeIdRef = useRef<string | null>(null);
  const {
    selectedPlace,
    selectedPlaceReviews,
    pendingEdits,
    isLoadingPlace,
    setSelectedPlace,
    setSelectedPlaceReviews,
    setPendingEdits,
    setIsLoadingPlace,
  } = usePOIStore();
  const [nearbyImages, setNearbyImages] = useState<StreetImagery[]>([]);
  const [showSaveSheet, setShowSaveSheet] = useState(false);
  const [seedStatus, setSeedStatus] = useState<'idle' | 'submitting' | 'success'>('idle');
  const [chargingData, setChargingData] = useState<ChargingStation | null>(null);
  const [buildingInfo, setBuildingInfo] = useState<OvertureBuildingInfo | null>(null);
  // A place id that is not in the local database (deleted row, stale link,
  // another device's place) must leave the loading state, otherwise the screen
  // spins forever with no way out.
  const [placeMissing, setPlaceMissing] = useState(false);

  // Match score: this screen only has the SQLite row (no cuisine/price/amenity
  // columns), so it reads the attributes the map sheet cached on navigation.
  // Opening a place from anywhere else simply shows no score.
  const matchAttributes = React.useMemo(
    () => (selectedPlace ? getCachedPlaceMatchAttributes(selectedPlace.uuid) : null),
    [selectedPlace?.uuid],
  );
  // The Reviews section takes the rendered OsmPoi shape so it shares the
  // three-source aggregate (Mangrove + TripAdvisor + Yelp) with the map card.
  const detailOsmPoi = React.useMemo(
    () => (selectedPlace ? placeToOsmPoi(selectedPlace) : null),
    [selectedPlace],
  );
  const match = usePlaceMatch(matchAttributes);
  const setDomainVibe = useMatchPreferenceStore((state) => state.setDomainVibe);
  const [showMatchSheet, setShowMatchSheet] = useState(false);

  const loadPlace = useCallback(async () => {
    if (!id) {
      setPlaceMissing(true);
      setIsLoadingPlace(false);
      return;
    }
    setIsLoadingPlace(true);
    setPlaceMissing(false);
    activeIdRef.current = id;
    try {
      const place = await getPlaceById(id);
      // Reviews are addressed by coordinates, so the place is read first.
      const [reviews, edits] = await Promise.all([
        getReviewsForPlace(
          id,
          50,
          (nextReviews) => {
            if (activeIdRef.current === id) setSelectedPlaceReviews(nextReviews);
          },
          buildReviewContext(id, place),
        ),
        getPendingEdits(id),
      ]);
      setSelectedPlace(place);
      setSelectedPlaceReviews(reviews);
      setPendingEdits(edits);
      if (place) {
        const images = await getImageryNearby(place.lat, place.lng, 0.1);
        setNearbyImages(images);
      } else {
        setPlaceMissing(true);
      }
    } catch {
      // A failed read is indistinguishable from a missing place for the user:
      // both must end in a visible state instead of an endless spinner.
      setPlaceMissing(true);
    } finally {
      setIsLoadingPlace(false);
    }
  }, [id, setSelectedPlace, setSelectedPlaceReviews, setPendingEdits, setIsLoadingPlace]);

  useEffect(() => {
    loadPlace();
    return () => setSelectedPlace(null);
  }, [loadPlace, setSelectedPlace]);

  // Fetch EV charging details from Open Charge Map when viewing a charging
  // station. A Place carries no OCM id, so the station is matched by proximity
  // (see `findChargingStationNear`).
  useEffect(() => {
    if (!selectedPlace || selectedPlace.category !== 'ev_charging') {
      setChargingData(null);
      return;
    }
    let cancelled = false;
    findChargingStationNear(selectedPlace.lat, selectedPlace.lng)
      .then((station) => {
        if (!cancelled) setChargingData(station);
      })
      .catch(() => {
        if (!cancelled) setChargingData(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedPlace]);

  // Enrich Overture places with the Overture building containing them
  // (name/class/height/floors/roof metadata). Online-only, one tile per view.
  useEffect(() => {
    if (!selectedPlace || selectedPlace.source !== 'overture') {
      setBuildingInfo(null);
      return;
    }
    let cancelled = false;
    lookupOvertureBuildingAt(selectedPlace.lat, selectedPlace.lng)
      .then((info) => {
        if (!cancelled) setBuildingInfo(info);
      })
      .catch(() => {
        if (!cancelled) setBuildingInfo(null);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedPlace]);

  // Selective auto-seed: when an Overture-sourced POI is opened, submit it to
  // OSM if it isn't already there. Silent unless submission fails.
  useEffect(() => {
    if (!selectedPlace || selectedPlace.source !== 'overture' || !canAutoSeed || !accessToken) {
      return;
    }

    const key = placeSeedKey(selectedPlace.lat, selectedPlace.lng, selectedPlace.name);
    if (autoSeedKeyRef.current === key) return;
    autoSeedKeyRef.current = key;

    let cancelled = false;
    const trySeed = async () => {
      setSeedStatus('submitting');
      const snapped = await snapToOvertureBuildingCentroid(selectedPlace.lat, selectedPlace.lng, {
        timeoutMs: 3000,
      });
      const result = await seedPlaceToOsm(
        {
          lat: snapped?.lat ?? selectedPlace.lat,
          lng: snapped?.lng ?? selectedPlace.lng,
          name: selectedPlace.name,
          tags: placeToOsmTags(selectedPlace),
          overtureId: selectedPlace.uuid,
        },
        accessToken,
      );
      if (cancelled) return;

      if (result.status === 'submitted') {
        setSeedStatus('success');
        setTimeout(() => setSeedStatus('idle'), 4000);
      } else if (result.status === 'error') {
        setSeedStatus('idle');
        Alert.alert(
          'Submission Failed',
          `Could not add this place to OpenStreetMap: ${result.error}`,
        );
      } else {
        setSeedStatus('idle');
      }
    };

    void trySeed();
    return () => {
      cancelled = true;
    };
  }, [selectedPlace, canAutoSeed, accessToken]);

  // Manual fallback: only shown when automatic seeding is off (no OSM session
  // or contributions disabled). Starts the OSM login flow when needed, then
  // opens the manual add form.
  const handleAddToOsm = useCallback(async () => {
    if (!selectedPlace) return;
    markPlaceHandled(selectedPlace.lat, selectedPlace.lng, selectedPlace.name);
    if (!accessToken) {
      try {
        await login();
      } catch (e) {
        Alert.alert('Sign In Failed', (e as Error).message);
        return;
      }
    }
    // Roof placement: when the place sits inside an Overture building, put the
    // new OSM node at the footprint centroid rather than its street-side point.
    const snapped =
      selectedPlace.source === 'overture'
        ? await snapToOvertureBuildingCentroid(selectedPlace.lat, selectedPlace.lng, {
            timeoutMs: 3000,
          })
        : null;
    router.push({
      pathname: '/poi/osm-edit',
      params: {
        name: selectedPlace.name,
        lat: String(snapped?.lat ?? selectedPlace.lat),
        lng: String(snapped?.lng ?? selectedPlace.lng),
        initialTags: JSON.stringify(placeToOsmTags(selectedPlace)),
      },
    });
  }, [selectedPlace, accessToken, login, router]);

  const handleAttest = useCallback(async () => {
    if (!selectedPlace) return;
    try {
      await attestPOI(selectedPlace.uuid, selectedPlace.lat, selectedPlace.lng);
      Alert.alert('Success', 'POI attestation submitted');
    } catch (e) {
      Alert.alert('Error', (e as Error).message);
    }
  }, [selectedPlace]);

  const handleDirectionsPress = useCallback(() => {
    if (!selectedPlace) return;
    setPendingDirectionsTarget({
      lat: selectedPlace.lat,
      lng: selectedPlace.lng,
      name: selectedPlace.name,
    });
    router.replace('/(tabs)');
  }, [selectedPlace, setPendingDirectionsTarget, router]);

  const openReviews = useCallback(() => {
    if (!selectedPlace) return;
    router.push({ pathname: '/poi/reviews', params: reviewRouteParams(selectedPlace) });
  }, [router, selectedPlace]);

  // Defined before the loading/empty early return so the hook order is stable
  // across renders (an extra hook after the return would violate the rules of
  // hooks and crash the screen).
  const renderPhotoItem = useCallback(
    ({ item }: { item: StreetImagery }) => (
      <Pressable
        onPress={() => {
          if (!selectedPlace) return;
          router.push({
            pathname: '/imagery/viewer',
            params: {
              lat: String(selectedPlace.lat),
              lng: String(selectedPlace.lng),
              id: item.id,
            },
          });
        }}
      >
        <View style={styles.photoThumb}>
          <Text style={styles.photoThumbIcon}>📷</Text>
          <Text style={styles.photoThumbBearing}>{item.bearing}°</Text>
        </View>
      </Pressable>
    ),
    [router, selectedPlace, styles],
  );

  if (isLoadingPlace) {
    return (
      <View style={styles.center}>
        <LoadingSpinner size="large" />
      </View>
    );
  }

  if (!selectedPlace || placeMissing) {
    return (
      <View style={styles.center}>
        <Ionicons name="location-outline" size={44} color={colors.textSecondary} />
        <Text style={styles.missingTitle}>Place not available</Text>
        <Text style={styles.missingBody}>
          This place isn’t stored on this device, so its details can’t be shown. It may have been
          removed or saved on another device.
        </Text>
        <View style={styles.missingActions}>
          <Button
            title="Go back"
            onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
          />
        </View>
      </View>
    );
  }

  const categoryLabel = selectedPlace.category.replace(/_/g, ' ');

  return (
    <ErrorBoundary>
      {/* The hidden ratings browser lives outside the ScrollView so the provider
          page load never blocks scrolling. */}
      <HiddenRatingsBrowserHost />
      <ScrollView style={styles.container} contentContainerStyle={styles.content}>
        <Text style={styles.name}>{selectedPlace.name}</Text>
        {selectedPlace.brandName && selectedPlace.brandName !== selectedPlace.name && (
          <Text style={styles.brandName}>{selectedPlace.brandName}</Text>
        )}
        <Text style={styles.category}>{categoryLabel}</Text>

        {/* Reviews: count-weighted aggregate of Mangrove, TripAdvisor and Yelp.
            Mangrove's pill opens the in-app review list; TripAdvisor and Yelp
            pills open their public listings. */}
        {detailOsmPoi ? (
          <ExternalRatingsSection
            poi={detailOsmPoi}
            website={selectedPlace.website}
            onWriteReview={openReviews}
            onOpenMangrove={openReviews}
            style={styles.reviewsSection}
          />
        ) : null}

        {match.hasScore && match.result ? (
          <View style={styles.matchRow}>
            <MatchScoreBadge
              domain={match.domain}
              vibeId={match.vibeId}
              result={match.result}
              showVibe
              onPress={() => setShowMatchSheet(true)}
            />
            {match.domain ? (
              <VibeSelector
                domain={match.domain}
                vibeId={match.vibeId}
                onChange={(vibe) => setDomainVibe(match.domain!.id, vibe)}
                hideCaption
                label="Occasion"
              />
            ) : null}
          </View>
        ) : null}

        <View style={styles.statusRow}>
          <View
            style={[
              styles.statusDot,
              selectedPlace.status === 'open' ? styles.open : styles.closed,
            ]}
          />
          <Text style={styles.statusText}>{selectedPlace.status}</Text>
        </View>

        {selectedPlace.addressStreet && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Address</Text>
            <Text style={styles.sectionBody}>
              {[
                selectedPlace.addressStreet,
                selectedPlace.addressCity,
                selectedPlace.addressState,
                selectedPlace.addressPostcode,
              ]
                .filter(Boolean)
                .join(', ')}
            </Text>
          </View>
        )}

        {buildingInfo &&
          (() => {
            const buildingSummary = formatBuildingSummary(buildingInfo);
            if (!buildingInfo.name && !buildingSummary) return null;
            return (
              <View style={styles.section}>
                <Text style={styles.sectionTitle}>Building</Text>
                {buildingInfo.name ? (
                  <Text style={styles.sectionBody}>{buildingInfo.name}</Text>
                ) : null}
                {buildingSummary ? (
                  <Text
                    style={[
                      styles.sectionBody,
                      buildingInfo.name ? { color: colors.textSecondary } : null,
                    ]}
                  >
                    {buildingSummary}
                  </Text>
                ) : null}
              </View>
            );
          })()}

        {selectedPlace.phone && (
          <Pressable onPress={() => safePhone(selectedPlace.phone!)}>
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>Phone</Text>
              <Text style={[styles.sectionBody, styles.link]}>{selectedPlace.phone}</Text>
            </View>
          </Pressable>
        )}

        {selectedPlace.emails && selectedPlace.emails.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Email</Text>
            {selectedPlace.emails.map((email) => (
              <Pressable key={email} onPress={() => safeOpenURL(`mailto:${email}`)}>
                <Text style={[styles.sectionBody, styles.link]}>{email}</Text>
              </Pressable>
            ))}
          </View>
        )}

        {selectedPlace.website && (
          <Pressable onPress={() => safeOpenURL(selectedPlace.website!)}>
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>Website</Text>
              <Text style={[styles.sectionBody, styles.link]} numberOfLines={1}>
                {selectedPlace.website}
              </Text>
            </View>
          </Pressable>
        )}

        {selectedPlace.socials && selectedPlace.socials.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Social Media</Text>
            {selectedPlace.socials.map((url) => (
              <Pressable key={url} onPress={() => safeOpenURL(url)}>
                <Text style={[styles.sectionBody, styles.link]} numberOfLines={1}>
                  {url}
                </Text>
              </Pressable>
            ))}
          </View>
        )}

        {selectedPlace.hours && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Hours</Text>
            <Text style={styles.sectionBody}>{selectedPlace.hours}</Text>
          </View>
        )}

        {/* EV Charging: connectors, power and bays from Open Charge Map */}
        {chargingData && chargingData.connections.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Connectors &amp; power</Text>
            {groupChargingConnections(chargingData.connections).map((group, i) => {
              const amps = group.amps !== null ? ` · ${group.amps} A` : '';
              const volts = group.volts !== null ? ` · ${group.volts} V` : '';
              const power = (kw: number) => (Number.isInteger(kw) ? String(kw) : kw.toFixed(1));
              return (
                <View key={`${group.type}-${i}`} style={styles.chargeConnector}>
                  <Ionicons
                    name={group.isFastCharge ? 'flash' : 'flash-outline'}
                    size={18}
                    color={group.isFastCharge ? '#34C759' : colors.textSecondary}
                  />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.sectionBody}>{group.type}</Text>
                    <Text
                      style={[styles.sectionBody, { color: colors.textSecondary, fontSize: 13 }]}
                    >
                      {group.currentType ?? (group.isFastCharge ? 'DC' : 'AC')}
                      {` · ${group.quantity} connector${group.quantity === 1 ? '' : 's'}`}
                      {amps}
                      {volts}
                    </Text>
                  </View>
                  {group.powerKW ? (
                    <Text
                      style={[
                        styles.sectionBody,
                        { fontSize: 18, fontWeight: '700' as const, color: '#34C759' },
                      ]}
                    >
                      {power(group.powerKW)} kW
                    </Text>
                  ) : null}
                </View>
              );
            })}
            <Text
              style={[styles.sectionBody, { marginTop: spacing.xs, color: colors.textSecondary }]}
            >
              {`Connectors: ${chargingData.connectorCount}`}
              {chargingData.isOperational === null
                ? ''
                : ` · ${chargingData.isOperational ? 'Operational' : 'Out of service'}`}
            </Text>
            {chargingData.operator && (
              <Text
                style={[styles.sectionBody, { marginTop: spacing.xs, color: colors.textSecondary }]}
              >
                Operator: {chargingData.operator}
              </Text>
            )}
          </View>
        )}

        {seedStatus !== 'idle' && (
          <View style={[styles.seedBanner, seedStatus === 'success' && styles.seedBannerSuccess]}>
            {seedStatus === 'submitting' ? (
              <>
                <ActivityIndicator size="small" color="#7EBC6F" />
                <Text style={styles.seedBannerText}>Adding to OpenStreetMap...</Text>
              </>
            ) : (
              <>
                <Ionicons name="checkmark-circle" size={18} color="#fff" />
                <Text style={[styles.seedBannerText, styles.seedBannerTextSuccess]}>
                  Added to OpenStreetMap
                </Text>
              </>
            )}
          </View>
        )}

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.actions}
        >
          <Button title="Directions" onPress={handleDirectionsPress} variant="primary" />
          {/* Car parks: the tagged website is usually the operator's booking
              page, so surface it as a one-tap shortcut the way restaurants get
              an Order/Reserve action. */}
          {selectedPlace.category === 'parking' && selectedPlace.website && (
            <Button
              title="Book Parking"
              onPress={() => safeOpenURL(selectedPlace.website!)}
              variant="primary"
            />
          )}
          <Button title="Write Review" onPress={openReviews} variant="primary" />
          <Button
            title="Suggest Edit"
            onPress={() =>
              router.push({ pathname: '/poi/edit', params: { id: selectedPlace.uuid } })
            }
            variant="outline"
          />
          <Button title="Verify I'm Here" onPress={handleAttest} variant="outline" />
          <Button title="Save to List" onPress={() => setShowSaveSheet(true)} variant="outline" />

          {selectedPlace.source === 'overture' && !canAutoSeed && (
            <Pressable
              style={({ pressed }) => [styles.osmAddButton, pressed && styles.osmAddButtonPressed]}
              onPress={handleAddToOsm}
            >
              <Ionicons name="add-circle-outline" size={20} color="#fff" />
              <Text style={styles.osmAddButtonText}>Add to OpenStreetMap</Text>
            </Pressable>
          )}
        </ScrollView>
        <Text style={styles.attestHint}>
          Verify I&apos;m Here proves you were within 100 m without revealing your exact position.
          Signed with your device key.
        </Text>

        <Modal
          visible={showMatchSheet}
          onClose={() => setShowMatchSheet(false)}
          title="Match score"
        >
          {match.domain && match.result ? (
            <MatchBreakdown
              domain={match.domain}
              vibeId={match.vibeId}
              result={match.result}
              onVibeChange={(vibe) => setDomainVibe(match.domain!.id, vibe)}
              onEditPreferences={() => {
                setShowMatchSheet(false);
                router.push('/settings/match-preferences');
              }}
            />
          ) : null}
        </Modal>

        <Modal visible={showSaveSheet} onClose={() => setShowSaveSheet(false)} title="Save to List">
          <SaveToListSheet
            poiUuid={selectedPlace.uuid}
            placeName={selectedPlace.name}
            lat={selectedPlace.lat}
            lng={selectedPlace.lng}
            address={
              [selectedPlace.addressStreet, selectedPlace.addressCity, selectedPlace.addressState]
                .filter(Boolean)
                .join(', ') || undefined
            }
            category={selectedPlace.category}
            website={selectedPlace.website}
            phone={selectedPlace.phone}
            onDone={() => setShowSaveSheet(false)}
          />
        </Modal>

        {pendingEdits.length > 0 && (
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Pending Edits ({pendingEdits.length})</Text>
            <Text style={styles.attestHint}>
              Peer-proposed · corroborations/disputes are Schnorr-signed attestations.
            </Text>
            {pendingEdits.map((edit) => (
              <View key={edit.id} style={styles.editCard}>
                <Text style={styles.editDiff}>
                  {edit.fieldName}: {String(edit.newValue ?? '')}
                </Text>
                <Text style={styles.editMeta}>
                  {edit.corroborations} corroboration{edit.corroborations !== 1 ? 's' : ''} ·{' '}
                  {edit.disputes} dispute{edit.disputes !== 1 ? 's' : ''}
                </Text>
              </View>
            ))}
          </View>
        )}

        {nearbyImages.length > 0 && (
          <View style={styles.section}>
            <View style={styles.sectionHeader}>
              <Text style={styles.sectionTitle}>Photos</Text>
              <Pressable
                onPress={() =>
                  router.push({
                    pathname: '/imagery/viewer',
                    params: {
                      lat: String(selectedPlace.lat),
                      lng: String(selectedPlace.lng),
                    },
                  })
                }
              >
                <Text style={styles.link}>See all</Text>
              </Pressable>
            </View>
            <FlashList
              data={nearbyImages.slice(0, 10)}
              horizontal
              showsHorizontalScrollIndicator={false}
              keyExtractor={(item) => item.id}
              contentContainerStyle={styles.photoStrip}
              renderItem={renderPhotoItem}
            />
          </View>
        )}

        {selectedPlaceReviews.length > 0 && (
          <View style={styles.section}>
            <View style={styles.sectionHeader}>
              <Text style={styles.sectionTitle}>Mangrove Reviews</Text>
              <Pressable onPress={openReviews}>
                <Text style={styles.link}>See all</Text>
              </Pressable>
            </View>
            {selectedPlaceReviews.slice(0, 3).map((review) => (
              <ReviewCard key={`${review.poiUuid}-${review.authorPubkey}`} review={review} />
            ))}
          </View>
        )}
      </ScrollView>
    </ErrorBoundary>
  );
}

const createStyles = ({ colors }: Theme) =>
  StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    content: { padding: spacing.lg },
    reviewsSection: { marginHorizontal: 0 },
    center: {
      flex: 1,
      justifyContent: 'center',
      alignItems: 'center',
      paddingHorizontal: spacing.xl,
    },
    missingTitle: {
      ...typography.h3,
      color: colors.text,
      marginTop: spacing.md,
      marginBottom: spacing.xs,
    },
    missingBody: {
      ...typography.body,
      color: colors.textSecondary,
      textAlign: 'center',
    },
    missingActions: { marginTop: spacing.lg, alignSelf: 'stretch' },
    name: { ...typography.h1, color: colors.text, marginBottom: spacing.xs },
    brandName: {
      ...typography.body,
      color: colors.textSecondary,
      fontStyle: 'italic',
      marginBottom: spacing.xs,
    },
    category: {
      ...typography.body,
      color: colors.textSecondary,
      textTransform: 'capitalize',
      marginBottom: spacing.sm,
    },
    matchRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      flexWrap: 'wrap',
      marginBottom: spacing.md,
    },
    statusRow: { flexDirection: 'row', alignItems: 'center', marginBottom: spacing.md },
    statusDot: { width: 10, height: 10, borderRadius: 5, marginRight: spacing.xs },
    open: { backgroundColor: colors.success },
    closed: { backgroundColor: colors.error },
    statusText: { ...typography.body, textTransform: 'capitalize', color: colors.textSecondary },
    section: { marginTop: spacing.lg },
    sectionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
    sectionTitle: { ...typography.subtitle, color: colors.text, marginBottom: spacing.sm },
    sectionBody: { ...typography.body, color: colors.text },
    chargeConnector: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: spacing.sm,
      paddingVertical: spacing.xs,
    },
    link: { color: colors.primary },
    actions: { marginTop: spacing.lg, gap: spacing.sm, flexDirection: 'row', alignItems: 'center' },
    editCard: {
      backgroundColor: colors.surface,
      borderRadius: borderRadius.md,
      padding: spacing.sm,
      marginBottom: spacing.sm,
      borderWidth: 1,
      borderColor: colors.border,
    },
    editDiff: {
      ...typography.caption,
      fontFamily: 'monospace',
      color: colors.text,
      marginBottom: spacing.xs,
    },
    editMeta: { ...typography.caption, color: colors.textSecondary },
    attestHint: { ...typography.caption, color: colors.textSecondary, marginTop: spacing.xs },
    photoStrip: { gap: spacing.sm, paddingVertical: spacing.xs },
    photoThumb: {
      width: 80,
      height: 80,
      borderRadius: borderRadius.sm,
      backgroundColor: colors.surface,
      borderWidth: 1,
      borderColor: colors.border,
      justifyContent: 'center',
      alignItems: 'center',
    },
    photoThumbIcon: { fontSize: 24 },
    photoThumbBearing: {
      ...typography.caption,
      color: colors.textSecondary,
      marginTop: spacing.xs,
    },
    osmAddButton: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: spacing.sm,
      backgroundColor: '#7EBC6F',
      paddingVertical: 14,
      borderRadius: borderRadius.lg,
      marginTop: spacing.sm,
    },
    osmAddButtonPressed: {
      opacity: 0.7,
    },
    osmAddButtonText: {
      color: '#fff',
      fontSize: 16,
      fontWeight: '600',
    },
    seedBanner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: spacing.sm,
      backgroundColor: '#f0f8ed',
      paddingVertical: 12,
      paddingHorizontal: spacing.md,
      borderRadius: borderRadius.md,
      marginBottom: spacing.sm,
      borderWidth: 1,
      borderColor: '#7EBC6F',
    },
    seedBannerSuccess: {
      backgroundColor: '#7EBC6F',
    },
    seedBannerText: {
      ...typography.bodySmall,
      color: '#2d6a4f',
      fontWeight: '600',
    },
    seedBannerTextSuccess: {
      color: '#fff',
    },
  });
