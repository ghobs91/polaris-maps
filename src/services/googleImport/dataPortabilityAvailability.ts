/**
 * Countries where Google's "Share a copy of your data with a third party"
 * (Data Portability API) feature is available. Google publishes this list in
 * its Account Help centre; managed accounts, accounts for under-18s and
 * Advanced Protection accounts may still be ineligible.
 *
 * This is an approximate device-location check used only to decide whether to
 * surface the "Connect Google" entry point. It is never a security boundary;
 * the worker and Google still enforce eligibility. The Drive / Takeout wizard
 * stays available everywhere.
 */
export const GOOGLE_DATA_PORTABILITY_COUNTRIES: Readonly<Record<string, string>> = Object.freeze({
  AT: 'Austria',
  BE: 'Belgium',
  BG: 'Bulgaria',
  HR: 'Croatia',
  CY: 'Cyprus',
  CZ: 'Czechia',
  DK: 'Denmark',
  EE: 'Estonia',
  FI: 'Finland',
  FR: 'France',
  DE: 'Germany',
  GR: 'Greece',
  HU: 'Hungary',
  IE: 'Ireland',
  IT: 'Italy',
  LV: 'Latvia',
  LT: 'Lithuania',
  LU: 'Luxembourg',
  MT: 'Malta',
  NL: 'Netherlands',
  PL: 'Poland',
  PT: 'Portugal',
  RO: 'Romania',
  SK: 'Slovakia',
  SI: 'Slovenia',
  ES: 'Spain',
  SE: 'Sweden',
  CH: 'Switzerland',
  GB: 'United Kingdom',
});

const ELIGIBLE_COUNTRY_CODES = new Set(Object.keys(GOOGLE_DATA_PORTABILITY_COUNTRIES));

/**
 * IANA time zones for the eligible countries. If the device reports a
 * non-UTC zone that is not listed here, we treat it as ineligible rather than
 * falling back to the locale region, so a traveller in a non-supported country
 * does not see the option based on their home region.
 */
const TIME_ZONE_COUNTRY: Readonly<Record<string, string>> = Object.freeze({
  'Europe/Vienna': 'AT',
  'Europe/Brussels': 'BE',
  'Europe/Sofia': 'BG',
  'Europe/Zagreb': 'HR',
  'Asia/Nicosia': 'CY',
  'Europe/Nicosia': 'CY',
  'Europe/Prague': 'CZ',
  'Europe/Copenhagen': 'DK',
  'Europe/Tallinn': 'EE',
  'Europe/Helsinki': 'FI',
  'Europe/Paris': 'FR',
  'Europe/Berlin': 'DE',
  'Europe/Busingen': 'DE',
  'Europe/Athens': 'GR',
  'Europe/Budapest': 'HU',
  'Europe/Dublin': 'IE',
  'Europe/Rome': 'IT',
  'Europe/Riga': 'LV',
  'Europe/Vilnius': 'LT',
  'Europe/Luxembourg': 'LU',
  'Europe/Malta': 'MT',
  'Europe/Amsterdam': 'NL',
  'Europe/Warsaw': 'PL',
  'Europe/Lisbon': 'PT',
  'Atlantic/Madeira': 'PT',
  'Atlantic/Azores': 'PT',
  'Europe/Bucharest': 'RO',
  'Europe/Bratislava': 'SK',
  'Europe/Ljubljana': 'SI',
  'Europe/Madrid': 'ES',
  'Africa/Ceuta': 'ES',
  'Atlantic/Canary': 'ES',
  'Europe/Stockholm': 'SE',
  'Europe/Zurich': 'CH',
  'Europe/London': 'GB',
  'Europe/Belfast': 'GB',
  'Europe/Guernsey': 'GB',
  'Europe/Isle_of_Man': 'GB',
  'Europe/Jersey': 'GB',
});

const UTC_LIKE_TIME_ZONES = new Set(['', 'UTC', 'Etc/UTC', 'Etc/GMT', 'GMT', 'Zulu']);

export type GoogleDataPortabilityLocationSource = 'timezone' | 'locale' | 'unknown';

export interface GoogleDataPortabilityAvailability {
  available: boolean;
  countryCode: string | null;
  countryName: string | null;
  source: GoogleDataPortabilityLocationSource;
}

export interface GoogleDataPortabilityLocationInput {
  locale?: string;
  timeZone?: string;
}

/** Extract a two-letter region subtag from a BCP-47 / POSIX locale. */
export function getLocaleRegionCode(locale?: string): string | null {
  if (!locale) return null;
  const cleaned = locale.trim().replace(/_/g, '-');
  if (!cleaned) return null;
  for (const part of cleaned.split('-').slice(1)) {
    if (/^[A-Za-z]{2}$/.test(part)) {
      const upper = part.toUpperCase();
      // Skip script subtags (e.g. "Latn") — they are four letters, but guard
      // against unlikely two-letter non-region subtags such as extensions.
      return upper;
    }
  }
  return null;
}

export function getCountryCodeForTimeZone(timeZone?: string): string | null {
  if (!timeZone) return null;
  return TIME_ZONE_COUNTRY[timeZone.trim()] ?? null;
}

function readDeviceLocaleAndTimeZone(): { locale?: string; timeZone?: string } {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions();
    return { locale: resolved.locale, timeZone: resolved.timeZone };
  } catch {
    return {};
  }
}

/**
 * Resolve whether the current device appears to be in a Data Portability
 * country. Time zone is preferred when it is a real (non-UTC) IANA zone;
 * otherwise the device locale region is used.
 */
export function resolveGoogleDataPortabilityAvailability(
  input?: GoogleDataPortabilityLocationInput,
): GoogleDataPortabilityAvailability {
  const device = input ?? readDeviceLocaleAndTimeZone();
  const zone = (device.timeZone ?? '').trim();
  const zoneIsReal = zone.length > 0 && !UTC_LIKE_TIME_ZONES.has(zone);

  if (zoneIsReal) {
    const fromZone = getCountryCodeForTimeZone(zone);
    if (fromZone && ELIGIBLE_COUNTRY_CODES.has(fromZone)) {
      return {
        available: true,
        countryCode: fromZone,
        countryName: GOOGLE_DATA_PORTABILITY_COUNTRIES[fromZone] ?? null,
        source: 'timezone',
      };
    }
    // A real time zone outside the supported list is authoritative: do not
    // fall back to the locale region (avoids false positives while travelling).
    return { available: false, countryCode: null, countryName: null, source: 'timezone' };
  }

  const fromLocale = getLocaleRegionCode(device.locale);
  if (fromLocale && ELIGIBLE_COUNTRY_CODES.has(fromLocale)) {
    return {
      available: true,
      countryCode: fromLocale,
      countryName: GOOGLE_DATA_PORTABILITY_COUNTRIES[fromLocale] ?? null,
      source: 'locale',
    };
  }
  return {
    available: false,
    countryCode: fromLocale,
    countryName: null,
    source: fromLocale ? 'locale' : 'unknown',
  };
}

export function isGoogleDataPortabilityAvailable(
  input?: GoogleDataPortabilityLocationInput,
): boolean {
  return resolveGoogleDataPortabilityAvailability(input).available;
}
