import * as Crypto from 'expo-crypto';
import * as WebBrowser from 'expo-web-browser';
import {
  GOOGLE_DRIVE_FILE_SCOPE,
  GOOGLE_REVIEWS_SCOPE,
  assertAllowedGoogleDriveScopes,
  assertAllowedGoogleScopes,
} from './scopeGuard';

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const APP_RETURN_URI = 'app.polarismaps.app:/oauth/google-import';

/** OAuth client id is public (no secret ever ships in the app). */
export function getGoogleOAuthClientId(): string | null {
  const value = process.env.EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID?.trim();
  return value || null;
}

/**
 * Google's iOS OAuth clients only accept a reversed-client-id custom URI
 * scheme as their redirect URI (the path is configurable, `/oauth2redirect`
 * is the Google Sign-In convention). Using the app's own scheme here produces
 * `Error 400: redirect_uri_mismatch`.
 */
export function reversedGoogleOAuthScheme(clientId: string): string {
  const id = clientId.trim().replace(/\.apps\.googleusercontent\.com$/i, '');
  return `com.googleusercontent.apps.${id}`;
}

export function getGoogleOAuthRedirectUri(): string {
  const explicit = process.env.EXPO_PUBLIC_GOOGLE_OAUTH_REDIRECT_URI?.trim();
  if (explicit) return explicit;
  const clientId = getGoogleOAuthClientId();
  return clientId ? `${reversedGoogleOAuthScheme(clientId)}:/oauth2redirect` : '';
}

/**
 * URL that ASWebAuthenticationSession watches for. When `redirect_uri` is an
 * HTTPS bridge page, it bounces back to this app scheme; when it is already
 * the app or reversed-client-id scheme, it matches the redirect URI directly.
 */
export function getGoogleOAuthReturnUri(): string {
  const explicit = process.env.EXPO_PUBLIC_GOOGLE_OAUTH_RETURN_URI?.trim();
  if (explicit) return explicit;
  const redirectUri = getGoogleOAuthRedirectUri();
  if (!redirectUri) return APP_RETURN_URI;
  return /^https?:\/\//i.test(redirectUri) ? APP_RETURN_URI : redirectUri;
}

