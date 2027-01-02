/**
 * Shared types for on-device external rating providers (TripAdvisor, Yelp).
 *
 * Only an aggregate rating number, its exact count, the listing identity, and
 * the source URL are ever modelled here. Individual review text and reviewer
 * identities are intentionally out of scope — the app fetches the number only.
 */

export type ExternalRatingProviderId = 'tripadvisor' | 'yelp';

/**
 * Where an aggregate rating came from.
 *
 * TripAdvisor and Yelp are scraped through the hidden browser; Mangrove is a
 * review network we query directly, so it never mounts a WebView. Both kinds
 * still present as one "Reviews" row with per-source pills.
 */
export type RatingSourceId = ExternalRatingProviderId | 'mangrove';

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface ExternalRatingSummary {
  provider: RatingSourceId;
  /** Canonical listing URL that was loaded. */
  listingUrl: string;
  /** Listing name as published by the provider. */
  listingName: string;
  /** Optional listing address as published by the provider. */
  listingAddress?: string;
  /** Rating on a 0–5 scale. */
  rating: number;
  /** Exact, non-negative review count. */
  reviewCount: number;
  /**
   * Business hours scraped from the same listing page, normalized to canonical
   * OSM `opening_hours` syntax (e.g. "Mo-Fr 10:00-21:00; Sa 10:30-22:00").
   */
  hours?: string;
  /** When the rating was observed (ms epoch). */
  observedAt: number;
}

/**
 * Raw, unvalidated extraction shared by the fetch path and the WebView bridge.
 */
export interface RawExternalRating {
  rating: number | null;
  reviewCount: number | null;
  listingName: string | null;
  listingAddress: string | null;
  /** Optional listing coordinates, used for identity confirmation. */
  geo?: GeoPoint | null;
  /**
   * Opening hours scraped from the listing page (canonical OSM syntax), when
   * the page publishes a weekly schedule.
   */
  hours?: string | null;
  /**
   * The provider page's own document title.
   *
   * Some provider pages publish a rating but no address or coordinates (Yelp's
   * mobile listing page is one: only ItemList JSON-LD and the rating). The title
   * carries the business name and its city, which is a weaker but real location
   * signal — "BUDDAKAN - New York, NY" cannot confirm a New York place, but it
   * rules out a same-named business in another city.
   */
  pageTitle?: string | null;
  challenge: boolean;
  /** The provider served a hard block page (not merely a challenge). */
  blocked?: boolean;
}

/** The place being looked up. */
export interface ExternalRatingQuery {
  name: string;
  lat: number;
  lng: number;
  /** Assembled address, when available. */
  address?: string | null;
  /** Place website, used to discover a linked listing. */
  website?: string | null;
  /** Raw OSM tags, used for explicit `polaris:<provider>` links. */
  tags?: Record<string, string>;
}

/** A candidate listing parsed from a provider search results page. */
export interface RatingSearchCandidate {
  url: string;
  name: string | null;
  address: string | null;
  geo?: GeoPoint | null;
  /** Aggregate rating shown inline on a search-result card, when available. */
  rating?: number;
  /** Exact review count shown inline on a search-result card. */
  reviewCount?: number;
}
