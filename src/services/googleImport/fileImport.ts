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

function isInterestingTakeoutEntry(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.endsWith('/')) return false;
  if (lower.endsWith('reviews.json')) return true;
  if (lower.endsWith('.geojson')) return true;
  if (lower.includes('/saved/') && lower.endsWith('.csv')) return true;
  if (lower.endsWith('.csv') && lower.includes('saved')) return true;
  return false;
}

/**
 * Parse a Google Takeout ZIP on-device. Only Takeout entries that can carry
 * places or reviews are inflated (`Reviews.json`, `Saved/*.csv`, `*.geojson`);
 * everything else stays compressed and untouched.
 */
export function parseTakeoutZip(zipBytes: Uint8Array): ParsedImportFile {
  const entries = readZipEntries(zipBytes);
  const candidates: ImportCandidate[] = [];
  const seen: string[] = [];

  for (const entry of entries) {
    if (!isInterestingTakeoutEntry(entry.path)) continue;
    if (entry.data.length > MAX_ENTRY_BYTES) continue;
    seen.push(entry.path);
    const text = utf8Decode(entry.data);
    try {
      if (entry.path.toLowerCase().endsWith('reviews.json')) {
        candidates.push(...parseReviewsFile(text, 'takeout_zip'));
      } else if (entry.path.toLowerCase().endsWith('.csv')) {
        candidates.push(...parseSavedCsv(text, 'takeout_zip', listNameFromCsvPath(entry.path)));
      } else {
        candidates.push(...parseJsonOrGeoJson(text, 'takeout_zip'));
      }
    } catch {
      // One malformed Takeout entry must not abort the whole archive.
    }
  }

  return { source: 'takeout_zip', candidates, entries: seen };
}

export interface ImportFileInput {
  filename?: string;
  /** UTF-8 text for CSV / JSON / GeoJSON. */
  text?: string;
  /** Base64 bytes for ZIP (or any binary file). */
  base64?: string;
  bytes?: Uint8Array;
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
