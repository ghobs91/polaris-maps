/**
 * Preference match scoring.
 *
 * The score is a weighted average over the facets the user set a preference
 * for, counting only facets the place has data for. That last part matters: a
 * place with no `cuisine` tag should not look like a bad fit, so unknown facets
 * are dropped from the numerator and denominator and reported as coverage
 * instead. When coverage is too low to be honest, the score is `null` and the
 * UI says "not enough data" rather than showing a made-up percentage.
 *
 * One floor guards against a confident-looking number from almost no evidence:
 * at least `MIN_KNOWN_FACETS` facets have to be checkable. Without it, a place
 * tagged only with `cuisine: italian` scored a full 100% against any profile
 * that listed Italian cuisine — observed in a simulator run, which is why it
 * exists. Coverage is deliberately *not* a second gate: real OSM places carry
 * two or three of the seven restaurant facets, so a coverage floor on top of
 * the facet count blocked places that had enough to judge.
 */

import type {
  FacetValues,
  MatchBand,
  MatchConfidence,
  MatchDomainDefinition,
  MatchFacetDefinition,
  MatchFacetOutcome,
  MatchVibeId,
  PlaceMatchResult,
  PreferenceDocument,
} from '../../models/match';
import type { PlaceMatchAttributes } from './placeMatchAttributes';
import { cuisineCompatibility, cuisineLabel } from './cuisines';
import { EVERYDAY_VIBE, facetsForVibe, getMatchDomain, getMatchVibe } from './matchCatalog';

/**
 * A percentage needs at least this many checkable facets. Three is the floor
 * set for the product: below it, one missing tag swings the score too far to
 * show a number at all (e.g. a lone `cuisine=italian` scored a full 100%).
 */
export const MIN_KNOWN_FACETS = 3;

/** Confidence bands, independent of the score floor above. */
const LOW_CONFIDENCE_COVERAGE = 0.25;

/** A `nice to have` that is missing is a mild drag, not a veto. */
const NICE_MISS = 0.5;

const PRICE_BANDS = ['budget', 'moderate', 'upscale'] as const;

function bandForPriceLevel(level: number): (typeof PRICE_BANDS)[number] {
  if (level <= 1) return 'budget';
  if (level === 2) return 'moderate';
  return 'upscale';
}

function flagWeightMultiplier(values: string[]): number {
  if (values.includes('must')) return 1;
  if (values.includes('nice')) return 0.6;
  return 1;
}

function facetWeight(
  facet: MatchFacetDefinition,
  values: string[],
  vibeOverrides: Record<string, number> | undefined,
): number {
  const base = facet.weight * (vibeOverrides?.[facet.id] ?? 1);
  return facet.kind === 'flag' ? base * flagWeightMultiplier(values) : base;
}

function selectedFlag(values: string[]): 'must' | 'nice' | null {
  if (values.includes('must')) return 'must';
  if (values.includes('nice')) return 'nice';
  return null;
}

interface Compatibility {
  value: number | null;
  reason: string;
}

function unknown(facet: MatchFacetDefinition): Compatibility {
  return { value: null, reason: `No ${facet.label.toLowerCase()} data` };
}

function scoreFlag(
  facet: MatchFacetDefinition,
  attributes: PlaceMatchAttributes,
  values: string[],
): Compatibility {
  const preference = selectedFlag(values);
  if (!preference) return unknown(facet);

  const actual =
    facet.attribute === 'outdoorSeating'
      ? attributes.outdoorSeating
      : facet.attribute === 'takeaway'
        ? attributes.takeaway
        : facet.attribute === 'delivery'
          ? attributes.delivery
          : facet.attribute === 'reservation'
            ? attributes.reservation
            : facet.attribute === 'wifi'
              ? attributes.wifi
              : facet.attribute === 'wheelchairAccessible'
                ? attributes.wheelchairAccessible
                : facet.attribute === 'dogFriendly'
                  ? attributes.dogFriendly
                  : facet.attribute === 'playground'
                    ? attributes.playground
                    : facet.attribute === 'organic'
                      ? attributes.organic
                      : facet.attribute === 'bulkPurchase'
                        ? attributes.bulkPurchase
                        : facet.attribute === 'opens24h'
                          ? attributes.opens24h
                          : facet.attribute === 'quickService'
                            ? attributes.quickService
                            : null;

  if (actual == null) return unknown(facet);
  if (actual) return { value: 1, reason: `${facet.label} — yes` };

  // Counter service comes from the place's category, so there is no data
  // uncertainty to soften: wanting it as a must and not getting it is a veto.
  // A fine-dining restaurant otherwise scored 75% as a "quick bite".
  if (preference === 'nice' && facet.attribute === 'quickService') {
    return { value: 0.65, reason: `${facet.label} — not listed` };
  }
  return {
    value: preference === 'nice' ? NICE_MISS : 0,
    reason: `${facet.label} — not available`,
  };
}

