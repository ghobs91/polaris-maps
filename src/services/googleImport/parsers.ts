import { extractCoordsFromGoogleMapsUrl, isValidLatLng, normalizeLatLng } from './coords';
import type { ImportCandidate, GoogleImportSource } from './types';

let sequence = 0;

function nextId(prefix: string): string {
  sequence += 1;
  return `${prefix}_${Date.now().toString(36)}_${sequence}`;
}

function parseNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function parseRating(value: unknown): number | undefined {
  const n = parseNumber(value);
  if (n === undefined || !Number.isInteger(n) || n < 1 || n > 5) return undefined;
  return n;
}

function parseEpochSeconds(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value / 1000) : Math.floor(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value);
    if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
  }
  return undefined;
}

function textField(value: unknown, max = 2000): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, max);
}

/** Trim and bound a Google Maps saved-list name for display and matching. */
export function cleanSourceListName(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const cleaned = value.replace(/\s+/g, ' ').trim().slice(0, 80);
  return cleaned || undefined;
}

function sourceListNameFromProps(props: Record<string, unknown>): string | undefined {
  return cleanSourceListName(
    textField(props.list_name ?? props.listName ?? props.sourceListName, 80),
  );
}

function coordinateFields(
  lat: unknown,
  lng: unknown,
  url: string | undefined,
): { lat?: number; lng?: number } {
  const direct = normalizeLatLng(lat, lng);
  if (direct) return direct;
  const fromUrl = extractCoordsFromGoogleMapsUrl(url);
  if (fromUrl) return fromUrl;
  return { lat: undefined, lng: undefined };
}

/**
 * Read coordinates from any shape Google exports use: GeoJSON `[lon, lat]`
 * arrays, Data Portability `{latitude, longitude}` objects, `{lat, lng}` and
 * nested `latLng` objects. Invalid or `[0, 0]` values are rejected upstream by
 * `isValidLatLng` and flagged `needsReview` instead of dropped.
 */
function coordsFromGeometry(coords: unknown): { lat: number; lng: number } | undefined {
  if (Array.isArray(coords) && coords.length >= 2) {
    return normalizeLatLng(coords[1], coords[0]) ?? undefined;
  }
  if (coords && typeof coords === 'object') {
    const obj = coords as Record<string, unknown>;
    const nested = obj.latLng ?? obj.latlng ?? obj.location;
    if (nested && nested !== coords && typeof nested === 'object') {
      const inner = coordsFromGeometry(nested);
      if (inner) return inner;
    }
    return (
      normalizeLatLng(
        obj.latitude ?? obj.lat ?? obj.Latitude,
        obj.longitude ?? obj.lng ?? obj.lon ?? obj.Longitude,
      ) ?? undefined
    );
  }
  return undefined;
}

function featureProps(feature: unknown): Record<string, unknown> | undefined {
  if (!feature || typeof feature !== 'object') return undefined;
  const record = feature as Record<string, unknown>;
  const singular = record.property;
  if (singular && typeof singular === 'object') return singular as Record<string, unknown>;
  const plural = record.properties;
  if (plural && typeof plural === 'object') return plural as Record<string, unknown>;
  return record;
}

/**
 * Parse Google Data Portability `maps.reviews` GeoJSON (same shape as Takeout
 * `Reviews.json`). Unlike the older review-only parser, entries whose
 * coordinates are missing or `[0, 0]` are kept with `needsReview: true` so the
 * migration can resolve them or let the user pin them instead of dropping
 * them silently.
 */
