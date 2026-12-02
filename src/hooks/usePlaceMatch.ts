/**
 * React bindings for the match score.
 *
 * `usePlaceMatch` is the single entry point every surface uses (map sheet,
 * place detail, search row), so the same place always reads the same score for
 * the same vibe.
 */

import { useMemo } from 'react';
import type { MatchDomainDefinition, MatchVibeId, PlaceMatchResult } from '../models/match';
import type { PlaceMatchAttributes } from '../services/match/placeMatchAttributes';
import { matchDomainForCategory } from '../services/match/matchCatalog';
import { scorePlaceMatch } from '../services/match/matchScore';
import { useMatchPreferenceStore } from '../stores/matchPreferenceStore';

export interface PlaceMatchHookResult {
  domain: MatchDomainDefinition | null;
  vibeId: MatchVibeId;
  result: PlaceMatchResult | null;
  /** True when the user has preferences and the place has enough data. */
  hasScore: boolean;
  /** True when the user has preferences but the place has too little data. */
  lowData: boolean;
}

export function usePlaceMatch(
  attributes: PlaceMatchAttributes | null | undefined,
): PlaceMatchHookResult {
  const preferences = useMatchPreferenceStore((state) => state.preferences);
  const vibeByDomain = useMatchPreferenceStore((state) => state.vibeByDomain);

  return useMemo(() => {
    const domain = attributes ? matchDomainForCategory(attributes.category) : null;
    if (!domain || !attributes) {
      return {
        domain: null,
        vibeId: 'everyday' as MatchVibeId,
        result: null,
        hasScore: false,
        lowData: false,
      };
    }
    const vibeId: MatchVibeId = vibeByDomain[domain.id] ?? 'everyday';
    const result = scorePlaceMatch(attributes, preferences, domain.id, vibeId);
    return {
      domain,
      vibeId,
      result,
      hasScore: result?.score != null,
      lowData: result != null && result.score == null,
    };
  }, [attributes, preferences, vibeByDomain]);
}
