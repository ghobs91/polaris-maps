/**
 * TripAdvisor provider for on-device aggregate ratings.
 *
 * Resolution is browser-only: TripAdvisor treats headerless app requests as
 * bot traffic, so a plain fetch is a guaranteed challenge and only adds a bot
 * signature to the device. The hidden WebView is the single transport. Only the
 * `tripadvisor.com` / `www.tripadvisor.com` hosts are ever loaded, direct
 * listing references only — no search-engine scraping, no CAPTCHA solving, no
 * stealth.
 */

import {
  buildCollectorScript,
  COLLECTOR_INITIAL_DELAY_MS,
  COLLECTOR_MAX_ATTEMPTS,
  COLLECTOR_RETRY_INTERVAL_MS,
  EXTERNAL_HOURS_COLLECTOR_JS,
  EXTERNAL_RATINGS_USER_AGENT,
  discoverListingFromAnchors,
  extractLdBlocks,
  findAggregateRating,
  parseExactCount,
  parseRatingFromStarText,
  parseRatingMessageFromWebView,
  parseSearchMessageFromWebView,
  pageIsChallenge,
} from './core';
import type { ExternalRatingProvider } from './provider';
import type { RawExternalRating, RatingSearchCandidate } from './types';

// ---------------------------------------------------------------------------
// Host allowlist + URL validation
// ---------------------------------------------------------------------------

/**
 * Exact host allowlist. Deliberately narrow: only the primary .com host and its
 * www subdomain. Country variants require separate allowlisting and are
 * intentionally excluded until reviewed.
 */
export const TRIPADVISOR_ALLOWED_HOSTS = ['tripadvisor.com', 'www.tripadvisor.com'] as const;

export function isAllowedTripadvisorHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return (TRIPADVISOR_ALLOWED_HOSTS as readonly string[]).includes(host);
}

/** True for a tripadvisor.com http(s) URL. Never load anything else. */
export function isTripadvisorUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return (
      (u.protocol === 'https:' || u.protocol === 'http:') && isAllowedTripadvisorHost(u.hostname)
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Listing URL canonicalization
// ---------------------------------------------------------------------------

export interface TripadvisorListingInfo {
  url: string;
  placeId: string | null;
  listingType: string | null;
}

const TRIPADVISOR_LISTING_TYPES = [
  'Attraction',
  'Cruise',
  'CruiseShippingTerminal',
  'Flight',
  'GolfCourse',
  'HealthSpa',
  'Hotel',
  'Nightlife',
  'Restaurant',
  'Shopping',
  'Spa',
  'Tour',
  'ThingsToDo',
  'VacationRental',
];

/**
 * Parse a TripAdvisor listing URL into its structured pieces. Returns null when
 * the URL is not an allowed host or is not a listing.
 */
export function parseTripadvisorListingUrl(url: string): TripadvisorListingInfo | null {
  if (!isTripadvisorUrl(url)) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }

  const pathname = parsed.pathname;

  let listingType: string | null = null;
  for (const type of TRIPADVISOR_LISTING_TYPES) {
    const re = new RegExp(`(?:^|/)${type}(?:_Review|_[0-9]{3,})`, 'i');
    if (re.test(pathname)) {
      listingType = type;
      break;
    }
  }
  if (!listingType) return null;

  const idMatch = /(?:^|[-/])d([0-9]{3,})(?:[-/]|$)/.exec(pathname);
  const placeId = idMatch ? idMatch[1] : null;

  return { url: parsed.toString(), placeId: placeId ?? null, listingType };
}

/** Canonical listing URL for a TripAdvisor URL, or null when not a listing. */
export function canonicalTripadvisorListingUrl(url: string): string | null {
  return parseTripadvisorListingUrl(url)?.url ?? null;
}

/**
 * Resolve a TripAdvisor listing URL from a POI: explicit `polaris:tripadvisor`
 * tag first, then a caller-supplied override.
 */
export function resolveTripadvisorUrl(
  poi: { name: string; tags?: Record<string, string>; website?: string | null },
  options?: { overrideUrl?: string | null },
): string | null {
  const explicit = options?.overrideUrl ?? poi.tags?.['polaris:tripadvisor'];
  if (explicit && isTripadvisorUrl(explicit)) {
    return parseTripadvisorListingUrl(explicit)?.url ?? null;
  }
  return null;
}

