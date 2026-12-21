export type PlaceStatus = 'open' | 'closed_temporarily' | 'closed_permanently';
export type PlaceSource = 'overture' | 'community';

export type PlaceCategory =
  | 'restaurant'
  | 'cafe'
  | 'bar'
  | 'bakery'
  | 'fast_food'
  | 'grocery'
  | 'supermarket'
  | 'convenience'
  | 'pharmacy'
  | 'hospital'
  | 'clinic'
  | 'dentist'
  | 'bank'
  | 'atm'
  | 'post_office'
  | 'gas_station'
  | 'ev_charging'
  | 'parking'
  | 'hotel'
  | 'hostel'
  | 'campground'
  | 'school'
  | 'university'
  | 'library'
  | 'gym'
  | 'park'
  | 'playground'
  | 'swimming_pool'
  | 'cinema'
  | 'museum'
  | 'theater'
  | 'clothing'
  | 'electronics'
  | 'hardware'
  | 'bookstore'
  | 'hair_salon'
  | 'laundry'
  | 'car_repair'
  | 'car_wash'
  | 'deli'
  | 'police'
  | 'fire_station'
  | 'government'
  | 'place_of_worship'
  | 'cemetery'
  | 'airport'
  | 'bus_station'
  | 'train_station'
  | 'beach'
  | 'mountain'
  | 'viewpoint'
  | 'other';

export interface PlaceAddress {
  freeform?: string;
  locality?: string;
  region?: string;
  postcode?: string;
  country?: string;
}

/** Provenance / licence metadata retained from Overture `sources[]`. */
export interface PlaceSourceRecord {
  property?: string;
  dataset?: string;
  record_id?: string;
  update_time?: string;
  confidence?: number;
  license?: string;
  provider?: string;
  resource?: string;
  version?: string | number;
}

/** Full Overture Places Category (OPC) taxonomy for a place. */
export interface PlaceTaxonomy {
  primary?: string;
  hierarchy?: string[];
  alternates?: string[];
  basicCategory?: string;
}

export interface Place {
  uuid: string;
  name: string;
  category: PlaceCategory;
  lat: number;
  lng: number;
  geohash8: string;
  addressStreet?: string;
  addressCity?: string;
  addressState?: string;
  addressPostcode?: string;
  addressCountry?: string;
  /** All Overture addresses (primary flat fields mirror addresses[0]). */
  addresses?: PlaceAddress[];
  phone?: string;
  website?: string;
  /** All Overture phone numbers (primary `phone` mirrors phones[0]). */
  phones?: string[];
  /** All Overture websites (primary `website` mirrors websites[0]). */
  websites?: string[];
  socials?: string[]; // Social media URLs (Overture socials[])
  emails?: string[]; // Email addresses (Overture emails[])
  tripadvisor?: string; // TripAdvisor listing URL (external review source)
  yelp?: string; // Yelp listing URL (external review source)
  hours?: string; // JSON-encoded
  /** Alternate/localised names (names.common, names.rules, taxonomy.alternates). */
  altNames?: string[];
  taxonomy?: PlaceTaxonomy;
  /** Existence confidence from Overture, 0..1. */
  confidence?: number;
  /** Overture feature version. */
  overtureVersion?: number;
  sources?: PlaceSourceRecord[];
  brandWikidata?: string;
  brandName?: string; // Brand display name (Overture brand.names.primary)
  avgRating?: number;
  reviewCount?: number;
  status: PlaceStatus;
  source: PlaceSource;
  authorPubkey: string;
  signature: string;
  createdAt: number;
  updatedAt: number;
}

export const PLACE_CATEGORIES: PlaceCategory[] = [
  'restaurant',
  'cafe',
  'bar',
  'bakery',
  'fast_food',
  'grocery',
  'supermarket',
  'convenience',
  'pharmacy',
  'hospital',
  'clinic',
  'dentist',
  'bank',
  'atm',
  'post_office',
  'gas_station',
  'ev_charging',
  'parking',
  'hotel',
  'hostel',
  'campground',
  'school',
  'university',
  'library',
  'gym',
  'park',
  'playground',
  'swimming_pool',
  'cinema',
  'museum',
  'theater',
  'clothing',
  'electronics',
  'hardware',
  'bookstore',
  'hair_salon',
  'laundry',
  'car_repair',
  'car_wash',
  'deli',
  'police',
  'fire_station',
  'government',
  'place_of_worship',
  'cemetery',
  'airport',
  'bus_station',
  'train_station',
  'beach',
  'mountain',
  'viewpoint',
  'other',
];
