/**
 * Catalogue of match domains, facets and vibes.
 *
 * A domain exists only where "does this fit me?" is a meaningful question and
 * where the underlying place data can actually answer it. Errand categories
 * (pharmacy, ATM, post office, parking, fuel) are deliberately absent: a
 * preference match score for a post office would be noise dressed up as
 * personalisation.
 *
 * Every facet names the place attribute it scores against. If a place has no
 * data for that attribute the facet is skipped rather than scored as a miss, so
 * a thin Overture record is not punished for the tags it never had.
 */

import type {
  MatchDomainDefinition,
  MatchFacetDefinition,
  MatchVibeDefinition,
  MatchDomainId,
} from '../../models/match';
import { BAR_CUISINE_OPTIONS, CAFE_CUISINE_OPTIONS, CUISINE_OPTIONS } from './cuisines';

export const EVERYDAY_VIBE: MatchVibeDefinition = {
  id: 'everyday',
  label: 'Everyday',
  icon: 'restaurant-outline',
  tagline: 'Your default taste for this kind of place',
};

const RESTAURANT_VIBES: MatchVibeDefinition[] = [
  EVERYDAY_VIBE,
  {
    id: 'quick_bite',
    label: 'Quick bite',
    icon: 'fast-food-outline',
    tagline: 'Fast, easy, in and out',
    weightOverrides: {
      price: 1.4,
      takeaway: 1.8,
      delivery: 1.5,
      reservation: 0.2,
      cuisine: 0.7,
      outdoorSeating: 0.5,
    },
  },
  {
    id: 'special_occasion',
    label: 'Special occasion',
    icon: 'sparkles-outline',
    tagline: 'Worth dressing up for',
    weightOverrides: {
      reservation: 2,
      cuisine: 1.4,
      price: 1.3,
      outdoorSeating: 1.2,
      takeaway: 0.2,
      delivery: 0.2,
    },
  },
  {
    id: 'group_fun',
    label: 'Fun with a group',
    icon: 'people-outline',
    tagline: 'Room for the whole table',
    weightOverrides: {
      outdoorSeating: 1.4,
      price: 1.1,
      reservation: 1.3,
      delivery: 0.3,
      takeaway: 0.5,
    },
  },
];

/** `must` = a deal-breaker, `nice` = a bonus. No selection = no preference. */
const FLAG_OPTIONS = [
  { id: 'must', label: 'Must have' },
  { id: 'nice', label: 'Nice to have' },
];

export const PRICE_OPTIONS = [
  { id: 'budget', label: '$', hint: 'Cheap and cheerful' },
  { id: 'moderate', label: '$$', hint: 'Mid-range' },
  { id: 'upscale', label: '$$$+', hint: 'Splurge' },
];

const DIET_OPTIONS = [
  { id: 'vegan', label: 'Vegan' },
  { id: 'vegetarian', label: 'Vegetarian' },
  { id: 'gluten_free', label: 'Gluten-free' },
  { id: 'halal', label: 'Halal' },
  { id: 'kosher', label: 'Kosher' },
  { id: 'lactose_free', label: 'Dairy-free' },
];

const cuisineFacet = (
  options: { id: string; label: string }[],
  question: string,
): MatchFacetDefinition => ({
  id: 'cuisine',
  label: 'Cuisine',
  question,
  kind: 'multi',
  combine: 'any',
  options,
  weight: 30,
  attribute: 'cuisine',
});

const priceFacet = (question: string): MatchFacetDefinition => ({
  id: 'price',
  label: 'Price',
  question,
  kind: 'single',
  combine: 'any',
  options: PRICE_OPTIONS,
  weight: 20,
  attribute: 'price',
});

const dietFacet = (question: string): MatchFacetDefinition => ({
  id: 'dietary',
  label: 'Dietary needs',
  question,
  kind: 'multi',
  combine: 'all',
  options: DIET_OPTIONS,
  weight: 20,
  attribute: 'dietary',
});

const flagFacet = (
  id: string,
  label: string,
  question: string,
  attribute: MatchFacetDefinition['attribute'],
  weight: number,
): MatchFacetDefinition => ({
  id,
  label,
  question,
  kind: 'flag',
  combine: 'any',
  options: FLAG_OPTIONS,
  weight,
  attribute,
});