function randomState(): string {
  if (typeof Crypto.randomUUID === 'function') {
    return `${Crypto.randomUUID().replace(/-/g, '')}`;
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

export function generateGoogleOAuthState(): string {
  return randomState();
}

/** Generate a high-entropy RFC 7636 verifier (base64url characters, 64 chars). */
export function generatePkceCodeVerifier(): string {
  if (typeof Crypto.randomUUID === 'function') {
    return `${Crypto.randomUUID().replace(/-/g, '')}${Crypto.randomUUID().replace(/-/g, '')}`;
  }
  return `${randomState()}${Math.random().toString(36).slice(2, 14)}${Date.now().toString(36)}`;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(Math.floor(hex.length / 2));
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/** Base64url without Node Buffer (not available in React Native Hermes). */
export function base64UrlEncode(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let output = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    output += alphabet[b0 >> 2];
    output += alphabet[((b0 & 0x03) << 4) | (b1 >> 4)];
    if (i + 1 < bytes.length) output += alphabet[((b1 & 0x0f) << 2) | (b2 >> 6)];
    if (i + 2 < bytes.length) output += alphabet[b2 & 0x3f];
  }
  return output;
}

/** S256 PKCE challenge; token exchange happens on the worker. */
export async function generatePkceCodeChallenge(verifier: string): Promise<string> {
  const digestHex = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier);
  return base64UrlEncode(hexToBytes(digestHex));
}

export interface GoogleAuthUrlOptions {
  clientId: string;
  redirectUri: string;
  state: string;
  scopes?: readonly string[];
  codeChallenge?: string;
}

/**
 * Build the Google consent URL. Every requested scope passes the runtime
 * allowlist guard first, so restricted saved-list scopes can only be included
 * after the explicit CASA opt-in.
 */
export function buildGoogleImportAuthUrl(options: GoogleAuthUrlOptions): string {
  const scopes = options.scopes ?? [GOOGLE_REVIEWS_SCOPE];
  assertAllowedGoogleScopes(scopes);
  const params = new URLSearchParams({
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    include_granted_scopes: 'false',
    access_type: 'online',
    prompt: 'consent',
    state: options.state,
  });
  if (options.codeChallenge) {
    params.set('code_challenge', options.codeChallenge);
    params.set('code_challenge_method', 'S256');
  }
  return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
}

/** Backwards-compatible reviews-only URL builder. */
export function buildGoogleReviewsAuthUrl(options: GoogleAuthUrlOptions): string {
  return buildGoogleImportAuthUrl({ ...options, scopes: [GOOGLE_REVIEWS_SCOPE] });
}

/**
 * Build the Google Drive Picker OAuth URL. Mobile/desktop Picker requires
 * `drive.file` alone (no other scopes mixed in), `prompt=consent`, and
 * `trigger_onepick=true`; after the user picks a file Google redirects back
 * with `picked_file_ids` plus the authorization code. No API key or Picker JS
 * is required on the device.
 */
export function buildGoogleDrivePickerAuthUrl(options: GoogleAuthUrlOptions): string {
  const scopes = [GOOGLE_DRIVE_FILE_SCOPE];
  assertAllowedGoogleDriveScopes(scopes);
  const params = new URLSearchParams({
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    include_granted_scopes: 'false',
    access_type: 'offline',
    prompt: 'consent',
    trigger_onepick: 'true',
    allow_multiple: 'false',
    state: options.state,
  });
  if (options.codeChallenge) {
    params.set('code_challenge', options.codeChallenge);
    params.set('code_challenge_method', 'S256');
  }
  return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
}

export interface ParsedGoogleAuthRedirect {
  code?: string;
  state?: string;
  error?: string;
  pickedFileIds?: string[];
}

function parsePickedFileIds(value: string | null | undefined): string[] | undefined {
  if (!value) return undefined;
  const ids = value
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return ids.length > 0 ? ids : undefined;
}

export function parseGoogleAuthRedirect(url: string): ParsedGoogleAuthRedirect {
  try {
    const parsed = new URL(url);
    const query = parsed.searchParams;
    return {
      code: query.get('code') ?? undefined,
      state: query.get('state') ?? undefined,
      error: query.get('error') ?? undefined,
      pickedFileIds: parsePickedFileIds(query.get('picked_file_ids')),
    };
  } catch {
    // Custom-scheme redirects (app.polarismaps.app:/...) are parsed by hand
    // because some JS runtimes reject non-standard schemes in `new URL`.
    const queryStart = url.indexOf('?');
    if (queryStart < 0) return {};
    const query = url.slice(queryStart + 1).split('#')[0];
    const params = new Map<string, string>();
    for (const pair of query.split('&')) {
      const [rawKey, rawValue = ''] = pair.split('=');
      if (!rawKey) continue;
      params.set(decodeURIComponent(rawKey), decodeURIComponent(rawValue.replace(/\+/g, ' ')));
    }
    return {
      code: params.get('code'),
      state: params.get('state'),
      error: params.get('error'),
      pickedFileIds: parsePickedFileIds(params.get('picked_file_ids')),
    };
  }
}

export class GoogleAuthCancelledError extends Error {
  constructor() {
    super('Google authorization was cancelled.');
    this.name = 'GoogleAuthCancelledError';
  }
}

export interface GoogleAuthorizationResult {
  code: string;
  redirectUri: string;
  codeVerifier: string;
  scopes: readonly string[];
}

/**
 * Run the authorization-code + PKCE flow in an in-app browser tab. Neither the
 * authorization code nor the verifier is persisted on-device; both are handed
 * straight to the worker for a single token exchange.
 */
export async function authorizeGoogleImport(
  scopes: readonly string[],
): Promise<GoogleAuthorizationResult> {
  assertAllowedGoogleScopes(scopes);
  const clientId = getGoogleOAuthClientId();
  if (!clientId) {
    throw new Error(
      'Google OAuth client id is not configured (set EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID).',
    );
  }
  const redirectUri = getGoogleOAuthRedirectUri();
  if (!redirectUri) {
    throw new Error(
      'Google OAuth redirect URI is not configured. Set EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID (and optionally EXPO_PUBLIC_GOOGLE_OAUTH_REDIRECT_URI).',
    );
  }
  const returnUri = getGoogleOAuthReturnUri();
  const state = randomState();
  const codeVerifier = generatePkceCodeVerifier();
  const codeChallenge = await generatePkceCodeChallenge(codeVerifier);
  const authUrl = buildGoogleImportAuthUrl({
    clientId,
    redirectUri,
    state,
    scopes,
    codeChallenge,
  });
  const result = await WebBrowser.openAuthSessionAsync(authUrl, returnUri);
  if (result.type !== 'success' || !result.url) {
    throw new GoogleAuthCancelledError();
  }
  const parsed = parseGoogleAuthRedirect(result.url);
  if (parsed.error) {
    throw new Error(`Google authorization failed: ${parsed.error}`);
  }
  if (parsed.state !== state) {
    throw new Error('Google authorization state mismatch. Please try again.');
  }
  if (!parsed.code) {
    throw new Error('Google authorization did not return a code.');
  }
  return { code: parsed.code, redirectUri, codeVerifier, scopes };
}

/** Backwards-compatible wrapper for the reviews-only flow. */
export async function authorizeGoogleReviews(): Promise<GoogleAuthorizationResult> {
  return authorizeGoogleImport([GOOGLE_REVIEWS_SCOPE]);
}