/** Discover a TripAdvisor listing URL from a POI website's HTML anchors. */
export function discoverTripadvisorFromWebsiteHtml(html: string, baseUrl: string): string | null {
  return discoverListingFromAnchors(
    html,
    baseUrl,
    isTripadvisorUrl,
    canonicalTripadvisorListingUrl,
  );
}

// ---------------------------------------------------------------------------
// Fetch-path rating extraction
// ---------------------------------------------------------------------------

/** Collect `data-automation` review/rating/count element text. */
export function collectAutomationText(html: string): string[] {
  const out: string[] = [];
  const re = /<[^>]+data-automation=["'][^"']+["'][^>]*>([\s\S]*?)<\/[^>]+>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const tag = m[0];
    const automation = /\bdata-automation=["']([^"']+["'])/i.exec(tag);
    const value = (automation?.[1] ?? '').replace(/["']/g, '');
    const lower = value.toLowerCase();
    if (!/(review|rating|count)/.test(lower)) continue;
    const body = m[1] ?? '';
    const text = body
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (text) out.push(text);
  }
  return out;
}

/**
 * Extract a raw external rating from a TripAdvisor listing page's HTML.
 * Prefers JSON-LD `aggregateRating`; falls back to `data-automation` text.
 */
export function parseExternalRatingFromHtml(html: string): RawExternalRating | null {
  const ld = findAggregateRating(extractLdBlocks(html));

  const automation = collectAutomationText(html);
  let automationRating: number | null = null;
  let automationCount: number | null = null;
  for (const text of automation) {
    if (automationRating == null) automationRating = parseRatingFromStarText(text);
    if (automationCount == null) automationCount = parseExactCount(text);
  }

  const rating = ld.rating ?? automationRating;
  const count = ld.count ?? automationCount;
  const listingName = ld.name ?? null;

  const extracted = rating != null && count != null;
  // Markers alone are not a verdict: valid pages can carry DataDome scripts.
  if (pageIsChallenge(html, extracted)) return null;

  if (rating == null || count == null) return null;

  return {
    rating,
    reviewCount: count,
    listingName,
    listingAddress: ld.address ?? null,
    geo: ld.geo,
    challenge: false,
  };
}

// ---------------------------------------------------------------------------
// Injected JS for the hidden-WebView stages
// ---------------------------------------------------------------------------

/**
 * Listing-stage injected JS. Re-collects until JSON-LD `aggregateRating` or
 * `data-automation` text is available (or attempts run out), so a page briefly
 * presenting an anti-bot interstitial is re-read once it clears. No separate
 * challenge latch in-page: markers without data are not a verdict (verified
 * against live pages that embed DataDome scripts with full content).
 */
