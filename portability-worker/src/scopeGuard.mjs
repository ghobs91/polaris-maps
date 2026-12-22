/**
 * Scope and resource guard for the Google Data Portability bridge.
 *
 * Only non-restricted scopes may ever reach `portabilityArchive:initiate`.
 * Restricted scopes (starred/aliased places, myactivity, etc.) require Google's
 * CASA security assessment and are rejected both at startup and per request.
 */

export const REVIEWS_SCOPE = 'https://www.googleapis.com/auth/dataportability.maps.reviews';

export const RESTRICTED_SCOPES = new Set([
  'https://www.googleapis.com/auth/dataportability.maps.starred_places',
  'https://www.googleapis.com/auth/dataportability.maps.aliased_places',
  'https://www.googleapis.com/auth/dataportability.myactivity.maps',
  'https://www.googleapis.com/auth/dataportability.maps',
  'https://www.googleapis.com/auth/dataportability.myactivity',
  'https://www.googleapis.com/auth/maps',
]);

export const ALLOWED_RESOURCES = new Set(['maps.reviews']);

export class ScopeNotAllowedError extends Error {
  constructor(scope) {
    super(`Google scope is not allowed for non-restricted import: ${scope}`);
    this.name = 'ScopeNotAllowedError';
    this.code = 'GOOGLE_SCOPE_NOT_ALLOWED';
  }
}

export class ResourceNotAllowedError extends Error {
  constructor(resource) {
    super(`Google Data Portability resource is not allowed: ${resource}`);
    this.name = 'ResourceNotAllowedError';
    this.code = 'GOOGLE_RESOURCE_NOT_ALLOWED';
  }
}

/**
 * Resolve the effective scope allowlist from deployment config. The config can
 * only narrow the built-in non-restricted allowlist — never widen it.
 */
export function resolveAllowedScopes(env = process.env) {
  const configured = (env.GOOGLE_IMPORT_SCOPE_ALLOWLIST ?? '')
    .split(',')
    .map((scope) => scope.trim())
    .filter(Boolean);
  const candidates = configured.length > 0 ? configured : [REVIEWS_SCOPE];
  for (const scope of candidates) {
    if (RESTRICTED_SCOPES.has(scope) || scope !== REVIEWS_SCOPE) {
      throw new ScopeNotAllowedError(scope);
    }
  }
  return candidates;
}

export function assertAllowedScopes(scopes, env = process.env) {
  const allowed = resolveAllowedScopes(env);
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new ScopeNotAllowedError('(empty scope list)');
  }
  for (const scope of scopes) {
    if (RESTRICTED_SCOPES.has(scope) || !allowed.includes(scope)) {
      throw new ScopeNotAllowedError(scope);
    }
  }
  return scopes;
}

export function assertAllowedResources(resources) {
  const list = Array.isArray(resources) && resources.length > 0 ? resources : ['maps.reviews'];
  for (const resource of list) {
    if (!ALLOWED_RESOURCES.has(resource)) throw new ResourceNotAllowedError(resource);
  }
  return list;
}