function scoreCuisine(
  facet: MatchFacetDefinition,
  attributes: PlaceMatchAttributes,
  values: string[],
): Compatibility {
  const compatibility = cuisineCompatibility(attributes.cuisines, values);
  if (compatibility == null) return unknown(facet);

  const options = facet.options;
  const wanted = values.map((id) => cuisineLabel(id, options));
  const wantLabel = wanted.length <= 2 ? wanted.join(' or ') : `${wanted.slice(0, 2).join(', ')} +`;
  if (compatibility === 1) {
    return { value: 1, reason: `${wantLabel} — on the menu` };
  }
  if (compatibility > 0) {
    return { value: compatibility, reason: `Close to ${wantLabel}` };
  }
  return { value: 0, reason: `No ${wantLabel} listed` };
}

function scorePrice(attributes: PlaceMatchAttributes, values: string[]): Compatibility {
  const selected = values[0];
  if (!selected || !PRICE_BANDS.includes(selected as never)) {
    return { value: null, reason: 'No price data' };
  }
  if (attributes.priceLevel == null) return { value: null, reason: 'No price data' };
  const placeBand = bandForPriceLevel(attributes.priceLevel);
  const distance = Math.abs(
    PRICE_BANDS.indexOf(placeBand) - PRICE_BANDS.indexOf(selected as never),
  );
  const symbols = '$'.repeat(Math.max(1, Math.min(4, attributes.priceLevel)));
  if (distance === 0) return { value: 1, reason: `${symbols} — your usual range` };
  if (distance === 1) return { value: 0.5, reason: `${symbols} — one band off` };
  return { value: 0, reason: `${symbols} — outside your range` };
}

function scoreDietary(
  facet: MatchFacetDefinition,
  attributes: PlaceMatchAttributes,
  values: string[],
): Compatibility {
  const known = values
    .map((diet) => ({
      diet,
      support: (attributes.diets as unknown as Record<string, boolean | null>)[diet] ?? null,
    }))
    .filter((entry) => entry.support != null) as { diet: string; support: boolean }[];

  if (known.length === 0) return unknown(facet);
  const missing = known.filter((entry) => !entry.support);
  const labels = values.map((id) => facet.options.find((option) => option.id === id)?.label ?? id);
  if (missing.length === 0) {
    return { value: 1, reason: `${labels.join(', ')} available` };
  }
  return {
    value: 0,
    reason: `No ${missing
      .map((entry) => facet.options.find((option) => option.id === entry.diet)?.label ?? entry.diet)
      .join(', ')} options`,
  };
}

function scoreThreshold(
  facet: MatchFacetDefinition,
  attributes: PlaceMatchAttributes,
  values: string[],
): Compatibility {
  const raw = values[0];
  const threshold = raw == null ? null : Number.parseInt(raw, 10);
  const actual = facet.attribute === 'stars' ? attributes.stars : attributes.capacity;
  const unit = facet.attribute === 'stars' ? '★' : ' seats';
  if (threshold == null || !Number.isFinite(threshold)) return unknown(facet);
  if (actual == null) return unknown(facet);

  if (actual >= threshold) {
    return { value: 1, reason: `${actual}${unit} — meets your minimum` };
  }
  // A hotel one star below the floor is close; a table too small is not.
  if (facet.attribute === 'stars' && actual >= threshold - 1) {
    return { value: 0.5, reason: `${actual}${unit} — one star below` };
  }
  return { value: 0, reason: `${actual}${unit} — below your minimum` };
}

function scoreFacet(
  facet: MatchFacetDefinition,
  attributes: PlaceMatchAttributes,
  values: string[],
): Compatibility {
  switch (facet.attribute) {
    case 'cuisine':
      return scoreCuisine(facet, attributes, values);
    case 'price':
      return scorePrice(attributes, values);
    case 'dietary':
      return scoreDietary(facet, attributes, values);
    case 'stars':
    case 'capacity':
      return scoreThreshold(facet, attributes, values);
    default:
      return scoreFlag(facet, attributes, values);
  }
}

