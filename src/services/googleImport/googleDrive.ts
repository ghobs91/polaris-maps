import * as WebBrowser from 'expo-web-browser';
import {
  GOOGLE_DRIVE_FILE_SCOPE,
  assertAllowedGoogleDriveScopes,
  getAllowedGoogleDriveScopes,
  isGoogleDriveImportEnabled,
} from './scopeGuard';
import {
  GoogleAuthCancelledError,
  buildGoogleDrivePickerAuthUrl,
  generateGoogleOAuthState,
  generatePkceCodeChallenge,
  generatePkceCodeVerifier,
  getGoogleOAuthClientId,
  getGoogleOAuthRedirectUri,
  getGoogleOAuthReturnUri,
  parseGoogleAuthRedirect,
} from './googleOAuth';

/** Worker route that exchanges the picker code and streams the chosen file. */
export const GOOGLE_DRIVE_DOWNLOAD_PATH = '/api/import/google/drive/download';

/** Base URL of the ephemeral import worker (no secrets live in the app). */
export function getGoogleImportWorkerBaseUrl(): string | null {
  const explicit = process.env.EXPO_PUBLIC_GOOGLE_IMPORT_API_URL?.trim();
  const fallback = process.env.EXPO_PUBLIC_GOOGLE_PORTABILITY_API_URL?.trim();
  const value = explicit || fallback;
  return value ? value.replace(/\/$/, '') : null;
}

export interface GoogleDriveImportConfigurationStatus {
  ready: boolean;
  enabled: boolean;
  apiUrlConfigured: boolean;
  oauthClientConfigured: boolean;
  allowedScopes: readonly string[];
  reason: string | null;
}

/** Build/runtime configuration for the primary Google Drive import path. */
export function getGoogleDriveImportConfigurationStatus(): GoogleDriveImportConfigurationStatus {
  const enabled = isGoogleDriveImportEnabled();
  const apiUrlConfigured = Boolean(getGoogleImportWorkerBaseUrl());
  const oauthClientConfigured = Boolean(getGoogleOAuthClientId());
  let allowedScopes: readonly string[] = [];
  let scopeError: string | null = null;
  try {
    allowedScopes = getAllowedGoogleDriveScopes();
  } catch (error) {
    scopeError = (error as Error).message;
  }
  let reason: string | null = null;
  if (!enabled) {
    reason = 'Google Drive import is disabled in this build.';
  } else if (!oauthClientConfigured) {
    reason = 'This build has no Google OAuth client id (EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID).';
  } else if (!apiUrlConfigured) {
    reason = 'This build has no import worker URL (EXPO_PUBLIC_GOOGLE_IMPORT_API_URL).';
  } else if (scopeError) {
    reason = scopeError;
  } else if (!allowedScopes.includes(GOOGLE_DRIVE_FILE_SCOPE)) {
    reason = 'Google Drive scope is disabled in this build.';
  }
  return {
    ready: reason === null,
    enabled,
    apiUrlConfigured,
    oauthClientConfigured,
    allowedScopes,
    reason,
  };
}

export interface GoogleDrivePickAuthorization {
  code: string;
  redirectUri: string;
  codeVerifier: string;
  fileId: string;
  scopes: readonly string[];
}

/**
 * Open Google's OAuth + Picker flow in the system browser. The user signs in
 * and picks exactly one Drive file (the Takeout ZIP); Google redirects back to
 * the app's reversed-client-id scheme with `picked_file_ids` and a one-time
 * authorization code. Nothing is persisted on-device.
 */
export async function authorizeGoogleDriveFilePick(): Promise<GoogleDrivePickAuthorization> {
  const scopes = [GOOGLE_DRIVE_FILE_SCOPE];
  assertAllowedGoogleDriveScopes(scopes);

  const clientId = getGoogleOAuthClientId();
  if (!clientId) {
    throw new Error(
      'Google OAuth client id is not configured (set EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID).',
    );
  }
  const redirectUri = getGoogleOAuthRedirectUri();
  if (!redirectUri) {
    throw new Error(
      'Google OAuth redirect URI is not configured. Set EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID.',
    );
  }
  const returnUri = getGoogleOAuthReturnUri();
  const state = generateGoogleOAuthState();
  const codeVerifier = generatePkceCodeVerifier();
  const codeChallenge = await generatePkceCodeChallenge(codeVerifier);
  const authUrl = buildGoogleDrivePickerAuthUrl({
    clientId,
    redirectUri,
    state,
    codeChallenge,
  });

  const result = await WebBrowser.openAuthSessionAsync(authUrl, returnUri);
  if (result.type !== 'success' || !result.url) {
    throw new GoogleAuthCancelledError();
  }
  const parsed = parseGoogleAuthRedirect(result.url);
  if (parsed.error) {
    throw new Error(`Google Drive authorization failed: ${parsed.error}`);
  }
  if (parsed.state !== state) {
    throw new Error('Google Drive authorization state mismatch. Please try again.');
  }
  if (!parsed.code) {
    throw new Error('Google Drive authorization did not return a code.');
  }
  const fileId = parsed.pickedFileIds?.[0];
  if (!fileId) {
    throw new GoogleAuthCancelledError();
  }
  return { code: parsed.code, redirectUri, codeVerifier, fileId, scopes };
}

export interface DownloadGoogleDrivePickRequest {
  code: string;
  redirectUri: string;
  codeVerifier: string;
  fileId: string;
  signal?: AbortSignal;
}

export interface GoogleDriveDownloadResult {
  bytes: Uint8Array;
  fileId: string;
}

/**
 * Ask the worker to exchange the code (server-side, PKCE, no secret in app)
 * and stream back the selected Takeout archive. The response is parsed in
 * memory and never written to disk or persisted.
 */
export async function downloadGoogleDrivePick(
  request: DownloadGoogleDrivePickRequest,
): Promise<GoogleDriveDownloadResult> {
  const baseUrl = getGoogleImportWorkerBaseUrl();
  if (!baseUrl) {
    throw new Error(
      'Google import worker URL is not configured (set EXPO_PUBLIC_GOOGLE_IMPORT_API_URL).',
    );
  }
  const scopes = [GOOGLE_DRIVE_FILE_SCOPE];
  assertAllowedGoogleDriveScopes(scopes);

  const response = await fetch(`${baseUrl}${GOOGLE_DRIVE_DOWNLOAD_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/zip, application/octet-stream',
    },
    body: JSON.stringify({
      code: request.code,
      redirectUri: request.redirectUri,
      codeVerifier: request.codeVerifier,
      fileId: request.fileId,
      scopes,
    }),
    signal: request.signal,
  });

  if (!response.ok) {
    const text = await response.text().catch(() => '');
    let message = 'Google Drive download failed.';
    try {
      const parsed = text ? (JSON.parse(text) as { error?: { message?: string } }) : null;
      if (parsed?.error?.message) message = parsed.error.message;
    } catch {
      // Non-JSON error body: keep the generic message.
    }
    throw new Error(message);
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length === 0) {
    throw new Error('The selected Google Drive file was empty.');
  }
  return { bytes, fileId: request.fileId };
}
