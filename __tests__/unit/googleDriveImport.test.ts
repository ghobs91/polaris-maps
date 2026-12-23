/**
 * Unit tests for the Google Drive delivery route (drive.file scope only):
 * scope guard, Picker OAuth URL/redirect parsing, worker download client.
 */

jest.mock('expo-web-browser', () => ({
  openAuthSessionAsync: jest.fn(),
}));

jest.mock('expo-crypto', () => ({
  randomUUID: () => '11111111-2222-3333-4444-555555555555',
  digestStringAsync: jest.fn(async () => 'ab'.repeat(32)),
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
}));

import * as WebBrowser from 'expo-web-browser';
import {
  GOOGLE_DRIVE_FILE_SCOPE,
  GoogleScopeError,
  assertAllowedGoogleDriveScopes,
  getAllowedGoogleDriveScopes,
  isGoogleDriveImportEnabled,
} from '../../src/services/googleImport/scopeGuard';
import {
  buildGoogleDrivePickerAuthUrl,
  parseGoogleAuthRedirect,
} from '../../src/services/googleImport/googleOAuth';
import {
  authorizeGoogleDriveFilePick,
  downloadGoogleDrivePick,
  getGoogleDriveImportConfigurationStatus,
} from '../../src/services/googleImport/googleDrive';
import { GoogleAuthCancelledError } from '../../src/services/googleImport/googleOAuth';

const DRIVE_ENV_KEYS = [
  'EXPO_PUBLIC_ENABLE_GOOGLE_DRIVE_IMPORT',
  'EXPO_PUBLIC_GOOGLE_DRIVE_SCOPE_ALLOWLIST',
  'EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID',
  'EXPO_PUBLIC_GOOGLE_OAUTH_REDIRECT_URI',
  'EXPO_PUBLIC_GOOGLE_IMPORT_API_URL',
  'EXPO_PUBLIC_GOOGLE_PORTABILITY_API_URL',
] as const;

const originalEnv = Object.fromEntries(
  DRIVE_ENV_KEYS.map((key) => [key, process.env[key]]),
) as Record<(typeof DRIVE_ENV_KEYS)[number], string | undefined>;

