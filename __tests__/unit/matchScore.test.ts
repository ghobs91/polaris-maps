/**
 * Scorer behaviour. Each case pins an observable rule: unknown attributes are
 * skipped (never punished), deal-breakers bite, and vibes re-weight the same
 * answers instead of asking new questions.
 */

import type { FacetValues, PlaceMatchResult, PreferenceDocument } from '../../src/models/match';
import type { PlaceMatchAttributes } from '../../src/services/match/placeMatchAttributes';
import {
  MATCH_BAND_LABELS,
  confidenceFor,
  hasPreferencesForDomain,
  matchBandForScore,
  resolveScopeValues,
  scorePlaceMatch,
} from '../../src/services/match/matchScore';

const attributes = (overrides: Partial<PlaceMatchAttributes> = {}): PlaceMatchAttributes => ({
  category: 'restaurant',
  cuisines: null,
  priceLevel: null,
  diets: {
    vegan: null,
    vegetarian: null,
    gluten_free: null,
    halal: null,
    kosher: null,
    lactose_free: null,
  },
  outdoorSeating: null,
  takeaway: null,
  delivery: null,
  reservation: null,
  wifi: null,
  wheelchairAccessible: null,
  dogFriendly: null,
  playground: null,
  organic: null,
  bulkPurchase: null,
  opens24h: null,
  stars: null,
  capacity: null,
  quickService: false,
  tagCount: 4,
  ...overrides,
});

const document = (scope: string, values: FacetValues): PreferenceDocument => ({
  restaurant: { [scope]: values },
});

const score = (
  prefs: PreferenceDocument,
  attrs: PlaceMatchAttributes,
  vibe: 'everyday' | 'quick_bite' | 'special_occasion' | 'group_fun' = 'everyday',
): PlaceMatchResult | null => scorePlaceMatch(attrs, prefs, 'restaurant', vibe);

describe('scorePlaceMatch — readability', () => {
  it('returns null when the user has no preference for any active facet', () => {
    expect(score({}, attributes({ cuisines: ['italian'] }))).toBeNull();
  });

  it('ignores preferences that belong to a facet outside this vibe', () => {
    // capacity only exists for group_fun, so an everyday-only capacity answer
    // must not produce a score.
    const prefs = document('everyday', { capacity: ['6'] });
    expect(score(prefs, attributes({ capacity: 10 }))).toBeNull();
  });
});

describe('scorePlaceMatch — cuisine', () => {
  // Single-facet cases assert the facet's compatibility: a lone known facet is
  // deliberately not enough evidence for a percentage (see the evidence floor
  // tests below), so `score` is null here by design.
  it('gives full credit to an exact cuisine match', () => {
    const result = score(
      document('everyday', { cuisine: ['italian'] }),
      attributes({ cuisines: ['italian'] }),
    );
    expect(result?.score).toBeNull();
    expect(result?.facets[0].compatibility).toBe(1);
    expect(result?.coverage).toBe(1);
    expect(result?.highlights).toEqual(['Cuisine']);
    expect(result?.gaps).toEqual([]);
  });

  it('gives half credit to a cuisine in the same family', () => {
    const result = score(
      document('everyday', { cuisine: ['italian'] }),
      attributes({ cuisines: ['pizza'] }),
    );
    expect(result?.facets[0].compatibility).toBe(0.5);
  });

  it('gives no credit to an unrelated cuisine', () => {
    const result = score(
      document('everyday', { cuisine: ['italian'] }),
      attributes({ cuisines: ['sushi'] }),
    );
    expect(result?.facets[0].compatibility).toBe(0);
    expect(result?.gaps).toEqual(['Cuisine']);
  });

  it('treats a missing cuisine tag as unknown, not a mismatch', () => {
    const result = score(document('everyday', { cuisine: ['italian'] }), attributes());
    expect(result?.score).toBeNull();
    expect(result?.coverage).toBe(0);
    expect(result?.gaps).toEqual([]);
  });

  it('turns a three-facet profile into a percentage', () => {
    const result = score(
      document('everyday', { cuisine: ['italian'], takeaway: ['must'], outdoorSeating: ['nice'] }),
      attributes({ cuisines: ['italian'], takeaway: true, outdoorSeating: true }),
    );
    expect(result?.score).toBe(100);
    expect(result?.band).toBe('great');
    expect(result?.confidence).toBe('high');
  });
});

describe('scorePlaceMatch — price', () => {
  it.each([
    [1, 1, 'exact band'],
    [2, 0.5, 'one band away'],
    [4, 0, 'two bands away'],
  ])('price level %i against "budget" earns %f credit (%s)', (level, expected) => {
    const result = score(
      document('everyday', { price: ['budget'] }),
      attributes({ priceLevel: level }),
    );
    expect(result?.facets[0].compatibility).toBe(expected);
  });
});

