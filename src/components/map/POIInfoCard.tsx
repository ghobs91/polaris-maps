import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  Linking,
  ScrollView,
  Modal as RNModal,
  Image,
  Share,
  Alert,
  ActivityIndicator,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { GlassView } from '../common/GlassView';
import { BottomSheet } from '../common/BottomSheet';
import { Modal } from '../common/Modal';
import { MatchScoreBadge } from '../match/MatchScoreBadge';
import { MatchBreakdown } from '../match/MatchBreakdown';
import { VibeSelector } from '../match/VibeSelector';
import { usePlaceMatch } from '../../hooks/usePlaceMatch';
import { attributesFromOsmPoi } from '../../services/match/placeMatchAttributes';
import { cachePlaceMatchAttributes } from '../../services/match/placeMatchSessionCache';
import { useMatchPreferenceStore } from '../../stores/matchPreferenceStore';
import { useOsmPoiStore } from '../../stores/osmPoiStore';
import { useMapStore } from '../../stores/mapStore';
import { usePeerStore } from '../../stores/peerStore';
import { useStreetViewStore } from '../../stores/streetViewStore';
import { useOsmAuthStore } from '../../stores/osmAuthStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useTheme } from '../../contexts/ThemeContext';
import { useMapOverlayInsets } from '../../hooks/useMapOverlayInsets';
import { getPoiCategory } from '../../utils/poiCategories';
import { enrichPoi } from '../../services/poi/poiEnricher';
import { snapToOvertureBuildingCentroid } from '../../services/poi/overtureBuildings';
import {
  canonicalPlaceKey,
  getPlaceDetail,
  putPlaceDetail,
} from '../../services/places/placeDetailCache';
import { isMapSelectionPoi } from '../../services/poi/mapSelectionPoi';
import { findPlaceIdNear, getPlaceById } from '../../services/poi/poiService';
import { markPlaceHandled, seedPlaceToOsm } from '../../services/osm/placeSeedService';
import { syncOsmWebsiteFromRedirect } from '../../services/osm/websiteRedirectService';
import { fetchOsmNode, submitOsmNodeEdit } from '../../services/osm/osmEditService';
import { findOsmPlaceMatch } from '../../services/poi/osmFetcher';
import { isOsmNodePoi, osmTagsFromPoi, placeToOsmTags } from '../../utils/placeToOsmPoi';
import {
  describeOpeningStatus,
  formatOpeningHoursRows,
  needsOpeningHoursUpdate,
  openingHoursToOsm,
} from '../../utils/openingStatus';
import { groupChargingConnections, isChargingPoi } from '../../utils/chargingPoi';
import { isParkingPoi } from '../../utils/parkingPoi';
import { resolveOsmEditAction } from '../../utils/osmEditAction';
import { buildPlaceLink } from '../../services/places/shareService';
import { normalizeWebsiteUrl } from '../../services/poi/websitePhotosService';
import {
  fetchWebsiteActions,
  type WebsiteAction,
  type WebsiteActionKind,
} from '../../services/poi/websiteActionsService';
import {
  fetchCuisineOrigins,
  isFoodVenue,
  type CuisineOrigin,
} from '../../services/poi/cuisineOriginService';
import { findStreetViewPanoramas } from '../../services/imagery/streetViewService';
import { openInAppBrowser } from '../../utils/inAppBrowser';
import { PlaceMediaCarousel } from '../poi/PlaceMediaCarousel';
import { ExternalRatingsSection } from './ExternalRatingsSection';
import { HiddenRatingsBrowserHost } from './HiddenRatingsBrowserHost';
import { mark as markTap } from '../../services/poi/externalRatings/devRatingsLagProbe';
import { spacing, typography, borderRadius } from '../../constants/theme';
import type { OsmPoi } from '../../services/poi/osmFetcher';
import { SaveToListSheet } from '../places/SaveToListSheet';
import {
  fetchChargingStationById,
  findChargingStationNear,
  type ChargingStation,
} from '../../services/poi/openChargeMapService';
// Two sheet snap points: peek (55%) and expanded (85%).
const POI_SHEET_SNAPS = [0.55, 0.85] as const;
/**
 * Delay before the reviews/photos sections start loading. Both mount a hidden
 * WebView and parse fetched HTML on the JS thread, which used to compete with
 * the sheet's opening spring (settles in ~0.4 s) and made the card stutter.
 */
const HEAVY_SECTIONS_DELAY_MS = 450;
/**
 * How long the last place keeps rendering after the card is dismissed. The
 * sheet's close spring is ~0.4 s; unmounting the card in the same frame as the
 * tap destroys the hidden reviews/photos WebViews while they are still loading,
 * which stalls the main thread right when the user expects the next screen.
 */
const CARD_CLOSE_RETENTION_MS = 380;
/** Apples-Maps-style: at most this many action pills visible, rest scroll. */
const VISIBLE_ACTION_PILLS = 4;

const WEBSITE_ACTION_LABELS: Record<WebsiteActionKind, string> = {
  order: 'Order',
  reserve: 'Reserve',
  menu: 'Menu',
};

const WEBSITE_ACTION_ICONS: Record<
  WebsiteActionKind,
  React.ComponentProps<typeof Ionicons>['name']
> = {
  order: 'bag-handle-outline',
  reserve: 'calendar-outline',
  menu: 'restaurant-outline',
};

// ---------------------------------------------------------------------------
// Tag parsing helpers
// ---------------------------------------------------------------------------

function buildAddress(tags: Record<string, string>): string | null {
  const full = tags['addr:full'] ?? tags['address'];
  const num = tags['addr:housenumber'];
  const street = tags['addr:street'];
  const city = tags['addr:city'];
  const postcode = tags['addr:postcode'];
  const state = tags['addr:state'];
  const parts: string[] = [];
  if (num && street) parts.push(`${num} ${street}`);
  else if (street) parts.push(street);
  // Freeform `addr:full` stands in for the street line when no structured
  // street exists, so a city/state/postcode tail can't hide it.
  else if (full) parts.push(full);
  const tail = [city, state, postcode].filter(Boolean).join(' ');
  if (tail) parts.push(tail);
  return parts.length ? parts.join(', ') : null;
}

