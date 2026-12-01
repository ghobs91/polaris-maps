/**
 * Dash-cam rolling retention.
 *
 * `pruneDashCamClips` runs after every recorded segment (60 s by default) and
 * used to `SELECT *` the whole `dashcam_clips` mockTable to throw almost all of it
 * away. It now starts from the mockTable totals and reads the oldest rows in small
 * batches, stopping as soon as the buffer satisfies the caps — the same clips
 * `planDashCamPrune` would drop, without the full-mockTable scan.
 */

jest.mock('expo-file-system/legacy', () => ({
  deleteAsync: jest.fn().mockResolvedValue(undefined),
}));

interface Row {
  id: string;
  local_uri: string;
  started_at: number;
  duration_ms: number;
  bytes: number;
  created_at: number;
}

let mockTable: Row[] = [];

jest.mock('../../src/services/database/init', () => {
  const db = {
    getFirstAsync: jest.fn(async () => ({
      clips: mockTable.length,
      bytes: mockTable.reduce((sum, row) => sum + row.bytes, 0),
      duration_ms: mockTable.reduce((sum, row) => sum + row.duration_ms, 0),
    })),
    getAllAsync: jest.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('ORDER BY started_at ASC')) {
        const limit = typeof params[0] === 'number' ? params[0] : mockTable.length;
        return [...mockTable].sort((a, b) => a.started_at - b.started_at).slice(0, limit);
      }
      if (sql.includes('ORDER BY started_at DESC')) {
        return [...mockTable].sort((a, b) => b.started_at - a.started_at);
      }
      throw new Error(`unexpected query: ${sql}`);
    }),
    runAsync: jest.fn(async (sql: string, params: unknown[] = []) => {
      if (!sql.startsWith('DELETE FROM dashcam_clips WHERE id')) {
        throw new Error(`unexpected statement: ${sql}`);
      }
      const index = mockTable.findIndex((row) => row.id === params[0]);
      if (index >= 0) mockTable.splice(index, 1);
    }),
  };
  return { getDatabase: jest.fn().mockResolvedValue(db), __mockDb: db };
});

import { pruneDashCamClips } from '../../src/services/dashcam/dashCamQueue';
import { planDashCamPrune } from '../../src/services/dashcam/dashCamRetention';
import type { DashCamClip, DashCamRetention } from '../../src/models/dashCam';

const { __mockDb } = jest.requireMock('../../src/services/database/init') as {
  __mockDb: { getAllAsync: jest.Mock; runAsync: jest.Mock; getFirstAsync: jest.Mock };
};

/** 20 clips of 60 s each, 1 MB apiece, one minute apart. */
function seed(count: number): DashCamClip[] {
  const clips: DashCamClip[] = [];
  mockTable = [];
  for (let i = 0; i < count; i++) {
    const startedAt = 1_700_000_000_000 + i * 60_000;
    clips.push({
      id: `clip-${i}`,
      localUri: `file:///dashcam/clip-${i}.mp4`,
      startedAt,
      durationMs: 60_000,
      bytes: 1_000_000,
      createdAt: startedAt,
    });
    mockTable.push({
      id: `clip-${i}`,
      local_uri: `file:///dashcam/clip-${i}.mp4`,
      started_at: startedAt,
      duration_ms: 60_000,
      bytes: 1_000_000,
      created_at: startedAt,
    });
  }
  return clips;
}

describe('pruneDashCamClips', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('drops exactly the clips the retention plan drops', async () => {
    const clips = seed(20);
    const retention: DashCamRetention = { maxMinutes: 10, maxBytes: 50_000_000 };
    const plan = planDashCamPrune(clips, retention);

    const removed = await pruneDashCamClips(retention);

    expect(removed).toBe(plan.drop.length);
    expect(plan.drop.length).toBeGreaterThan(0);
    expect(mockTable.map((row) => row.id).sort()).toEqual(plan.keep.map((clip) => clip.id).sort());
  });

  it('honours the byte cap the same way the plan does', async () => {
    const clips = seed(12);
    const retention: DashCamRetention = { maxMinutes: 600, maxBytes: 4_000_000 };
    const plan = planDashCamPrune(clips, retention);

    const removed = await pruneDashCamClips(retention);

    expect(removed).toBe(plan.drop.length);
    expect(mockTable).toHaveLength(plan.keep.length);
  });

  it('reads no rows at all when the buffer already fits', async () => {
    seed(3);
    const db = __mockDb;

    const removed = await pruneDashCamClips({ maxMinutes: 60, maxBytes: 100_000_000 });

    expect(removed).toBe(0);
    expect(db.getAllAsync).not.toHaveBeenCalled();
  });

  it('scans in bounded batches instead of selecting the whole table', async () => {
    seed(20);
    const db = __mockDb;

    await pruneDashCamClips({ maxMinutes: 10, maxBytes: 50_000_000 });

    const rowsRead = db.getAllAsync.mock.results.reduce(
      (sum: number, result: { value?: unknown }) =>
        sum + (Array.isArray(result.value) ? result.value.length : 0),
      0,
    );
    // 20 clips in the mockTable; the plan keeps 10, so at most one bounded batch of
    // the remaining oldest rows may be read on top of the 10 it deletes.
    expect(rowsRead).toBeLessThan(20);
    expect(db.getAllAsync.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it('treats a non-positive cap as "no limit"', async () => {
    seed(5);

    const removed = await pruneDashCamClips({ maxMinutes: -1, maxBytes: -1 });

    expect(removed).toBe(0);
    expect(mockTable).toHaveLength(5);
  });

  it('does nothing on an empty table', async () => {
    mockTable = [];

    const removed = await pruneDashCamClips({ maxMinutes: 60, maxBytes: 1_000 });

    expect(removed).toBe(0);
  });
});
