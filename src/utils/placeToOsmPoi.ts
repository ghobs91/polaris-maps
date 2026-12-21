import type { OsmPoi } from '../services/poi/osmFetcher';
import type { Place } from '../models/poi';
import type { SavedPlace } from '../models/placeList';
import { extractCuisinesFromText } from '../services/poi/categoryResolver';

/**
 * Derive OSM-style cuisine tags from Overture's taxonomy labels so cuisine
 * searches (e.g. "pizza") can recognize places like "Calda Pizzeria" whose
 * display-category mapping is just `restaurant`.
 */
function addTaxonomyCuisines(place: Place, tags: Record<string, string>): void {
  const taxonomy = place.taxonomy;
  if (!taxonomy) return;

  const cuisines = new Set<string>();
  const labels = [
    taxonomy.primary,
    taxonomy.basicCategory,
    ...(taxonomy.alternates ?? []),
    ...(taxonomy.hierarchy ?? []),
  ];
  for (const label of labels) {
    if (!label) continue;
    for (const cuisine of extractCuisinesFromText(label)) cuisines.add(cuisine);
  }

  if (cuisines.size > 0) tags['cuisine'] = Array.from(cuisines).join(';');
}

/**
 * Category → OSM tag type/subtype mapping for rendering in POILayer.
 *
 * Exported so the match-score module can build the inverse (OSM type/subtype →
 * category) from the same table instead of keeping a second list in sync.
 */
export const CATEGORY_TO_OSM: Record<string, { type: string; subtype: string }> = {
  restaurant: { type: 'amenity', subtype: 'restaurant' },
  cafe: { type: 'amenity', subtype: 'cafe' },
  bar: { type: 'amenity', subtype: 'bar' },
  bakery: { type: 'shop', subtype: 'bakery' },
  fast_food: { type: 'amenity', subtype: 'fast_food' },
  deli: { type: 'shop', subtype: 'deli' },
  grocery: { type: 'shop', subtype: 'greengrocer' },
  supermarket: { type: 'shop', subtype: 'supermarket' },
  convenience: { type: 'shop', subtype: 'convenience' },
  pharmacy: { type: 'amenity', subtype: 'pharmacy' },
  hospital: { type: 'amenity', subtype: 'hospital' },
  clinic: { type: 'amenity', subtype: 'clinic' },
  dentist: { type: 'amenity', subtype: 'dentist' },
  bank: { type: 'amenity', subtype: 'bank' },
  atm: { type: 'amenity', subtype: 'atm' },
  post_office: { type: 'amenity', subtype: 'post_office' },
  gas_station: { type: 'amenity', subtype: 'fuel' },
  ev_charging: { type: 'amenity', subtype: 'charging_station' },
  parking: { type: 'amenity', subtype: 'parking' },
  hotel: { type: 'tourism', subtype: 'hotel' },
  hostel: { type: 'tourism', subtype: 'hostel' },
  campground: { type: 'tourism', subtype: 'camp_site' },
  school: { type: 'amenity', subtype: 'school' },
  university: { type: 'amenity', subtype: 'university' },
  library: { type: 'amenity', subtype: 'library' },
  gym: { type: 'leisure', subtype: 'fitness_centre' },
  park: { type: 'leisure', subtype: 'park' },
  playground: { type: 'leisure', subtype: 'playground' },
  swimming_pool: { type: 'leisure', subtype: 'swimming_pool' },
  cinema: { type: 'amenity', subtype: 'cinema' },
  museum: { type: 'tourism', subtype: 'museum' },
  theater: { type: 'amenity', subtype: 'theatre' },
  clothing: { type: 'shop', subtype: 'clothes' },
  electronics: { type: 'shop', subtype: 'electronics' },
  hardware: { type: 'shop', subtype: 'hardware' },
  bookstore: { type: 'shop', subtype: 'books' },
  hair_salon: { type: 'shop', subtype: 'hairdresser' },
  laundry: { type: 'shop', subtype: 'laundry' },
  car_repair: { type: 'shop', subtype: 'car_repair' },
  car_wash: { type: 'amenity', subtype: 'car_wash' },
  police: { type: 'amenity', subtype: 'police' },
  fire_station: { type: 'amenity', subtype: 'fire_station' },
  government: { type: 'amenity', subtype: 'townhall' },
  place_of_worship: { type: 'amenity', subtype: 'place_of_worship' },
  cemetery: { type: 'amenity', subtype: 'grave_yard' },
  airport: { type: 'amenity', subtype: 'airport' },
  bus_station: { type: 'amenity', subtype: 'bus_station' },
  train_station: { type: 'amenity', subtype: 'train_station' },
  beach: { type: 'leisure', subtype: 'beach' },
  mountain: { type: 'tourism', subtype: 'viewpoint' },
  viewpoint: { type: 'tourism', subtype: 'viewpoint' },
  other: { type: 'amenity', subtype: 'place' },
};