export function parseReviewsGeoJson(
  jsonText: string,
  source: GoogleImportSource = 'google_portability',
): ImportCandidate[] {
  let data: unknown;
  try {
    data = JSON.parse(jsonText);
  } catch {
    throw new Error('That file is not valid JSON — pick Reviews.json from your Google export.');
  }

  const rawFeatures: unknown[] = Array.isArray(data)
    ? data
    : Array.isArray((data as { features?: unknown })?.features)
      ? ((data as { features: unknown[] }).features ?? [])
      : [];

  const candidates: ImportCandidate[] = [];
  for (const raw of rawFeatures) {
    const feature = raw as {
      geometry?: { type?: string; coordinates?: unknown };
      properties?: Record<string, unknown>;
      property?: Record<string, unknown>;
    };
    const props = featureProps(raw);
    if (!props) continue;

    const location = (props.location ?? {}) as { name?: unknown; address?: unknown };
    const name = textField(props.name ?? location.name ?? props.title ?? props.place_name, 500);
    if (!name) continue;

    const address = textField(props.address ?? location.address, 500);
    const googleMapsUrl = textField(
      props.google_maps_url ?? props.googleMapsUrl ?? props.url,
      2000,
    );
    const coords = feature.geometry?.coordinates;

    let lat: number | undefined;
    let lng: number | undefined;
    const parsedCoords = coordsFromGeometry(coords);
    if (parsedCoords) {
      lat = parsedCoords.lat;
      lng = parsedCoords.lng;
    }
    if (lat === undefined || lng === undefined) {
      const fromUrl = extractCoordsFromGoogleMapsUrl(googleMapsUrl);
      if (fromUrl) {
        lat = fromUrl.lat;
        lng = fromUrl.lng;
      }
    }

    const rating = parseRating(
      props.five_star_rating_published ?? props.rating ?? props.star_rating,
    );
    const reviewText = textField(
      props.review_text_published ?? props.reviewText ?? props.review_text,
      2000,
    );
    const createdAt = parseEpochSeconds(props.date ?? props.createdAt ?? props.created_at);
    const sourceListName = sourceListNameFromProps(props);

    candidates.push({
      id: nextId('review'),
      name,
      ...(address ? { address } : {}),
      ...(isValidLatLng(lat, lng) ? { lat, lng } : { needsReview: true }),
      ...(googleMapsUrl ? { googleMapsUrl } : {}),
      ...(rating !== undefined ? { rating } : {}),
      ...(reviewText ? { reviewText } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(sourceListName ? { sourceListName } : {}),
      source,
    });
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// CSV (Google Takeout Saved/*.csv, or exported CSV lists)
// ---------------------------------------------------------------------------

/**
 * RFC 4180 CSV tokenizer: quoted fields, embedded commas, escaped quotes and
 * newlines inside quoted notes are all preserved across records.
 */
export function parseCsvRecords(csvText: string): string[][] {
  const text = csvText.replace(/^\uFEFF/, '');
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let inQuotes = false;
  let sawAny = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      sawAny = true;
    } else if (ch === ',') {
      record.push(field);
      field = '';
      sawAny = true;
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      if (sawAny || field.length > 0 || record.length > 0) {
        record.push(field);
        records.push(record);
      }
      record = [];
      field = '';
      sawAny = false;
    } else {
      field += ch;
      sawAny = true;
    }
  }
  if (sawAny || field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  // Drop entirely empty rows.
  return records.filter((row) => row.some((cell) => cell.trim().length > 0));
}

const HEADER_ALIASES: Record<string, string> = {
  title: 'title',
  name: 'title',
  'place name': 'title',
  note: 'note',
  notes: 'note',
  comment: 'comment',
  comments: 'comment',
  url: 'url',
  link: 'url',
  'google maps url': 'url',
  googlemapsurl: 'url',
  address: 'address',
  latitude: 'lat',
  lat: 'lat',
  longitude: 'lng',
  lng: 'lng',
  lon: 'lng',
  rating: 'rating',
};

function mapHeader(header: string[]): Record<string, number> {
  const mapping: Record<string, number> = {};
  header.forEach((cell, index) => {
    const key = HEADER_ALIASES[cell.trim().toLowerCase()];
    if (key && mapping[key] === undefined) mapping[key] = index;
  });
  return mapping;
}

function isHeaderRow(row: string[]): boolean {
  const mapped = mapHeader(row);
  return mapped.title !== undefined || mapped.url !== undefined || mapped.note !== undefined;
}

/**
 * Parse a Takeout `Saved/*.csv` list. Handles quoted titles, commas in notes,
 * multiline quoted notes, short `maps.app.goo.gl` links (left unresolved for
 * geocoding) and long `@lat,lng` URLs (coordinates extracted immediately).
 */
export function parseSavedCsv(
  csvText: string,
  source: GoogleImportSource = 'csv',
  sourceListName?: string,
): ImportCandidate[] {
  const records = parseCsvRecords(csvText);
  if (records.length === 0) return [];
  const listName = cleanSourceListName(sourceListName);

  const hasHeader = isHeaderRow(records[0]);
  const headerMap = hasHeader ? mapHeader(records[0]) : null;
  const dataRows = hasHeader ? records.slice(1) : records;

  const candidates: ImportCandidate[] = [];
  for (const row of dataRows) {
    const get = (key: string, fallbackIndex?: number): string | undefined => {
      const index = headerMap ? headerMap[key] : fallbackIndex;
      if (index === undefined) return undefined;
      return row[index];
    };

    const title = textField(get('title', 0), 500);
    const url = textField(get('url', 2), 2000);
    const note = textField(get('note', 1), 5000);
    const comment = textField(get('comment', 3), 5000);
    const address = textField(get('address'), 500);
    if (!title && !url) continue;

    const latValue = headerMap?.lat !== undefined ? row[headerMap.lat] : undefined;
    const lngValue = headerMap?.lng !== undefined ? row[headerMap.lng] : undefined;
    const coords = coordinateFields(parseNumber(latValue), parseNumber(lngValue), url);
    const rating = parseRating(headerMap?.rating !== undefined ? row[headerMap.rating] : undefined);
    const combinedNote = [note, comment && comment !== note ? comment : undefined]
      .filter(Boolean)
      .join('\n');

    candidates.push({
      id: nextId('csv'),
      name: title ?? address ?? url ?? 'Unknown Place',
      ...(address ? { address } : {}),
      ...(coords.lat !== undefined && coords.lng !== undefined
        ? { lat: coords.lat, lng: coords.lng }
        : { needsReview: true }),
      ...(url ? { googleMapsUrl: url } : {}),
      ...(combinedNote ? { note: combinedNote } : {}),
      ...(rating !== undefined ? { rating } : {}),
      ...(listName ? { sourceListName: listName } : {}),
      source,
    });
  }
  return candidates;
}

// ---------------------------------------------------------------------------
// Legacy / generic JSON exports (Takeout JSON, GeoJSON saved places)
// ---------------------------------------------------------------------------

interface GenericFeature {
  type?: string;
  geometry?: {
    type?: string;
    coordinates?: unknown;
    location?: { lat?: unknown; lng?: unknown };
  };
  properties?: Record<string, unknown>;
  property?: Record<string, unknown>;
  [key: string]: unknown;
}

function parseGenericFeature(
  feature: GenericFeature,
  source: GoogleImportSource,
  defaultListName?: string,
): ImportCandidate | null {
  const props = featureProps(feature) ?? (feature as Record<string, unknown>);
  const location = (props.location ?? {}) as Record<string, unknown>;
  const aliasType = textField(props.type ?? props.alias_type ?? props.aliasType, 40);
  const aliasName =
    aliasType && /^(home|work)$/i.test(aliasType)
      ? `${aliasType[0].toUpperCase()}${aliasType.slice(1).toLowerCase()}`
      : undefined;
  const name = textField(
    props.name ?? props.title ?? props.Name ?? props.label ?? location.name ?? aliasName,
    500,
  );
  if (!name) return null;

  const url = textField(
    props.google_maps_url ??
      props.googleMapsUrl ??
      props['Google Maps URL'] ??
      props.url ??
      props.URL,
    2000,
  );
  const address = textField(props.address ?? props.Address ?? location.address, 500);
  const note = textField(props.note ?? props.description ?? props.comment ?? props.notes, 5000);
  const reviewText = textField(props.review_text_published ?? props.reviewText, 2000);
  const rating = parseRating(props.five_star_rating_published ?? props.rating ?? props.star_rating);
  const createdAt = parseEpochSeconds(props.date ?? props.createdAt ?? props.created_at);
  const sourceListName = sourceListNameFromProps(props) ?? cleanSourceListName(defaultListName);

  let lat: number | undefined;
  let lng: number | undefined;
  const parsedCoords = coordsFromGeometry(feature.geometry?.coordinates);
  if (parsedCoords) {
    lat = parsedCoords.lat;
    lng = parsedCoords.lng;
  }
  if (lat === undefined && feature.geometry?.location) {
    const parsed = normalizeLatLng(feature.geometry.location.lat, feature.geometry.location.lng);
    if (parsed) {
      lat = parsed.lat;
      lng = parsed.lng;
    }
  }
  if (lat === undefined) {
    const geo = props.Location as
      | { 'Geo Coordinates'?: { Latitude?: unknown; Longitude?: unknown } }
      | undefined;
    if (geo?.['Geo Coordinates']) {
      const parsed = normalizeLatLng(
        geo['Geo Coordinates'].Latitude,
        geo['Geo Coordinates'].Longitude,
      );
      if (parsed) {
        lat = parsed.lat;
        lng = parsed.lng;
      }
    }
  }
  if (lat === undefined) {
    const parsed = normalizeLatLng(
      props.latitude ?? props.Latitude ?? props.lat,
      props.longitude ?? props.Longitude ?? props.lng ?? props.lon,
    );
    if (parsed) {
      lat = parsed.lat;
      lng = parsed.lng;
    }
  }
  if (lat === undefined) {
    const fromUrl = extractCoordsFromGoogleMapsUrl(url);
    if (fromUrl) {
      lat = fromUrl.lat;
      lng = fromUrl.lng;
    }
  }

  return {
    id: nextId('json'),
    name,
    ...(address ? { address } : {}),
    ...(isValidLatLng(lat, lng) ? { lat, lng } : { needsReview: true }),
    ...(url ? { googleMapsUrl: url } : {}),
    ...(note ? { note } : {}),
    ...(reviewText ? { reviewText } : {}),
    ...(rating !== undefined ? { rating } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(sourceListName ? { sourceListName } : {}),
    source,
  };
}

/**
 * Parse legacy Google Takeout JSON and GeoJSON saved-place exports. Review
 * fields are also recognised when a file mixes both.
 */
export function parseLegacyJson(
  jsonText: string,
  source: GoogleImportSource = 'geojson',
  defaultListName?: string,
): ImportCandidate[] {
  let data: unknown;
  try {
    data = JSON.parse(jsonText);
  } catch {
    throw new Error('That file is not valid JSON.');
  }

  let features: GenericFeature[] = [];
  if (Array.isArray(data)) {
    features = data as GenericFeature[];
  } else if (Array.isArray((data as { features?: unknown })?.features)) {
    features = (data as { features: GenericFeature[] }).features;
  } else if (Array.isArray((data as { items?: unknown })?.items)) {
    features = (data as { items: GenericFeature[] }).items;
  } else if (data && typeof data === 'object') {
    features = [data as GenericFeature];
  }

  return features
    .map((feature) => parseGenericFeature(feature, source, defaultListName))
    .filter((candidate): candidate is ImportCandidate => candidate !== null);
}

/** Dispatch a JSON/GeoJSON payload, preferring review parsing when present. */
export function parseJsonOrGeoJson(
  jsonText: string,
  source: GoogleImportSource,
  defaultListName?: string,
): ImportCandidate[] {
  let data: unknown;
  try {
    data = JSON.parse(jsonText);
  } catch {
    throw new Error('That file is not valid JSON.');
  }
  const features = Array.isArray((data as { features?: unknown })?.features)
    ? (data as { features: unknown[] }).features
    : Array.isArray((data as { items?: unknown })?.items)
      ? (data as { items: unknown[] }).items
      : Array.isArray(data)
        ? (data as unknown[])
        : [];
  const looksLikeReviews = features.some((raw) => {
    const props = featureProps(raw);
    return Boolean(
      props &&
      (props.five_star_rating_published !== undefined || props.review_text_published !== undefined),
    );
  });
  return looksLikeReviews
    ? parseReviewsGeoJson(jsonText, source)
    : parseLegacyJson(jsonText, source, defaultListName);
}

/** Parse a Maps/GeoJSON file where reviews have rating/review text. */
export function parseReviewsFile(
  jsonText: string,
  source: GoogleImportSource = 'takeout_zip',
): ImportCandidate[] {
  return parseJsonOrGeoJson(jsonText, source);
}