export function confidenceFor(coverage: number): MatchConfidence {
  if (coverage >= 0.75) return 'high';
  if (coverage >= 0.5) return 'medium';
  if (coverage >= LOW_CONFIDENCE_COVERAGE) return 'low';
  return 'none';
}

/** Map a 0–100 score onto a label band. */
export function matchBandForScore(score: number): MatchBand {
  if (score >= 85) return 'great';
  if (score >= 65) return 'good';
  if (score >= 45) return 'fair';
  return 'poor';
}

export const MATCH_BAND_LABELS: Record<MatchBand, string> = {
  great: 'Great match',
  good: 'Good match',
  fair: 'Fair match',
  poor: 'Weak match',
};

/**
 * Merge the everyday scope with a vibe scope. Vibe values override everyday
 * ones; anything the user did not set for the vibe keeps the everyday choice.
 */
export function resolveScopeValues(
  document: PreferenceDocument,
  domainId: string,
  vibeId: string,
): FacetValues {
  const scopes = document[domainId as keyof PreferenceDocument];
  if (!scopes) return {};
  const resolved: FacetValues = {};
  const everyday = scopes[EVERYDAY_VIBE.id] ?? {};
  for (const [facetId, values] of Object.entries(everyday)) {
    if (values.length > 0) resolved[facetId] = values;
  }
  const vibe = scopes[vibeId] ?? {};
  for (const [facetId, values] of Object.entries(vibe)) {
    if (values.length > 0) resolved[facetId] = values;
  }
  return resolved;
}

/** True when the user has set at least one preference anywhere in the domain. */
export function hasPreferencesForDomain(document: PreferenceDocument, domainId: string): boolean {
  const scopes = document[domainId as keyof PreferenceDocument];
  if (!scopes) return false;
  return Object.values(scopes).some((facets) =>
    Object.values(facets).some((values) => values.length > 0),
  );
}

/**
 * Score a place against a user's preferences.
 *
 * Returns `null` when the domain has no active facet for this vibe, so callers
 * can simply not render a badge.
 */
export function scorePlaceMatch(
  attributes: PlaceMatchAttributes,
  document: PreferenceDocument,
  domainId: MatchDomainDefinition['id'],
  vibeId: MatchVibeId,
): PlaceMatchResult | null {
  const domain = getMatchDomain(domainId);
  const vibe = getMatchVibe(domain, vibeId);
  const values = resolveScopeValues(document, domainId, vibeId);
  const facets = facetsForVibe(domain, vibeId).filter(
    (facet) => (values[facet.id] ?? []).length > 0,
  );

  if (facets.length === 0) return null;

  const outcomes: MatchFacetOutcome[] = facets.map((facet) => {
    const facetValues = values[facet.id] ?? [];
    const weight = facetWeight(facet, facetValues, vibe.weightOverrides);
    const compatibility = scoreFacet(facet, attributes, facetValues);
    return {
      facetId: facet.id,
      label: facet.label,
      compatibility: compatibility.value,
      weight,
      reason: compatibility.reason,
    };
  });

  const activeWeight = outcomes.reduce((sum, outcome) => sum + outcome.weight, 0);
  const known = outcomes.filter((outcome) => outcome.compatibility != null);
  const knownWeight = known.reduce((sum, outcome) => sum + outcome.weight, 0);
  const coverage = activeWeight > 0 ? knownWeight / activeWeight : 0;

  const rawScore =
    knownWeight > 0
      ? (known.reduce((sum, outcome) => sum + outcome.weight * (outcome.compatibility ?? 0), 0) /
          knownWeight) *
        100
      : null;
  const score = rawScore == null ? null : Math.round(rawScore);
  const confidence = confidenceFor(coverage);
  const enoughEvidence = known.length >= MIN_KNOWN_FACETS;
  const visibleScore = enoughEvidence ? score : null;

  const ordered = [...outcomes].sort((a, b) => {
    if (a.compatibility == null && b.compatibility != null) return 1;
    if (a.compatibility != null && b.compatibility == null) return -1;
    return (b.compatibility ?? 0) - (a.compatibility ?? 0) || b.weight - a.weight;
  });

  return {
    domainId,
    vibeId,
    score: visibleScore,
    band: visibleScore == null ? null : matchBandForScore(visibleScore),
    confidence,
    coverage,
    facets: ordered,
    highlights: ordered
      .filter((outcome) => (outcome.compatibility ?? 0) >= 0.99)
      .map((outcome) => outcome.label),
    gaps: ordered.filter((outcome) => outcome.compatibility === 0).map((outcome) => outcome.label),
  };
}
