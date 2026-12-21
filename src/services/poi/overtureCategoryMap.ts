import type { PlaceCategory } from '../../models/poi';

/**
 * Mapping from the Overture Places Categories (OPC) taxonomy introduced in
 * schema v2.0.0 (2026-09) to Polaris `PlaceCategory`.
 *
 * The legacy `categories` property used ~600 plural/ambiguous labels, most of
 * which the legacy `CATEGORY_MAP` in `overtureFetcher.ts` already covers.
 * OPC uses ~2,300 singular category IDs under 13 L0 groups and 298 "basic"
 * categories. Rather than hard-code all 2,300 IDs, we combine:
 *   1. explicit overrides for basic categories whose meaning is not captured by
 *      a keyword,
 *   2. ordered keyword rules for the long tail (cuisines, store types, sports,
 *      medical specialties), and
 *   3. the legacy map (checked by the caller) for IDs that survived the rename.
 *
 * See https://docs.overturemaps.org/guides/places/taxonomy/
 * Taxonomy release 2026-10-21.0.
 */
export const OPC_CATEGORY_OVERRIDES: Record<string, PlaceCategory> = {
  // Food & drink
  food_and_drink: 'restaurant',
  casual_eatery: 'restaurant',
  food_service: 'restaurant',
  cafe: 'cafe',
  coffee_shop: 'cafe',
  fast_food_restaurant: 'fast_food',
  food_court: 'fast_food',
  food_truck_stand: 'fast_food',
  alcoholic_beverage_venue: 'bar',
  bar: 'bar',
  nightlife_venue: 'bar',
  dance_club: 'bar',
  delicatessen: 'deli',
  grocery_store: 'grocery',
  food_and_beverage_store: 'grocery',
  farmers_market: 'grocery',
  market: 'grocery',
  convenience_store: 'convenience',
  superstore: 'supermarket',
  warehouse_club_store: 'supermarket',
  department_store: 'supermarket',
  // Lodging
  lodging: 'hotel',
  bed_and_breakfast: 'hotel',
  hotel: 'hotel',
  inn: 'hotel',
  resort: 'hotel',
  private_lodging: 'hotel',
  hostel: 'hostel',
  campground: 'campground',
  rv_park: 'campground',
  // Health
  hospital: 'hospital',
  general_hospital: 'hospital',
  specialty_hospital: 'hospital',
  emergency_department: 'hospital',
  dental_clinic: 'dentist',
  dentist: 'dentist',
  pharmacy_and_drug_store: 'pharmacy',
  pharmacy: 'pharmacy',
  // Education
  school: 'school',
  college_university: 'university',
  university: 'university',
  library: 'library',
  education_office: 'school',
  educational_facility: 'school',
  place_of_learning: 'school',
  campus: 'school',
  campus_building: 'school',
  // Sports & recreation
  park: 'park',
  national_park: 'park',
  dog_park: 'park',
  garden: 'park',
  playground: 'playground',
  swimming_pool: 'swimming_pool',
  gym: 'gym',
  fitness_studio: 'gym',
  sport_or_fitness_facility: 'gym',
  sports_complex: 'gym',
  sport_court: 'park',
  sport_field: 'park',
  skating_rink: 'park',
  skate_park: 'park',
  golf_course: 'park',
  recreational_trail_or_path: 'park',
  // Travel & transportation
  airport: 'airport',
  air_transport_facility_or_service: 'airport',
  fueling_station: 'gas_station',
  gas_station: 'gas_station',
  ev_charging_station: 'ev_charging',
  parking: 'parking',
  parking_garage: 'parking',
  parking_lot: 'parking',
  park_and_ride: 'parking',
  train_station: 'train_station',
  bus_station: 'bus_station',
  public_transit_facility_or_service: 'bus_station',
  rail_facility_or_service: 'train_station',
  automotive_service: 'car_repair',
  vehicle_service: 'car_repair',
  car_wash: 'car_wash',
  // Community, government & religion
  police_station: 'police',
  jail_or_prison: 'police',
  police: 'police',
  fire_station: 'fire_station',
  public_safety_service: 'fire_station',
  government_office: 'government',
  government_department: 'government',
  courthouse: 'government',
  embassy: 'government',
  civic_center: 'government',
  civic_organization: 'government',
  community_center: 'government',
  social_or_community_service: 'government',
  youth_organization: 'government',
  labor_union: 'government',
  political_organization: 'government',
  public_utility: 'government',
  military_base: 'government',
  military_office: 'government',
  public_facility: 'government',
  electric_utility_provider: 'government',
  natural_gas_utility_provider: 'government',
  water_utility_provider: 'government',
  place_of_worship: 'place_of_worship',
  religious_landmark: 'place_of_worship',
  religious_organization: 'place_of_worship',
  cemetery: 'cemetery',
  memorial_site: 'museum',
  historic_site: 'museum',
  cultural_and_historic: 'museum',
  fort: 'museum',
  lighthouse: 'museum',
  castle: 'museum',
  // Arts & entertainment
  movie_theater: 'cinema',
  cinema: 'cinema',
  theatre_venue: 'theater',
  performing_arts_venue: 'theater',
  music_venue: 'theater',
  museum: 'museum',
  art_gallery: 'museum',
  // Shopping
  clothing_store: 'clothing',
  fashion_and_apparel_store: 'clothing',
  electronics_store: 'electronics',
  hardware_home_and_garden_store: 'hardware',
  books_music_and_video_store: 'bookstore',
  personal_care_and_beauty_store: 'hair_salon',
  personal_or_beauty_service: 'hair_salon',
  hair_salon: 'hair_salon',
  laundry_service: 'laundry',
  // Financial
  atm: 'atm',
  bank_or_credit_union: 'bank',
  financial_service: 'bank',
  post_office: 'post_office',
  // Geographic
  beach: 'beach',
  scenic_viewpoint: 'viewpoint',
  mountain: 'mountain',
  // Generic fallbacks that should not fall through to keyword matches
  geographic_entities: 'other',
  built_feature: 'other',
  land_feature: 'other',
  water_feature: 'other',
  services_and_business: 'other',
  lifestyle_services: 'other',
  shopping: 'other',
  arts_and_entertainment: 'other',
  sports_and_recreation: 'other',
  travel_and_transportation: 'other',
  health_care: 'other',
  community_and_government: 'other',
};