function capitalise(s: string) {
  return s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Map raw MKPOI category strings (from MapKit enrichment) to human-readable labels. */
const MKPOI_LABELS: Record<string, string> = {
  MKPOICategoryRestaurant: 'Restaurant',
  MKPOICategoryCafe: 'Café',
  MKPOICategoryBakery: 'Bakery',
  MKPOICategoryNightlife: 'Nightlife',
  MKPOICategoryGasStation: 'Gas Station',
  MKPOICategoryEVCharger: 'EV Charger',
  MKPOICategoryFoodMarket: 'Food Market',
  MKPOICategoryParking: 'Parking',
  MKPOICategoryHospital: 'Hospital',
  MKPOICategoryPharmacy: 'Pharmacy',
  MKPOICategorySchool: 'School',
  MKPOICategoryUniversity: 'University',
  MKPOICategoryLibrary: 'Library',
  MKPOICategoryMuseum: 'Museum',
  MKPOICategoryTheater: 'Theatre',
  MKPOICategoryPark: 'Park',
  MKPOICategoryBeach: 'Beach',
  MKPOICategoryStore: 'Store',
  MKPOICategoryGrocery: 'Grocery',
  MKPOICategoryFitnessCenter: 'Fitness Center',
  MKPOICategoryHotel: 'Hotel',
  MKPOICategoryBank: 'Bank',
  MKPOICategoryATM: 'ATM',
  MKPOICategoryPostOffice: 'Post Office',
  MKPOICategoryLaundry: 'Laundry',
  MKPOICategoryCarRental: 'Car Rental',
  MKPOICategoryAmusementPark: 'Amusement Park',
  MKPOICategoryAquarium: 'Aquarium',
  MKPOICategoryZoo: 'Zoo',
  MKPOICategoryMovieTheater: 'Cinema',
};

/** Humanize an unknown `MKPOICategoryXyz` value (e.g. "FoodMarket" → "Food Market"). */
function humanizeMkCategory(rawCategory: string): string {
  return rawCategory
    .replace(/^MKPOICategory/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .trim();
}

/** Return a clean human-readable category label, handling both MKPOI raw strings and OSM subtypes. */
function formatPoiCategory(rawCategory: string): string {
  const known = MKPOI_LABELS[rawCategory];
  if (known) return known;
  if (rawCategory.startsWith('MKPOICategory')) {
    const humanized = humanizeMkCategory(rawCategory);
    if (humanized) return humanized;
  }
  return capitalise(rawCategory);
}

/** Return human-readable list from semicolon-separated OSM values */
function splitTags(val: string) {
  return val.split(';').map((s) => capitalise(s.trim()));
}

/** Parse payment tags into a readable list */
function parsePayment(tags: Record<string, string>): string | null {
  const methods: string[] = [];
  const map: Record<string, string> = {
    'payment:cash': 'Cash',
    'payment:coins': 'Coins',
    'payment:cards': 'Credit/Debit Card',
    'payment:credit_cards': 'Credit Card',
    'payment:debit_cards': 'Debit Card',
    'payment:contactless': 'Contactless',
    'payment:mastercard': 'Mastercard',
    'payment:visa': 'Visa',
    'payment:amex': 'Amex',
    'payment:bitcoin': 'Bitcoin',
    'payment:paypal': 'PayPal',
    'payment:apple_pay': 'Apple Pay',
    'payment:google_pay': 'Google Pay',
  };
  for (const [key, label] of Object.entries(map)) {
    if (tags[key] === 'yes') methods.push(label);
  }
  return methods.length ? methods.join(' · ') : null;
}

/** Dietary options */
function parseDiet(tags: Record<string, string>): string | null {
  const options: string[] = [];
  if (tags['diet:vegan'] === 'yes') options.push('Vegan');
  if (tags['diet:vegan'] === 'only') options.push('Fully Vegan');
  if (tags['diet:vegetarian'] === 'yes') options.push('Vegetarian');
  if (tags['diet:vegetarian'] === 'only') options.push('Fully Vegetarian');
  if (tags['diet:gluten_free'] === 'yes') options.push('Gluten-Free');
  if (tags['diet:halal'] === 'yes') options.push('Halal');
  if (tags['diet:kosher'] === 'yes') options.push('Kosher');
  if (tags['diet:lactose_free'] === 'yes') options.push('Lactose-Free');
  return options.length ? options.join(' · ') : null;
}

/** Star rating for hotels etc */
function parseStars(tags: Record<string, string>): string | null {
  const n = parseInt(tags['stars'] ?? '', 10);
  if (!n || n < 1 || n > 5) return null;
  return '★'.repeat(n) + '☆'.repeat(5 - n);
}

interface ParsedPoi {
  address: string | null;
  hours: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  menuUrl: string | null;
  cuisine: string | null;
  description: string | null;
  imageUrl: string | null;
  wheelchair: string | null;
  outdoorSeating: boolean;
  indoorSeating: boolean;
  takeaway: string | null;
  delivery: string | null;
  reservation: string | null;
  wifi: string | null;
  smoking: string | null;
  fee: string | null;
  capacity: string | null;
  operator: string | null;
  brand: string | null;
  level: string | null;
  stars: string | null;
  payment: string | null;
  diet: string | null;
  facebook: string | null;
  instagram: string | null;
  twitter: string | null;
  note: string | null;
}

function parsePoi(poi: OsmPoi): ParsedPoi {
  const t = poi.tags;
  return {
    address: buildAddress(t),
    hours: t['opening_hours'] ?? null,
    phone: t['phone'] ?? t['contact:phone'] ?? t['telephone'] ?? null,
    email: t['email'] ?? t['contact:email'] ?? null,
    website: t['website'] ?? t['contact:website'] ?? t['url'] ?? null,
    menuUrl: t['website:menu'] ?? t['menu'] ?? null,
    cuisine: t['cuisine'] ? splitTags(t['cuisine']).join(' · ') : null,
    description: t['description'] ?? t['description:en'] ?? null,
    imageUrl: t['image'] ?? null,
    wheelchair: t['wheelchair'] ?? null,
    outdoorSeating: t['outdoor_seating'] === 'yes',
    indoorSeating: t['indoor_seating'] === 'yes',
    takeaway:
      t['takeaway'] === 'yes'
        ? 'Takeaway available'
        : t['takeaway'] === 'only'
          ? 'Takeaway only'
          : t['takeaway'] === 'no'
            ? null
            : null,
    delivery: t['delivery'] === 'yes' ? 'Delivery available' : t['delivery'] === 'no' ? null : null,
    reservation:
      t['reservation'] === 'yes'
        ? 'Reservation accepted'
        : t['reservation'] === 'required'
          ? 'Reservation required'
          : null,
    wifi: t['wifi'] === 'yes' || t['internet_access'] === 'wlan' ? 'Wi-Fi available' : null,
    smoking:
      t['smoking'] === 'no'
        ? 'No smoking'
        : t['smoking'] === 'yes'
          ? 'Smoking permitted'
          : t['smoking'] === 'outside'
            ? 'Smoking outside only'
            : null,
    fee: t['fee'] === 'yes' ? (t['charge'] ?? 'Fee applies') : null,
    capacity: t['capacity'] ? `Capacity: ${t['capacity']}` : null,
    operator: t['operator'] ?? null,
    brand: t['brand'] ?? null,
    level: t['level'] ? `Floor ${t['level']}` : null,
    stars: parseStars(t),
    payment: parsePayment(t),
    diet: parseDiet(t),
    facebook: t['contact:facebook'] ?? t['facebook'] ?? null,
    instagram: t['contact:instagram'] ?? t['instagram'] ?? null,
    twitter: t['contact:twitter'] ?? t['twitter'] ?? null,
    note: t['note'] ?? t['note:en'] ?? null,
  };
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

interface InfoRowProps {
  icon: React.ComponentProps<typeof Ionicons>['name'];
  iconColor?: string;
  label: string;
  onPress?: () => void;
  textColor: string;
  subtextColor: string;
  borderColor: string;
  isLast?: boolean;
}

function InfoRow({
  icon,
  iconColor,
  label,
  onPress,
  textColor,
  subtextColor,
  borderColor,
  isLast,
}: InfoRowProps) {
  const content = (
    <View
      style={[
        rowStyles.row,
        !isLast && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: borderColor },
      ]}
    >
      <View style={rowStyles.iconWrap}>
        <Ionicons name={icon} size={17} color={iconColor ?? subtextColor} />
      </View>
      <Text style={[rowStyles.label, { color: textColor }]} numberOfLines={3}>
        {label}
      </Text>
      {onPress && <Ionicons name="chevron-forward" size={14} color={subtextColor} />}
    </View>
  );

  if (onPress) {
    return (
      <TouchableOpacity onPress={onPress} activeOpacity={0.6}>
        {content}
      </TouchableOpacity>
    );
  }
  return content;
}

const rowStyles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 11,
    paddingHorizontal: spacing.md,
    gap: 12,
    minHeight: 44,
  },
  iconWrap: {
    width: 22,
    alignItems: 'center',
  },
  label: {
    ...typography.bodySmall,
    flex: 1,
  },
});

interface ActionPillProps {
  icon: React.ComponentProps<typeof Ionicons>['name'];
  label: string;
  onPress: () => void;
  color: string;
  fillColor: string;
  borderColor: string;
  /** Fixed width (used so exactly four pills fit before horizontal scroll). */
  width?: number;
}

function ActionPill({
  icon,
  label,
  onPress,
  color,
  fillColor,
  borderColor,
  width,
}: ActionPillProps) {
  return (
    <TouchableOpacity
      onPress={onPress}
      activeOpacity={0.75}
      style={width ? { width } : { flex: 1 }}
      accessibilityLabel={label}
      accessibilityRole="button"
    >
      <View style={[pillStyles.pill, { backgroundColor: fillColor, borderColor }]}>
        <Ionicons
          name={icon}
          size={20}
          color={color}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        />
        <Text
          style={[pillStyles.label, { color }]}
          numberOfLines={1}
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          {label}
        </Text>
      </View>
    </TouchableOpacity>
  );
}

const pillStyles = StyleSheet.create({
  pill: {
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: borderRadius.lg,
    borderCurve: 'continuous',
    borderWidth: 1.5,
    paddingVertical: 10,
    paddingHorizontal: 8,
    gap: 4,
    flex: 1,
  },
  label: {
    fontSize: 11,
    fontWeight: '600' as const,
  },
});

// ---------------------------------------------------------------------------
// EV charging: connectors, power and bay count (Open Charge Map)
// ---------------------------------------------------------------------------

/**
 * "Connectors & power" section shown on a charging station's card.
 *
 * Each row is one connection type (NACS / CCS / J1772 …) with its power and how
 * many physical connectors of that type the site has; the footer totals the
 * bays and reports the operational status OCM last recorded. This is the data
 * a driver actually needs to decide whether to stop here, so it is rendered
 * before the generic tag rows.
 */
