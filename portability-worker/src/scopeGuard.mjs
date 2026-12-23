/**
 * Scope and resource guard for the Google Data Portability bridge.
 *
 * `maps.reviews` is a sensitive (non-restricted) scope and is enabled by
 * default. Saved place lists (`maps.starred_places`, `maps.aliased_places`)
 * are restricted scopes that require Google's CASA security assessment; they
 * are rejected unless the deployment explicitly opts in with
 * `GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES=1` and lists them in
 * `GOOGLE_IMPORT_SCOPE_ALLOWLIST`. The guard fails closed in both directions:
 * config cannot widen the compiled allowlist, and requests cannot smuggle
 * resources that do not match their scopes.
 */

export const REVIEWS_SCOPE = 'https://www.googleapis.com/auth/dataportability.maps.reviews';
export const STARRED_PLACES_SCOPE =
  'https://www.googleapis.com/auth/dataportability.maps.starred_places';
export const ALIASED_PLACES_SCOPE =
  'https://www.googleapis.com/auth/dataportability.maps.aliased_places';

/**
 * Non-restricted scope used by the Google Drive file picker flow. Google's
 * Picker for mobile/desktop apps requires `drive.file` (with `prompt=consent`
 * and `trigger_onepick=true`) and refuses requests that mix it with any other
 * scope. Broader Drive scopes (`drive`, `drive.readonly`, ...) are Restricted
 * and must never be accepted here.
 */
export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

/** Scopes explicitly marked non-restricted for the Drive import route. */
export const NON_RESTRICTED_DRIVE_SCOPES = Object.freeze([DRIVE_FILE_SCOPE]);

export const SCOPE_RESOURCES = Object.freeze({
  [REVIEWS_SCOPE]: 'maps.reviews',
  [STARRED_PLACES_SCOPE]: 'maps.starred_places',
  [ALIASED_PLACES_SCOPE]: 'maps.aliased_places',
});

export const ALLOWED_RESOURCES = new Set(Object.values(SCOPE_RESOURCES));

export const RESTRICTED_SCOPES = new Set([
  STARRED_PLACES_SCOPE,
  ALIASED_PLACES_SCOPE,
  'https://www.googleapis.com/auth/dataportability.myactivity.maps',
  'https://www.googleapis.com/auth/dataportability.maps',
  'https://www.googleapis.com/auth/dataportability.myactivity',
  'https://www.googleapis.com/auth/maps',
]);

/** Restricted scopes this bridge knows how to honor after an explicit opt-in. */
export const SUPPORTED_RESTRICTED_SCOPES = new Set([STARRED_PLACES_SCOPE, ALIASED_PLACES_SCOPE]);

export class ScopeNotAllowedError extends Error {
  constructor(scope, reason = 'not allowed') {
    super(`Google scope is not allowed (${scope}): ${reason}`);
    this.name = 'ScopeNotAllowedError';
    this.code = 'GOOGLE_SCOPE_NOT_ALLOWED';
  }
}

export class ResourceNotAllowedError extends Error {
  constructor(resource, reason = 'not allowed') {
    super(`Google Data Portability resource is not allowed (${resource}): ${reason}`);
    this.name = 'ResourceNotAllowedError';
    this.code = 'GOOGLE_RESOURCE_NOT_ALLOWED';
  }
}

export function normalizeScope(scope) {
  const trimmed = String(scope ?? '').trim();
  if (!trimmed) return '';
  return trimmed.startsWith('https://') ? trimmed : `https://www.googleapis.com/auth/${trimmed}`;
}

/**
 * Resolve the Drive scope allowlist from deployment config. Only the compiled
 * non-restricted `drive.file` scope is known; config may narrow but never widen
 * it. Unknown or broader Drive scopes fail closed.
 */
export function resolveAllowedDriveScopes(env = process.env) {
  const configured = (env.GOOGLE_DRIVE_SCOPE_ALLOWLIST ?? '')
    .split(',')
    .map(normalizeScope)
    .filter(Boolean);
  if (configured.length === 0) return [...NON_RESTRICTED_DRIVE_SCOPES];
  for (const scope of configured) {
    if (!NON_RESTRICTED_DRIVE_SCOPES.includes(scope)) {
      throw new ScopeNotAllowedError(
        scope,
        'Drive import only allows the non-restricted drive.file scope',
      );
    }
  }
  return [...NON_RESTRICTED_DRIVE_SCOPES];
}