describe('scorePlaceMatch — dietary needs are all-of', () => {
  const prefs = document('everyday', { dietary: ['vegan', 'gluten_free'] });

  it('only gives credit when every requested diet is served', () => {
    const allServed = score(
      prefs,
      attributes({
        diets: {
          vegan: true,
          vegetarian: true,
          gluten_free: true,
          halal: null,
          kosher: null,
          lactose_free: null,
        },
      }),
    );
    expect(allServed?.facets[0].compatibility).toBe(1);
  });

  it('fails when any requested diet is explicitly unsupported', () => {
    const partial = score(
      prefs,
      attributes({
        diets: {
          vegan: true,
          vegetarian: true,
          gluten_free: false,
          halal: null,
          kosher: null,
          lactose_free: null,
        },
      }),
    );
    expect(partial?.facets[0].compatibility).toBe(0);
  });

  it('stays unknown when nothing is tagged', () => {
    expect(score(prefs, attributes())?.facets[0].compatibility).toBeNull();
  });
});

describe('scorePlaceMatch — flags', () => {
  it('turns a must-have miss into a zero', () => {
    const result = score(
      document('everyday', { takeaway: ['must'] }),
      attributes({ takeaway: false }),
    );
    expect(result?.facets[0].compatibility).toBe(0);
  });

  it('only docks a nice-to-have miss by half', () => {
    const result = score(
      document('everyday', { takeaway: ['nice'] }),
      attributes({ takeaway: false }),
    );
    expect(result?.facets[0].compatibility).toBe(0.5);
  });

  it('scores a present nice-to-have at full credit', () => {
    const result = score(
      document('everyday', { takeaway: ['nice'] }),
      attributes({ takeaway: true }),
    );
    expect(result?.facets[0].compatibility).toBe(1);
  });

  it('treats counter service as a hard veto, because the category is certain', () => {
    const must = document('quick_bite', { quickService: ['must'] });
    expect(
      score(must, attributes({ quickService: true }), 'quick_bite')?.facets[0].compatibility,
    ).toBe(1);
    expect(
      score(must, attributes({ quickService: false }), 'quick_bite')?.facets[0].compatibility,
    ).toBe(0);

    const nice = document('quick_bite', { quickService: ['nice'] });
    expect(
      score(nice, attributes({ quickService: false }), 'quick_bite')?.facets[0].compatibility,
    ).toBe(0.65);
  });
});

describe('scorePlaceMatch — thresholds', () => {
  it('scores hotel stars by distance from the wanted class', () => {
    const prefs: PreferenceDocument = { hotel: { everyday: { stars: ['4'] } } };
    const stars = (value: number | null) =>
      scorePlaceMatch(attributes({ category: 'hotel', stars: value }), prefs, 'hotel', 'everyday')
        ?.facets[0].compatibility;

    expect(stars(5)).toBe(1);
    expect(stars(4)).toBe(1);
    expect(stars(3)).toBe(0.5);
    expect(stars(2)).toBe(0);
    expect(stars(null)).toBeNull();
  });

  it('scores group capacity against the smallest group that fit', () => {
    const prefs = document('group_fun', { capacity: ['6'] });
    const capacity = (value: number | null) =>
      score(prefs, attributes({ capacity: value }), 'group_fun')?.facets[0].compatibility;

    expect(capacity(12)).toBe(1);
    expect(capacity(6)).toBe(1);
    expect(capacity(4)).toBe(0);
    expect(capacity(null)).toBeNull();
  });
});