function ChargingSection({ data }: { data: ChargingStation }) {
  const { colors } = useTheme();
  const groups = groupChargingConnections(data.connections);
  if (groups.length === 0) return null;

  const textColor = colors.text;
  const subtextColor = colors.textSecondary;
  const borderColor = colors.border;
  const maxPower = groups.reduce((max, group) => Math.max(max, group.powerKW ?? 0), 0);
  const connectorCount =
    data.connectorCount > 0 ? data.connectorCount : groups.reduce((n, g) => n + g.quantity, 0);
  const statusLabel =
    data.isOperational === null ? null : data.isOperational ? 'Operational' : 'Out of service';
  // OCM prints whole kilowatts bare and fractional ones to one decimal ("3.7").
  const formatPower = (kw: number) => (Number.isInteger(kw) ? String(kw) : kw.toFixed(1));

  return (
    <GlassView
      material="regular"
      style={[styles.section, { borderRadius: borderRadius.lg, overflow: 'hidden' }]}
    >
      <View style={styles.chargeHeader}>
        <Ionicons name="flash" size={18} color={colors.success} />
        <Text style={[styles.chargeTitle, { color: textColor }]}>Connectors &amp; power</Text>
        {maxPower > 0 && (
          <Text style={[styles.chargeMaxPower, { color: subtextColor }]}>
            Up to {formatPower(maxPower)} kW
          </Text>
        )}
      </View>

      {groups.map((group, index) => {
        const isLast = index === groups.length - 1;
        // OCM's own subtitle line: the current type ("AC (Single-Phase)") when the
        // API sends one, otherwise the coarse AC/DC split we can infer.
        const subtitle = group.currentType ?? (group.isFastCharge ? 'DC' : 'AC');
        return (
          <View
            key={`${group.type}-${index}`}
            style={[
              styles.chargeRow,
              !isLast && {
                borderBottomWidth: StyleSheet.hairlineWidth,
                borderBottomColor: borderColor,
              },
            ]}
          >
            <View
              style={[
                styles.chargeIconWrap,
                { borderColor: group.isFastCharge ? colors.success : borderColor },
              ]}
            >
              <Ionicons
                name={group.isFastCharge ? 'flash' : 'flash-outline'}
                size={18}
                color={group.isFastCharge ? colors.success : subtextColor}
              />
            </View>
            <View style={styles.chargeConnectorInfo}>
              <Text style={[styles.chargeConnectorName, { color: textColor }]} numberOfLines={2}>
                {group.type}
              </Text>
              <Text style={[styles.chargeConnectorMeta, { color: subtextColor }]}>{subtitle}</Text>
            </View>
            {group.powerKW ? (
              <View style={styles.chargePower}>
                <Text style={[styles.chargePowerValue, { color: colors.success }]}>
                  {formatPower(group.powerKW)}
                </Text>
                <Text style={[styles.chargePowerUnit, { color: subtextColor }]}>kW</Text>
              </View>
            ) : null}
          </View>
        );
      })}

      <View style={[styles.chargeFooter, { borderTopColor: borderColor }]}>
        <Ionicons name="layers-outline" size={14} color={subtextColor} />
        <Text style={[styles.chargeFooterText, { color: subtextColor }]}>
          {`Connector${connectorCount === 1 ? '' : 's'}: ${connectorCount}`}
        </Text>
        {groups.length === 1 && groups[0].amps !== null && (
          <Text style={[styles.chargeFooterText, { color: subtextColor }]}>{groups[0].amps} A</Text>
        )}
        {groups.length === 1 && groups[0].volts !== null && (
          <Text style={[styles.chargeFooterText, { color: subtextColor }]}>
            {groups[0].volts} V
          </Text>
        )}
        {statusLabel && (
          <Text
            style={[
              styles.chargeFooterText,
              { color: data.isOperational ? colors.success : colors.warning },
            ]}
          >
            {statusLabel}
          </Text>
        )}
      </View>

      {groups.some((group) => group.powerEstimated) && (
        <Text style={[styles.chargeNote, { color: subtextColor }]}>
          kW power is an estimate based on the connection type
        </Text>
      )}
    </GlassView>
  );
}

// ---------------------------------------------------------------------------
// Main card
// ---------------------------------------------------------------------------