afterEach(() => {
  for (const key of DRIVE_ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  jest.clearAllMocks();
  jest.restoreAllMocks();
});

describe('Google Drive import: scope guard', () => {
  it('allows only the non-restricted drive.file scope', () => {
    expect(getAllowedGoogleDriveScopes()).toEqual([GOOGLE_DRIVE_FILE_SCOPE]);
    expect(() => assertAllowedGoogleDriveScopes([GOOGLE_DRIVE_FILE_SCOPE])).not.toThrow();
    expect(() => assertAllowedGoogleDriveScopes([])).toThrow(GoogleScopeError);
  });

  it('rejects broader or restricted Drive scopes', () => {
    for (const scope of [
      'https://www.googleapis.com/auth/drive',
      'https://www.googleapis.com/auth/drive.readonly',
      'https://www.googleapis.com/auth/dataportability.maps.starred_places',
      'https://www.googleapis.com/auth/dataportability.maps.reviews',
    ]) {
      expect(() => assertAllowedGoogleDriveScopes([scope])).toThrow(GoogleScopeError);
    }
  });

  it('env allowlist can narrow but never widen Drive scopes', () => {
    process.env.EXPO_PUBLIC_GOOGLE_DRIVE_SCOPE_ALLOWLIST =
      'https://www.googleapis.com/auth/drive.readonly';
    expect(() => getAllowedGoogleDriveScopes()).toThrow(GoogleScopeError);

    process.env.EXPO_PUBLIC_GOOGLE_DRIVE_SCOPE_ALLOWLIST = '';
    expect(getAllowedGoogleDriveScopes()).toEqual([GOOGLE_DRIVE_FILE_SCOPE]);

    process.env.EXPO_PUBLIC_GOOGLE_DRIVE_SCOPE_ALLOWLIST =
      'https://www.googleapis.com/auth/drive.file';
    expect(getAllowedGoogleDriveScopes()).toEqual([GOOGLE_DRIVE_FILE_SCOPE]);
  });

  it('is enabled by default and can be disabled with env flag 0', () => {
    delete process.env.EXPO_PUBLIC_ENABLE_GOOGLE_DRIVE_IMPORT;
    expect(isGoogleDriveImportEnabled()).toBe(true);
    process.env.EXPO_PUBLIC_ENABLE_GOOGLE_DRIVE_IMPORT = '0';
    expect(isGoogleDriveImportEnabled()).toBe(false);
  });
});

describe('Google Drive import: OAuth URL and redirect', () => {
  it('builds a one-file Picker URL with drive.file only', () => {
    const url = buildGoogleDrivePickerAuthUrl({
      clientId: '123.apps.googleusercontent.com',
      redirectUri: 'com.googleusercontent.apps.123:/oauth2redirect',
      state: 'state-1',
      codeChallenge: 'challenge-1',
    });
    const params = new URL(url).searchParams;
    expect(params.get('scope')).toBe(GOOGLE_DRIVE_FILE_SCOPE);
    expect(params.get('prompt')).toBe('consent');
    expect(params.get('trigger_onepick')).toBe('true');
    expect(params.get('allow_multiple')).toBe('false');
    expect(params.get('include_granted_scopes')).toBe('false');
    expect(params.get('code_challenge')).toBe('challenge-1');
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('redirect_uri')).toBe('com.googleusercontent.apps.123:/oauth2redirect');
    expect(params.get('scope')).not.toContain('dataportability');
  });

  it('parses picked_file_ids from custom-scheme redirects', () => {
    const parsed = parseGoogleAuthRedirect(
      'com.googleusercontent.apps.123:/oauth2redirect?code=abc&state=s1&picked_file_ids=file_1,file_2',
    );
    expect(parsed).toMatchObject({
      code: 'abc',
      state: 's1',
      pickedFileIds: ['file_1', 'file_2'],
    });
  });

  it('authorizes, returns the picked file id and keeps no token', async () => {
    process.env.EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID = '123.apps.googleusercontent.com';
    delete process.env.EXPO_PUBLIC_GOOGLE_OAUTH_REDIRECT_URI;
    (WebBrowser.openAuthSessionAsync as jest.Mock).mockImplementation(async (url: string) => {
      const state = new URL(url).searchParams.get('state');
      return {
        type: 'success',
        url: `com.googleusercontent.apps.123:/oauth2redirect?code=one-time&state=${state}&picked_file_ids=drive-file-1`,
      };
    });

    const result = await authorizeGoogleDriveFilePick();
    expect(result.code).toBe('one-time');
    expect(result.fileId).toBe('drive-file-1');
    expect(result.redirectUri).toBe('com.googleusercontent.apps.123:/oauth2redirect');
    expect(result.scopes).toEqual([GOOGLE_DRIVE_FILE_SCOPE]);
    expect(result.codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(result).not.toHaveProperty('accessToken');
  });

  it('throws GoogleAuthCancelledError when the user closes or picks nothing', async () => {
    process.env.EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID = '123.apps.googleusercontent.com';
    (WebBrowser.openAuthSessionAsync as jest.Mock).mockResolvedValue({ type: 'cancel' });
    await expect(authorizeGoogleDriveFilePick()).rejects.toBeInstanceOf(GoogleAuthCancelledError);

    (WebBrowser.openAuthSessionAsync as jest.Mock).mockImplementation(async (url: string) => {
      const state = new URL(url).searchParams.get('state');
      return {
        type: 'success',
        url: `com.googleusercontent.apps.123:/oauth2redirect?code=one-time&state=${state}`,
      };
    });
    await expect(authorizeGoogleDriveFilePick()).rejects.toBeInstanceOf(GoogleAuthCancelledError);
  });
});

describe('Google Drive import: configuration and worker download', () => {
  it('reports precisely why a build is not ready', () => {
    delete process.env.EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.EXPO_PUBLIC_GOOGLE_IMPORT_API_URL;
    delete process.env.EXPO_PUBLIC_GOOGLE_PORTABILITY_API_URL;
    let status = getGoogleDriveImportConfigurationStatus();
    expect(status.ready).toBe(false);
    expect(status.reason).toMatch(/OAuth client id/);

    process.env.EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID = '123.apps.googleusercontent.com';
    status = getGoogleDriveImportConfigurationStatus();
    expect(status.ready).toBe(false);
    expect(status.reason).toMatch(/worker URL/);

    process.env.EXPO_PUBLIC_GOOGLE_IMPORT_API_URL = 'https://app.polarismaps.app';
    status = getGoogleDriveImportConfigurationStatus();
    expect(status.ready).toBe(true);
    expect(status.reason).toBeNull();

    process.env.EXPO_PUBLIC_ENABLE_GOOGLE_DRIVE_IMPORT = '0';
    status = getGoogleDriveImportConfigurationStatus();
    expect(status.ready).toBe(false);
    expect(status.reason).toMatch(/disabled/);
  });

  it('posts the picker code to the worker and returns the archive bytes', async () => {
    process.env.EXPO_PUBLIC_GOOGLE_IMPORT_API_URL = 'https://app.polarismaps.app/';
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => new Uint8Array([0x50, 0x4b, 0x03, 0x04]).buffer,
    });
    const originalFetch = global.fetch;
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      const result = await downloadGoogleDrivePick({
        code: 'one-time',
        redirectUri: 'com.googleusercontent.apps.123:/oauth2redirect',
        codeVerifier: 'verifier',
        fileId: 'drive-file-1',
      });
      expect([...result.bytes]).toEqual([0x50, 0x4b, 0x03, 0x04]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://app.polarismaps.app/api/import/google/drive/download');
      expect(init.method).toBe('POST');
      const body = JSON.parse(init.body as string);
      expect(body).toMatchObject({
        code: 'one-time',
        codeVerifier: 'verifier',
        fileId: 'drive-file-1',
        scopes: [GOOGLE_DRIVE_FILE_SCOPE],
      });
      expect(JSON.stringify(body)).not.toContain('dataportability');
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('surfaces worker error messages and rejects empty downloads', async () => {
    process.env.EXPO_PUBLIC_GOOGLE_IMPORT_API_URL = 'https://app.polarismaps.app';
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 403,
      text: async () => JSON.stringify({ error: { message: 'Drive file access denied' } }),
    }) as unknown as typeof fetch;
    try {
      await expect(
        downloadGoogleDrivePick({
          code: 'c',
          redirectUri: 'r',
          codeVerifier: 'v',
          fileId: 'f',
        }),
      ).rejects.toThrow('Drive file access denied');
    } finally {
      global.fetch = originalFetch;
    }

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(0),
    }) as unknown as typeof fetch;
    try {
      await expect(
        downloadGoogleDrivePick({
          code: 'c',
          redirectUri: 'r',
          codeVerifier: 'v',
          fileId: 'f',
        }),
      ).rejects.toThrow(/empty/);
    } finally {
      global.fetch = originalFetch;
    }
  });
});