/**
 * Ordered keyword rules. First match wins, so specific patterns precede broad
 * ones (e.g. `ev_charging` before `gas_station`, `fast_food` before
 * `restaurant`). Patterns are matched against snake_case OPC IDs.
 */
export const OPC_CATEGORY_RULES: ReadonlyArray<readonly [RegExp, PlaceCategory]> = [
  [/ev_charg|electric_vehicle_charg/, 'ev_charging'],
  [/gas_station|fueling_station|fuel_dock|petrol|fuel_stop/, 'gas_station'],
  [/parking|park_and_ride/, 'parking'],
  [/airport|airfield|heliport|air_transport/, 'airport'],
  [/bus_station|bus_terminal|public_transit/, 'bus_station'],
  [/train_station|railway_station|rail_facility|rail_station/, 'train_station'],
  [/hospital|emergency_department|emergency_room/, 'hospital'],
  [/dental|dentist|orthodont/, 'dentist'],
  [/pharmacy|drug_store|dispensary/, 'pharmacy'],
  [
    /clinic|medical|outpatient|health_care|physician|doctor|surgeon|surgery|diagnostic|laborator|rehabilitat|therapist|therapy|optic|vision|pediatric|behavioral|mental_health|reproductive|womens|complementary|alternative_medicine|urgent_care|walk_in/,
    'clinic',
  ],
  [/university|college/, 'university'],
  [
    /school|kindergarten|preschool|academy|tutoring|educational|place_of_learning|class_venue/,
    'school',
  ],
  [/library/, 'library'],
  [/gym|fitness|gymnastic|martial_art|yoga|pilates|climbing/, 'gym'],
  [/swimming_pool/, 'swimming_pool'],
  [/playground/, 'playground'],
  [/beach/, 'beach'],
  [/mountain|summit|\bpeak\b/, 'mountain'],
  [/viewpoint|scenic_view|overlook/, 'viewpoint'],
  [/cemetery|graveyard|memorial_park/, 'cemetery'],
  [/place_of_worship|church|mosque|synagogue|temple|cathedral|chapel|shrine/, 'place_of_worship'],
  [/police|jail|prison/, 'police'],
  [/fire_station|fire_department/, 'fire_station'],
  [/post_office|postal/, 'post_office'],
  [/\batm\b/, 'atm'],
  [/bank|credit_union|financial_service|money_transfer|currency_exchange/, 'bank'],
  [
    /government|courthouse|embassy|city_hall|town_hall|public_utility|military|civic|public_facility|community_center/,
    'government',
  ],
  [/cinema|movie_theater|film/, 'cinema'],
  [/theatre|theater|performing_arts|comedy_club|opera|concert|music_venue/, 'theater'],
  [/museum|art_gallery|planetarium|science_attraction|aquarium|zoo/, 'museum'],
  [/hostel/, 'hostel'],
  [/hotel|lodging|resort|\binn\b|bed_and_breakfast|motel|guest_house/, 'hotel'],
  [/campground|camping|rv_park/, 'campground'],
  [/baker|patisserie|pastry/, 'bakery'],
  [/delicatessen|\bdeli\b/, 'deli'],
  [/fast_food|food_court|food_truck|pizza_delivery|burger|sandwich/, 'fast_food'],
  [/cafe|coffee|tea_house|espresso|smoothie|juice_bar/, 'cafe'],
  [/bar\b|pub\b|brewery|brewpub|winery|distillery|nightclub|lounge|cocktail|wine_bar/, 'bar'],
  [
    /restaurant|eatery|bistro|diner|grill|kitchen|cuisine|noodle|sushi|pizza|taco|thai|chinese|italian|mexican|indian|japanese|korean|vietnamese|french|greek|mediterranean|middle_east|african|american_restaurant/,
    'restaurant',
  ],
  [/supermarket|superstore|warehouse_club|department_store/, 'supermarket'],
  [/grocery|food_and_beverage_store|farmers_market|butcher|fish_market|produce|market/, 'grocery'],
  [/convenience/, 'convenience'],
  [/liquor|alcohol|wine_store|beer_store/, 'grocery'],
  [/clothing|apparel|fashion|shoes|boutique|menswear|womenswear|tailor/, 'clothing'],
  [/electronic|computer|mobile_phone|appliance/, 'electronics'],
  [/hardware|home_improvement|garden_center|building_supply|paint_store/, 'hardware'],
  [/book|music_store|video_store|music_and_video/, 'bookstore'],
  [/hair|barber|beauty_salon|nail_salon|salon|\bspa\b/, 'hair_salon'],
  [/laundry|dry_clean|laundromat/, 'laundry'],
  [/car_wash|car_washing/, 'car_wash'],
  [
    /car_repair|auto_repair|automotive_service|vehicle_service|tire_shop|oil_change|mechanic|auto_body/,
    'car_repair',
  ],
  [/park|garden|nature_reserve|trail|forest|recreation/, 'park'],
];

/** Explicit override first, then ordered keyword rules. */
export function mapOvertureCategoryNameByRule(name?: string | null): PlaceCategory | undefined {
  if (!name) return undefined;
  const override = OPC_CATEGORY_OVERRIDES[name];
  if (override) return override;
  for (const [pattern, category] of OPC_CATEGORY_RULES) {
    if (pattern.test(name)) return category;
  }
  return undefined;
}