describe('scorePlaceMatch — coverage and vibes', () => {
  it('excludes unknown facets from the denominator instead of punishing them', () => {
    const result = score(
      document('everyday', {
        cuisine: ['italian'],
        takeaway: ['must'],
        delivery: ['must'],
        wifi: ['must'],
      }),
      attributes({ cuisines: ['italian'], takeaway: true, delivery: true, wifi: null }),
    );
    expect(result?.score).toBe(100);
    // cuisine (30) + takeaway (8) + delivery (6) known of 48 active weight.
    expect(result?.coverage).toBeCloseTo(44 / 48, 5);
    expect(result?.confidence).toBe('high');
  });

  it('refuses a percentage when only one facet could be checked', () => {
    // The simulator run showed why: a place tagged only `cuisine=italian`
    // scored a full 100% for every vibe.
    const result = score(
      document('everyday', { cuisine: ['italian'], price: ['moderate'], takeaway: ['must'] }),
      attributes({ cuisines: ['italian'] }),
    );
    // 30 of 58 configured weight checkable — plenty of coverage, too few facets.
    expect(result?.coverage).toBeCloseTo(30 / 58, 5);
    expect(result?.score).toBeNull();
    expect(result?.facets[0].compatibility).toBe(1);
  });

  it('still scores thin coverage once three facets can be judged', () => {
    // Two of four configured facets are checkable → low coverage is reported,
    // but the facet-count floor is what decides whether a number is shown.
    const thin = score(
      document('everyday', {
        wifi: ['must'],
        delivery: ['must'],
        cuisine: ['italian'],
        price: ['moderate'],
      }),
      attributes({ wifi: true, delivery: true, cuisines: ['italian'] }),
    );
    expect(thin?.coverage).toBeCloseTo(40 / 60, 5);
    expect(thin?.score).toBe(100);
    expect(thin?.confidence).toBe('medium');

    const tooThin = score(
      document('everyday', {
        wifi: ['must'],
        cuisine: ['italian'],
        price: ['moderate'],
        delivery: ['must'],
      }),
      attributes({ wifi: true, cuisines: ['italian'] }),
    );
    expect(tooThin?.coverage).toBeCloseTo(34 / 60, 5);
    expect(tooThin?.score).toBeNull();
    expect(tooThin?.facets.find((facet) => facet.facetId === 'wifi')?.compatibility).toBe(1);
  });

  it('re-weights the same answers per vibe', () => {
    // Italian food at an upscale price is a fine everyday pick but a poor
    // "quick bite" because price, cuisine and takeaway are re-weighted.
    const prefs: PreferenceDocument = {
      restaurant: {
        everyday: { cuisine: ['italian'], price: ['budget'], takeaway: ['must'] },
      },
    };
    const attrs = attributes({ cuisines: ['italian'], priceLevel: 3, takeaway: true });

    expect(score(prefs, attrs, 'everyday')?.score).toBe(66);
    expect(score(prefs, attrs, 'quick_bite')?.score).toBe(56);
  });

  it('lets a vibe override an everyday answer', () => {
    const prefs: PreferenceDocument = {
      restaurant: {
        everyday: { price: ['budget'], cuisine: ['italian'], takeaway: ['must'] },
        special_occasion: { price: ['upscale'] },
      },
    };
    const attrs = attributes({ cuisines: ['italian'], priceLevel: 3, takeaway: true });

    expect(score(prefs, attrs, 'everyday')?.score).toBe(66);
    expect(score(prefs, attrs, 'special_occasion')?.score).toBe(100);
  });

  it('orders facets known-first and reports the gaps', () => {
    const result = score(
      document('everyday', {
        takeaway: ['must'],
        cuisine: ['italian'],
        wifi: ['must'],
      }),
      attributes({ cuisines: ['italian'], takeaway: false, wifi: null }),
    );
    expect(result?.facets.map((facet) => facet.facetId)).toEqual(['cuisine', 'takeaway', 'wifi']);
    expect(result?.gaps).toEqual(['Takeaway']);
    expect(result?.highlights).toEqual(['Cuisine']);
  });
});

describe('matchBandForScore / confidenceFor / labels', () => {
  it.each([
    [100, 'great'],
    [85, 'great'],
    [84, 'good'],
    [65, 'good'],
    [64, 'fair'],
    [45, 'fair'],
    [44, 'poor'],
    [0, 'poor'],
  ])('score %i maps to %s', (value, band) => {
    expect(matchBandForScore(value)).toBe(band);
  });

  it.each([
    [1, 'high'],
    [0.75, 'high'],
    [0.6, 'medium'],
    [0.5, 'medium'],
    [0.4, 'low'],
    [0.25, 'low'],
    [0.1, 'none'],
    [0, 'none'],
  ])('coverage %f maps to %s confidence', (coverage, expected) => {
    expect(confidenceFor(coverage)).toBe(expected);
  });

  it('labels every band for display', () => {
    expect(MATCH_BAND_LABELS).toEqual({
      great: 'Great match',
      good: 'Good match',
      fair: 'Fair match',
      poor: 'Weak match',
    });
  });
});

describe('resolveScopeValues', () => {
  const prefs: PreferenceDocument = {
    restaurant: {
      everyday: { cuisine: ['italian'], takeaway: ['must'] },
      quick_bite: { price: ['budget'], takeaway: [] },
    },
  };

  it('inherits everyday answers into a vibe scope', () => {
    expect(resolveScopeValues(prefs, 'restaurant', 'quick_bite')).toEqual({
      cuisine: ['italian'],
      takeaway: ['must'],
      price: ['budget'],
    });
  });

  it('lets a vibe answer win over the everyday one', () => {
    const overridden: PreferenceDocument = {
      restaurant: {
        everyday: { price: ['budget'] },
        quick_bite: { price: ['moderate'] },
      },
    };
    expect(resolveScopeValues(overridden, 'restaurant', 'quick_bite').price).toEqual(['moderate']);
  });

  it('treats an empty array as "fall back", not as "cleared"', () => {
    expect(resolveScopeValues(prefs, 'restaurant', 'quick_bite').takeaway).toEqual(['must']);
  });

  it('returns nothing for an unconfigured domain', () => {
    expect(resolveScopeValues(prefs, 'gym', 'everyday')).toEqual({});
  });
});

describe('hasPreferencesForDomain', () => {
  const prefs: PreferenceDocument = {
    restaurant: { everyday: { cuisine: ['italian'] }, group_fun: { capacity: ['6'] } },
  };

  it('detects any preference in the domain', () => {
    expect(hasPreferencesForDomain(prefs, 'restaurant')).toBe(true);
    expect(hasPreferencesForDomain(prefs, 'bar')).toBe(false);
  });

  it('detects a preference set only in a vibe scope', () => {
    expect(hasPreferencesForDomain(prefs, 'group_fun' as never)).toBe(false);
    expect(hasPreferencesForDomain(prefs, 'restaurant')).toBe(true);
  });
});
