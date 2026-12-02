/**
 * Preference match model.
 *
 * A place has an average star rating, which answers "is it good?". This model
 * answers a different question: "is it good *for me*?" — how well the place
 * matches the preferences the user set for its category.
 *
 * Preferences are scoped per domain (restaurant, cafe, hotel, …) and per vibe
 * (everyday, quick bite, special occasion, group fun). A vibe is not a second
 * set of questions about the same place; it is a different target profile for
 * the same facets, so the same restaurant can score 88 for a quick bite and 41
 * for a special occasion.
 */

/** Categories that can carry a preference match score. */
export type MatchDomainId = 'restaurant' | 'cafe' | 'bar' | 'hotel' | 'gym' | 'park' | 'grocery';

/** Occasion presets. Only restaurants define more than `everyday` today. */
export type MatchVibeId = 'everyday' | 'quick_bite' | 'special_occasion' | 'group_fun';

/** The place attributes a facet can be scored against. */
export type MatchAttributeId =
  | 'cuisine'
  | 'price'
  | 'dietary'
  | 'outdoorSeating'
  | 'takeaway'
  | 'delivery'
  | 'reservation'
  | 'wifi'
  | 'wheelchairAccessible'
  | 'dogFriendly'
  | 'playground'
  | 'organic'
  | 'bulkPurchase'
  | 'opens24h'
  | 'opensLate'
  | 'cardPayment'
  | 'stars'
  | 'capacity'
  | 'quickService';

export type FacetKind = 'multi' | 'single' | 'flag' | 'threshold';

export interface MatchFacetOption {
  id: string;
  label: string;
  /** Optional secondary line in the preference editor. */
  hint?: string;
}

export interface MatchFacetDefinition {
  id: string;
  /** Short noun used in the score breakdown ("Cuisine"). */
  label: string;
  /** Onboarding/settings question. */
  question: string;
  kind: FacetKind;
  /**
   * How several selected values combine:
   * - `any` — a place satisfies the facet if it matches at least one value
   *   (cuisines you like).
   * - `all` — a place must satisfy every selected value (dietary needs).
   */
  combine: 'any' | 'all';
  options: MatchFacetOption[];
  /** Base weight; vibe weight overrides multiply it. */
  weight: number;
  /** Restricts the facet to these vibes; omitted = all vibes in the domain. */
  vibes?: MatchVibeId[];
  /** The place attribute the facet is scored against. */
  attribute: MatchAttributeId;
}

export interface MatchVibeDefinition {
  id: MatchVibeId;
  label: string;
  /** Ionicons glyph name. */
  icon: string;
  /** One-line description shown under the vibe picker. */
  tagline: string;
  /** Multipliers applied to facet weights when this vibe is active. */
  weightOverrides?: Record<string, number>;
}

export interface MatchDomainDefinition {
  id: MatchDomainId;
  label: string;
  icon: string;
  description: string;
  /** Internal categories that belong to this domain. */
  categories: string[];
  facets: MatchFacetDefinition[];
  vibes: MatchVibeDefinition[];
  /** Facets asked during onboarding (the rest are available in settings). */
  onboardingFacets: string[];
  /** Extra facets asked during onboarding for a specific vibe. */
  vibeOnboardingFacets?: Partial<Record<MatchVibeId, string[]>>;
}

/** facetId -> selected option ids. An empty array means "no preference". */
export type FacetValues = Record<string, string[]>;

/** scopeId (`everyday` | vibe id) -> facet values. */
export type ScopePreferences = Record<string, FacetValues>;

/** domainId -> scope preferences. */
export type PreferenceDocument = Partial<Record<MatchDomainId, ScopePreferences>>;

export type MatchConfidence = 'none' | 'low' | 'medium' | 'high';

export type MatchBand = 'great' | 'good' | 'fair' | 'poor';

export interface MatchFacetOutcome {
  facetId: string;
  label: string;
  /** 0..1, or null when the place has no data for this facet. */
  compatibility: number | null;
  weight: number;
  /** One short, user-facing sentence explaining the outcome. */
  reason: string;
}

export interface PlaceMatchResult {
  domainId: MatchDomainId;
  vibeId: MatchVibeId;
  /** 0..100, rounded. Null when too little place data is known. */
  score: number | null;
  band: MatchBand | null;
  confidence: MatchConfidence;
  /** Weight of known facets / weight of active facets, 0..1. */
  coverage: number;
  facets: MatchFacetOutcome[];
  /** Facet labels the place satisfies (most important first). */
  highlights: string[];
  /** Facet labels the place conflicts with. */
  gaps: string[];
}