export function POIInfoCard() {
  const { colors, isDark } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const setPendingDirectionsTarget = useMapStore((s) => s.setPendingDirectionsTarget);
  const selectedPoi = useOsmPoiStore((s) => s.selectedPoi);
  const setSelectedPoi = useOsmPoiStore((s) => s.setSelectedPoi);
  const osmAccessToken = useOsmAuthStore((s) => s.accessToken);
  const osmLogin = useOsmAuthStore((s) => s.login);
  const contributionsEnabled = useSettingsStore((s) => s.permissions.poiContributionsEnabled);
  // Auto-seed whenever the user has an OSM session and contributions are on;
  // otherwise we keep the manual "Add to OpenStreetMap" button.
  const canAutoSeedOsm = !!osmAccessToken && contributionsEnabled;
  const [showSaveSheet, setShowSaveSheet] = useState(false);
  // Controlled sheet snap: 0 = peek, 1 = expanded.
  const [snapIndex, setSnapIndex] = useState(0);
  // EV charging station data from Open Charge Map
  const [chargingData, setChargingData] = useState<ChargingStation | null>(null);
  // True while "Update Place Info" is resolving a non-OSM place's OSM element.
  const [resolvingOsm, setResolvingOsm] = useState(false);
  // Business hours scraped from TripAdvisor/Yelp for the selected place.
  const [providerHours, setProviderHours] = useState<string | null>(null);
  const hoursEditKeyRef = useRef<string | null>(null);
  const scrollRef = useRef<ScrollView>(null);
  const hoursSectionYRef = useRef(0);
  // Keep the open/closed label fresh without re-rendering every second.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(timer);
  }, []);

  // Reset to peek whenever a new POI is selected.
  useEffect(() => {
    setSnapIndex(0);
  }, [selectedPoi]);

  // Provider hours belong to one place — drop them when the card switches.
  useEffect(() => {
    setProviderHours(null);
    hoursEditKeyRef.current = null;
  }, [selectedPoi?.id]);

  const handleProviderHours = useCallback((hours: string) => {
    setProviderHours(openingHoursToOsm(hours) ?? hours);
  }, []);

  // Automatically seed Overture-sourced places into OpenStreetMap when they're
  // actively selected and the user is signed in. Silent; the shared seed
  // service dedupes across the map card and the detail screen.
  useEffect(() => {
    const target = selectedPoi;
    if (
      !target ||
      target.id > 0 ||
      target.tags['polaris:source'] !== 'overture' ||
      !canAutoSeedOsm ||
      !osmAccessToken
    ) {
      return;
    }

    let cancelled = false;
    void (async () => {
      // Prefer the full Place (email/brand/structured address); fall back to
      // the rendered tags when the place isn't cached locally.
      const uuid = target.tags['polaris:uuid'];
      const place = uuid ? await getPlaceById(uuid).catch(() => null) : null;
      if (cancelled) return;
      const tags = place ? placeToOsmTags(place) : osmTagsFromPoi(target);
      await seedPlaceToOsm(
        {
          lat: target.lat,
          lng: target.lng,
          name: target.name,
          tags,
          overtureId: target.tags['polaris:uuid'],
        },
        osmAccessToken,
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedPoi, canAutoSeedOsm, osmAccessToken]);

  const poi = selectedPoi;
  // Keep the last place on screen while the sheet animates closed. This also
  // defers tearing down the hidden reviews/photos WebViews until after the
  // dismissal has been registered, instead of inside the same frame as the tap.
  const [retainedPoi, setRetainedPoi] = useState<OsmPoi | null>(selectedPoi);
  useEffect(() => {
    if (selectedPoi) {
      setRetainedPoi(selectedPoi);
      return;
    }
    const timer = setTimeout(() => setRetainedPoi(null), CARD_CLOSE_RETENTION_MS);
    return () => clearTimeout(timer);
  }, [selectedPoi]);
  const cardPoi = selectedPoi ?? retainedPoi;

  // Match score: derived from the POI's own tags. The attributes are cached so
  // the detail screen (which only has the SQLite row) can show the same score.
  const matchAttributes = useMemo(
    () => (cardPoi ? attributesFromOsmPoi(cardPoi) : null),
    [cardPoi],
  );
  const match = usePlaceMatch(matchAttributes);
  const setDomainVibe = useMatchPreferenceStore((state) => state.setDomainVibe);
  const [showMatchSheet, setShowMatchSheet] = useState(false);
  // Charging stations are usually labelled generically ("Charging Station");
  // prefer the network/operator name (EVgo, ChargePoint, …) when OCM has it.
  const poiDisplayName = chargingData?.operator ?? cardPoi?.name ?? '';
  const enrichedData = useOsmPoiStore((s) => s.enrichedData);
  const setEnrichedData = useOsmPoiStore((s) => s.setEnrichedData);
  const setIsEnriching = useOsmPoiStore((s) => s.setIsEnriching);
  // Reactive so a reconnect re-runs enrichment while a cached snapshot is shown.
  const isOnline = usePeerStore((s) => s.isOnline);
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  const rawParsed = useMemo(() => (cardPoi ? parsePoi(cardPoi) : null), [cardPoi]);

  // Gate the two heavy sections (hidden WebViews + page fetches) until the
  // sheet's opening spring has settled. Keyed on the POI id, not the object:
  // enrichment replaces the object with an equal place, and an identity-keyed
  // gate would restart its timer forever and never start the ratings pass.
  const [readyPoiId, setReadyPoiId] = useState<string | number | null>(null);
  useEffect(() => {
    if (!poi) {
      setReadyPoiId(null);
      return;
    }
    const timer = setTimeout(() => setReadyPoiId(poi.id), HEAVY_SECTIONS_DELAY_MS);
    return () => clearTimeout(timer);
  }, [poi?.id]);
  const heavySectionsEnabled = !!poi && readyPoiId === poi.id;

  // Trigger Apple Maps enrichment when a POI is selected. When offline, fall
  // back to the cached place-detail snapshot and flag it as cached.
  useEffect(() => {
    if (!poi || isMapSelectionPoi(poi)) {
      setEnrichedData(null);
      setIsEnriching(false);
      setCachedAt(null);
      return;
    }
    let cancelled = false;
    // Drop the previous place's enrichment: its MapKit category is what decides
    // whether this card looks up charger details, so a stale value would put
    // another place's connectors on this card.
    setEnrichedData(null);
    setCachedAt(null);
    const targetPoi = poi as unknown as OsmPoi;
    const key = {
      osmId: String(targetPoi.id),
      placeId: targetPoi.tags['polaris:place_uuid'] ?? null,
      lat: targetPoi.lat,
      lng: targetPoi.lng,
      name: targetPoi.name,
    };
    setIsEnriching(true);

    if (!isOnline) {
      getPlaceDetail(key)
        .then((row) => {
          if (cancelled) return;
          if (row) {
            try {
              setEnrichedData(JSON.parse(row.snapshot));
              setCachedAt(row.cachedAt);
            } catch {
              setEnrichedData(null);
              setCachedAt(null);
            }
          } else {
            setEnrichedData(null);
            setCachedAt(null);
          }
        })
        .catch(() => {
          if (!cancelled) setEnrichedData(null);
        })
        .finally(() => {
          if (!cancelled) setIsEnriching(false);
        });
      return () => {
        cancelled = true;
      };
    }

    enrichPoi(targetPoi)
      .then((data) => {
        if (cancelled) return;
        setEnrichedData(data);
        setCachedAt(null);
        if (data) {
          void putPlaceDetail({
            canonicalId: canonicalPlaceKey(key),
            placeId: key.placeId,
            osmId: key.osmId,
            name: targetPoi.name,
            lat: targetPoi.lat,
            lng: targetPoi.lng,
            snapshot: JSON.stringify(data),
            media: null,
            reviews: null,
            sourceVersion: 1,
          });
        }
      })
      .catch(() => {
        /* enrichment is best-effort */
      })
      .finally(() => {
        if (!cancelled) setIsEnriching(false);
      });
    return () => {
      cancelled = true;
    };
  }, [poi, isOnline, setEnrichedData, setIsEnriching]);

  // Fetch EV charging data from Open Charge Map when a charging station is selected.
  //
  // The category can arrive two ways: in the pin's own tags (OSM `amenity`,
  // an OCM id) or only from the enrichment pass that resolves Apple's
  // `MKPOICategoryEVCharger`. Gating on the pin alone hid the charger details
  // for every place that reached the card through search.
  const chargingCategory = enrichedData?.poiCategory ?? null;
  const isChargingCard = useMemo(
    () => isChargingPoi(poi) || isChargingPoi({ subtype: chargingCategory }),
    [poi, chargingCategory],
  );

  useEffect(() => {
    if (!poi || !isChargingCard) {
      setChargingData(null);
      return;
    }

    let cancelled = false;
    if (__DEV__) {
      console.log(
        `[poi-card] charger lookup: name=${poi.name} subtype=${poi.subtype ?? '-'} ` +
          `amenity=${poi.tags['amenity'] ?? '-'} ocm=${poi.tags['ocm:id'] ?? '-'} ` +
          `category=${chargingCategory ?? '-'} via=${
            Number(poi.tags['ocm:id']) > 0 ? 'id' : 'proximity'
          }`,
      );
    }
    // Pins produced by the EV pill carry their OCM id, so the exact station is
    // one lookup away. OSM and Apple places have no OCM id; for those the
    // nearest station around the point is the best available match.
    const ocmId = Number(poi.tags['ocm:id']);
    const request =
      Number.isFinite(ocmId) && ocmId > 0
        ? fetchChargingStationById(ocmId)
        : findChargingStationNear(poi.lat, poi.lng);

    request
      .then((station) => {
        if (!cancelled) setChargingData(station);
      })
      .catch(() => {
        if (!cancelled) setChargingData(null);
      });

    return () => {
      cancelled = true;
    };
  }, [poi, isChargingCard]);

  // Merge OSM parsed data with Apple Maps enrichment — OSM takes priority
  const parsed = useMemo(() => {
    if (!rawParsed) return null;
    if (!poi || isMapSelectionPoi(poi)) return rawParsed;
    if (!enrichedData) return rawParsed;
    return {
      ...rawParsed,
      // Apple Maps provides formatted addresses for POIs OSM left blank
      address: rawParsed.address ?? enrichedData.formattedAddress ?? null,
      // Native MapKit provides phone/website that OSM often lacks
      phone: rawParsed.phone ?? enrichedData.phone ?? null,
      website: rawParsed.website ?? enrichedData.website ?? null,
      // Opening hours from MapKit (iOS 16+)
      hours: rawParsed.hours ?? enrichedData.openingHours ?? null,
    };
  }, [rawParsed, enrichedData, poi]);

  const effectiveHours = providerHours ?? parsed?.hours ?? null;
  const formattedHours = useMemo(
    () => formatOpeningHoursRows(effectiveHours, now),
    [effectiveHours, now],
  );
  const openingStatus = useMemo(
    () => describeOpeningStatus(effectiveHours, now),
    [effectiveHours, now],
  );

  // When TripAdvisor/Yelp publish hours for this business, push them to the
  // matching OSM node when it has none or its hours disagree. Only when the
  // user has an OSM session and contributions enabled — same gate as auto-seed.
  useEffect(() => {
    if (!providerHours || !canAutoSeedOsm || !osmAccessToken || !selectedPoi) return;
    const target = selectedPoi;
    const key = `${target.id}|${target.lat}|${target.lng}|${providerHours}`;
    if (hoursEditKeyRef.current === key) return;
    hoursEditKeyRef.current = key;

    let cancelled = false;
    void (async () => {
      try {
        let nodeId: number | null = null;
        let existingHours: string | null = null;
        if (isOsmNodePoi(target)) {
          nodeId = target.id;
          existingHours = target.tags['opening_hours'] ?? target.tags['hours'] ?? null;
        } else {
          const uuid = target.tags['polaris:uuid'];
          const place = uuid ? await getPlaceById(uuid).catch(() => null) : null;
          if (cancelled) return;
          const tags = place ? placeToOsmTags(place) : osmTagsFromPoi(target);
          const match = await findOsmPlaceMatch(
            target.lat,
            target.lng,
            target.name,
            tags,
            uuid || undefined,
          );
          if (cancelled || match?.type !== 'node') return;
          nodeId = match.id;
          const node = await fetchOsmNode(nodeId);
          if (cancelled) return;
          existingHours = node.tags?.['opening_hours'] ?? node.tags?.['hours'] ?? null;
        }
        if (nodeId == null || !needsOpeningHoursUpdate(existingHours, providerHours)) return;
        if (cancelled) return;
        await submitOsmNodeEdit(
          osmAccessToken,
          nodeId,
          { opening_hours: providerHours },
          `Update opening hours for ${target.name} from TripAdvisor/Yelp`,
        );
        if (cancelled) return;
        const currentSelected = useOsmPoiStore.getState().selectedPoi;
        if (currentSelected && isOsmNodePoi(currentSelected) && currentSelected.id === nodeId) {
          setSelectedPoi({
            ...currentSelected,
            tags: { ...currentSelected.tags, opening_hours: providerHours },
          });
        }
      } catch (error) {
        console.warn('[openingHours] OSM outline update failed', error);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [providerHours, selectedPoi, canAutoSeedOsm, osmAccessToken, setSelectedPoi]);

  const scrollToHours = useCallback(() => {
    scrollRef.current?.scrollTo({ y: Math.max(0, hoursSectionYRef.current - 12), animated: true });
  }, []);

  const category = cardPoi ? getPoiCategory(cardPoi.type, cardPoi.subtype) : null;

  // Theme shorthands
  const textColor = colors.text;
  const subtextColor = colors.textSecondary;
  const borderColor = colors.border;
  const primary = colors.primary;
  // Action pill colors — Apple Maps-style: the primary "Directions" pill is a
  // filled tint with white content; the rest are soft tinted surfaces with
  // tinted icon/label (mirrors the TransportModeSelector chips).
  const pillPrimaryFill = primary;
  const pillPrimaryContent = colors.white;
  const pillSecondaryFill = isDark ? 'rgba(64,156,255,0.22)' : 'rgba(0,122,255,0.12)';
  const pillSecondaryContent = isDark ? colors.primaryLight : primary;
  const pillSecondaryBorder = isDark ? 'rgba(64,156,255,0.35)' : 'rgba(0,122,255,0.25)';

  // Street-level preview thumbnail (Mapillary first, then open Panoramax). The
  // URL is published to the store so the map screen can float it over the map
  // (the action pill uses the local `streetViewFound` flag).
  const streetViewThumb = useStreetViewStore((s) => s.thumbUrl);
  const setStreetViewThumb = useStreetViewStore((s) => s.setThumbUrl);
  // Whether the street-view lookup completed with at least one panorama.
  const [streetViewFound, setStreetViewFound] = useState(false);
  // Detected order / reserve / menu links on the venue website.
  const [websiteActions, setWebsiteActions] = useState<WebsiteAction[]>([]);
  // Cuisine-origin labels found on the venue's about/story page.
  const [cuisineOrigins, setCuisineOrigins] = useState<CuisineOrigin[]>([]);

  useEffect(() => {
    setStreetViewThumb(null);
    setStreetViewFound(false);
    if (!poi || !isOnline) return;
    let cancelled = false;
    findStreetViewPanoramas(poi.lat, poi.lng, { limit: 1 })
      .then((panos) => {
        if (cancelled) return;
        const first = panos[0];
        if (first) {
          setStreetViewFound(true);
          setStreetViewThumb(first.thumbnailUrl ?? first.imageUrl ?? null);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [poi, isOnline]);

  // The two website detectors below re-parse the venue homepage on the JS
  // thread. They are extras (action pills, cuisine chip), so they wait on the
  // same gate as the reviews/photos sections instead of racing the sheet open.
  useEffect(() => {
    setWebsiteActions([]);
    const website = parsed?.website ? normalizeWebsiteUrl(parsed.website) : null;
    if (!website || !isOnline || !heavySectionsEnabled) return;
    let cancelled = false;
    fetchWebsiteActions(website)
      .then((actions) => {
        if (!cancelled) setWebsiteActions(actions);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [parsed?.website, isOnline, heavySectionsEnabled]);

  useEffect(() => {
    setCuisineOrigins([]);
    const website = parsed?.website ? normalizeWebsiteUrl(parsed.website) : null;
    if (!website || !isOnline || !isFoodVenue(poi?.subtype) || !heavySectionsEnabled) return;
    let cancelled = false;
    fetchCuisineOrigins(website)
      .then((origins) => {
        if (!cancelled) setCuisineOrigins(origins);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [parsed?.website, isOnline, poi?.subtype, heavySectionsEnabled]);

  const openActionUrl = useCallback((url: string, label: string) => {
    void openInAppBrowser(url).then((opened) => {
      if (!opened) {
        Alert.alert(`${label} unavailable`, `We couldn't open that link for this place.`);
      }
    });
  }, []);

  const handlePhone = useCallback(() => {
    if (parsed?.phone) Linking.openURL(`tel:${parsed.phone.replace(/\s+/g, '')}`);
  }, [parsed?.phone]);

  const handleWebsite = useCallback(() => {
    if (parsed?.website) {
      const url = parsed.website.startsWith('http') ? parsed.website : `https://${parsed.website}`;
      void openInAppBrowser(url);
    }
  }, [parsed?.website]);

  /**
   * When the venue site resolves to a new host (an old domain that now
   * redirects), reconcile OSM's website tag with the new URL. Only runs for a
   * signed-in contributor; otherwise it's a silent no-op. Best-effort.
   */
  const handleWebsiteResolved = useCallback(
    (finalUrl: string | null) => {
      const target = selectedPoi;
      if (!target || !finalUrl) return;
      const tagged =
        target.tags['website'] ?? target.tags['contact:website'] ?? target.tags['url'] ?? null;
      if (!tagged) return;
      void syncOsmWebsiteFromRedirect({
        poi: target,
        taggedWebsite: tagged,
        finalUrl,
        accessToken: osmAccessToken,
        canEdit: canAutoSeedOsm,
      });
    },
    [selectedPoi, osmAccessToken, canAutoSeedOsm],
  );

  const handleMenu = useCallback(() => {
    const menuUrl = parsed?.menuUrl;
    if (!menuUrl) return;
    const url = menuUrl.startsWith('http') ? menuUrl : `https://${menuUrl}`;
    void openInAppBrowser(url).then((opened) => {
      if (!opened) Alert.alert('Menu unavailable', "We couldn't open the menu for this place.");
    });
  }, [parsed?.menuUrl]);

  const handleEmail = useCallback(() => {
    if (parsed?.email) Linking.openURL(`mailto:${parsed.email}`);
  }, [parsed?.email]);

  const handleFacebook = useCallback(() => {
    if (parsed?.facebook)
      void openInAppBrowser(
        parsed.facebook.startsWith('http')
          ? parsed.facebook
          : `https://facebook.com/${parsed.facebook}`,
      );
  }, [parsed?.facebook]);

  const handleStreetView = useCallback(() => {
    if (!poi) return;
    setSelectedPoi(null);
    router.push({
      pathname: '/imagery/street-view',
      params: { lat: String(poi.lat), lng: String(poi.lng), name: poi.name },
    });
  }, [poi, router, setSelectedPoi]);

  const handleDirections = useCallback(() => {
    if (!poi) return;
    markTap('get directions tapped');
    setPendingDirectionsTarget({
      lat: poi.lat,
      lng: poi.lng,
      name: poi.name,
    });
    setSelectedPoi(null);
  }, [poi, setPendingDirectionsTarget, setSelectedPoi]);

  const [detailsTarget, setDetailsTarget] = useState<{
    placeId: string | null;
    reviewCount: number;
  } | null>(null);

  const handleOpenDetails = useCallback(async () => {
    if (!poi) return;
    const placeId = detailsTarget?.placeId ?? (await findPlaceIdNear(poi.lat, poi.lng, poi.name));
    // Hand the tag-derived attributes to the detail screen before the sheet
    // clears its selection; the SQLite place row carries no cuisine/price data.
    if (placeId && matchAttributes) cachePlaceMatchAttributes(placeId, matchAttributes);
    setSelectedPoi(null);
    if (placeId) {
      router.push(`/poi/${placeId}`);
      return;
    }
    // Not in the local index — still open the reviews surface using a stable
    // identifier derived from the POI so the user isn't dead-ended.
    router.push({
      pathname: '/poi/reviews',
      params: {
        id: `osm:${poi.type}/${poi.id}`,
        // Mangrove metadata wants the typed OSM ref (node/way/relation + id).
        osmId: `${poi.type}/${poi.id}`,
        name: poi.name,
        lat: String(poi.lat),
        lng: String(poi.lng),
      },
    });
  }, [poi, detailsTarget, router, setSelectedPoi]);

  // Opens the write-a-review surface directly (used when no external rating is
  // found, so the ratings row invites the first community review instead).
  const handleWriteReview = useCallback(async () => {
    if (!poi) return;
    const placeId =
      detailsTarget?.placeId ??
      (await findPlaceIdNear(poi.lat, poi.lng, poi.name).catch(() => null));
    setSelectedPoi(null);
    router.push({
      pathname: '/poi/reviews',
      params: {
        id: placeId ?? `osm:${poi.type}/${poi.id}`,
        // Mangrove metadata wants the typed OSM ref (node/way/relation + id).
        osmId: `${poi.type}/${poi.id}`,
        name: poi.name,
        lat: String(poi.lat),
        lng: String(poi.lng),
      },
    });
  }, [poi, detailsTarget, router, setSelectedPoi]);

  // Manual fallback: shown when automatic seeding is off (no OSM session or
  // contributions disabled). Starts OSM login when needed, then opens the
  // manual add form.
  const handleAddToOsm = useCallback(async () => {
    if (!poi) return;
    markPlaceHandled(poi.lat, poi.lng, poi.name);
    if (!osmAccessToken) {
      try {
        await osmLogin();
      } catch (e) {
        Alert.alert('Sign In Failed', (e as Error).message);
        return;
      }
    }
    const snapped =
      poi.tags['polaris:source'] === 'overture'
        ? await snapToOvertureBuildingCentroid(poi.lat, poi.lng, { timeoutMs: 3000 })
        : null;
    router.push({
      pathname: '/poi/osm-edit',
      params: {
        name: poi.name || '',
        lat: String(snapped?.lat ?? poi.lat),
        lng: String(snapped?.lng ?? poi.lng),
        initialTags: JSON.stringify(osmTagsFromPoi(poi)),
      },
    });
  }, [poi, osmAccessToken, osmLogin, router]);

  /**
   * "Update Place Info" for any selected place.
   *
   * A place rendered straight from OSM already knows its node id. Everything
   * else (Overture, saved list, geocode) has a synthetic id, so the OSM element
   * is resolved by name + proximity on tap and edited when it exists; an
   * unmapped Overture place is offered for creation, and a place mapped as a
   * way/relation is reported as not editable here.
   */
  const handleUpdatePlaceInfo = useCallback(async () => {
    const target = selectedPoi;
    if (!target) return;

    if (isOsmNodePoi(target)) {
      router.push({
        pathname: '/poi/osm-edit',
        params: { nodeId: String(target.id), name: target.name || '' },
      });
      return;
    }

    if (!osmAccessToken) {
      try {
        await osmLogin();
      } catch (e) {
        Alert.alert('Sign In Failed', (e as Error).message);
        return;
      }
    }

    setResolvingOsm(true);
    try {
      // Prefer the cached Place for richer tags (brand/email/address parts);
      // fall back to the tags the card already rendered.
      const uuid = target.tags['polaris:uuid'];
      const place = uuid ? await getPlaceById(uuid).catch(() => null) : null;
      const tags = place ? placeToOsmTags(place) : osmTagsFromPoi(target);
      const match = await findOsmPlaceMatch(
        target.lat,
        target.lng,
        target.name,
        tags,
        uuid || undefined,
      );
      const action = resolveOsmEditAction(match, target.tags['polaris:source'] === 'overture');

      if (action.kind === 'edit') {
        router.push({
          pathname: '/poi/osm-edit',
          params: { nodeId: String(action.nodeId), name: target.name || '' },
        });
        return;
      }
      if (action.kind === 'create') {
        const snapped =
          target.tags['polaris:source'] === 'overture'
            ? await snapToOvertureBuildingCentroid(target.lat, target.lng, { timeoutMs: 3000 })
            : null;
        router.push({
          pathname: '/poi/osm-edit',
          params: {
            name: target.name || '',
            lat: String(snapped?.lat ?? target.lat),
            lng: String(snapped?.lng ?? target.lng),
            initialTags: JSON.stringify(tags),
          },
        });
        return;
      }
      if (action.kind === 'mapped-as-other') {
        Alert.alert(
          'Already on OpenStreetMap',
          `This place is mapped as an OSM ${action.type}, which can't be edited here.`,
          [
            { text: 'Not Now', style: 'cancel' },
            {
              text: 'Open in Browser',
              onPress: () =>
                void Linking.openURL(`https://www.openstreetmap.org/${action.type}/${action.id}`),
            },
          ],
        );
        return;
      }
      Alert.alert('Not on OpenStreetMap', "This place isn't mapped in OpenStreetMap yet.");
    } catch {
      Alert.alert(
        'OpenStreetMap Unavailable',
        'Could not reach OpenStreetMap just now. Try again in a moment.',
      );
    } finally {
      setResolvingOsm(false);
    }
  }, [selectedPoi, osmAccessToken, osmLogin, router]);

  // Resolve the local place (if any) once per selected POI so the Reviews
  // affordance can show the on-device review count. No network call on this
  // path — reading `getReviewsForPlace` here made every POI tap wait on a PDS
  // round-trip just to render a star rating.
  //
  // The aggregate itself is deliberately *not* mirrored above the action pills:
  // every review this table can hold is a Mangrove review, so that row only
  // repeated the count the Reviews section already shows one inch lower.
  useEffect(() => {
    if (!poi) {
      setDetailsTarget(null);
      return;
    }
    let cancelled = false;
    (async () => {
      const placeId = await findPlaceIdNear(poi.lat, poi.lng, poi.name).catch(() => null);
      let reviewCount = 0;
      if (placeId) {
        const place = await getPlaceById(placeId).catch(() => null);
        reviewCount = place?.reviewCount ?? 0;
      }
      if (!cancelled) {
        setDetailsTarget({ placeId, reviewCount });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [poi]);

  const handleShare = useCallback(async () => {
    if (!poi) return;
    const lines = [poi.name];
    if (parsed?.address) lines.push(parsed.address);
    if (parsed?.website) {
      const url = parsed.website.startsWith('http') ? parsed.website : `https://${parsed.website}`;
      lines.push(url);
    }
    // Include a shareable deep link so recipients can open the place in Polaris.
    lines.push(
      buildPlaceLink({
        canonicalId: poi.tags['polaris:place_uuid'] ?? null,
        lat: poi.lat,
        lng: poi.lng,
        name: poi.name,
      }),
    );
    try {
      await Share.share({ message: lines.join('\n') });
    } catch {
      // User cancelled or share failed silently
    }
  }, [poi, parsed]);

  const handleInstagram = useCallback(() => {
    if (parsed?.instagram)
      void openInAppBrowser(
        parsed.instagram.startsWith('http')
          ? parsed.instagram
          : `https://instagram.com/${parsed.instagram}`,
      );
  }, [parsed?.instagram]);

  // Info rows
  type InfoRowData = {
    icon: React.ComponentProps<typeof Ionicons>['name'];
    label: string;
    onPress?: () => void;
    iconColor?: string;
  };
  const rawInfoRows: Array<InfoRowData | '' | false | null | undefined> = parsed
    ? [
        parsed.address && {
          icon: 'location-outline' as const,
          label: parsed.address,
        },
        !formattedHours &&
          effectiveHours && {
            icon: 'time-outline' as const,
            label: effectiveHours,
          },
        parsed.phone && {
          icon: 'call-outline' as const,
          label: parsed.phone,
          onPress: handlePhone,
          iconColor: primary,
        },
        parsed.website && {
          icon: 'globe-outline' as const,
          label: new URL(
            parsed.website.startsWith('http') ? parsed.website : `https://${parsed.website}`,
          ).hostname.replace(/^www\./, ''),
          onPress: handleWebsite,
          iconColor: primary,
        },
        parsed.email && {
          icon: 'mail-outline' as const,
          label: parsed.email,
          onPress: handleEmail,
          iconColor: primary,
        },
        parsed.wheelchair === 'yes' && {
          icon: 'accessibility-outline' as const,
          label: 'Wheelchair accessible',
          iconColor: colors.success,
        },
        parsed.wheelchair === 'limited' && {
          icon: 'accessibility-outline' as const,
          label: 'Limited wheelchair access',
        },
        parsed.wheelchair === 'no' && {
          icon: 'accessibility-outline' as const,
          label: 'Not wheelchair accessible',
          iconColor: colors.error,
        },
        parsed.wifi && {
          icon: 'wifi-outline' as const,
          label: parsed.wifi,
          iconColor: colors.success,
        },
        parsed.outdoorSeating && {
          icon: 'sunny-outline' as const,
          label: 'Outdoor seating',
        },
        parsed.indoorSeating && {
          icon: 'home-outline' as const,
          label: 'Indoor seating',
        },
        parsed.takeaway && {
          icon: 'bag-outline' as const,
          label: parsed.takeaway,
        },
        parsed.delivery && {
          icon: 'bicycle-outline' as const,
          label: parsed.delivery,
          iconColor: colors.success,
        },
        parsed.reservation && {
          icon: 'calendar-outline' as const,
          label: parsed.reservation,
        },
        parsed.smoking && {
          icon: 'ban-outline' as const,
          label: parsed.smoking,
        },
        parsed.fee && {
          icon: 'pricetag-outline' as const,
          label: parsed.fee,
        },
        parsed.level && {
          icon: 'layers-outline' as const,
          label: parsed.level,
        },
        parsed.capacity &&
          // OCM stations report bays in the Connectors & power section, with
          // the same number; a second "Capacity: N" row would just repeat it.
          !chargingData?.connectorCount && {
            icon: 'people-outline' as const,
            label: parsed.capacity,
          },
        parsed.payment && {
          icon: 'card-outline' as const,
          label: parsed.payment,
        },
        parsed.diet && {
          icon: 'leaf-outline' as const,
          label: parsed.diet,
          iconColor: colors.success,
        },
        // EV Charging information from Open Charge Map.
        // Connector types/power/bay count render in the dedicated
        // "Connectors & power" section; these rows cover price and access.
        chargingData?.pricing && {
          icon: 'pricetag-outline' as const,
          label: chargingData.pricing,
        },
        chargingData?.accessType === 'public' && {
          icon: 'people-outline' as const,
          label: 'Public access',
        },
        chargingData?.accessType === 'members_only' && {
          icon: 'lock-closed-outline' as const,
          label: 'Members only',
          iconColor: colors.warning,
        },
        chargingData?.operator && {
          icon: 'business-outline' as const,
          label: `Operator: ${chargingData.operator}`,
        },
      ]
    : [];
  const infoRows = rawInfoRows.filter((row): row is InfoRowData => !!row);

  const { width: screenWidth } = useWindowDimensions();
  const overlayInsets = useMapOverlayInsets();
  // Size each pill so exactly VISIBLE_ACTION_PILLS fit in the space the sheet
  // actually occupies; on large displays that excludes the floating panel.
  const availableWidth = screenWidth - overlayInsets.left - overlayInsets.right;
  const actionPillWidth = Math.floor(
    (availableWidth - spacing.md * 2 - spacing.sm * (VISIBLE_ACTION_PILLS - 1)) /
      VISIBLE_ACTION_PILLS,
  );

  const actionItems = useMemo(() => {
    const items: Array<{
      key: string;
      icon: React.ComponentProps<typeof Ionicons>['name'];
      label: string;
      onPress: () => void;
      primary?: boolean;
    }> = [
      {
        key: 'directions',
        icon: 'navigate',
        label: 'Directions',
        onPress: handleDirections,
        primary: true,
      },
    ];

    // Car parks: the tagged website is almost always the operator's booking
    // surface, so one "Book Parking" pill replaces the generic Website link.
    // A reserve/order action detected on that site wins over the homepage.
    const parkingWebsite = isParkingPoi(cardPoi)
      ? parsed?.website
        ? normalizeWebsiteUrl(parsed.website)
        : null
      : null;
    const parkingAction = parkingWebsite
      ? websiteActions.find((action) => action.kind === 'reserve' || action.kind === 'order')
      : undefined;
    const bookParkingUrl = parkingAction?.url ?? parkingWebsite;
    if (bookParkingUrl) {
      items.push({
        key: 'book-parking',
        icon: 'calendar-outline',
        label: 'Book',
        onPress: () => openActionUrl(bookParkingUrl, 'Book Parking'),
      });
    }

    if (parsed?.phone)
      items.push({ key: 'call', icon: 'call', label: 'Call', onPress: handlePhone });
    if (parsed?.website && !bookParkingUrl)
      items.push({ key: 'website', icon: 'globe', label: 'Website', onPress: handleWebsite });

    // Order / reserve / menu detected on the venue website, then the OSM menu.
    const detected = new Map(websiteActions.map((action) => [action.kind, action] as const));
    if (!bookParkingUrl) {
      for (const kind of ['order', 'reserve'] as const) {
        const action = detected.get(kind);
        if (action) {
          items.push({
            key: action.kind,
            icon: WEBSITE_ACTION_ICONS[kind],
            label: WEBSITE_ACTION_LABELS[kind],
            onPress: () => openActionUrl(action.url, WEBSITE_ACTION_LABELS[kind]),
          });
        }
      }
    }
    const detectedMenu = detected.get('menu');
    if (detectedMenu) {
      items.push({
        key: 'menu',
        icon: WEBSITE_ACTION_ICONS.menu,
        label: WEBSITE_ACTION_LABELS.menu,
        onPress: () => openActionUrl(detectedMenu.url, WEBSITE_ACTION_LABELS.menu),
      });
    } else if (parsed?.menuUrl) {
      items.push({
        key: 'menu',
        icon: WEBSITE_ACTION_ICONS.menu,
        label: 'Menu',
        onPress: handleMenu,
      });
    }

    // Only surface Street View when imagery actually exists. A pinned thumbnail
    // is the entry when a preview is available; otherwise the pill is.
    if (streetViewFound && !streetViewThumb) {
      items.push({
        key: 'streetview',
        icon: 'camera-outline',
        label: 'Street View',
        onPress: handleStreetView,
      });
    }
    items.push({
      key: 'save',
      icon: 'bookmark-outline',
      label: 'Save',
      onPress: () => setShowSaveSheet(true),
    });
    items.push({
      key: 'reviews',
      icon: 'star-outline',
      label:
        detailsTarget && detailsTarget.reviewCount > 0
          ? `Reviews (${detailsTarget.reviewCount})`
          : 'Reviews',
      onPress: () => {
        void handleOpenDetails();
      },
    });
    return items;
  }, [
    parsed?.phone,
    parsed?.website,
    parsed?.menuUrl,
    cardPoi,
    websiteActions,
    streetViewThumb,
    streetViewFound,
    handleDirections,
    handlePhone,
    handleWebsite,
    handleMenu,
    handleStreetView,
    handleOpenDetails,
    detailsTarget,
    openActionUrl,
  ]);

  return (
    <>
      {/* The hidden ratings browser must live outside the sheet's animated,
          clipped subtree — see HiddenRatingsBrowserHost for why. */}
      <HiddenRatingsBrowserHost />
      <BottomSheet
        visible={!!selectedPoi}
        onClose={() => setSelectedPoi(null)}
        snapPoints={POI_SHEET_SNAPS}
        snapIndex={snapIndex}
        onSnapChange={setSnapIndex}
        showBackdrop={false}
        surfaceStyle={styles.sheetSurface}
        testID="poi-info-sheet"
      >
        <View style={[styles.cardGlass, { paddingBottom: insets.bottom }]}>
          {/* Share/close with the name centered between them (Apple Maps-style).
            The sheet's own handle sits above this row. */}
          {cardPoi && (
            <View style={styles.actionRow}>
              <TouchableOpacity
                onPress={handleShare}
                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                accessibilityLabel="Share place"
                accessibilityRole="button"
              >
                <GlassView material="clear" isInteractive style={styles.closeCircle}>
                  <Ionicons name="share-outline" size={18} color={subtextColor} />
                </GlassView>
              </TouchableOpacity>
              <View style={styles.topTitle}>
                <Text
                  style={[styles.name, { color: textColor }]}
                  numberOfLines={1}
                  accessibilityRole="header"
                  accessibilityLabel={poiDisplayName}
                >
                  {poiDisplayName}
                </Text>
                {cuisineOrigins.length > 0 && (
                  <View style={styles.cuisineRow}>
                    {cuisineOrigins.map((origin) => (
                      <View
                        key={origin.countryCode}
                        style={[
                          styles.cuisinePill,
                          {
                            backgroundColor: isDark ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.06)',
                            borderColor,
                          },
                        ]}
                        accessible
                        accessibilityRole="text"
                        accessibilityLabel={`Cuisine from ${origin.countryName}, according to the restaurant's website`}
                      >
                        <Text style={[styles.cuisinePillText, { color: textColor }]}>
                          {origin.flag} Cuisine: {origin.countryName}
                        </Text>
                      </View>
                    ))}
                  </View>
                )}
                <Text style={[styles.categoryLabel, { color: subtextColor }]} numberOfLines={1}>
                  {category
                    ? enrichedData?.poiCategory
                      ? formatPoiCategory(enrichedData.poiCategory)
                      : capitalise(cardPoi.subtype)
                    : capitalise(String(cardPoi.type))}
                  {parsed?.cuisine ? ` · ${parsed.cuisine}` : ''}
                  {parsed?.stars ? ` · ${parsed.stars}` : ''}
                </Text>
                {openingStatus.open !== null && (
                  <TouchableOpacity
                    onPress={scrollToHours}
                    hitSlop={{ top: 8, bottom: 8, left: 12, right: 12 }}
                    accessibilityRole="button"
                    accessibilityLabel={`${openingStatus.open ? 'Open' : 'Closed'}. Show opening hours`}
                    testID="opening-status-label"
                  >
                    <Text
                      style={[
                        styles.openStatusLabel,
                        { color: openingStatus.open ? colors.success : colors.error },
                      ]}
                    >
                      {openingStatus.open ? 'Open' : 'Closed'}
                    </Text>
                  </TouchableOpacity>
                )}
              </View>
              <TouchableOpacity
                onPress={() => setSelectedPoi(null)}
                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                accessibilityLabel="Close place details"
                accessibilityRole="button"
              >
                <GlassView material="clear" isInteractive style={styles.closeCircle}>
                  <Ionicons name="close" size={18} color={subtextColor} />
                </GlassView>
              </TouchableOpacity>
            </View>
          )}

          {/* Street-level preview now floats over the map (StreetViewThumbOverlay). */}

          {cardPoi && parsed && category && (
            <ScrollView
              ref={scrollRef}
              style={styles.scroll}
              contentContainerStyle={styles.scrollContent}
              showsVerticalScrollIndicator={false}
              scrollEnabled
            >
              {/* ── Hero image ────────────────────────────────────────────── */}
              {parsed.imageUrl && (
                <Image
                  source={{ uri: parsed.imageUrl }}
                  style={styles.heroImage}
                  resizeMode="cover"
                />
              )}

              {cachedAt != null && (
                <View
                  style={{
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 6,
                    paddingHorizontal: spacing.md,
                    paddingTop: spacing.sm,
                  }}
                  accessibilityRole="text"
                  accessibilityLabel="Showing cached place details, offline"
                >
                  <Ionicons name="cloud-offline-outline" size={13} color={subtextColor} />
                  <Text style={{ color: subtextColor, fontSize: 12 }}>
                    Offline · cached {new Date(cachedAt).toLocaleDateString()}
                  </Text>
                </View>
              )}

              {/* ── Action pill buttons (max 4 visible; the rest scroll) ───── */}
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={styles.actionsRow}
                contentContainerStyle={styles.actionsContent}
              >
                {actionItems.map((item) => (
                  <ActionPill
                    key={item.key}
                    icon={item.icon}
                    label={item.label}
                    width={actionPillWidth}
                    onPress={item.onPress}
                    color={item.primary ? pillPrimaryContent : pillSecondaryContent}
                    fillColor={item.primary ? pillPrimaryFill : pillSecondaryFill}
                    borderColor={item.primary ? pillPrimaryFill : pillSecondaryBorder}
                  />
                ))}
              </ScrollView>

              {/* ── Match score: how well this place fits the user's tastes ── */}
              {match.hasScore && match.result ? (
                <View style={styles.matchBlock}>
                  <View style={styles.matchBadgeRow}>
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
                </View>
              ) : null}

              {/* ── Reviews: Mangrove + TripAdvisor + Yelp aggregates ─────── */}
              <ExternalRatingsSection
                poi={cardPoi}
                enrichedFormattedAddress={enrichedData?.formattedAddress ?? null}
                website={parsed.website}
                onWriteReview={handleWriteReview}
                onOpenMangrove={handleWriteReview}
                onHours={handleProviderHours}
                enabled={heavySectionsEnabled}
              />

              {/* ── Photos: POI website + open-licensed supplements (Wikimedia) ── */}
              <PlaceMediaCarousel
                lat={cardPoi.lat}
                lng={cardPoi.lng}
                name={cardPoi.name}
                osmId={String(cardPoi.id)}
                websiteUrl={parsed.website}
                tags={cardPoi.tags}
                resetKey={cardPoi.id}
                online={isOnline}
                enabled={heavySectionsEnabled}
                onWebsiteResolved={handleWebsiteResolved}
              />

              {/* ── Opening hours: Sunday→Saturday table ──────────────────── */}
              {formattedHours && (
                <GlassView
                  material="regular"
                  testID="opening-hours-section"
                  onLayout={(event) => {
                    hoursSectionYRef.current = event.nativeEvent.layout.y;
                  }}
                  style={[styles.section, { borderColor }]}
                >
                  <View style={styles.hoursHeader}>
                    <Ionicons name="time-outline" size={17} color={subtextColor} />
                    <Text style={[styles.hoursTitle, { color: textColor }]}>Opening hours</Text>
                  </View>
                  <View style={[styles.hoursDivider, { backgroundColor: borderColor }]} />
                  {formattedHours.map((row) => (
                    <View key={row.day} style={styles.hoursRow}>
                      <Text
                        style={[
                          styles.hoursDay,
                          { color: textColor, fontWeight: row.isToday ? '700' : '500' },
                        ]}
                      >
                        {row.day}
                      </Text>
                      <Text
                        style={[
                          styles.hoursHours,
                          { color: textColor, fontWeight: row.isToday ? '700' : '500' },
                        ]}
                      >
                        {row.hours}
                      </Text>
                    </View>
                  ))}
                </GlassView>
              )}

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

              <RNModal
                visible={showSaveSheet}
                animationType="slide"
                presentationStyle="pageSheet"
                onRequestClose={() => setShowSaveSheet(false)}
              >
                {cardPoi && (
                  <SaveToListSheet
                    poiUuid={String(cardPoi.id)}
                    placeName={cardPoi.name}
                    lat={cardPoi.lat}
                    lng={cardPoi.lng}
                    address={parsed?.address ?? undefined}
                    category={cardPoi.subtype}
                    website={parsed?.website ?? undefined}
                    phone={parsed?.phone ?? undefined}
                    onDone={() => setShowSaveSheet(false)}
                  />
                )}
              </RNModal>

              {/* ── Description ───────────────────────────────────────────── */}
              {parsed.description && (
                <GlassView material="regular" style={[styles.section, { borderColor }]}>
                  <Text style={[styles.sectionDescription, { color: subtextColor }]}>
                    {parsed.description}
                  </Text>
                </GlassView>
              )}

              {/* ── EV charging: connectors, power, bays (Open Charge Map) ── */}
              {chargingData && <ChargingSection data={chargingData} />}

              {/* ── Info rows ─────────────────────────────────────────────── */}
              {infoRows.length > 0 && (
                <GlassView
                  material="regular"
                  style={[
                    styles.section,
                    {
                      borderRadius: borderRadius.lg,
                      overflow: 'hidden',
                    },
                  ]}
                >
                  {infoRows.map((row, i) => (
                    <InfoRow
                      key={i}
                      icon={row.icon}
                      label={row.label}
                      onPress={row.onPress}
                      iconColor={row.iconColor}
                      textColor={textColor}
                      subtextColor={subtextColor}
                      borderColor={borderColor}
                      isLast={i === infoRows.length - 1}
                    />
                  ))}
                </GlassView>
              )}

              {(parsed.facebook || parsed.instagram || parsed.twitter) && (
                <View style={styles.socialRow}>
                  {parsed.facebook && (
                    <TouchableOpacity onPress={handleFacebook}>
                      <GlassView material="regular" isInteractive style={styles.socialBtn}>
                        <Text style={[styles.socialLabel, { color: primary }]}>Facebook</Text>
                      </GlassView>
                    </TouchableOpacity>
                  )}
                  {parsed.instagram && (
                    <TouchableOpacity onPress={handleInstagram}>
                      <GlassView material="regular" isInteractive style={styles.socialBtn}>
                        <Text style={[styles.socialLabel, { color: primary }]}>Instagram</Text>
                      </GlassView>
                    </TouchableOpacity>
                  )}
                  {parsed.twitter && (
                    <TouchableOpacity
                      onPress={() =>
                        void openInAppBrowser(
                          parsed.twitter!.startsWith('http')
                            ? parsed.twitter!
                            : `https://twitter.com/${parsed.twitter}`,
                        )
                      }
                    >
                      <GlassView material="regular" isInteractive style={styles.socialBtn}>
                        <Text style={[styles.socialLabel, { color: primary }]}>X / Twitter</Text>
                      </GlassView>
                    </TouchableOpacity>
                  )}
                </View>
              )}

              {/* ── Note ──────────────────────────────────────────────────── */}
              {parsed.note && (
                <GlassView material="regular" style={styles.noteBox}>
                  <Ionicons
                    name="information-circle-outline"
                    size={15}
                    color={subtextColor}
                    style={{ marginTop: 1 }}
                  />
                  <Text style={[styles.noteText, { color: subtextColor }]}>{parsed.note}</Text>
                </GlassView>
              )}

              {/* ── Update Place Info (OSM edit) ────────────────────────
                Shown for every place: an OSM node edits directly, while an
                Overture/saved/geocode place has its OSM element resolved on
                tap (and is offered for creation when it isn't mapped). */}
              {selectedPoi && (
                <TouchableOpacity
                  activeOpacity={0.7}
                  disabled={resolvingOsm}
                  onPress={() => {
                    void handleUpdatePlaceInfo();
                  }}
                >
                  <GlassView material="regular" isInteractive style={styles.updatePlaceBtn}>
                    {resolvingOsm ? (
                      <ActivityIndicator size="small" color={primary} />
                    ) : (
                      <Ionicons name="create-outline" size={18} color={primary} />
                    )}
                    <Text style={[styles.updatePlaceBtnText, { color: primary }]}>
                      {resolvingOsm ? 'Checking OpenStreetMap…' : 'Update Place Info'}
                    </Text>
                  </GlassView>
                </TouchableOpacity>
              )}

              {/* ── Add to OpenStreetMap (Overture POI) ─────────────────
                Hidden when auto-seeding is active (signed in + contributions
                enabled); shown otherwise as the manual/login fallback. */}
              {selectedPoi &&
                selectedPoi.id <= 0 &&
                selectedPoi.tags['polaris:source'] === 'overture' &&
                !canAutoSeedOsm && (
                  <TouchableOpacity
                    style={styles.osmAddBtn}
                    activeOpacity={0.7}
                    onPress={handleAddToOsm}
                  >
                    <Ionicons name="add-circle-outline" size={18} color="#fff" />
                    <Text style={styles.osmAddBtnText}>Add to OpenStreetMap</Text>
                  </TouchableOpacity>
                )}
            </ScrollView>
          )}
        </View>
      </BottomSheet>
    </>
  );
}

const styles = StyleSheet.create({
  // The shared BottomSheet provides the surface; the card draws its own glass.
  sheetSurface: {
    backgroundColor: 'transparent',
    paddingBottom: 0,
    borderTopLeftRadius: borderRadius.sheet,
    borderTopRightRadius: borderRadius.sheet,
  },
  cardGlass: {
    ...StyleSheet.absoluteFill,
    borderTopLeftRadius: borderRadius.sheet,
    borderTopRightRadius: borderRadius.sheet,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.md,
  },
  topTitle: {
    flex: 1,
    alignItems: 'center',
    minWidth: 0,
    paddingHorizontal: spacing.xs,
  },
  closeCircle: {
    width: 36,
    height: 36,
    borderRadius: borderRadius.control,
    borderCurve: 'continuous',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingBottom: spacing.xxl,
  },
  heroImage: {
    width: '100%',
    height: 160,
    marginBottom: spacing.md,
    borderRadius: borderRadius.md,
    borderCurve: 'continuous',
  },
  name: {
    fontSize: 20,
    fontWeight: '700' as const,
    lineHeight: 26,
    textAlign: 'center',
  },
  categoryLabel: {
    ...typography.bodySmall,
    textAlign: 'center',
    marginTop: 1,
  },
  openStatusLabel: {
    fontSize: 14,
    fontWeight: '700' as const,
    marginTop: 3,
  },
  hoursHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
    paddingBottom: spacing.sm,
  },
  hoursTitle: {
    fontSize: 16,
    fontWeight: '600' as const,
    lineHeight: 22,
  },
  hoursDivider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: spacing.md,
    opacity: 0.6,
  },
  hoursRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: spacing.md,
    paddingVertical: 7,
  },
  hoursDay: {
    width: 112,
    fontSize: 15,
    lineHeight: 21,
  },
  hoursHours: {
    flex: 1,
    fontSize: 15,
    lineHeight: 21,
  },
  cuisineRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 4,
    marginTop: 4,
  },
  cuisinePill: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: borderRadius.round,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  cuisinePillText: {
    fontSize: 14,
    fontWeight: '600' as const,
  },
  actionsRow: {
    marginBottom: spacing.md,
  },
  matchBlock: {
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.sm,
  },
  matchBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    flexWrap: 'wrap',
  },
  actionsContent: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
  },
  section: {
    marginHorizontal: spacing.md,
    marginBottom: spacing.md,
    borderRadius: borderRadius.card,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  // ── Charging station: connectors & power ─────────────────────────────────
  chargeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.md,
    paddingBottom: spacing.sm,
  },
  chargeTitle: {
    flex: 1,
    fontSize: 16,
    fontWeight: '600' as const,
    lineHeight: 22,
  },
  chargeMaxPower: {
    ...typography.caption,
  },
  chargeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  chargeIconWrap: {
    width: 36,
    height: 36,
    borderRadius: borderRadius.control,
    borderCurve: 'continuous',
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chargeConnectorInfo: {
    flex: 1,
    minWidth: 0,
  },
  chargeConnectorName: {
    fontSize: 15,
    fontWeight: '600' as const,
    lineHeight: 20,
  },
  chargeConnectorMeta: {
    ...typography.caption,
  },
  chargePower: {
    alignItems: 'flex-end',
  },
  chargePowerValue: {
    fontSize: 26,
    fontWeight: '700' as const,
    lineHeight: 30,
  },
  chargePowerUnit: {
    ...typography.caption,
  },
  chargeNote: {
    paddingHorizontal: 14,
    paddingBottom: 12,
    fontSize: 11,
    lineHeight: 15,
  },
  chargeFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  chargeFooterText: {
    ...typography.caption,
  },
  sectionDescription: {
    ...typography.bodySmall,
    lineHeight: 20,
    fontStyle: 'italic',
    paddingVertical: spacing.sm,
  },
  socialRow: {
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    marginBottom: spacing.md,
    flexWrap: 'wrap',
  },
  socialBtn: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: borderRadius.round,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  socialLabel: {
    ...typography.label,
  },
  noteBox: {
    flexDirection: 'row',
    gap: spacing.sm,
    marginHorizontal: spacing.md,
    marginBottom: spacing.md,
    padding: spacing.sm,
    borderRadius: borderRadius.md,
    borderCurve: 'continuous',
    alignItems: 'flex-start',
    overflow: 'hidden',
  },
  noteText: {
    ...typography.caption,
    flex: 1,
    lineHeight: 18,
  },
  updatePlaceBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.md,
    marginBottom: spacing.md,
    paddingVertical: 14,
    borderRadius: borderRadius.lg,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  updatePlaceBtnText: {
    fontSize: 15,
    fontWeight: '600',
  },
  osmAddBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    marginHorizontal: spacing.md,
    marginBottom: spacing.md,
    paddingVertical: 14,
    borderRadius: borderRadius.lg,
    borderCurve: 'continuous',
    backgroundColor: '#7EBC6F',
  },
  osmAddBtnText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
  },
});
