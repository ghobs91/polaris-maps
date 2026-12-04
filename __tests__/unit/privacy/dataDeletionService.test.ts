/**
 * Tests for the local data deletion path (Guideline 5.1.1(v) / 1.2).
 * Expo native modules are mocked; the store wiring is real.
 */

jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: '/docs/',
  deleteAsync: jest.fn().mockResolvedValue(undefined),
  getInfoAsync: jest.fn().mockResolvedValue({ exists: false }),
}));

jest.mock('expo-secure-store', () => ({
  deleteItemAsync: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('expo-sqlite', () => ({
  deleteDatabaseAsync: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../../src/services/storage/mmkv', () => {
  const seed = () => {
    const store = new Map<string, string>([
      ['place_lists_v1', '[]'],
      ['favorites_v1', '{}'],
      ['search_history', '[]'],
    ]);
    (globalThis as { __mmkvStore?: Map<string, string> }).__mmkvStore = store;
    return store;
  };
  seed();
  const current = () => (globalThis as { __mmkvStore?: Map<string, string> }).__mmkvStore ?? seed();
  return {
    storage: {
      getString: (key: string) => current().get(key),
      set: (key: string, value: string) => current().set(key, value),
      delete: (key: string) => current().delete(key),
      getAllKeys: () => [...current().keys()],
    },
    _testKeys: () => [...current().keys()],
    _testReset: () => seed(),
  };
});

jest.mock('../../../src/services/database/init', () => ({
  closeDatabase: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../../src/services/search/searchHistoryService', () => ({
  clearSearchHistory: jest.fn(),
}));

const mockRevokeBlueskyAccountAccess = jest.fn();

import * as FileSystem from 'expo-file-system/legacy';
import * as SecureStore from 'expo-secure-store';
import * as SQLite from 'expo-sqlite';

import {
  deleteAccountAndData,
  deleteAllLocalData,
  setSessionRevoker,
  userDataDirectoryNames,
} from '../../../src/services/privacy/dataDeletionService';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { _testKeys, _testReset } = require('../../../src/services/storage/mmkv') as {
  _testKeys: () => string[];
  _testReset: () => void;
};

const deleteAsync = FileSystem.deleteAsync as jest.Mock;
const deleteItemAsync = SecureStore.deleteItemAsync as jest.Mock;
const deleteDatabaseAsync = SQLite.deleteDatabaseAsync as jest.Mock;

describe('dataDeletionService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    _testReset();
    setSessionRevoker(null);
    deleteAsync.mockResolvedValue(undefined);
    (FileSystem.getInfoAsync as jest.Mock).mockResolvedValue({ exists: false });
  });

  describe('deleteAllLocalData', () => {
    it('removes storage keys, keychain entries, databases and media folders', async () => {
      const report = await deleteAllLocalData();

      expect(report.storageKeysRemoved).toBe(3);
      expect(_testKeys()).toEqual([]);
      expect(report.databasesRemoved).toEqual([
        'polaris-maps.db',
        'traffic-history.db',
        'traffic-aged.db',
      ]);
      expect(report.directoriesRemoved).toEqual(userDataDirectoryNames());
      expect(report.failures).toEqual([]);

      // Every credential the app can hold is cleared, including the MMKV key.
      expect(deleteItemAsync).toHaveBeenCalledWith('polaris_nostr_privkey');
      expect(deleteItemAsync).toHaveBeenCalledWith('polaris_mangrove_p256_privkey');
      expect(deleteItemAsync).toHaveBeenCalledWith('atproto_did');
      expect(deleteItemAsync).toHaveBeenCalledWith('mmkv_enc_key');
      expect(deleteItemAsync).toHaveBeenCalledTimes(7);

      // Captures and dashcam clips are deleted, not just forgotten.
      expect(deleteAsync).toHaveBeenCalledWith('/docs/streetview/', { idempotent: true });
      expect(deleteAsync).toHaveBeenCalledWith('/docs/dashcam/', { idempotent: true });
    });

    it('keeps downloaded region packs (map data, not personal data)', async () => {
      await deleteAllLocalData();

      const deletedPaths = deleteAsync.mock.calls.map(([path]) => path as string);
      expect(deletedPaths.some((path) => path.includes('regions/'))).toBe(false);
    });

    it('reports partial failures instead of claiming success', async () => {
      deleteAsync.mockImplementation((path: string) =>
        path === '/docs/dashcam/'
          ? Promise.reject(new Error('file is locked'))
          : Promise.resolve(undefined),
      );

      const report = await deleteAllLocalData();

      expect(report.directoriesRemoved).not.toContain('dashcam');
      expect(report.failures).toEqual(['dashcam/: file is locked']);
    });

    it('reports a database that survives deletion while still on disk', async () => {
      deleteDatabaseAsync.mockImplementation((name: string) =>
        name === 'traffic-history.db'
          ? Promise.reject(new Error('database is locked'))
          : Promise.resolve(undefined),
      );
      (FileSystem.getInfoAsync as jest.Mock).mockImplementation((path: string) =>
        Promise.resolve({ exists: path.includes('traffic-history.db') }),
      );

      const report = await deleteAllLocalData();

      expect(report.databasesRemoved).not.toContain('traffic-history.db');
      expect(report.failures).toEqual(['traffic-history.db: database is locked']);
    });
  });

  describe('deleteAccountAndData', () => {
    it('revokes Bluesky access before wiping local state', async () => {
      mockRevokeBlueskyAccountAccess.mockResolvedValue({ revoked: true });
      setSessionRevoker(mockRevokeBlueskyAccountAccess);

      const { report, blueskyRevoked } = await deleteAccountAndData();

      expect(mockRevokeBlueskyAccountAccess).toHaveBeenCalledTimes(1);
      expect(blueskyRevoked).toBe(true);
      expect(report.failures).toEqual([]);
    });

    it('still deletes local data when revocation fails', async () => {
      mockRevokeBlueskyAccountAccess.mockRejectedValue(new Error('offline'));
      setSessionRevoker(mockRevokeBlueskyAccountAccess);

      const { report, blueskyRevoked } = await deleteAccountAndData();

      expect(blueskyRevoked).toBe(false);
      expect(report.storageKeysRemoved).toBe(3);
      expect(report.failures[0]).toMatch(/could not be revoked/);
    });

    it('deletes locally without a registered revoker (unauthenticated install)', async () => {
      const { report, blueskyRevoked } = await deleteAccountAndData();

      expect(blueskyRevoked).toBe(false);
      expect(report.storageKeysRemoved).toBe(3);
      expect(report.failures).toEqual([]);
    });
  });
});
