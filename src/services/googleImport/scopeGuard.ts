/**
 * Google Data Portability scope guard.
 *
 * Data Portability scopes are split into two groups:
 *  - `maps.reviews` is a sensitive (non-restricted) scope.
 *  - `maps.starred_places` and `maps.aliased_places` (saved lists / Home &
 *    Work labels) are restricted scopes that require Google's CASA security
 *    assessment and an explicit deployment opt-in.
 *
 * The guard fails closed: restricted scopes are rejected unless the build has
 * both opted in (`EXPO_PUBLIC_GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES=1`) and
 * listed the scope in `EXPO_PUBLIC_GOOGLE_IMPORT_SCOPE_ALLOWLIST`. Unknown
 * scopes are always rejected. Workers enforce the same rules server-side.
 */

export const GOOGLE_REVIEWS_SCOPE = 'https://www.googleapis.com/auth/dataportability.maps.reviews';
export const GOOGLE_STARRED_PLACES_SCOPE =
  'https://www.googleapis.com/auth/dataportability.maps.starred_places';
export const GOOGLE_ALIASED_PLACES_SCOPE =
  'https://www.googleapis.com/auth/dataportability.maps.aliased_places';

/**
 * Non-restricted scope for the Google Drive Picker import route. The picker
 * grants access only to the file the user selects; broader Drive scopes are
 * Restricted and are rejected by the guard below.
 */
export const GOOGLE_DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

/** Scopes explicitly marked non-restricted for the Drive import route. */
export const NON_RESTRICTED_GOOGLE_DRIVE_SCOPES: readonly string[] = [GOOGLE_DRIVE_FILE_SCOPE];

/** Restricted-scope saved-list scopes, available only after explicit opt-in. */
export const SAVED_PLACES_GOOGLE_SCOPES: readonly string[] = [
  GOOGLE_STARRED_PLACES_SCOPE,
  GOOGLE_ALIASED_PLACES_SCOPE,
];

/** Scopes that trigger CASA / restricted-scope review. */
export const RESTRICTED_GOOGLE_SCOPES: readonly string[] = [
  GOOGLE_STARRED_PLACES_SCOPE,
  GOOGLE_ALIASED_PLACES_SCOPE,
  'https://www.googleapis.com/auth/dataportability.myactivity.maps',
  'https://www.googleapis.com/auth/maps',
];

/** All scopes this importer knows how to request, with their API resources. */
export const GOOGLE_SCOPE_RESOURCES: Readonly<Record<string, string>> = {
  [GOOGLE_REVIEWS_SCOPE]: 'maps.reviews',
  [GOOGLE_STARRED_PLACES_SCOPE]: 'maps.starred_places',
  [GOOGLE_ALIASED_PLACES_SCOPE]: 'maps.aliased_places',
};

/** Scopes explicitly marked non-restricted in deployment config. */
export const NON_RESTRICTED_GOOGLE_IMPORT_SCOPES: readonly string[] = [GOOGLE_REVIEWS_SCOPE];

/** Supports both bare scope strings and the full Google auth scope URL. */
function normalizeScope(scope: string): string {
  const trimmed = scope.trim();
  if (!trimmed) return '';
  return trimmed.startsWith('https://') ? trimmed : `https://www.googleapis.com/auth/${trimmed}`;
}

/**
 * Resolve the Drive scope allowlist from deployment config. Only the compiled
 * non-restricted `drive.file` scope is known; config may narrow but never widen
 * it. Unknown/broader scopes throw so a misconfigured build fails closed.
 */
export function getAllowedGoogleDriveScopes(): readonly string[] {
  const raw = process.env.EXPO_PUBLIC_GOOGLE_DRIVE_SCOPE_ALLOWLIST;
  if (!raw) return NON_RESTRICTED_GOOGLE_DRIVE_SCOPES;
  const configured = raw.split(',').map(normalizeScope).filter(Boolean);
  for (const scope of configured) {
    if (!NON_RESTRICTED_GOOGLE_DRIVE_SCOPES.includes(scope)) {
      throw new GoogleScopeError(
        scope,
        'Drive import only allows the non-restricted drive.file scope',
      );
    }
  }
  return configured.length > 0 ? NON_RESTRICTED_GOOGLE_DRIVE_SCOPES : [];
}

