import { storage } from '../storage/mmkv';
import type { ImportBatchRecord } from './types';

const BATCHES_KEY = 'google_maps_import_batches_v1';
const MAX_RECORDS = 50;

function readBatches(): ImportBatchRecord[] {
  try {
    const raw = storage.getString(BATCHES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ImportBatchRecord[]) : [];
  } catch {
    return [];
  }
}

function writeBatches(batches: ImportBatchRecord[]): void {
  storage.set(BATCHES_KEY, JSON.stringify(batches.slice(0, MAX_RECORDS)));
}

export function listImportBatches(): ImportBatchRecord[] {
  return readBatches();
}

export function getImportBatch(batchId: string): ImportBatchRecord | null {
  return readBatches().find((batch) => batch.importBatchId === batchId) ?? null;
}

export function getLastImportBatch(): ImportBatchRecord | null {
  return readBatches()[0] ?? null;
}

/**
 * Persist a completed import batch. Idempotent: storing the same
 * `importBatchId` again replaces the record instead of duplicating it.
 */
export function recordImportBatch(record: ImportBatchRecord): void {
  const existing = readBatches();
  const without = existing.filter((b) => b.importBatchId !== record.importBatchId);
  writeBatches([record, ...without]);
}

export function removeImportBatch(batchId: string): void {
  writeBatches(readBatches().filter((b) => b.importBatchId !== batchId));
}

/** Test helper — clears stored batch history. */
export function clearImportBatches(): void {
  storage.delete(BATCHES_KEY);
}
