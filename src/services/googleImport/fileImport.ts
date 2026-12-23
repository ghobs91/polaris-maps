import { base64ToBytes, readZipEntries, utf8Decode } from './zipReader';
import {
  cleanSourceListName,
  parseJsonOrGeoJson,
  parseReviewsFile,
  parseSavedCsv,
} from './parsers';
import type { ImportCandidate, GoogleImportSource } from './types';

export interface ParsedImportFile {
  source: GoogleImportSource;
  candidates: ImportCandidate[];
  /** Entry names found inside a Takeout ZIP, useful for diagnostics/summary. */
  entries?: string[];
}

const MAX_ENTRY_BYTES = 25 * 1024 * 1024;

/** Turn a Takeout `Saved/<List>.csv` path or standalone filename into a list name. */
function listNameFromCsvPath(path: string): string | undefined {
  const filename = path.split(/[\\/]/).pop() ?? '';
  const stem = filename.replace(/\.csv$/i, '');
  let decoded = stem;
  try {
    decoded = decodeURIComponent(stem);
  } catch {
    // Already-decoded or malformed percent escapes: keep the raw stem.
  }
  return cleanSourceListName(decoded);
}

/**
 * Data Portability exports for `maps.starred_places` / `maps.aliased_places`
 * don't always carry a list property; derive a sensible Polaris list name from
 * the archive filename so saved lists stay grouped.
 */
function defaultListNameFromJsonPath(path: string): string | undefined {
  const lower = path.toLowerCase();
  if (/(^|[/\\_.\s-])starred/.test(lower) || lower.includes('starred_places')) {
    return 'Starred places';
  }
  if (lower.includes('aliased_places') || lower.includes('aliased places')) {
    return 'Home & Work';
  }
  return undefined;
}

function isInterestingTakeoutEntry(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.endsWith('/')) return false;
  if (lower.endsWith('reviews.json')) return true;
  if (lower.endsWith('.geojson')) return true;
  if (lower.includes('/saved/') && lower.endsWith('.csv')) return true;
  if (lower.endsWith('.csv') && (lower.includes('saved') || lower.includes('/maps/'))) return true;
  if (lower.endsWith('.json')) {
    const base = lower.split(/[\\/]/).pop() ?? '';
    if (/(starred|aliased|saved|places|favorites|lists)/.test(base)) {
      return true;
    }
  }
  return false;
}

/**
 * Parse a Google Takeout / Data Portability ZIP on-device. Only entries that
 * can carry places, saved lists or reviews are considered (`Reviews.json`,
 * `Saved/*.csv`, `*.geojson`, Maps saved-places JSON); everything else is
 * ignored.
 */
export function parseTakeoutZip(
  zipBytes: Uint8Array,
  source: GoogleImportSource = 'takeout_zip',
): ParsedImportFile {
  const entries = readZipEntries(zipBytes);
  const candidates: ImportCandidate[] = [];
  const seen: string[] = [];

  for (const entry of entries) {
    if (!isInterestingTakeoutEntry(entry.path)) continue;
    if (entry.data.length > MAX_ENTRY_BYTES) continue;
    seen.push(entry.path);
    const text = utf8Decode(entry.data);
    const lower = entry.path.toLowerCase();
    try {
      if (lower.endsWith('reviews.json')) {
        candidates.push(...parseReviewsFile(text, source));
      } else if (lower.endsWith('.csv')) {
        candidates.push(...parseSavedCsv(text, source, listNameFromCsvPath(entry.path)));
      } else {
        candidates.push(
          ...parseJsonOrGeoJson(text, source, defaultListNameFromJsonPath(entry.path)),
        );
      }
    } catch {
      // One malformed entry must not abort the whole archive.
    }
  }

  return { source, candidates, entries: seen };
}

function looksLikeZip(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

/**
 * Parse every archive part returned by a Data Portability job. Google can
 * split a large export across multiple ZIPs; failures in one part should not
 * discard the others, so malformed parts are skipped and surfaced via
 * `entries` only for parts that parsed.
 */
export function parseTakeoutZipParts(
  parts: readonly Uint8Array[],
  source: GoogleImportSource = 'google_portability',
): ParsedImportFile {
  const candidates: ImportCandidate[] = [];
  const entries: string[] = [];
  for (const part of parts) {
    if (!part || part.length === 0) continue;
    try {
      if (looksLikeZip(part)) {
        const parsed = parseTakeoutZip(part, source);
        candidates.push(...parsed.candidates);
        entries.push(...(parsed.entries ?? []));
      } else {
        const text = utf8Decode(part);
        if (!text.trim()) continue;
        // Raw non-ZIP parts are only accepted when they are readable JSON/CSV;
        // arbitrary binary payloads otherwise look like one garbage CSV row.
        if (/[\u0000-\u0008\u000E-\u001F]/.test(text)) continue;
        if (/^[\s]*[[{]/.test(text)) {
          candidates.push(...parseJsonOrGeoJson(text, source));
          entries.push('archive.json');
        } else if (/^\s*(title|name|note|url|link|comment|address)\b/im.test(text)) {
          candidates.push(...parseSavedCsv(text, source));
          entries.push('archive.csv');
        }
      }
    } catch {
      // Skip a corrupt archive part; the caller can retry or use a file.
    }
  }
  return { source, candidates, entries };
}

export interface ImportFileInput {
  filename?: string;
  /** UTF-8 text for CSV / JSON / GeoJSON. */
  text?: string;
  /** Base64 bytes for ZIP (or any binary file). */
  base64?: string;
  bytes?: Uint8Array;
}

/**
 * Dispatch a local file (Takeout ZIP, Saved CSV, GeoJSON or legacy JSON) to
 * the right parser. Always available without OAuth or regional eligibility.
 */
export function parseImportFile(input: ImportFileInput): ParsedImportFile {
  const filename = (input.filename ?? '').toLowerCase();
  const bytes =
    input.bytes ?? (input.base64 !== undefined ? base64ToBytes(input.base64) : undefined);

  if (filename.endsWith('.zip') || (bytes && looksLikeZip(bytes))) {
    if (!bytes) throw new Error('Could not read the ZIP file.');
    return parseTakeoutZip(bytes);
  }

  const text = input.text ?? (bytes ? utf8Decode(bytes) : '');
  if (!text.trim()) throw new Error('That file is empty.');

  if (filename.endsWith('.csv')) {
    return {
      source: 'csv',
      candidates: parseSavedCsv(text, 'csv', listNameFromCsvPath(input.filename ?? '')),
    };
  }

  if (filename.endsWith('.json') || filename.endsWith('.geojson') || /^[\s]*[[{]/.test(text)) {
    return { source: 'geojson', candidates: parseJsonOrGeoJson(text, 'geojson') };
  }

  // Unknown extension: sniff CSV (a header line is a strong indicator).
  return {
    source: 'csv',
    candidates: parseSavedCsv(text, 'csv', listNameFromCsvPath(input.filename ?? '')),
  };
}