export function assertAllowedGoogleDriveScopes(scopes: readonly string[]): void {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new GoogleScopeError('', 'the drive.file scope is required');
  }
  const allowlist = getAllowedGoogleDriveScopes();
  for (const scope of scopes) {
    const normalized = normalizeScope(scope);
    if (
      normalized !== GOOGLE_DRIVE_FILE_SCOPE ||
      !allowlist.some((allowed) => normalizeScope(allowed) === normalized)
    ) {
      throw new GoogleScopeError(
        scope,
        'only the non-restricted drive.file scope is allowed for Drive import',
      );
    }
  }
}

export function isGoogleDriveImportEnabled(): boolean {
  return process.env.EXPO_PUBLIC_ENABLE_GOOGLE_DRIVE_IMPORT !== '0';
}

export function areGoogleRestrictedScopesEnabled(): boolean {
  return process.env.EXPO_PUBLIC_GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES === '1';
}

function compiledScopes(): readonly string[] {
  return areGoogleRestrictedScopesEnabled()
    ? [...NON_RESTRICTED_GOOGLE_IMPORT_SCOPES, ...SAVED_PLACES_GOOGLE_SCOPES]
    : NON_RESTRICTED_GOOGLE_IMPORT_SCOPES;
}

function configuredAllowlist(): readonly string[] {
  const base = compiledScopes();
  const raw = process.env.EXPO_PUBLIC_GOOGLE_IMPORT_SCOPE_ALLOWLIST;
  if (!raw) return base;
  const envScopes = raw.split(',').map(normalizeScope).filter(Boolean);
  // Intersect with the compiled-in list: env can only narrow.
  return base.filter((scope) => envScopes.includes(normalizeScope(scope)));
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

export class GoogleResourceError extends Error {
  readonly code = 'GOOGLE_RESOURCE_NOT_ALLOWED';
  constructor(
    readonly resource: string,
    reason: string,
  ) {
    super(`Google resource rejected (${resource}): ${reason}`);
    this.name = 'GoogleResourceError';
  }
}

/**
 * Throw unless every requested scope is compiled in, enabled by deployment
 * config, and known to this importer. Empty requests are rejected so we never
 * ask Google for an implicit default scope set.
 */
export function assertAllowedGoogleScopes(scopes: readonly string[]): void {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new GoogleScopeError('', 'at least one allowed scope is required');
  }
  const allowlist = configuredAllowlist();
  for (const scope of scopes) {
    const normalized = normalizeScope(scope);
    if (RESTRICTED_GOOGLE_SCOPES.some((restricted) => normalizeScope(restricted) === normalized)) {
      if (!areGoogleRestrictedScopesEnabled()) {
        throw new GoogleScopeError(
          scope,
          'restricted scope requires explicit deployment opt-in (CASA)',
        );
      }
      if (!SAVED_PLACES_GOOGLE_SCOPES.some((allowed) => normalizeScope(allowed) === normalized)) {
        throw new GoogleScopeError(scope, 'restricted scope is not supported by this importer');
      }
    }
    if (!(normalized in GOOGLE_SCOPE_RESOURCES)) {
      throw new GoogleScopeError(scope, 'scope is not supported by this importer');
    }
    if (!allowlist.some((allowed) => normalizeScope(allowed) === normalized)) {
      throw new GoogleScopeError(scope, 'scope is not enabled in deployment config');
    }
  }
}

/** Map allowed OAuth scopes to their Data Portability API resources. */
export function resourcesForGoogleScopes(scopes: readonly string[]): string[] {
  assertAllowedGoogleScopes(scopes);
  const resources: string[] = [];
  for (const scope of scopes) {
    const resource = GOOGLE_SCOPE_RESOURCES[normalizeScope(scope)];
    if (!resource) {
      throw new GoogleScopeError(scope, 'scope has no Data Portability resource mapping');
    }
    if (!resources.includes(resource)) resources.push(resource);
  }
  return resources;
}

/** Scopes allowed for the current build, for UI/diagnostics. */
export function getAllowedGoogleImportScopes(): readonly string[] {
  return configuredAllowlist();
}

export function isGooglePortabilityImportEnabled(): boolean {
  return process.env.EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT === '1';
}

/** Human-readable data categories covered by the currently allowed scopes. */
export function getEnabledGoogleImportCategories(): {
  reviews: boolean;
  savedLists: boolean;
} {
  const allowed = getAllowedGoogleImportScopes().map(normalizeScope);
  return {
    reviews: allowed.includes(normalizeScope(GOOGLE_REVIEWS_SCOPE)),
    savedLists: SAVED_PLACES_GOOGLE_SCOPES.some((scope) => allowed.includes(normalizeScope(scope))),
  };
}