/**
 * True when a rendered POI carries a real OSM *node* id.
 *
 * `fetchOsmPois` yields Overpass nodes and ways with their true OSM ids (ways
 * are tagged `polaris:osmType=way`), Nominatim POIs are rendered with their
 * Nominatim `place_id` (a different id space), and Overture/saved places get
 * synthetic negative ids — only a genuine node id may be handed to the editor.
 */
export function isOsmNodePoi(poi: Pick<OsmPoi, 'id' | 'tags'>): boolean {
  return (
    poi.id > 0 &&
    poi.tags['polaris:source'] !== 'nominatim' &&
    poi.tags['polaris:osmType'] !== 'way'
  );
}

/**
 * Convert a Polaris Place (from SQLite, e.g. Overture-sourced) to the
 * OsmPoi format used by the map's POILayer and POIInfoCard.
 *
 * Uses a large negative ID space to avoid collision with real OSM IDs.
 */
export function placeToOsmPoi(place: Place): OsmPoi {
  const mapping = CATEGORY_TO_OSM[place.category] ?? CATEGORY_TO_OSM.other;

  const tags: Record<string, string> = {
    name: place.name,
    [mapping.type]: mapping.subtype,
    'polaris:source': place.source,
    'polaris:uuid': place.uuid,
  };

  if (place.phone) tags['phone'] = place.phone;
  if (place.website) tags['website'] = place.website;
  if (place.tripadvisor) tags['polaris:tripadvisor'] = place.tripadvisor;
  if (place.yelp) tags['polaris:yelp'] = place.yelp;
  if (place.hours) tags['opening_hours'] = place.hours;
  if (place.brandWikidata) tags['brand:wikidata'] = place.brandWikidata;
  if (place.addressStreet) tags['addr:street'] = place.addressStreet;
  if (place.addressCity) tags['addr:city'] = place.addressCity;
  if (place.addressState) tags['addr:state'] = place.addressState;
  if (place.addressPostcode) tags['addr:postcode'] = place.addressPostcode;
  addTaxonomyCuisines(place, tags);

  // Use a hash of the UUID as a numeric ID (negative to avoid OSM collision)
  let hash = 0;
  for (let i = 0; i < place.uuid.length; i++) {
    hash = ((hash << 5) - hash + place.uuid.charCodeAt(i)) | 0;
  }

  return {
    id: -(Math.abs(hash) + 1),
    lat: place.lat,
    lng: place.lng,
    name: place.name,
    type: mapping.type,
    subtype: mapping.subtype,
    tags,
  };
}

/**
 * Convert a Place (Overture/community) to a flat OSM tag map suitable for
 * submitting to OpenStreetMap.
 *
 * Only tags that are meaningful in OSM-land are included: name, a
 * category-mapped primary tag (amenity/shop/tourism/leisure), brand, contact
 * details, opening_hours, and address parts.
 *
 * When the category falls through to the 'other' fallback, NO primary tag
 * is emitted — "amenity=place" is not a valid OSM tag and submitting it
 * would be harmful.  A POI with only name + metadata is better than one
 * with a fabricated primary tag.
 *
 * Internal Polaris keys (polaris:*) are never included in the output.
 */