const RESTAURANT: MatchDomainDefinition = {
  id: 'restaurant',
  label: 'Restaurants',
  icon: 'restaurant-outline',
  description: 'Food you sit down for, order in, or grab on the way.',
  categories: ['restaurant', 'fast_food', 'deli'],
  vibes: RESTAURANT_VIBES,
  onboardingFacets: ['cuisine', 'price', 'dietary', 'cardPayment', 'wheelchairAccessible'],
  vibeOnboardingFacets: {
    quick_bite: ['price', 'takeaway', 'quickService'],
    special_occasion: ['price', 'reservation', 'opensLate'],
    group_fun: ['capacity', 'outdoorSeating', 'opensLate'],
  },
  facets: [
    cuisineFacet(CUISINE_OPTIONS, 'Which cuisines do you enjoy?'),
    priceFacet('What is your usual price range?'),
    dietFacet('Do you need any of these?'),
    flagFacet(
      'outdoorSeating',
      'Outdoor seating',
      'Do you like sitting outside?',
      'outdoorSeating',
      8,
    ),
    flagFacet('takeaway', 'Takeaway', 'Do you want to be able to take it away?', 'takeaway', 8),
    flagFacet('delivery', 'Delivery', 'Do you want delivery available?', 'delivery', 6),
    flagFacet(
      'reservation',
      'Takes reservations',
      'Do you want to be able to book a table?',
      'reservation',
      6,
    ),
    flagFacet('wifi', 'Wi-Fi', 'Do you want Wi-Fi on site?', 'wifi', 4),
    flagFacet(
      'cardPayment',
      'Card payment',
      'Do you want to be able to pay by card?',
      'cardPayment',
      8,
    ),
    flagFacet('opensLate', 'Open late', 'Do you want it open late?', 'opensLate', 12),
    flagFacet(
      'wheelchairAccessible',
      'Step-free access',
      'Do you need step-free access?',
      'wheelchairAccessible',
      10,
    ),
    {
      id: 'quickService',
      label: 'Counter service',
      question: 'Do you want fast, counter-service food?',
      kind: 'flag',
      combine: 'any',
      options: FLAG_OPTIONS,
      weight: 15,
      vibes: ['quick_bite'],
      attribute: 'quickService',
    },
    {
      id: 'capacity',
      label: 'Group size',
      question: 'How many people are usually in your group?',
      kind: 'threshold',
      combine: 'any',
      options: [
        { id: '4', label: '4+' },
        { id: '6', label: '6+' },
        { id: '8', label: '8+' },
      ],
      weight: 18,
      vibes: ['group_fun'],
      attribute: 'capacity',
    },
  ],
};

const CAFE: MatchDomainDefinition = {
  id: 'cafe',
  label: 'Cafés',
  icon: 'cafe-outline',
  description: 'Coffee, pastries and a table to sit at.',
  categories: ['cafe', 'bakery'],
  vibes: [EVERYDAY_VIBE],
  onboardingFacets: ['cuisine', 'price', 'wifi', 'cardPayment'],
  facets: [
    cuisineFacet(CAFE_CUISINE_OPTIONS, 'What do you look for in a café?'),
    priceFacet('What do you usually spend?'),
    dietFacet('Do you need any of these?'),
    flagFacet('wifi', 'Wi-Fi', 'Do you want Wi-Fi?', 'wifi', 16),
    flagFacet('cardPayment', 'Card payment', 'Do you want to pay by card?', 'cardPayment', 8),
    flagFacet('opensLate', 'Open late', 'Do you want somewhere open late?', 'opensLate', 10),
    flagFacet(
      'outdoorSeating',
      'Outdoor seating',
      'Do you like sitting outside?',
      'outdoorSeating',
      10,
    ),
    flagFacet('takeaway', 'Takeaway', 'Do you mostly grab and go?', 'takeaway', 8),
  ],
};

const BAR: MatchDomainDefinition = {
  id: 'bar',
  label: 'Bars',
  icon: 'wine-outline',
  description: 'Drinks, and somewhere to have them.',
  categories: ['bar'],
  vibes: [EVERYDAY_VIBE],
  onboardingFacets: ['cuisine', 'price', 'opensLate'],
  facets: [
    cuisineFacet(BAR_CUISINE_OPTIONS, 'What do you like to drink?'),
    priceFacet('What do you usually spend?'),
    flagFacet(
      'outdoorSeating',
      'Outdoor seating',
      'Do you like sitting outside?',
      'outdoorSeating',
      10,
    ),
    flagFacet(
      'reservation',
      'Takes reservations',
      'Do you want to be able to book?',
      'reservation',
      6,
    ),
    flagFacet('opensLate', 'Open late', 'Do you want somewhere open late?', 'opensLate', 14),
    flagFacet('cardPayment', 'Card payment', 'Do you want to pay by card?', 'cardPayment', 8),
    flagFacet(
      'wheelchairAccessible',
      'Step-free access',
      'Do you need step-free access?',
      'wheelchairAccessible',
      10,
    ),
  ],
};

const HOTEL: MatchDomainDefinition = {
  id: 'hotel',
  label: 'Hotels',
  icon: 'bed-outline',
  description: 'Places to stay the night.',
  categories: ['hotel', 'hostel'],
  vibes: [EVERYDAY_VIBE],
  onboardingFacets: ['price', 'stars', 'wifi', 'dogFriendly'],
  facets: [
    priceFacet('What is your usual nightly budget?'),
    {
      id: 'stars',
      label: 'Comfort level',
      question: 'What is the lowest star rating you want?',
      kind: 'threshold',
      combine: 'any',
      options: [
        { id: '3', label: '3★ and up' },
        { id: '4', label: '4★ and up' },
        { id: '5', label: '5★ only' },
      ],
      weight: 20,
      attribute: 'stars',
    },
    flagFacet('wifi', 'Wi-Fi', 'Do you need Wi-Fi?', 'wifi', 10),
    flagFacet('dogFriendly', 'Pets allowed', 'Do you travel with a pet?', 'dogFriendly', 8),
    flagFacet(
      'wheelchairAccessible',
      'Step-free access',
      'Do you need step-free access?',
      'wheelchairAccessible',
      10,
    ),
  ],
};

