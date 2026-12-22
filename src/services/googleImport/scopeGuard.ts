/**
 * Google Data Portability scope guard.
 *
 * Polaris requests only the non-restricted `maps.reviews` scope. Starred
 * places, aliased places (Home/Work labels) and My Activity live in restricted
 * scopes that require Google's CASA security assessment — those are never
 * requested, and the guard rejects them (and any unknown scope) both before a
 * request leaves the device and inside the worker before Google is called.
 *
 * Deployment config can narrow the allowlist, never widen it beyond the
 * non-restricted review scope.
 */

export const GOOGLE_REVIEWS_SCOPE = 'https://www.googleapis.com/auth/dataportability.maps.reviews';

/** Scopes that trigger CASA / restricted-scope review. Never request these. */
export const RESTRICTED_GOOGLE_SCOPES: readonly string[] = [
  'https://www.googleapis.com/auth/dataportability.maps.starred_places',
  'https://www.googleapis.com/auth/dataportability.maps.aliased_places',
  'https://www.googleapis.com/auth/dataportability.myactivity.maps',
  'https://www.googleapis.com/auth/maps',
];

/**
 * Scopes explicitly marked non-restricted in deployment config. Kept as a
 * literal array so a code review sees any addition; env config is an
 * additional opt-in for deployments that need to keep using the same list.
 */
export const NON_RESTRICTED_GOOGLE_IMPORT_SCOPES: readonly string[] = [GOOGLE_REVIEWS_SCOPE];

function normalizeScope(scope: string): string {
  return scope.trim().toLowerCase();
}

function configuredAllowlist(): readonly string[] {
  const raw = process.env.EXPO_PUBLIC_GOOGLE_IMPORT_SCOPE_ALLOWLIST;
  if (!raw) return NON_RESTRICTED_GOOGLE_IMPORT_SCOPES;
  const envScopes = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  // Intersect with the compiled-in non-restricted list: env can only narrow.
  return NON_RESTRICTED_GOOGLE_IMPORT_SCOPES.filter((scope) =>
    envScopes.some((allowed) => normalizeScope(allowed) === normalizeScope(scope)),
  );
}

export class GoogleScopeError extends Error {
  readonly code = 'GOOGLE_SCOPE_NOT_ALLOWED';
  constructor(
    readonly scope: string,
    reason: string,
  ) {
    super(`Google scope rejected (${scope}): ${reason}`);
    this.name = 'GoogleScopeError';
  }
}

/**
 * Throw unless every requested scope is in the non-restricted allowlist and
 * not on the restricted list. Empty requests are rejected so we never ask
 * Google for an implicit default scope set.
 */
export function assertAllowedGoogleScopes(scopes: readonly string[]): void {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new GoogleScopeError('', 'at least one non-restricted scope is required');
  }
  const allowlist = configuredAllowlist();
  for (const scope of scopes) {
    const normalized = normalizeScope(scope);
    if (RESTRICTED_GOOGLE_SCOPES.some((restricted) => normalizeScope(restricted) === normalized)) {
      throw new GoogleScopeError(scope, 'restricted scope requires CASA and is forbidden');
    }
    if (!allowlist.some((allowed) => normalizeScope(allowed) === normalized)) {
      throw new GoogleScopeError(scope, 'scope is not marked non-restricted in deployment config');
    }
  }
}

/** Scopes allowed for the current build, for UI/diagnostics. */
export function getAllowedGoogleImportScopes(): readonly string[] {
  return configuredAllowlist();
}

export function isGooglePortabilityImportEnabled(): boolean {
  return process.env.EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT === '1';
}