export function placeToOsmTags(place: Place): Record<string, string> {
  const mapping = CATEGORY_TO_OSM[place.category];
  const tags: Record<string, string> = {
    name: place.name,
  };

  // Only include a primary OSM tag when we have a non-'other' mapping.
  // The 'other' fallback produces "amenity=place" which is not valid OSM.
  if (mapping && mapping !== CATEGORY_TO_OSM.other) {
    tags[mapping.type] = mapping.subtype;
  }

  if (place.brandName) tags['brand'] = place.brandName;
  if (place.brandWikidata) tags['brand:wikidata'] = place.brandWikidata;
  if (place.phone) tags['phone'] = place.phone;
  if (place.website) tags['website'] = place.website;
  if (place.emails && place.emails.length > 0) tags['email'] = place.emails[0];
  if (place.hours) tags['opening_hours'] = place.hours;
  // Overture `freeform` is an unstructured address line, so it maps to
  // `addr:full` (using addr:street would mislabel city / state / postcode).
  if (place.addressStreet) tags['addr:full'] = place.addressStreet;
  if (place.addressCity) tags['addr:city'] = place.addressCity;
  if (place.addressState) tags['addr:state'] = place.addressState;
  if (place.addressPostcode) tags['addr:postcode'] = place.addressPostcode;
  if (place.addressCountry) tags['addr:country'] = place.addressCountry;
  addTaxonomyCuisines(place, tags);

  return tags;
}

/**
 * Build a submission-ready OSM tag map from a rendered `OsmPoi`.
 *
 * Used as a fallback when the underlying Place can't be resolved (e.g. a
 * live-viewport Overture POI that hasn't been cached locally). Drops
 * Polaris-internal keys and the invalid `amenity=place` fallback so the
 * result matches `placeToOsmTags` for the tags the card renders.
 */
export function osmTagsFromPoi(poi: OsmPoi): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const [k, v] of Object.entries(poi.tags)) {
    if (k.startsWith('polaris:')) continue;
    if (k === 'amenity' && v === 'place') continue;
    tags[k] = v;
  }

  if (!tags['name'] && poi.name) tags['name'] = poi.name;

  // Ensure a valid primary tag when the rendered tags omitted one.
  if (
    poi.type &&
    poi.subtype &&
    !(poi.type === 'amenity' && poi.subtype === 'place') &&
    tags[poi.type] === undefined
  ) {
    tags[poi.type] = poi.subtype;
  }

  return tags;
}

/**
 * Convert a SavedPlace (from the user's saved lists) to the OsmPoi format
 * used by POILayer and POIInfoCard, so tapping a saved place shows the
 * full place card rather than just a pin.
 */
export function savedPlaceToOsmPoi(place: SavedPlace): OsmPoi {
  const mapping = CATEGORY_TO_OSM[place.category ?? ''] ?? CATEGORY_TO_OSM.other;

  const tags: Record<string, string> = {
    name: place.name,
    [mapping.type]: mapping.subtype,
    'polaris:source': 'saved',
  };

  if (place.phone) tags['phone'] = place.phone;
  if (place.website) tags['website'] = place.website;
  // Store full formatted address in addr:street so buildAddress() renders it
  if (place.address) tags['addr:street'] = place.address;

  let hash = 0;
  for (let i = 0; i < place.id.length; i++) {
    hash = ((hash << 5) - hash + place.id.charCodeAt(i)) | 0;
  }

  return {
    id: -(Math.abs(hash) + 1),
    lat: place.lat,
    lng: place.lng,
    name: place.name,
    type: mapping.type,
    subtype: mapping.subtype,
    tags,
  };
}
