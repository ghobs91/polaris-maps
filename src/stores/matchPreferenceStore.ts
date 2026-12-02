/**
 * User preferences that drive the place match score.
 *
 * Persisted as one JSON blob in MMKV, following the `settingsStore` pattern:
 * load + sanitize on creation, then an explicit `persist()` after every write.
 * Sanitizing on load is what keeps a catalog edit from resurrecting a cuisine
 * that no longer exists.
 */

import { create } from 'zustand';
import { storage } from '../services/storage/mmkv';
import type { MatchDomainId, MatchVibeId, PreferenceDocument } from '../models/match';
import {
  EMPTY_PREFERENCES,
  copyScope,
  sanitizePreferenceDocument,
  toggleFlagValue,
  toggleMultiValue,
  withFacetValues,
} from '../services/match/preferenceDocument';
import { EVERYDAY_VIBE, getMatchDomain } from '../services/match/matchCatalog';

const STORAGE_KEY = 'match_preferences_v1';

interface PersistedMatchPreferences {
  preferences: PreferenceDocument;
  vibeByDomain: Partial<Record<MatchDomainId, MatchVibeId>>;
  onboarded: boolean;
}

export interface MatchPreferenceState extends PersistedMatchPreferences {
  setFacetValues: (
    domainId: MatchDomainId,
    scopeId: MatchVibeId,
    facetId: string,
    values: string[],
  ) => void;
  toggleFacetOption: (
    domainId: MatchDomainId,
    scopeId: MatchVibeId,
    facetId: string,
    value: string,
  ) => void;
  copyEverydayToVibe: (domainId: MatchDomainId, scopeId: MatchVibeId) => void;
  clearScope: (domainId: MatchDomainId, scopeId: MatchVibeId) => void;
  clearDomain: (domainId: MatchDomainId) => void;
  setDomainVibe: (domainId: MatchDomainId, vibeId: MatchVibeId) => void;
  markOnboarded: () => void;
  resetPreferences: () => void;
}

function sanitizeVibeMap(raw: unknown): Partial<Record<MatchDomainId, MatchVibeId>> {
  if (!raw || typeof raw !== 'object') return {};
  const input = raw as Record<string, unknown>;
  const output: Partial<Record<MatchDomainId, MatchVibeId>> = {};
  for (const [domainId, vibeId] of Object.entries(input)) {
    if (typeof vibeId !== 'string') continue;
    let domain;
    try {
      domain = getMatchDomain(domainId as MatchDomainId);
    } catch {
      continue;
    }
    if (domain.vibes.some((vibe) => vibe.id === vibeId)) {
      output[domainId as MatchDomainId] = vibeId as MatchVibeId;
    }
  }
  return output;
}

function loadPreferences(): PersistedMatchPreferences {
  const raw = storage.getString(STORAGE_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedMatchPreferences>;
      return {
        preferences: sanitizePreferenceDocument(parsed.preferences),
        vibeByDomain: sanitizeVibeMap(parsed.vibeByDomain),
        onboarded: parsed.onboarded === true,
      };
    } catch {
      // ignore corrupt data
    }
  }
  return { preferences: EMPTY_PREFERENCES, vibeByDomain: {}, onboarded: false };
}

export const useMatchPreferenceStore = create<MatchPreferenceState>()((set, get) => {
  const persist = () => {
    const state = get();
    const payload: PersistedMatchPreferences = {
      preferences: state.preferences,
      vibeByDomain: state.vibeByDomain,
      onboarded: state.onboarded,
    };
    storage.set(STORAGE_KEY, JSON.stringify(payload));
  };

  return {
    ...loadPreferences(),
    setFacetValues: (domainId, scopeId, facetId, values) => {
      set({ preferences: withFacetValues(get().preferences, domainId, scopeId, facetId, values) });
      persist();
    },
    toggleFacetOption: (domainId, scopeId, facetId, value) => {
      const domain = getMatchDomain(domainId);
      const facet = domain.facets.find((candidate) => candidate.id === facetId);
      if (!facet) return;
      const current = get().preferences[domainId]?.[scopeId]?.[facetId] ?? [];
      const next =
        facet.kind === 'flag'
          ? toggleFlagValue(current, value)
          : facet.kind === 'single'
            ? current.includes(value)
              ? []
              : [value]
            : toggleMultiValue(current, value);
      set({ preferences: withFacetValues(get().preferences, domainId, scopeId, facetId, next) });
      persist();
    },
    copyEverydayToVibe: (domainId, scopeId) => {
      set({
        preferences: copyScope(get().preferences, domainId, EVERYDAY_VIBE.id, scopeId),
      });
      persist();
    },
    clearScope: (domainId, scopeId) => {
      const preferences = { ...get().preferences };
      const scopes = { ...(preferences[domainId] ?? {}) };
      delete scopes[scopeId];
      if (Object.keys(scopes).length === 0) {
        delete preferences[domainId];
      } else {
        preferences[domainId] = scopes;
      }
      set({ preferences });
      persist();
    },
    clearDomain: (domainId) => {
      const preferences = { ...get().preferences };
      delete preferences[domainId];
      set({ preferences });
      persist();
    },
    setDomainVibe: (domainId, vibeId) => {
      const domain = getMatchDomain(domainId);
      if (!domain.vibes.some((vibe) => vibe.id === vibeId)) return;
      set({ vibeByDomain: { ...get().vibeByDomain, [domainId]: vibeId } });
      persist();
    },
    markOnboarded: () => {
      set({ onboarded: true });
      persist();
    },
    resetPreferences: () => {
      set({ preferences: EMPTY_PREFERENCES, vibeByDomain: {}, onboarded: false });
      persist();
    },
  };
});

/** Values the user set for one facet in one scope. */
export function useFacetValues(
  domainId: MatchDomainId,
  scopeId: MatchVibeId,
  facetId: string,
): string[] {
  return useMatchPreferenceStore(
    (state) => state.preferences[domainId]?.[scopeId]?.[facetId] ?? [],
  );
}

/** The vibe currently toggled for a domain (falls back to everyday). */
export function useDomainVibe(domainId: MatchDomainId): MatchVibeId {
  return useMatchPreferenceStore((state) => state.vibeByDomain[domainId] ?? EVERYDAY_VIBE.id);
}