const GYM: MatchDomainDefinition = {
  id: 'gym',
  label: 'Gyms',
  icon: 'barbell-outline',
  description: 'Places to work out.',
  categories: ['gym'],
  vibes: [EVERYDAY_VIBE],
  onboardingFacets: ['price', 'opens24h'],
  facets: [
    priceFacet('What is your usual membership budget?'),
    flagFacet('opens24h', 'Open 24/7', 'Do you need around-the-clock access?', 'opens24h', 20),
    flagFacet(
      'wheelchairAccessible',
      'Step-free access',
      'Do you need step-free access?',
      'wheelchairAccessible',
      10,
    ),
  ],
};

const PARK: MatchDomainDefinition = {
  id: 'park',
  label: 'Parks',
  icon: 'leaf-outline',
  description: 'Green space, playgrounds and dog walks.',
  categories: ['park', 'playground'],
  vibes: [EVERYDAY_VIBE],
  onboardingFacets: ['playground', 'dogFriendly'],
  facets: [
    flagFacet('playground', 'Playground', 'Do you need a playground?', 'playground', 20),
    flagFacet('dogFriendly', 'Dogs welcome', 'Do you bring a dog?', 'dogFriendly', 14),
    flagFacet(
      'wheelchairAccessible',
      'Step-free access',
      'Do you need step-free access?',
      'wheelchairAccessible',
      10,
    ),
  ],
};

const GROCERY: MatchDomainDefinition = {
  id: 'grocery',
  label: 'Groceries',
  icon: 'basket-outline',
  description: 'Shops for the weekly basket.',
  categories: ['grocery', 'supermarket', 'convenience'],
  vibes: [EVERYDAY_VIBE],
  onboardingFacets: ['price', 'organic', 'opensLate'],
  facets: [
    priceFacet('What is your usual budget?'),
    flagFacet('organic', 'Organic', 'Do you look for organic produce?', 'organic', 14),
    flagFacet('opensLate', 'Open late', 'Do you need it open late?', 'opensLate', 10),
    flagFacet('cardPayment', 'Card payment', 'Do you want to pay by card?', 'cardPayment', 8),
    flagFacet('bulkPurchase', 'Bulk bins', 'Do you want bulk bins?', 'bulkPurchase', 8),
    flagFacet(
      'wheelchairAccessible',
      'Step-free access',
      'Do you need step-free access?',
      'wheelchairAccessible',
      10,
    ),
  ],
};

export const MATCH_DOMAINS: MatchDomainDefinition[] = [
  RESTAURANT,
  CAFE,
  BAR,
  HOTEL,
  GYM,
  PARK,
  GROCERY,
];

const DOMAIN_BY_ID = new Map<MatchDomainId, MatchDomainDefinition>(
  MATCH_DOMAINS.map((domain) => [domain.id, domain]),
);

const DOMAIN_BY_CATEGORY = new Map<string, MatchDomainDefinition>();
for (const domain of MATCH_DOMAINS) {
  for (const category of domain.categories) DOMAIN_BY_CATEGORY.set(category, domain);
}

export function getMatchDomain(domainId: MatchDomainId): MatchDomainDefinition {
  const domain = DOMAIN_BY_ID.get(domainId);
  if (!domain) throw new Error(`Unknown match domain: ${domainId}`);
  return domain;
}

/** The domain for an internal `PlaceCategory`, or null when it has no score. */
export function matchDomainForCategory(category: string): MatchDomainDefinition | null {
  return DOMAIN_BY_CATEGORY.get(category) ?? null;
}

/** The domain for a vibe id, if that vibe belongs to it. */
export function getMatchVibe(domain: MatchDomainDefinition, vibeId: string): MatchVibeDefinition {
  return domain.vibes.find((vibe) => vibe.id === vibeId) ?? EVERYDAY_VIBE;
}

/** Domains that have more than the default vibe (today: restaurants). */
export function domainsWithVibes(): MatchDomainDefinition[] {
  return MATCH_DOMAINS.filter((domain) => domain.vibes.length > 1);
}

/** Facet definitions for a domain, keyed by id. */
export function facetById(
  domain: MatchDomainDefinition,
  facetId: string,
): MatchFacetDefinition | undefined {
  return domain.facets.find((facet) => facet.id === facetId);
}

/** Facets that apply to a given vibe. */
export function facetsForVibe(
  domain: MatchDomainDefinition,
  vibeId: string,
): MatchFacetDefinition[] {
  return domain.facets.filter((facet) => !facet.vibes || facet.vibes.includes(vibeId as never));
}
