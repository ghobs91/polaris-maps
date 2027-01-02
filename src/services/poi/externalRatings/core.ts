/**
 * Shared core for on-device external rating providers.
 *
 * Everything here is provider-agnostic: JSON-LD `aggregateRating` parsing,
 * anti-bot challenge detection, exact-count and star-text parsing, listing-name
 * matching, result validation, an abortable fetch helper, an in-memory TTL
 * cache, and the generic WebView message parsers used by every provider.
 *
 * Providers (TripAdvisor, Yelp) supply only their host allowlist, URL/HTML
 * parsing, and injected JS.
 */

import type {
  ExternalRatingProviderId,
  ExternalRatingSummary,
  GeoPoint,
  RawExternalRating,
  RatingSearchCandidate,
} from './types';
import { Platform } from 'react-native';
import { openingHoursToOsm } from '../../../utils/openingStatus';

// ---------------------------------------------------------------------------
// Anti-bot challenge detection
// ---------------------------------------------------------------------------
//
// DataDome and friends inject script tags/frames into perfectly valid content
// pages too (verified against live Yelp pages: markers present AND a complete
// JSON-LD rating served). So a marker match alone is NOT a challenge verdict —
// it is only fatal when nothing extractable was found alongside it.

/** Challenge/anti-bot markers that indicate the page may not be a real listing. */
const CHALLENGE_MARKERS = [
  'datadome',
  'akamai',
  'perimeterx',
  'just a moment',
  'cf-challenge',
  'challenge-platform',
  'attention required',
  'verify you are human',
  'are you a robot',
  'you have been blocked',
  'behaviour of the browser',
];

/**
 * Markers Yelp/DataDome emits only on the terminal "blocked" page (as opposed
 * to the interstitial challenge it also injects into valid pages). A block is
 * not a verdict about this place — it says the whole host is refusing this
 * device for now — so the caller must stop browsing the host, not retry it.
 */
const HARD_BLOCK_MARKERS = [
  'you have been blocked',
  'behaviour of the browser has caught our attention',
];

/** True when the raw HTML carries anti-bot markers at all. */
export function hasChallengeMarkers(html: string): boolean {
  const lower = html.toLowerCase();
  return CHALLENGE_MARKERS.some((marker) => lower.includes(marker));
}

/** True when the page is a terminal block page rather than an interstitial. */
export function isHardBlockPage(html: string): boolean {
  const lower = html.toLowerCase();
  return HARD_BLOCK_MARKERS.some((marker) => lower.includes(marker));
}

/**
 * A page counts as a challenge only when anti-bot markers are present and no
 * usable rating data was extracted from it. Markers without data (a real
 * protection script embedded in a valid page) are not a verdict.
 */
export function pageIsChallenge(html: string, extractedData: boolean): boolean {
  return hasChallengeMarkers(html) && !extractedData;
}

/** The same markers, as a JSON array literal, for injection into ES5 page JS. */
export const CHALLENGE_MARKERS_JSON = JSON.stringify(CHALLENGE_MARKERS);

// ---------------------------------------------------------------------------
// JSON-LD parsing
// ---------------------------------------------------------------------------

export function extractLdBlocks(html: string): unknown[] {
  const blocks: unknown[] = [];
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const text = (m[1] ?? '').trim();
    if (!text) continue;
    try {
      blocks.push(JSON.parse(text));
    } catch {
      /* malformed JSON-LD — ignore */
    }
  }
  return blocks;
}

/** Parse a rating value that may be a JSON number or numeric string. */
function parseLdRating(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? parseFloat(value) : NaN;
  if (!Number.isFinite(n)) return null;
  return n;
}

