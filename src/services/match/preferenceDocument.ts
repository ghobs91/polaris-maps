/**
 * Pure helpers for reading and writing the preference document.
 *
 * Kept free of storage and React so the rules that decide what a valid
 * preference looks like can be tested directly. Every write goes through
 * `sanitizePreferenceDocument`, so a catalog change (a renamed cuisine, a
 * dropped vibe) cannot leave dead values behind in MMKV.
 */

import type {
  FacetValues,
  MatchDomainId,
  MatchFacetDefinition,
  MatchVibeId,
  PreferenceDocument,
} from '../../models/match';
import { EVERYDAY_VIBE, getMatchDomain, getMatchVibe, MATCH_DOMAINS } from './matchCatalog';

export const EMPTY_PREFERENCES: PreferenceDocument = {};

function allowedValues(facet: MatchFacetDefinition): string[] {
  return facet.options.map((option) => option.id);
}

/**
 * Keep only values the facet actually offers, and respect cardinality:
 * `flag` and `single` facets carry at most one value.
 */
export function normalizeFacetValues(facet: MatchFacetDefinition, values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const allowed = new Set(allowedValues(facet));
  const kept: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    if (!allowed.has(value)) continue;
    if (!kept.includes(value)) kept.push(value);
  }
  if (facet.kind === 'flag' || facet.kind === 'single') return kept.slice(0, 1);
  return kept;
}

/** Drop unknown domains, vibes, facets and option ids from a stored document. */
export function sanitizePreferenceDocument(raw: unknown): PreferenceDocument {
  if (!raw || typeof raw !== 'object') return {};
  const input = raw as Record<string, unknown>;
  const output: PreferenceDocument = {};

  for (const domain of MATCH_DOMAINS) {
    const scopes = input[domain.id];
    if (!scopes || typeof scopes !== 'object') continue;
    const scopeInput = scopes as Record<string, unknown>;
    const domainScopes: Record<string, FacetValues> = {};

    for (const vibe of domain.vibes) {
      const facetsInput = scopeInput[vibe.id];
      if (!facetsInput || typeof facetsInput !== 'object') continue;
      const facets: FacetValues = {};
      for (const facet of domain.facets) {
        const values = normalizeFacetValues(
          facet,
          (facetsInput as Record<string, unknown>)[facet.id],
        );
        if (values.length > 0) facets[facet.id] = values;
      }
      if (Object.keys(facets).length > 0) domainScopes[vibe.id] = facets;
    }

    if (Object.keys(domainScopes).length > 0) output[domain.id] = domainScopes;
  }

  return output;
}

function isKnownVibe(domainId: MatchDomainId, vibeId: MatchVibeId): boolean {
  return getMatchDomain(domainId).vibes.some((vibe) => vibe.id === vibeId);
}

/**
 * Replace one facet's values inside a scope, returning a new document.
 *
 * An empty `values` array deletes the entry: "no preference" and "every option
 * selected" must stay distinguishable for the scorer.
 */
export function withFacetValues(
  document: PreferenceDocument,
  domainId: MatchDomainId,
  scopeId: MatchVibeId,
  facetId: string,
  values: string[],
): PreferenceDocument {
  const domain = getMatchDomain(domainId);
  const facet = domain.facets.find((candidate) => candidate.id === facetId);
  if (!facet) return document;
  if (!isKnownVibe(domainId, scopeId)) return document;

  const next: PreferenceDocument = { ...document };
  const scopes = { ...(next[domainId] ?? {}) };
  const scope = { ...(scopes[scopeId] ?? {}) };
  const normalized = normalizeFacetValues(facet, values);

  if (normalized.length === 0) {
    delete scope[facetId];
  } else {
    scope[facetId] = normalized;
  }

  if (Object.keys(scope).length === 0) {
    delete scopes[scopeId];
  } else {
    scopes[scopeId] = scope;
  }

  if (Object.keys(scopes).length === 0) {
    delete next[domainId];
  } else {
    next[domainId] = scopes;
  }

  return next;
}

/** Toggle a `must`/`nice` flag value on or off. */
export function toggleFlagValue(values: string[], value: string): string[] {
  return values.includes(value) ? values.filter((entry) => entry !== value) : [value];
}

/** Add or remove one value from a multi-select facet. */
export function toggleMultiValue(values: string[], value: string): string[] {
  return values.includes(value) ? values.filter((entry) => entry !== value) : [...values, value];
}

/** Copy the everyday scope into a vibe scope (used by "same as usual"). */
export function copyScope(
  document: PreferenceDocument,
  domainId: MatchDomainId,
  fromScope: MatchVibeId,
  toScope: MatchVibeId,
): PreferenceDocument {
  if (!isKnownVibe(domainId, fromScope) || !isKnownVibe(domainId, toScope)) return document;
  if (fromScope === toScope) return document;

  const source = document[domainId]?.[fromScope];
  if (!source) return document;

  const next: PreferenceDocument = { ...document };
  next[domainId] = { ...(next[domainId] ?? {}), [toScope]: { ...source } };
  return next;
}

/** Number of facets with at least one value in the domain (any scope). */
export function countConfiguredFacets(
  document: PreferenceDocument,
  domainId: MatchDomainId,
): number {
  const scopes = document[domainId];
  if (!scopes) return 0;
  return Object.values(scopes).reduce(
    (total, facets) => total + Object.values(facets).filter((values) => values.length > 0).length,
    0,
  );
}

/** Domains the user has configured at all. */
export function configuredDomains(document: PreferenceDocument): MatchDomainId[] {
  return MATCH_DOMAINS.filter((domain) => countConfiguredFacets(document, domain.id) > 0).map(
    (domain) => domain.id,
  );
}

export function scopeLabel(domainId: MatchDomainId, scopeId: MatchVibeId): string {
  if (scopeId === EVERYDAY_VIBE.id) return EVERYDAY_VIBE.label;
  return getMatchVibe(getMatchDomain(domainId), scopeId).label;
}