export function assertAllowedDriveScopes(scopes, env = process.env) {
  const allowed = resolveAllowedDriveScopes(env);
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new ScopeNotAllowedError('(empty scope list)', 'drive.file is required');
  }
  const normalized = [];
  for (const raw of scopes) {
    const scope = normalizeScope(raw);
    if (scope !== DRIVE_FILE_SCOPE || !allowed.includes(scope)) {
      throw new ScopeNotAllowedError(
        String(raw),
        'only the non-restricted drive.file scope is allowed for Drive import',
      );
    }
    if (!normalized.includes(scope)) normalized.push(scope);
  }
  return normalized;
}

function restrictedOptInEnabled(env) {
  return env.GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES === '1';
}

function compiledScopes(env) {
  return restrictedOptInEnabled(env)
    ? [REVIEWS_SCOPE, STARRED_PLACES_SCOPE, ALIASED_PLACES_SCOPE]
    : [REVIEWS_SCOPE];
}

/**
 * Resolve the effective scope allowlist from deployment config. The config can
 * only narrow the compiled allowlist (which includes restricted scopes only
 * when the opt-in flag is set). Naming an unknown or restricted scope without
 * the opt-in throws at startup so the bridge fails closed.
 */
export function resolveAllowedScopes(env = process.env) {
  const compiled = compiledScopes(env);
  const configured = (env.GOOGLE_IMPORT_SCOPE_ALLOWLIST ?? '')
    .split(',')
    .map(normalizeScope)
    .filter(Boolean);
  if (configured.length === 0) return compiled;
  for (const scope of configured) {
    if (!(scope in SCOPE_RESOURCES)) {
      throw new ScopeNotAllowedError(scope, 'unsupported scope in deployment config');
    }
    if (RESTRICTED_SCOPES.has(scope)) {
      if (!restrictedOptInEnabled(env)) {
        throw new ScopeNotAllowedError(scope, 'restricted scope requires explicit opt-in');
      }
      if (!SUPPORTED_RESTRICTED_SCOPES.has(scope)) {
        throw new ScopeNotAllowedError(scope, 'restricted scope is not supported');
      }
    }
    if (!compiled.includes(scope)) {
      throw new ScopeNotAllowedError(scope, 'scope is not enabled in this deployment');
    }
  }
  const narrowed = compiled.filter((scope) => configured.includes(scope));
  if (narrowed.length === 0) {
    throw new ScopeNotAllowedError('(empty scope list)', 'deployment allowlist matched nothing');
  }
  return narrowed;
}

export function assertAllowedScopes(scopes, env = process.env) {
  const allowed = resolveAllowedScopes(env);
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new ScopeNotAllowedError('(empty scope list)', 'at least one scope is required');
  }
  const normalized = [];
  for (const raw of scopes) {
    const scope = normalizeScope(raw);
    if (!scope || (RESTRICTED_SCOPES.has(scope) && !restrictedOptInEnabled(env))) {
      throw new ScopeNotAllowedError(String(raw), 'scope is restricted or unknown');
    }
    if (!allowed.includes(scope)) {
      throw new ScopeNotAllowedError(String(raw), 'scope is not in the deployment allowlist');
    }
    if (!normalized.includes(scope)) normalized.push(scope);
  }
  return normalized;
}

/** Map every allowed scope to its Data Portability resource. */
export function resourcesForScopes(scopes, env = process.env) {
  const allowed = assertAllowedScopes(scopes, env);
  return allowed.map((scope) => SCOPE_RESOURCES[scope]);
}

export function assertAllowedResources(resources, env = process.env) {
  const allowed = resolveAllowedScopes(env).map((scope) => SCOPE_RESOURCES[scope]);
  const list =
    Array.isArray(resources) && resources.length > 0 ? resources : [SCOPE_RESOURCES[REVIEWS_SCOPE]];
  for (const resource of list) {
    if (!ALLOWED_RESOURCES.has(resource) || !allowed.includes(resource)) {
      throw new ResourceNotAllowedError(String(resource), 'resource is not enabled');
    }
  }
  if (new Set(list).size !== list.length) {
    throw new ResourceNotAllowedError(String(list), 'duplicate resource');
  }
  return list;
}

/**
 * Enforce the documented 1:1 scope/resource mapping so a caller cannot request
 * `maps.starred_places` with the reviews scope or vice versa.
 */
export function assertResourcesMatchScopes(resources, scopes, env = process.env) {
  const expected = resourcesForScopes(scopes, env);
  const actual = assertAllowedResources(resources, env);
  const matches =
    actual.length === expected.length && expected.every((resource) => actual.includes(resource));
  if (!matches) {
    throw new ResourceNotAllowedError(
      actual.join(','),
      'resources must match the requested OAuth scopes',
    );
  }
  return expected;
}
