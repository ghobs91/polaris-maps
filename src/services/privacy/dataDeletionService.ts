/**
 * "Delete my data" / "Disconnect and delete" (App Store Guideline 5.1.1(v)
 * plus 1.2's requirement to be able to remove content you posted).
 *
 * The app is account-less by design: identity is a keypair, reviews are signed
 * claims, and everything else is local. So deletion has three parts:
 *   1. revoke the Bluesky OAuth session when one exists (otherwise the refresh
 *      token keeps working after "delete");
 *   2. remove local user content — saved places/lists, reviews and their
 *      photos, search history, recorded incidents, dashcam and street-level
 *      captures, diagnostics;
 *   3. reset the in-memory stores so the UI reflects the wipe immediately.
 *
 * Downloaded region packs are map data, not personal data, so they are kept
 * (the user can delete them individually under Offline Maps).
 */

import * as FileSystem from 'expo-file-system/legacy';
import * as SecureStore from 'expo-secure-store';
import * as SQLite from 'expo-sqlite';

import { useModerationStore } from '../../stores/moderationStore';
import { usePlaceListStore } from '../../stores/placeListStore';
import { closeDatabase } from '../database/init';
import { clearSearchHistory } from '../search/searchHistoryService';
import { storage } from '../storage/mmkv';

export interface DeletionReport {
  storageKeysRemoved: number;
  secureStoreEntriesRemoved: number;
  databasesRemoved: string[];
  directoriesRemoved: string[];
  /** Anything that could not be removed, with the reason, for the user to see. */
  failures: string[];
}

const DATABASES = ['polaris-maps.db', 'traffic-history.db', 'traffic-aged.db'] as const;

/** Paths under the document directory that hold user-generated content. */
const USER_DIRECTORIES = [
  'streetview',
  'captures',
  'review-media',
  'dashcam',
  '.polaris-corestore',
] as const;

/** Credentials and identifiers stored in the keychain. */
const SECURE_STORE_KEYS = [
  'atproto_did',
  'osm_access_token',
  'streetview.mapillary.auth',
  'polaris_nostr_privkey',
  'polaris_nostr_pubkey',
  'polaris_mangrove_p256_privkey',
  'mmkv_enc_key',
] as const;

function sqlitePath(name: string): string {
  return `${FileSystem.documentDirectory ?? ''}SQLite/${name}`;
}

function documentPath(name: string): string {
  return `${FileSystem.documentDirectory ?? ''}${name}/`;
}

export function userDataDirectoryNames(): string[] {
  return [...USER_DIRECTORIES];
}

/**
 * Remove every local trace of the current user. Idempotent: running it twice
 * is harmless, and it reports partial failures instead of throwing so the user
 * is never told "deleted" when something survived.
 */
export async function deleteAllLocalData(): Promise<DeletionReport> {
  const report: DeletionReport = {
    storageKeysRemoved: 0,
    secureStoreEntriesRemoved: 0,
    databasesRemoved: [],
    directoriesRemoved: [],
    failures: [],
  };

  // Close the primary DB first: expo-sqlite cannot delete a file that a live
  // connection still has open.
  try {
    await closeDatabase();
  } catch (error) {
    report.failures.push(`close database: ${describe(error)}`);
  }

  for (const name of DATABASES) {
    try {
      await SQLite.deleteDatabaseAsync(name);
      report.databasesRemoved.push(name);
    } catch (error) {
      // A DB the user never opened does not exist — that is success, not a
      // failure, so only report an error when the file is still there.
      if (FileSystem.documentDirectory && (await fileExists(sqlitePath(name)))) {
        report.failures.push(`${name}: ${describe(error)}`);
      }
    }
  }

  // Clear the stores first: their clear methods re-persist an empty value
  // (e.g. place_lists_v1 = '[]'), so sweeping afterwards leaves nothing behind.
  resetInMemoryState();

  for (const key of storage.getAllKeys()) {
    try {
      storage.delete(key);
      report.storageKeysRemoved += 1;
    } catch (error) {
      report.failures.push(`storage ${key}: ${describe(error)}`);
    }
  }

  for (const key of SECURE_STORE_KEYS) {
    try {
      // deleteItemAsync is a no-op when the key is absent.
      await SecureStore.deleteItemAsync(key);
      report.secureStoreEntriesRemoved += 1;
    } catch (error) {
      report.failures.push(`keychain ${key}: ${describe(error)}`);
    }
  }

  for (const name of USER_DIRECTORIES) {
    const directory = documentPath(name);
    try {
      await FileSystem.deleteAsync(directory, { idempotent: true });
      report.directoriesRemoved.push(name);
    } catch (error) {
      report.failures.push(`${name}/: ${describe(error)}`);
    }
  }

  return report;
}

/**
 * The Bluesky revoker is injected at app start instead of imported here.
 *
 * `@atproto/oauth-client-expo` is ESM-only and pulls packages (multiformats)
 * that this module's consumers — every Settings screen, and the Jest suites that
 * render it — cannot resolve. `app/_layout.tsx` already loads the OAuth client,
 * so it registers the real revoker once; without a registration (tests, isolated
 * renders) deletion still runs and simply reports no session revocation.
 */
type SessionRevoker = () => Promise<{ revoked: boolean }>;

let sessionRevoker: SessionRevoker | null = null;

export function setSessionRevoker(revoker: SessionRevoker | null): void {
  sessionRevoker = revoker;
}

/**
 * Revoke server-side access (when signed in to Bluesky) and then delete all
 * local data. Reviews already signed and published to Mangrove cannot be
 * recalled by the app — the review UI deletes them individually before this
 * runs, and the privacy policy says published claims are permanent.
 */
export async function deleteAccountAndData(): Promise<{
  report: DeletionReport;
  blueskyRevoked: boolean;
}> {
  let blueskyRevoked = false;
  if (sessionRevoker) {
    try {
      blueskyRevoked = (await sessionRevoker()).revoked;
    } catch (error) {
      // Deletion must proceed even if the network is down.
      console.warn('Bluesky revocation failed during account deletion:', describe(error));
    }
  }

  const report = await deleteAllLocalData();
  if (sessionRevoker && !blueskyRevoked) {
    report.failures.push('Bluesky session could not be revoked (offline or already expired)');
  }
  return { report, blueskyRevoked };
}

/** Reset the zustand stores whose state is persisted, so the UI is consistent. */
function resetInMemoryState(): void {
  usePlaceListStore.getState().clearAllLists();
  useModerationStore.getState().clearModerationState();
  clearSearchHistory();
}

async function fileExists(uri: string): Promise<boolean> {
  try {
    const info = await FileSystem.getInfoAsync(uri);
    return info.exists;
  } catch {
    return false;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