export const TRIPADVISOR_RATING_JS = buildCollectorScript({
  providerId: 'tripadvisor',
  payloadType: 'external-rating',
  hasDataJs: 'out.ldRating != null && out.ldCount != null && out.ldName != null',
  initialDelayMs: COLLECTOR_INITIAL_DELAY_MS,
  retryIntervalMs: COLLECTOR_RETRY_INTERVAL_MS,
  maxAttempts: COLLECTOR_MAX_ATTEMPTS,
  collectBodyJs: `    out.ldRating = null;
    out.ldCount = null;
    out.ldName = null;
    out.ldAddress = null;
    out.geo = null;
    out.automation = [];
    var fallbackName = null, fallbackAddress = null, fallbackGeo = null;
    var scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (var i = 0; i < scripts.length; i++) {
      try {
        var data = JSON.parse(scripts[i].textContent || 'null');
        var items = Array.isArray(data) ? data : [data];
        for (var k = 0; k < items.length; k++) {
          var it = items[k];
          if (!it || typeof it !== 'object') continue;
          var ar = it.aggregateRating;
          var arr = Array.isArray(ar) ? ar : (ar ? [ar] : []);
          var hasAgg = arr.length > 0;
          for (var a = 0; a < arr.length; a++) {
            if (out.ldRating == null && arr[a].ratingValue != null) out.ldRating = Number(arr[a].ratingValue);
            if (out.ldCount == null && arr[a].reviewCount != null) out.ldCount = Number(arr[a].reviewCount);
          }
          if (!hasAgg) {
            if (it.ratingValue != null) { if (out.ldRating == null) out.ldRating = Number(it.ratingValue); hasAgg = true; }
            if (it.reviewCount != null) { if (out.ldCount == null) out.ldCount = Number(it.reviewCount); hasAgg = true; }
          }
          // Only the object that owns the rating may name the listing; other
          // named blocks on the page can be tours, videos, or photo lists.
          if (hasAgg) {
            if (out.ldName == null && it.name) out.ldName = String(it.name);
            if (!out.ldAddress && it.address) {
              out.ldAddress = typeof it.address === 'string' ? it.address : (it.address.streetAddress || null);
            }
            if (!out.geo && it.geo && it.geo.latitude != null && it.geo.longitude != null) {
              out.geo = { lat: Number(it.geo.latitude), lng: Number(it.geo.longitude) };
            }
          } else if (fallbackName == null && it.name) {
            fallbackName = String(it.name);
            if (!fallbackAddress && it.address) fallbackAddress = typeof it.address === 'string' ? it.address : (it.address.streetAddress || null);
            if (!fallbackGeo && it.geo && it.geo.latitude != null && it.geo.longitude != null) fallbackGeo = { lat: Number(it.geo.latitude), lng: Number(it.geo.longitude) };
          }
          if (out.ldRating != null && out.ldCount != null && out.ldName != null) break;
        }
      } catch (e) { /* malformed JSON-LD — ignore */ }
    }
    if (out.ldName == null && fallbackName) out.ldName = fallbackName;
    if (!out.ldAddress && fallbackAddress) out.ldAddress = fallbackAddress;
    if (!out.geo && fallbackGeo) out.geo = fallbackGeo;
    if (out.ldRating == null || out.ldCount == null) {
      var autos = document.querySelectorAll('[data-automation]');
      for (var j = 0; j < autos.length; j++) {
        var dv = autos[j].getAttribute('data-automation') || '';
        var lower = dv.toLowerCase();
        if (lower.indexOf('review') !== -1 || lower.indexOf('rating') !== -1 || lower.indexOf('count') !== -1) {
          var txt = (autos[j].textContent || '').replace(/\\s+/g, ' ').trim();
          if (txt) out.automation.push(txt);
        }
      }
    }
${EXTERNAL_HOURS_COLLECTOR_JS}`,
});

/**
 * Search-stage injected JS. Re-collects until `_Review-` listing anchors appear
 * (or attempts run out). No separate challenge latch: markers without data are
 * not a verdict.
 */
export const TRIPADVISOR_SEARCH_JS = buildCollectorScript({
  providerId: 'tripadvisor',
  payloadType: 'rating-search',
  // Wait for a named candidate rather than an image-only anchor.
  hasDataJs: 'out.candidates.length > 0 && out.candidates.some(function (c) { return !!c.name; })',
  initialDelayMs: COLLECTOR_INITIAL_DELAY_MS,
  retryIntervalMs: COLLECTOR_RETRY_INTERVAL_MS,
  maxAttempts: COLLECTOR_MAX_ATTEMPTS,
  collectBodyJs: `    out.candidates = [];
    var seen = {};
    var anchors = document.querySelectorAll('a[href]');
    for (var i = 0; i < anchors.length && out.candidates.length < 20; i++) {
      var href = anchors[i].getAttribute('href') || '';
      if (href.indexOf('_Review-') === -1 && !/[A-Za-z]+_[0-9]{3,}/.test(href)) continue;
      var abs;
      try { abs = new URL(href, location.href).toString(); } catch (e) { continue; }
      if (seen[abs]) continue;
      seen[abs] = true;
      var name = (anchors[i].textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
      var cand = { url: abs, name: name || null, address: null, geo: null };
      var card = anchors[i];
      for (var up = 0; up < 4 && card.parentElement; up++) { card = card.parentElement; }
      var autos = card.querySelectorAll('[data-automation]');
      for (var a = 0; a < autos.length; a++) {
        var automation = (autos[a].getAttribute('data-automation') || '').toLowerCase();
        var text = (autos[a].textContent || '').replace(/\\s+/g, ' ').trim();
        var aria = autos[a].getAttribute('aria-label') || '';
        if (cand.rating == null && (automation.indexOf('rating') !== -1 || automation.indexOf('bubble') !== -1 || automation.indexOf('review') !== -1)) {
          var rm = /([0-9]+(?:\\.[0-9]+)?)\\s*star/i.exec(aria || text);
          if (rm) cand.rating = Number(rm[1]);
        }
        if (cand.reviewCount == null && (automation.indexOf('count') !== -1 || automation.indexOf('review') !== -1)) {
          var cm = /([0-9][0-9,]*)\\s*reviews?\\b/i.exec(text);
          if (cm) cand.reviewCount = parseInt(cm[1].replace(/,/g, ''), 10);
        }
        if (!cand.address && automation.indexOf('address') !== -1 && text) cand.address = text.slice(0, 200);
      }
      out.candidates.push(cand);
    }`,
});

