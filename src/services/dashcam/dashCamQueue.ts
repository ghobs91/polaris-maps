import * as FileSystem from 'expo-file-system/legacy';
import { getDatabase } from '../database/init';
import type { DashCamClip, DashCamRetention, DashCamTotals } from '../../models/dashCam';

const ROOT_DIR = `${FileSystem.documentDirectory}dashcam/`;

interface ClipRow {
  id: string;
  local_uri: string;
  started_at: number;
  duration_ms: number;
  bytes: number;
  created_at: number;
}

function clipFromRow(row: ClipRow): DashCamClip {
  return {
    id: row.id,
    localUri: row.local_uri,
    startedAt: row.started_at,
    durationMs: row.duration_ms,
    bytes: row.bytes,
    createdAt: row.created_at,
  };
}

/** Creates the clip directory on first use and returns its URI. */
export async function ensureDashCamDir(): Promise<string> {
  const info = await FileSystem.getInfoAsync(ROOT_DIR);
  if (!info.exists) {
    await FileSystem.makeDirectoryAsync(ROOT_DIR, { intermediates: true });
  }
  return ROOT_DIR;
}

export async function insertDashCamClip(clip: DashCamClip): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    `INSERT INTO dashcam_clips (id, local_uri, started_at, duration_ms, bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [clip.id, clip.localUri, clip.startedAt, clip.durationMs, clip.bytes, clip.createdAt],
  );
}

/** Newest first, for the recordings list. */
export async function listDashCamClips(limit?: number): Promise<DashCamClip[]> {
  const db = await getDatabase();
  const rows =
    limit == null
      ? await db.getAllAsync<ClipRow>('SELECT * FROM dashcam_clips ORDER BY started_at DESC')
      : await db.getAllAsync<ClipRow>(
          'SELECT * FROM dashcam_clips ORDER BY started_at DESC LIMIT ?',
          [limit],
        );
  return rows.map(clipFromRow);
}

/** Oldest first, bounded — the order the retention plan deletes in. */
async function listOldestDashCamClips(limit: number): Promise<DashCamClip[]> {
  const db = await getDatabase();
  const rows = await db.getAllAsync<ClipRow>(
    'SELECT * FROM dashcam_clips ORDER BY started_at ASC LIMIT ?',
    [limit],
  );
  return rows.map(clipFromRow);
}

export async function getDashCamTotals(): Promise<DashCamTotals> {
  const db = await getDatabase();
  const row = await db.getFirstAsync<{
    clips: number;
    bytes: number | null;
    duration_ms: number | null;
  }>(
    `SELECT COUNT(*) AS clips, SUM(bytes) AS bytes, SUM(duration_ms) AS duration_ms
       FROM dashcam_clips`,
  );
  return {
    clips: row?.clips ?? 0,
    bytes: row?.bytes ?? 0,
    durationMs: row?.duration_ms ?? 0,
  };
}

export async function deleteDashCamClip(clip: DashCamClip): Promise<void> {
  const db = await getDatabase();
  await db.runAsync('DELETE FROM dashcam_clips WHERE id = ?', [clip.id]);
  await FileSystem.deleteAsync(clip.localUri, { idempotent: true }).catch(() => {});
}

export async function deleteAllDashCamClips(): Promise<number> {
  const clips = await listDashCamClips();
  const db = await getDatabase();
  await db.runAsync('DELETE FROM dashcam_clips');
  for (const clip of clips) {
    await FileSystem.deleteAsync(clip.localUri, { idempotent: true }).catch(() => {});
  }
  return clips.length;
}

/**
 * Rows read per prune pass while the buffer is over budget. A batch is only
 * fetched when it has to be deleted from (or when it contains the clip that
 * brings the buffer back under the caps), so the scan is bounded by what the
 * retention plan can actually remove — not by the size of the table.
 */
const PRUNE_BATCH_SIZE = 32;

/** A non-positive cap means "no limit" rather than "delete everything". */
function pruneLimits(retention: DashCamRetention): { maxBytes: number; maxMs: number } {
  return {
    maxMs: retention.maxMinutes > 0 ? retention.maxMinutes * 60_000 : Number.POSITIVE_INFINITY,
    maxBytes: retention.maxBytes > 0 ? retention.maxBytes : Number.POSITIVE_INFINITY,
  };
}

/**
 * Drops the oldest clips until the rolling buffer is under both caps. Called
 * after every segment so storage never exceeds the configured budget.
 *
 * This is `planDashCamPrune` applied incrementally: it starts from the table
 * totals (one aggregate query, no row reads) and walks the oldest clips in
 * small batches, deleting each one the plan would drop and stopping the moment
 * the buffer fits again. The old version selected every row of the table on
 * every recorded segment just to throw almost all of them away.
 */
export async function pruneDashCamClips(retention: DashCamRetention): Promise<number> {
  const { maxBytes, maxMs } = pruneLimits(retention);
  const totals = await getDashCamTotals();
  let bytes = totals.bytes;
  let durationMs = totals.durationMs;
  let removed = 0;

  while (bytes > maxBytes || durationMs > maxMs) {
    const batch = await listOldestDashCamClips(PRUNE_BATCH_SIZE);
    if (batch.length === 0) break;
    for (const clip of batch) {
      bytes -= clip.bytes;
      durationMs -= clip.durationMs;
      await deleteDashCamClip(clip);
      removed += 1;
      if (bytes <= maxBytes && durationMs <= maxMs) return removed;
    }
  }

  return removed;
}

/**
 * Removes rows whose file disappeared (e.g. an OS cleanup of the documents
 * directory) so the list and the totals stay truthful.
 */
export async function reconcileDashCamClips(): Promise<number> {
  const clips = await listDashCamClips();
  if (clips.length === 0) return 0;
  const db = await getDatabase();
  let removed = 0;
  for (const clip of clips) {
    const info = await FileSystem.getInfoAsync(clip.localUri).catch(() => null);
    if (info && info.exists) continue;
    await db.runAsync('DELETE FROM dashcam_clips WHERE id = ?', [clip.id]);
    removed += 1;
  }
  return removed;
}
