/**
 * Place attribute extraction for the match score.
 *
 * Everything here is a reading of data the place actually carries. A tag the
 * place does not have becomes `null` ("unknown"), never `false`: the scorer
 * skips unknown facets instead of treating a thin record as a bad fit.
 *
 * The only derived value is `quickService`, which is a restatement of the OSM
 * category (`amenity=fast_food`), not a guess about service speed.
 */

import type { OsmPoi } from '../poi/osmFetcher';
import type { Place } from '../../models/poi';
import { CATEGORY_TO_OSM } from '../../utils/placeToOsmPoi';
import { parseCuisineTag } from './cuisines';

export interface DietSupport {
  vegan: boolean | null;
  vegetarian: boolean | null;
  gluten_free: boolean | null;
  halal: boolean | null;
  kosher: boolean | null;
  lactose_free: boolean | null;
}

export interface PlaceMatchAttributes {
  /** Internal `PlaceCategory` the values describe. */
  category: string;
  cuisines: string[] | null;
  priceLevel: number | null;
  diets: DietSupport;
  outdoorSeating: boolean | null;
  takeaway: boolean | null;
  delivery: boolean | null;
  reservation: boolean | null;
  wifi: boolean | null;
  wheelchairAccessible: boolean | null;
  dogFriendly: boolean | null;
  playground: boolean | null;
  organic: boolean | null;
  bulkPurchase: boolean | null;
  opens24h: boolean | null;
  /** Read from `opening_hours`: closes at 22:00 or later, or runs past midnight. */
  opensLate: boolean | null;
  /** Read from `payment:*`: a card is accepted, or the place says cash only. */
  cardPayment: boolean | null;
  stars: number | null;
  capacity: number | null;
  /** True for `amenity=fast_food` style categories; false for table service. */
  quickService: boolean | null;
  /** Number of source tags the values were read from (diagnostics). */
  tagCount: number;
}

const TABLE_SERVICE_CATEGORIES = new Set(['restaurant', 'cafe', 'bar', 'bakery', 'deli']);

/**
 * Opening hours that run into the evening or past midnight.
 *
 * Deliberately a reading of the tag, not a guess from the restaurant category:
 * a place without `opening_hours` stays unknown. Handles the two forms that
 * appear in practice — `Mo-Su 11:00-22:00` and a past-midnight close such as
 * `Fr-Sa 18:00-02:00` — plus `24/7`.
 */
function readOpensLate(openingHours: string): boolean | null {
  if (openingHours.trim() === '') return null;
  if (/(^|\s)24\s*\/\s*7(\s|$)/.test(openingHours)) return true;
  const closes = [...openingHours.matchAll(/-\s*(\d{1,2}):(\d{2})/g)];
  if (closes.length === 0) return null;
  return closes.some(([, hours]) => {
    const hour = Number(hours);
    // 22:00 or later, or a close after midnight (00:00-04:59).
    return hour >= 22 || hour <= 4;
  });
}

const CARD_PAYMENT_TAGS = [
  'payment:credit_cards',
  'payment:debit_cards',
  'payment:contactless',
  'payment:cards',
];

/** Card acceptance, or an explicit cash-only place. `null` when untagged. */
function readCardPayment(tags: Record<string, string>): boolean | null {
  for (const key of CARD_PAYMENT_TAGS) {
    const value = tags[key]?.trim().toLowerCase();
    if (value === 'yes' || value === 'accepted') return true;
    if (value === 'no' || value === 'not_accepted') continue;
  }
  const cash = tags['payment:cash']?.trim().toLowerCase();
  if (cash === 'only' || cash === 'yes') {
    const card = CARD_PAYMENT_TAGS.some((key) => tags[key]?.trim().toLowerCase() === 'yes');
    return card ? true : false;
  }
  if (tags['payment:none']?.trim().toLowerCase() === 'yes') return false;
  return null;
}

const OSM_CATEGORY_BY_KEY = new Map<string, string>();
for (const [category, osm] of Object.entries(CATEGORY_TO_OSM)) {
  const key = `${osm.type}/${osm.subtype}`;
  if (!OSM_CATEGORY_BY_KEY.has(key)) OSM_CATEGORY_BY_KEY.set(key, category);
}
// `tourism=viewpoint` maps to both `mountain` and `viewpoint`; neither is a
// match domain, but resolve it to the more common label for display.
OSM_CATEGORY_BY_KEY.set('tourism/viewpoint', 'viewpoint');

/** Map an OSM `type`/`subtype` pair onto the app's internal `PlaceCategory`. */
export function categoryFromOsm(type: string | undefined, subtype: string | undefined): string {
  if (!type || !subtype) return 'other';
  return OSM_CATEGORY_BY_KEY.get(`${type}/${subtype}`) ?? 'other';
}

function readTriState(
  raw: string | undefined,
  truthy: readonly string[],
  falsy: readonly string[] = ['no'],
): boolean | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  if (truthy.includes(value)) return true;
  if (falsy.includes(value)) return false;
  return null;
}

function readDiet(tags: Record<string, string>, diet: string): boolean | null {
  const raw = tags[`diet:${diet}`];
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  if (value === 'no') return false;
  if (value === 'yes' || value === 'only' || value === 'limited') return true;
  return null;
}