/** Parse a listing-stage WebView payload for TripAdvisor. */
export function extractRatingFromWebViewMessage(data: string): RawExternalRating | null {
  return parseRatingMessageFromWebView(data, 'tripadvisor');
}

/** Parse a search-stage WebView payload for TripAdvisor. */
export function extractSearchFromWebViewMessage(data: string): RatingSearchCandidate[] | null {
  return parseSearchMessageFromWebView(data, 'tripadvisor');
}

/** Parse candidate listings from a TripAdvisor search results page. */
export function parseTripadvisorSearchResults(
  html: string,
  baseUrl: string,
): RatingSearchCandidate[] {
  const out: RatingSearchCandidate[] = [];
  const seen = new Set<string>();
  const anchorRe = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]{0,200}?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html)) !== null && out.length < 20) {
    const href = (m[1] ?? '').trim();
    if (!href) continue;
    let abs: URL;
    try {
      abs = new URL(href, baseUrl);
    } catch {
      continue;
    }
    const canonical = canonicalTripadvisorListingUrl(abs.toString());
    if (!canonical || seen.has(canonical)) continue;
    seen.add(canonical);
    const name = (m[2] ?? '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    out.push({ url: canonical, name: name || null, address: null, geo: null });
  }
  return out;
}

/**
 * Build a TripAdvisor search URL.
 *
 * Name only, deliberately: appending the street address made TripAdvisor rank
 * a same-named listing in another country above the local one (verified on
 * device: "Your Mother's House … 2349 Jericho Tpke" surfaced the Willemstad,
 * Curaçao restaurant first and no local candidate at all). The name-only
 * search surfaces same-named candidates; the listing stage's identity check
 * (name + geo/address) rejects the wrong branches.
 */
export function buildTripadvisorSearchUrl(name: string, _address: string | null): string {
  return `https://www.tripadvisor.com/Search?q=${encodeURIComponent(name)}`;
}

/** The TripAdvisor provider adapter. */
export const tripadvisorProvider: ExternalRatingProvider = {
  id: 'tripadvisor',
  allowedHosts: TRIPADVISOR_ALLOWED_HOSTS,
  // Mobile: TripAdvisor answers a desktop UA with a DataDome 403.
  userAgent: EXTERNAL_RATINGS_USER_AGENT,
  // TripAdvisor's edge rejects headerless app fetches; the hidden browser is
  // the only transport that can return a listing.
  supportsPlainFetch: false,
  isProviderUrl: isTripadvisorUrl,
  parseListingUrl: canonicalTripadvisorListingUrl,
  discoverFromWebsiteHtml: discoverTripadvisorFromWebsiteHtml,
  buildSearchUrl: buildTripadvisorSearchUrl,
  parseSearchResults: parseTripadvisorSearchResults,
  parseRatingFromHtml: parseExternalRatingFromHtml,
  listingJs: TRIPADVISOR_RATING_JS,
  searchJs: TRIPADVISOR_SEARCH_JS,
  parseRatingMessage: extractRatingFromWebViewMessage,
  parseSearchMessage: extractSearchFromWebViewMessage,
};