/** Parse an exact, non-negative integer count from JSON-LD. */
function parseLdCount(value: unknown): number | null {
  const n =
    typeof value === 'number' ? value : typeof value === 'string' ? parseInt(value, 10) : NaN;
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

/** Normalize a JSON-LD address (string or Address object) to a single line. */
function normalizeLdAddress(address: unknown): string | null {
  if (!address) return null;
  if (typeof address === 'string') return address;
  if (typeof address === 'object') {
    const o = address as Record<string, unknown>;
    const parts = [
      o.streetAddress,
      o.addressLocality,
      o.addressRegion,
      o.postalCode,
      o.addressCountry,
    ];
    const joined = parts.filter((p): p is string => typeof p === 'string').join(', ');
    return joined || null;
  }
  return null;
}

/** Parse a JSON-LD `geo` (GeoCoordinates) into a point, when present. */
function parseLdGeo(value: unknown): GeoPoint | null {
  if (!value || typeof value !== 'object') return null;
  const g = value as Record<string, unknown>;
  const lat =
    typeof g.latitude === 'number'
      ? g.latitude
      : typeof g.latitude === 'string'
        ? parseFloat(g.latitude)
        : NaN;
  const lng =
    typeof g.longitude === 'number'
      ? g.longitude
      : typeof g.longitude === 'string'
        ? parseFloat(g.longitude)
        : NaN;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

export interface LdRating {
  rating: number | null;
  count: number | null;
  name: string | null;
  address: string | null;
  geo: GeoPoint | null;
}

export function findAggregateRating(blocks: unknown[]): LdRating {
  const out: LdRating = { rating: null, count: null, name: null, address: null, geo: null };

  // A page can carry named JSON-LD objects that are not the business (Yelp
  // now emits "Business Photos" and "Popular Dishes" ItemLists before the
  // Restaurant block). Only the object that owns the aggregateRating may
  // supply the listing identity; keep the first named object as a fallback for
  // pages where the rating and the name live on separate nodes.
  let fallback: Pick<LdRating, 'name' | 'address' | 'geo'> | null = null;

  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    const item = block as Record<string, unknown>;
    const items: unknown[] = Array.isArray(item) ? item : [item];
    for (const it of items) {
      if (!it || typeof it !== 'object') continue;
      const o = it as Record<string, unknown>;

      const ratingAr = o.aggregateRating;
      const ratings = Array.isArray(ratingAr) ? ratingAr : ratingAr ? [ratingAr] : [];
      let itemRating: number | null = null;
      let itemCount: number | null = null;
      for (const ar of ratings) {
        if (!ar || typeof ar !== 'object') continue;
        const a = ar as Record<string, unknown>;
        if (itemRating == null) itemRating = parseLdRating(a.ratingValue);
        if (itemCount == null) itemCount = parseLdCount(a.reviewCount);
      }

      if (itemRating == null && itemCount == null) {
        itemRating = parseLdRating(o.ratingValue);
        itemCount = parseLdCount(o.reviewCount);
      }

      const carriesRating = ratings.length > 0 || itemRating != null || itemCount != null;
      if (carriesRating) {
        if (out.rating == null) out.rating = itemRating;
        if (out.count == null) out.count = itemCount;
        if (out.name == null && typeof o.name === 'string') out.name = o.name;
        if (out.address == null) out.address = normalizeLdAddress(o.address);
        if (out.geo == null) out.geo = parseLdGeo(o.geo);
      } else if (!fallback && typeof o.name === 'string') {
        fallback = {
          name: o.name,
          address: normalizeLdAddress(o.address),
          geo: parseLdGeo(o.geo),
        };
      }

      if (out.rating != null && out.count != null) {
        if (out.name == null && fallback) {
          out.name = fallback.name;
          out.address = out.address ?? fallback.address;
          out.geo = out.geo ?? fallback.geo;
        }
        return out;
      }
    }
  }

  if (out.name == null && fallback) {
    out.name = fallback.name;
    out.address = out.address ?? fallback.address;
    out.geo = out.geo ?? fallback.geo;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Text parsing helpers
// ---------------------------------------------------------------------------

/** Parse a "4.5 star rating" style string into a 0–5 number. */
export function parseRatingFromStarText(text: string): number | null {
  const m = /(\d+(?:\.\d+)?)\s*star/i.exec(text);
  if (!m) return null;
  const n = parseFloat(m[1] as string);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parse an exact review count from text like "1,234 reviews".
 * Returns null for approximate counts ("over 1,000", "1.2K", "about 50").
 */
export function parseExactCount(text: string): number | null {
  const lower = text.toLowerCase();
  if (/\b(over|about|approx|more than|than|less than|roughly|nearly|somewhere)\b/.test(lower)) {
    return null;
  }
  if (/\d\s*[kKmM]\b/.test(text)) return null;
  const m = /(\d{1,3}(?:,\d{3})+|\d+)\s*reviews?\b/i.exec(text);
  if (!m) return null;
  const n = parseInt((m[1] as string).replace(/,/g, ''), 10);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

// ---------------------------------------------------------------------------
// Name matching
// ---------------------------------------------------------------------------

function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Loose name match: exact, or one containing the other (min 4 chars). */
export function namesMatch(a: string, b: string): boolean {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length >= 4 && (na.includes(nb) || nb.includes(na))) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/**
 * Validate a raw extraction into a typed ExternalRatingSummary.
 *
 * Rejects when:
 *  - the page looks like a challenge/anti-bot page,
 *  - the rating is not a finite number in [0, 5],
 *  - the count is not an exact non-negative integer,
 *  - no listing name is present,
 *  - the listing name does not match the expected POI name (when provided).
 */
export function validateExternalRating(
  raw: RawExternalRating,
  listingUrl: string,
  provider: ExternalRatingProviderId,
  options?: { expectedName?: string | null },
): ExternalRatingSummary | null {
  if (raw.challenge || raw.blocked) return null;
  const { rating, reviewCount, listingName, listingAddress } = raw;
  if (rating == null || reviewCount == null || !listingName) return null;
  if (!Number.isFinite(rating) || rating < 0 || rating > 5) return null;
  if (!Number.isInteger(reviewCount) || reviewCount < 0) return null;
  if (options?.expectedName && !namesMatch(listingName, options.expectedName)) return null;

  const summary: ExternalRatingSummary = {
    provider,
    listingUrl,
    listingName,
    rating,
    reviewCount,
    observedAt: Date.now(),
  };
  if (listingAddress) summary.listingAddress = listingAddress;
  const hours = openingHoursToOsm(raw.hours);
  if (hours) summary.hours = hours;
  return summary;
}

// ---------------------------------------------------------------------------
// Fetch helper
// ---------------------------------------------------------------------------

/**
 * Fixed mobile-browser user agent for the external-ratings surface.
 *
 * The collectors parse the providers' mobile pages. On iOS the platform WebView
 * already presents mobile Safari, but an iPad app running on macOS gets
 * WebKit's desktop Macintosh UA — and TripAdvisor answers that with a DataDome
 * 403 instead of results. Pinning a mobile UA keeps both platforms on the same
 * provider markup.
 *
 * The OS/Safari tokens track the actual runtime version instead of a frozen
 * one: DataDome treats a UA that is years behind the WebView's real engine as a
 * bot signature, which is the recurring "ratings stopped working" failure.
 * This is the only browser-facing override: TLS/WebGL/canvas fingerprints,
 * `navigator.webdriver`, and permission state are untouched.
 */
function buildExternalRatingsUserAgent(): string {
  if (Platform.OS === 'ios') {
    const version =
      typeof Platform.Version === 'string' && Platform.Version.length > 0
        ? Platform.Version
        : '26.0';
    const osVersion = version.replace(/\./g, '_');
    const device = Platform.isPad ? 'iPad' : 'iPhone';
    return (
      `Mozilla/5.0 (${device}; CPU OS ${osVersion} like Mac OS X) ` +
      `AppleWebKit/605.1.15 (KHTML, like Gecko) Version/${version} Mobile/15E148 Safari/604.1`
    );
  }
  // Android WebView is Chromium; present a current mobile Chrome, not Safari.
  return (
    'Mozilla/5.0 (Linux; Android 16; Pixel 8) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36'
  );
}

export const EXTERNAL_RATINGS_USER_AGENT = buildExternalRatingsUserAgent();

/** Fetch HTML with an abort timeout, capped at 500 KB of parse work. */
export async function fetchPageHtml(url: string, timeoutMs: number): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: 'text/html',
        'User-Agent': EXTERNAL_RATINGS_USER_AGENT,
      },
    });
    if (!res.ok) return null;
    const contentType = res.headers?.get?.('content-type') ?? '';
    if (contentType && !/html/i.test(contentType)) return null;
    return (await res.text()).slice(0, 500_000);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Cached page fetch for listing discovery
// ---------------------------------------------------------------------------
//
// Both providers discover a listing from the same place website. Fetch it once
// per URL: single-flight de-dupes concurrent callers and a short TTL cache
// avoids repeat fetches across mounts, so the homepage is never fetched twice
// for one place. The POI website is not a provider host, so it is not paced by
// the provider browse scheduler.

const DISCOVERY_TTL_MS = 15 * 60 * 1000;
/**
 * Retention budget for discovery pages, in characters.
 *
 * This cache used to hold up to 100 raw pages at 500 KB each — a 50 MB JS-heap
 * ceiling that a single afternoon of browsing place cards could reach, because
 * every entry is a plain string that never shrinks. A page is only needed for
 * the moment a listing is discovered from it; a couple of megabytes is plenty
 * to de-dupe the two providers and back-to-back mounts, and it cannot grow into
 * a memory problem that ends in a jetsam kill.
 */
const DISCOVERY_MAX_BYTES = 2_000_000;
const DISCOVERY_MAX_ENTRIES = 8;
const DISCOVERY_TIMEOUT_MS = 4_000;

interface DiscoveryEntry {
  html: string | null;
  bytes: number;
  expiresAt: number;
}

const discoveryCache = new Map<string, DiscoveryEntry>();
const discoveryInflight = new Map<string, Promise<string | null>>();

function discoveryBytes(): number {
  let total = 0;
  for (const entry of discoveryCache.values()) total += entry.bytes;
  return total;
}

/** Drop the oldest entry until both the entry and byte budgets hold. */
function trimDiscoveryCache(): void {
  while (
    discoveryCache.size > DISCOVERY_MAX_ENTRIES ||
    (discoveryCache.size > 1 && discoveryBytes() > DISCOVERY_MAX_BYTES)
  ) {
    const oldest = discoveryCache.keys().next().value;
    if (oldest === undefined) return;
    discoveryCache.delete(oldest);
  }
}

/** Clear the discovery page cache (tests / teardown). */
export function clearDiscoveryCache(): void {
  discoveryCache.clear();
  discoveryInflight.clear();
}

/**
 * Fetch a place website's HTML for listing discovery, deduped and cached.
 * Concurrent callers for the same URL share a single request. Never rejects; a
 * failure resolves to null.
 */
export function fetchDiscoveryHtml(
  url: string,
  timeoutMs: number = DISCOVERY_TIMEOUT_MS,
): Promise<string | null> {
  const cached = discoveryCache.get(url);
  if (cached && Date.now() < cached.expiresAt) return Promise.resolve(cached.html);

  const inflight = discoveryInflight.get(url);
  if (inflight) return inflight;

  const request = fetchPageHtml(url, timeoutMs).then((html) => {
    discoveryCache.delete(url);
    discoveryCache.set(url, {
      html,
      bytes: html?.length ?? 0,
      expiresAt: Date.now() + DISCOVERY_TTL_MS,
    });
    trimDiscoveryCache();
    return html;
  });
  discoveryInflight.set(url, request);
  void request.finally(() => discoveryInflight.delete(url));
  return request;
}

// ---------------------------------------------------------------------------
// Shared anchor discovery
// ---------------------------------------------------------------------------

/**
 * Discover a provider listing URL from a page's anchors. Pure and unit-testable;
 * each provider supplies its own URL predicates.
 */
export function discoverListingFromAnchors(
  html: string,
  baseUrl: string,
  isProviderUrl: (raw: string) => boolean,
  parseListingUrl: (url: string) => string | null,
): string | null {
  const anchors = /<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi;
  let match: RegExpExecArray | null;
  const seen = new Set<string>();
  while ((match = anchors.exec(html)) !== null) {
    const href = (match[1] ?? '').trim();
    if (!href) continue;
    let abs: URL;
    try {
      abs = new URL(href, baseUrl);
    } catch {
      continue;
    }
    if (!isProviderUrl(abs.toString())) continue;
    const canonical = parseListingUrl(abs.toString());
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      return canonical;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Generic WebView message parsers
// ---------------------------------------------------------------------------

interface WebViewRatingMessage {
  type?: unknown;
  pageTitle?: unknown;
  provider?: unknown;
  ldRating?: unknown;
  ldCount?: unknown;
  ldName?: unknown;
  ldAddress?: unknown;
  hours?: unknown;
  geo?: unknown;
  automation?: unknown;
  challenge?: unknown;
  blocked?: unknown;
}

function parseWebViewGeo(value: unknown): GeoPoint | null {
  if (!value || typeof value !== 'object') return null;
  const g = value as Record<string, unknown>;
  const lat =
    typeof g.lat === 'number' ? g.lat : typeof g.lat === 'string' ? parseFloat(g.lat) : NaN;
  const lng =
    typeof g.lng === 'number' ? g.lng : typeof g.lng === 'string' ? parseFloat(g.lng) : NaN;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

/**
 * Parse a listing-stage WebView payload (`{ type: 'external-rating', … }`) into
 * the same RawExternalRating shape the fetch path produces, so both share one
 * validation pipeline.
 */
export function parseRatingMessageFromWebView(
  data: string,
  provider: ExternalRatingProviderId,
): RawExternalRating | null {
  let msg: WebViewRatingMessage;
  try {
    msg = JSON.parse(data) as WebViewRatingMessage;
  } catch {
    return null;
  }
  if (msg.type !== 'external-rating' || msg.provider !== provider) return null;

  const automation = Array.isArray(msg.automation)
    ? (msg.automation as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];
  const automationRating = automation
    .map(parseRatingFromStarText)
    .find((r): r is number => r != null);
  const automationCount = automation.map(parseExactCount).find((c): c is number => c != null);

  const ldRating = typeof msg.ldRating === 'number' ? msg.ldRating : null;
  const ldCount = typeof msg.ldCount === 'number' ? msg.ldCount : null;

  return {
    rating: ldRating ?? automationRating ?? null,
    reviewCount: ldCount ?? automationCount ?? null,
    listingName: typeof msg.ldName === 'string' ? msg.ldName : null,
    listingAddress: typeof msg.ldAddress === 'string' ? msg.ldAddress : null,
    hours: typeof msg.hours === 'string' ? msg.hours : null,
    geo: parseWebViewGeo(msg.geo),
    pageTitle: typeof msg.pageTitle === 'string' ? msg.pageTitle : null,
    challenge: msg.challenge === true,
    blocked: msg.blocked === true,
  };
}

/**
 * Read the block/challenge verdict from any collector payload. Search pages
 * can be blocked too, and their payload has no rating fields to classify.
 */
export function parsePageVerdict(data: string): { blocked: boolean; challenge: boolean } {
  try {
    const msg = JSON.parse(data) as { blocked?: unknown; challenge?: unknown };
    return { blocked: msg.blocked === true, challenge: msg.challenge === true };
  } catch {
    return { blocked: false, challenge: false };
  }
}

/**
 * Parse a search-stage WebView payload (`{ type: 'rating-search', … }`) into
 * candidate listings.
 */
export function parseSearchMessageFromWebView(
  data: string,
  provider: ExternalRatingProviderId,
): RatingSearchCandidate[] | null {
  let msg: { type?: unknown; provider?: unknown; candidates?: unknown };
  try {
    msg = JSON.parse(data) as typeof msg;
  } catch {
    return null;
  }
  if (msg.type !== 'rating-search' || msg.provider !== provider) return null;
  if (!Array.isArray(msg.candidates)) return null;

  const out: RatingSearchCandidate[] = [];
  for (const raw of msg.candidates) {
    if (!raw || typeof raw !== 'object') continue;
    const c = raw as Record<string, unknown>;
    if (typeof c.url !== 'string' || !c.url) continue;
    const candidate: RatingSearchCandidate = {
      url: c.url,
      name: typeof c.name === 'string' ? c.name : null,
      address: typeof c.address === 'string' ? c.address : null,
      geo: parseWebViewGeo(c.geo),
    };
    if (typeof c.rating === 'number' && Number.isFinite(c.rating)) candidate.rating = c.rating;
    if (typeof c.reviewCount === 'number' && Number.isInteger(c.reviewCount)) {
      candidate.reviewCount = c.reviewCount;
    }
    out.push(candidate);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Retriable injected collector
// ---------------------------------------------------------------------------

/**
 * Pacing shared by every provider collector.
 *
 * The stage clock (`STAGE_TIMEOUT_MS` in `useExternalRatings`) unmounts the
 * WebView when it fires, so a collector that is still retrying at that point
 * never posts — its verdict (including the challenge classification) is lost.
 * `COLLECTOR_INITIAL_DELAY_MS + (COLLECTOR_MAX_ATTEMPTS - 1) *
 * COLLECTOR_RETRY_INTERVAL_MS` MUST therefore stay comfortably under the stage
 * budget; a unit test asserts the invariant.
 *
 * The pacing is deliberately human: no DOM reads at document-start, a settle
 * pause before the first read, and roughly one read per second afterwards with
 * jitter. The previous 500 ms tight loop was as fast as a page-load monitor.
 */
export const COLLECTOR_INITIAL_DELAY_MS = 700;
export const COLLECTOR_RETRY_INTERVAL_MS = 1_000;
export const COLLECTOR_MAX_ATTEMPTS = 6;

/**
 * Shared ES5 snippet appended to every listing-stage collector. It reads the
 * business hours from JSON-LD `openingHoursSpecification` first, then falls
 * back to a generic visible-row scan ("Sunday 11:00 AM - 9:00 PM"), and
 * serializes the result into canonical-ish OSM syntax on `out.hours`
 * (e.g. "Su 11:00-21:00; Mo 10:00-21:00"). The TypeScript side normalizes it
 * again through `openingHoursToOsm`.
 */
export const EXTERNAL_HOURS_COLLECTOR_JS = `    out.hours = null;
    var __hoursRows = [];
    function __hourPad(n) { return n < 10 ? '0' + n : String(n); }
    function __hourDayIndex(str) {
      var s = String(str || '').toLowerCase();
      var m = /(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|wed|thu|fri|sat)/.exec(s);
      if (!m) return -1;
      var key = m[1].slice(0, 3);
      if (key === 'sun') return 0;
      if (key === 'mon') return 1;
      if (key === 'tue') return 2;
      if (key === 'wed') return 3;
      if (key === 'thu') return 4;
      if (key === 'fri') return 5;
      if (key === 'sat') return 6;
      return -1;
    }
    function __hourToMinutes(str) {
      var s = String(str || '').replace(/\\u00a0/g, ' ').trim().toLowerCase();
      if (!s) return -1;
      if (s === 'noon') return 12 * 60;
      if (s === 'midnight') return 0;
      if (s === '24:00') return 1440;
      var m = /^(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm|a|p)?$/.exec(s);
      if (!m) {
        var m4 = /^(\\d{3,4})$/.exec(s);
        if (m4) {
          var n = Number(s);
          if (n % 100 > 59) return -1;
          return Math.floor(n / 100) * 60 + (n % 100);
        }
        return -1;
      }
      if (m[2] == null && !m[3]) return -1;
      var h = parseInt(m[1], 10);
      var min = m[2] ? parseInt(m[2], 10) : 0;
      if (h > 23 || min > 59) return -1;
      if (m[3]) {
        if (h < 1 || h > 12) return -1;
        if (h === 12) h = 0;
        if (m[3].charAt(0) === 'p') h += 12;
      }
      return h * 60 + min;
    }
    function __hourAdd(day, opens, closes) {
      if (day < 0 || day > 6) return false;
      var o = __hourToMinutes(opens);
      var c = __hourToMinutes(closes);
      if (o < 0 || o >= 1440 || c < 0) return false;
      if (c === 0) c = 1440;
      if (o === c) return false;
      __hoursRows.push([day, o, c]);
      return true;
    }
    function __hourRangeText(day, text) {
      var t = String(text || '').replace(/[\\u2013\\u2014\\u2212]/g, '-').replace(/\\u00a0/g, ' ').replace(/\\s+/g, ' ').trim();
      if (!t) return false;
      if (/closed/i.test(t) && !/\\d/.test(t)) return true;
      if (/24\\s*hours|open\\s*24|24\\s*\\/\\s*7/i.test(t)) {
        __hoursRows.push([day, 0, 1440]);
        return true;
      }
      t = t.replace(/^(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|wed|thu|fri|sat)(?![a-z])\\.?,?\\s*/i, '');
      var re = /(\\d{1,2}(?::\\d{2})?\\s*(?:am|pm|a|p)?)\\s*(?:-|to)\\s*(\\d{1,2}(?::\\d{2})?\\s*(?:am|pm|a|p)?)/gi;
      var m;
      var added = false;
      while ((m = re.exec(t)) !== null) {
        if (__hourAdd(day, m[1], m[2])) added = true;
      }
      return added;
    }
    function __hourAddSpec(spec) {
      if (!spec || typeof spec !== 'object') return;
      var opens = spec.opens || spec.start || spec.from || null;
      var closes = spec.closes || spec.end || spec.to || null;
      if (!opens || !closes) return;
      var days = spec.dayOfWeek || spec.days || null;
      if (days == null) return;
      var list = Object.prototype.toString.call(days) === '[object Array]' ? days : String(days).split(',');
      for (var hi = 0; hi < list.length; hi++) {
        var hd = __hourDayIndex(list[hi]);
        if (hd >= 0) __hourAdd(hd, opens, closes);
      }
    }
    function __collectHoursFromJsonLd() {
      var scripts = document.querySelectorAll('script[type="application/ld+json"]');
      for (var hi = 0; hi < scripts.length; hi++) {
        try {
          var data = JSON.parse(scripts[hi].textContent || 'null');
          var items = Object.prototype.toString.call(data) === '[object Array]' ? data : [data];
          for (var hk = 0; hk < items.length; hk++) {
            var it = items[hk];
            if (!it || typeof it !== 'object') continue;
            var specs = it.openingHoursSpecification;
            if (!specs) continue;
            var list = Object.prototype.toString.call(specs) === '[object Array]' ? specs : [specs];
            for (var hs = 0; hs < list.length; hs++) __hourAddSpec(list[hs]);
          }
        } catch (e) {}
      }
    }
    function __collectHoursFromDom() {
      if (__hoursRows.length > 0) return;
      try {
        if (!document.body) return;
        var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null, false);
        var seen = {};
        var steps = 0;
        while (walker.nextNode() && steps < 12000) {
          steps++;
          var rawText = String(walker.currentNode.nodeValue || '');
          var text = rawText.replace(/\\u00a0/g, ' ').replace(/\\s+/g, ' ').trim();
          if (!text || text.length > 120) continue;
          var dm = /^(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tue|wed|thu|fri|sat)(?![a-z])/i.exec(text);
          if (!dm) continue;
          var day = __hourDayIndex(dm[1]);
          if (day < 0 || seen[day]) continue;
          var candidate = text;
          var el = walker.currentNode.parentElement;
          for (var up = 0; up < 3 && el; up++) {
            var et = String(el.textContent || '').replace(/\\u00a0/g, ' ').replace(/\\s+/g, ' ').trim();
            if (et.length > candidate.length && et.length <= 160) {
              var names = et.match(/sunday|monday|tuesday|wednesday|thursday|friday|saturday/gi);
              if (names && names.length > 1) break;
              candidate = et;
            }
            el = el.parentElement;
          }
          var hasRange = /(\\d{1,2}(?::\\d{2})?\\s*(?:am|pm|a|p)?)\\s*(?:-|to)\\s*(\\d{1,2}(?::\\d{2})?\\s*(?:am|pm|a|p)?)/i.test(candidate);
          if (!hasRange && !/24\\s*hours|closed/i.test(candidate)) continue;
          if (__hourRangeText(day, candidate)) seen[day] = true;
        }
      } catch (e) {}
    }
    __collectHoursFromJsonLd();
    __collectHoursFromDom();
    if (__hoursRows.length > 0) {
      var __byDay = [[], [], [], [], [], [], []];
      for (var __i = 0; __i < __hoursRows.length; __i++) {
        var __r = __hoursRows[__i];
        if (__r[0] >= 0 && __r[0] <= 6) __byDay[__r[0]].push(__r);
      }
      var __dayKeys = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
      var __parts = [];
      for (var __d = 0; __d < 7; __d++) {
        if (!__byDay[__d].length) continue;
        var __ranges = [];
        var __seenRange = {};
        for (var __j = 0; __j < __byDay[__d].length; __j++) {
          var __row = __byDay[__d][__j];
          var __o = __row[1];
          var __c = __row[2];
          var __key = __o + '-' + __c;
          if (__seenRange[__key]) continue;
          __seenRange[__key] = true;
          __ranges.push(__hourPad(Math.floor(__o / 60)) + ':' + __hourPad(__o % 60) + '-' + __hourPad(Math.floor(__c / 60)) + ':' + __hourPad(__c % 60));
        }
        __parts.push(__dayKeys[__d] + ' ' + __ranges.join(','));
      }
      if (__parts.length > 0) out.hours = __parts.join('; ');
    }`;

/**
 * Build the standard injected-collector wrapper around a provider's `collect()`
 * body. Replaces the old one-shot `SENT` latch: the collector re-runs on an
 * interval until it has data or time runs out, so a page that is briefly
 * presenting a DataDome interstitial gets re-read once it clears (verified:
 * Yelp's interstitial auto-resolves within seconds in a warmed WebView).
 *
 * A no-data page is only classified as a challenge when a real interstitial is
 * present (protection iframe or interstitial copy in the visible text). A page
 * that merely embeds a DataDome script bundle — which both providers' valid
 * pages do — and has not hydrated yet stays verdict-free, so the controller
 * treats the stage as retryable instead of remembering "no ratings".
 *
 * The generated script is ES5-compatible — it runs inside third-party pages.
 *
 * @param providerId    Value posted as `provider` on every message.
 * @param payloadType   `'external-rating'` or `'rating-search'`.
 * @param hasDataJs     ES5 expression, evaluated in page context; true when
 *                      `out` carries the data worth posting.
 * @param collectBodyJs ES5 statements that populate `out` from the DOM.
 * @param initialDelayMs / retryIntervalMs / maxAttempts — pacing.
 */
export function buildCollectorScript(opts: {
  providerId: string;
  payloadType: 'external-rating' | 'rating-search';
  hasDataJs: string;
  collectBodyJs: string;
  initialDelayMs?: number;
  retryIntervalMs?: number;
  maxAttempts?: number;
}): string {
  const initialDelayMs = opts.initialDelayMs ?? COLLECTOR_INITIAL_DELAY_MS;
  const retryIntervalMs = opts.retryIntervalMs ?? COLLECTOR_RETRY_INTERVAL_MS;
  const maxAttempts = opts.maxAttempts ?? COLLECTOR_MAX_ATTEMPTS;
  return `(function () {
  var ATTEMPTS = ${JSON.stringify(maxAttempts)};
  var INTERVAL = ${JSON.stringify(retryIntervalMs)};
  var FIRST_DELAY = ${JSON.stringify(initialDelayMs)};
  var TYPE = ${JSON.stringify(opts.payloadType)};
  var PROVIDER = ${JSON.stringify(opts.providerId)};
  var SENT = false;
  function post(obj) {
    if (SENT) return;
    SENT = true;
    try { window.ReactNativeWebView.postMessage(JSON.stringify(obj)); } catch (e) {}
  }
  function collect() {
    var out = { type: TYPE, provider: PROVIDER };
${opts.collectBodyJs}
    // A page that produced data needs no verdict: interstitial signals only
    // fence off the no-data case, so the success path skips the scans below.
    var hasData = ${opts.hasDataJs};
    if (hasData) { out.blocked = false; out.challenge = false; post(out); return; }
    var CHALLENGE_PHRASES = ['just a moment', 'verify you are human', 'are you a robot', 'attention required'];
    var BLOCK_MARKERS = ['you have been blocked', 'behaviour of the browser has caught our attention'];
    // A challenge is a *real interstitial*, not the mere presence of an
    // anti-bot marker: every provider page embeds DataDome/Akamai bundles in
    // its valid documents, so script-tag markers would brand every slow page
    // a challenge. Structural signals only: a protection iframe, or
    // interstitial copy in the visible text.
    var challengeHit = false;
    try {
      var frames = document.querySelectorAll('iframe');
      for (var fi = 0; fi < frames.length; fi++) {
        var fsrc = ((frames[fi].getAttribute && frames[fi].getAttribute('src')) || '').toLowerCase();
        if (fsrc.indexOf('captcha-delivery') !== -1 || fsrc.indexOf('datadome') !== -1 || fsrc.indexOf('px-captcha') !== -1 || fsrc.indexOf('challenges.cloudflare') !== -1 || fsrc.indexOf('hcaptcha') !== -1) {
          challengeHit = true;
          break;
        }
      }
    } catch (e) { /* no iframe access — fall through to text checks */ }
    // Block copy is checked against *visible* text: page bundles and inline
    // scripts can contain the same phrases without the page being blocked.
    // Reading innerText forces a layout pass on the provider's (often very
    // heavy) page, so it is gated on a cheap DOM-string scan first — the
    // interstitial/block copy is always part of the document itself.
    var blockHit = false;
    if (!challengeHit) {
      var gateHit = false;
      var low = document.body ? String(document.body.innerHTML).toLowerCase() : '';
      for (var gi = 0; gi < CHALLENGE_PHRASES.length && !gateHit; gi++) {
        if (low.indexOf(CHALLENGE_PHRASES[gi]) !== -1) { gateHit = true; break; }
      }
      for (var bgi = 0; bgi < BLOCK_MARKERS.length && !gateHit; bgi++) {
        if (low.indexOf(BLOCK_MARKERS[bgi]) !== -1) { gateHit = true; break; }
      }
      if (gateHit) {
        var visible = document.body ? String(document.body.innerText || '').toLowerCase() : '';
        for (var bi = 0; bi < BLOCK_MARKERS.length; bi++) {
          if (visible.indexOf(BLOCK_MARKERS[bi]) !== -1) { blockHit = true; break; }
        }
        if (!blockHit) {
          for (var ci = 0; ci < CHALLENGE_PHRASES.length; ci++) {
            if (visible.indexOf(CHALLENGE_PHRASES[ci]) !== -1) { challengeHit = true; break; }
          }
        }
      }
    }
    out.blocked = blockHit;
    out.challenge = challengeHit;
    ATTEMPTS -= 1;
    if (ATTEMPTS > 0) {
      var delay = INTERVAL;
      // Human-ish jitter: never read the page on a metronomic schedule.
      try { delay += Math.floor(Math.random() * (INTERVAL > 300 ? 300 : INTERVAL)); } catch (e) {}
      setTimeout(collect, delay);
      return;
    }
    // Attempts exhausted: post the final (possibly challenge/empty) state once
    // so the stage settles promptly instead of waiting out the controller
    // timeout — a collector SHALL post exactly once per page.
    post(out);
  }
  if (FIRST_DELAY > 0) { setTimeout(collect, FIRST_DELAY); } else { collect(); }
  return true;
})();`;
}

interface CacheEntry {
  summary: ExternalRatingSummary;
  expiresAt: number;
}

const CACHE_TTL_MS = 60 * 60 * 1000;
const MAX_CACHE_ENTRIES = 200;
const ratingCache = new Map<string, CacheEntry>();

export function clearExternalRatingCache(): void {
  ratingCache.clear();
  clearDiscoveryCache();
}

function cacheKey(provider: ExternalRatingProviderId, listingUrl: string): string {
  return `${provider}:${listingUrl}`;
}

export function getCachedExternalRating(
  provider: ExternalRatingProviderId,
  listingUrl: string,
): ExternalRatingSummary | null {
  const entry = ratingCache.get(cacheKey(provider, listingUrl));
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    ratingCache.delete(cacheKey(provider, listingUrl));
    return null;
  }
  return entry.summary;
}

export function setCachedExternalRating(
  provider: ExternalRatingProviderId,
  listingUrl: string,
  summary: ExternalRatingSummary,
): void {
  if (ratingCache.size >= MAX_CACHE_ENTRIES) {
    const first = ratingCache.keys().next().value;
    if (first !== undefined) ratingCache.delete(first);
  }
  ratingCache.set(cacheKey(provider, listingUrl), {
    summary,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
}
