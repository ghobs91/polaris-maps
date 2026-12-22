import * as WebBrowser from 'expo-web-browser';
import { GOOGLE_REVIEWS_SCOPE, assertAllowedGoogleScopes } from './scopeGuard';

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const DEFAULT_REDIRECT_URI = 'app.polarismaps.app:/oauth/google-import';

/** OAuth client id is public (no secret ever ships in the app). */
export function getGoogleOAuthClientId(): string | null {
  const value = process.env.EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID?.trim();
  return value || null;
}

export function getGoogleOAuthRedirectUri(): string {
  return process.env.EXPO_PUBLIC_GOOGLE_OAUTH_REDIRECT_URI?.trim() || DEFAULT_REDIRECT_URI;
}

function randomState(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

export interface GoogleAuthUrlOptions {
  clientId: string;
  redirectUri: string;
  state: string;
}

/**
 * Build the Google consent URL for the single non-restricted reviews scope.
 * Never includes starred/aliased places or My Activity scopes.
 */
export function buildGoogleReviewsAuthUrl(options: GoogleAuthUrlOptions): string {
  assertAllowedGoogleScopes([GOOGLE_REVIEWS_SCOPE]);
  const params = new URLSearchParams({
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    response_type: 'code',
    scope: GOOGLE_REVIEWS_SCOPE,
    include_granted_scopes: 'false',
    access_type: 'offline',
    prompt: 'consent',
    state: options.state,
  });
  return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
}

export interface ParsedGoogleAuthRedirect {
  code?: string;
  state?: string;
  error?: string;
}

export function parseGoogleAuthRedirect(url: string): ParsedGoogleAuthRedirect {
  try {
    const parsed = new URL(url);
    const query = parsed.searchParams;
    return {
      code: query.get('code') ?? undefined,
      state: query.get('state') ?? undefined,
      error: query.get('error') ?? undefined,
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
    };
  }
}

export class GoogleAuthCancelledError extends Error {
  constructor() {
    super('Google authorization was cancelled.');
    this.name = 'GoogleAuthCancelledError';
  }
}

/**
 * Run the authorization-code flow in an in-app browser tab. The authorization
 * code is handed straight to the worker; it is never persisted on-device.
 */
export async function authorizeGoogleReviews(): Promise<{
  code: string;
  redirectUri: string;
}> {
  const clientId = getGoogleOAuthClientId();
  if (!clientId) {
    throw new Error(
      'Google OAuth client id is not configured (set EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID).',
    );
  }
  const redirectUri = getGoogleOAuthRedirectUri();
  const state = randomState();
  const authUrl = buildGoogleReviewsAuthUrl({ clientId, redirectUri, state });
  const result = await WebBrowser.openAuthSessionAsync(authUrl, redirectUri);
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
  return { code: parsed.code, redirectUri };
}