function readNumber(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Number.parseFloat(raw.replace(/[^0-9.]/g, ''));
  return Number.isFinite(parsed) ? parsed : null;
}

function readPriceLevel(raw: string | undefined): number | null {
  const level = readNumber(raw);
  if (level == null || level < 1) return null;
  return Math.min(4, Math.round(level));
}

function readQuickService(category: string): boolean | null {
  if (category === 'fast_food') return true;
  if (TABLE_SERVICE_CATEGORIES.has(category)) return false;
  return null;
}

/** Primary OSM tag namespaces, in the order the app prefers them. */
const PRIMARY_TAG_KEYS = ['amenity', 'shop', 'tourism', 'leisure', 'office', 'healthcare', 'craft'];

function primaryFromTags(tags: Record<string, string>): { type?: string; subtype?: string } {
  for (const key of PRIMARY_TAG_KEYS) {
    const value = tags[key];
    if (value) return { type: key, subtype: value };
  }
  return {};
}

const EMPTY_DIETS: DietSupport = {
  vegan: null,
  vegetarian: null,
  gluten_free: null,
  halal: null,
  kosher: null,
  lactose_free: null,
};

/** Attributes for a place with no tag data at all (only its category known). */
export function emptyMatchAttributes(category: string): PlaceMatchAttributes {
  return {
    category,
    cuisines: null,
    priceLevel: null,
    diets: { ...EMPTY_DIETS },
    outdoorSeating: null,
    takeaway: null,
    delivery: null,
    reservation: null,
    wifi: null,
    wheelchairAccessible: null,
    dogFriendly: null,
    playground: null,
    organic: null,
    bulkPurchase: null,
    opens24h: null,
    opensLate: null,
    cardPayment: null,
    stars: null,
    capacity: null,
    quickService: readQuickService(category),
    tagCount: 0,
  };
}

/**
 * Build match attributes from an OSM tag map.
 *
 * `category` wins when supplied; otherwise it is derived from `type`/`subtype`.
 */
export function attributesFromOsmTags(
  tags: Record<string, string>,
  options: { type?: string; subtype?: string; category?: string } = {},
): PlaceMatchAttributes {
  const primary = primaryFromTags(tags);
  const category =
    options.category ??
    categoryFromOsm(options.type ?? primary.type, options.subtype ?? primary.subtype);
  const openingHours = tags['opening_hours'] ?? '';
  const wifiRaw = tags['wifi'] ?? tags['internet_access'];
  const vegan = readDiet(tags, 'vegan');
  const vegetarianTagged = readDiet(tags, 'vegetarian');

  return {
    category,
    cuisines: parseCuisineTag(tags['cuisine']),
    priceLevel: readPriceLevel(tags['price_level']),
    diets: {
      vegan,
      // A vegan kitchen is a vegetarian one, whether or not it says so.
      vegetarian: vegetarianTagged ?? (vegan === true ? true : null),
      gluten_free: readDiet(tags, 'gluten_free'),
      halal: readDiet(tags, 'halal'),
      kosher: readDiet(tags, 'kosher'),
      lactose_free: readDiet(tags, 'lactose_free'),
    },
    outdoorSeating: readTriState(tags['outdoor_seating'], ['yes']),
    takeaway: readTriState(tags['takeaway'], ['yes', 'only']),
    delivery: readTriState(tags['delivery'], ['yes', 'only']),
    reservation: readTriState(tags['reservation'], ['yes', 'required']),
    wifi: readTriState(wifiRaw, ['yes', 'wlan', 'wifi', 'free', 'public']),
    wheelchairAccessible: readTriState(tags['wheelchair'], ['yes', 'designated', 'limited']),
    dogFriendly: readTriState(tags['dog'], ['yes', 'leashed']),
    playground:
      readTriState(tags['playground'], ['yes']) ??
      (options.subtype === 'playground' || category === 'playground' ? true : null),
    organic: readTriState(tags['organic'], ['yes', 'only']),
    bulkPurchase: readTriState(tags['bulk_purchase'], ['yes']),
    opens24h: /(^|\s)24\s*\/\s*7(\s|$)/.test(openingHours) ? true : null,
    opensLate: readOpensLate(openingHours),
    cardPayment: readCardPayment(tags),
    stars: readNumber(tags['stars']),
    capacity: readNumber(tags['capacity']),
    quickService: readQuickService(category),
    tagCount: Object.keys(tags).length,
  };
}

/** Build match attributes from a rendered map POI (which carries full tags). */
export function attributesFromOsmPoi(poi: OsmPoi): PlaceMatchAttributes {
  return attributesFromOsmTags(poi.tags, {
    type: poi.type,
    subtype: poi.subtype,
  });
}

/**
 * Build match attributes from a SQLite `Place`.
 *
 * `Place` has no cuisine/price/amenity columns, so this yields category-only
 * attributes — enough to know the domain, but the scorer will report low
 * coverage and hide a score rather than invent one.
 */
export function attributesFromPlace(place: Pick<Place, 'category'>): PlaceMatchAttributes {
  return emptyMatchAttributes(place.category);
}
