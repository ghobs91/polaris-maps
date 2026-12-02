/**
 * Catalog integrity: every domain, facet and vibe has to be internally
 * consistent, because the UI renders whatever the catalog declares and the
 * scorer trusts facet ids to exist.
 */

import {
  MATCH_DOMAINS,
  domainsWithVibes,
  facetById,
  facetsForVibe,
  getMatchDomain,
  getMatchVibe,
  matchDomainForCategory,
} from '../../src/services/match/matchCatalog';
import { CUISINE_OPTIONS } from '../../src/services/match/cuisines';
import { PRICE_OPTIONS } from '../../src/services/match/matchCatalog';

describe('matchCatalog', () => {
  it('covers seven domains with unique ids', () => {
    expect(MATCH_DOMAINS).toHaveLength(7);
    const ids = new Set(MATCH_DOMAINS.map((domain) => domain.id));
    expect(ids.size).toBe(MATCH_DOMAINS.length);
  });

  it('assigns every category to at most one domain', () => {
    const seen = new Map<string, string>();
    for (const domain of MATCH_DOMAINS) {
      for (const category of domain.categories) {
        expect(seen.get(category)).toBeUndefined();
        seen.set(category, domain.id);
      }
    }
  });

  it('gives each facet a positive weight and unique option ids', () => {
    for (const domain of MATCH_DOMAINS) {
      for (const facet of domain.facets) {
        expect(facet.weight).toBeGreaterThan(0);
        const optionIds = facet.options.map((option) => option.id);
        expect(new Set(optionIds).size).toBe(optionIds.length);
        expect(optionIds.length).toBeGreaterThan(0);
      }
    }
  });

  it('only routes facets to vibes the domain actually declares', () => {
    for (const domain of MATCH_DOMAINS) {
      const vibeIds = domain.vibes.map((vibe) => vibe.id);
      for (const facet of domain.facets) {
        for (const vibeId of facet.vibes ?? []) {
          expect(vibeIds).toContain(vibeId);
        }
      }
    }
  });

  it('refers to real facets from onboarding and vibe onboarding lists', () => {
    for (const domain of MATCH_DOMAINS) {
      const facetIds = domain.facets.map((facet) => facet.id);
      for (const facetId of domain.onboardingFacets) expect(facetIds).toContain(facetId);
      for (const [vibeId, ids] of Object.entries(domain.vibeOnboardingFacets ?? {})) {
        expect(domain.vibes.map((vibe) => vibe.id)).toContain(vibeId);
        for (const facetId of ids) expect(facetIds).toContain(facetId);
      }
    }
  });

  it('every restaurant vibe onboarding facet is available for that vibe', () => {
    const restaurant = getMatchDomain('restaurant');
    for (const [vibeId, ids] of Object.entries(restaurant.vibeOnboardingFacets ?? {})) {
      const available = facetsForVibe(restaurant, vibeId as never).map((facet) => facet.id);
      for (const facetId of ids) expect(available).toContain(facetId);
    }
  });

  it('maps place categories onto domains', () => {
    expect(matchDomainForCategory('restaurant')?.id).toBe('restaurant');
    expect(matchDomainForCategory('fast_food')?.id).toBe('restaurant');
    expect(matchDomainForCategory('deli')?.id).toBe('restaurant');
    expect(matchDomainForCategory('cafe')?.id).toBe('cafe');
    expect(matchDomainForCategory('bakery')?.id).toBe('cafe');
    expect(matchDomainForCategory('bar')?.id).toBe('bar');
    expect(matchDomainForCategory('hostel')?.id).toBe('hotel');
    expect(matchDomainForCategory('supermarket')?.id).toBe('grocery');
    expect(matchDomainForCategory('playground')?.id).toBe('park');
    // Deliberately unscored: a match score would be noise for errands.
    expect(matchDomainForCategory('pharmacy')).toBeNull();
    expect(matchDomainForCategory('atm')).toBeNull();
    expect(matchDomainForCategory('parking')).toBeNull();
    expect(matchDomainForCategory('gas_station')).toBeNull();
    expect(matchDomainForCategory('other')).toBeNull();
  });

  it('throws for an unknown domain id instead of silently scoring', () => {
    expect(() => getMatchDomain('casino' as never)).toThrow('Unknown match domain: casino');
  });

  it('falls back to the everyday vibe for an unknown or unavailable vibe', () => {
    const park = getMatchDomain('park');
    expect(getMatchVibe(park, 'quick_bite' as never).id).toBe('everyday');
  });

  it('exposes the vibes only for domains that have more than one', () => {
    const withVibes = domainsWithVibes();
    expect(withVibes.map((domain) => domain.id)).toEqual(['restaurant']);
    expect(getMatchDomain('restaurant').vibes.map((vibe) => vibe.id)).toEqual([
      'everyday',
      'quick_bite',
      'special_occasion',
      'group_fun',
    ]);
  });

  it('hides vibe-only facets from the everyday scope', () => {
    const restaurant = getMatchDomain('restaurant');
    const everyday = facetsForVibe(restaurant, 'everyday').map((facet) => facet.id);
    const quickBite = facetsForVibe(restaurant, 'quick_bite').map((facet) => facet.id);
    const groupFun = facetsForVibe(restaurant, 'group_fun').map((facet) => facet.id);

    expect(everyday).not.toContain('quickService');
    expect(quickBite).toContain('quickService');
    expect(everyday).not.toContain('capacity');
    expect(groupFun).toContain('capacity');
  });

  it('looks facets up by id', () => {
    const restaurant = getMatchDomain('restaurant');
    expect(facetById(restaurant, 'price').weight).toBe(20);
    expect(facetById(restaurant, 'missing' as never)).toBeUndefined();
  });

  it('keeps the cuisine vocabulary free of duplicates', () => {
    const ids = CUISINE_OPTIONS.map((option) => option.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('defines the three price bands in ascending order', () => {
    expect(PRICE_OPTIONS.map((option) => option.id)).toEqual(['budget', 'moderate', 'upscale']);
  });
});
