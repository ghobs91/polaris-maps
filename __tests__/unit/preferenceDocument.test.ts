/**
 * Preference documents are persisted and user-editable, so every write has to
 * be non-destructive and every read has to tolerate stale or corrupt data.
 */

import {
  EMPTY_PREFERENCES,
  configuredDomains,
  copyScope,
  countConfiguredFacets,
  normalizeFacetValues,
  sanitizePreferenceDocument,
  scopeLabel,
  toggleFlagValue,
  toggleMultiValue,
  withFacetValues,
} from '../../src/services/match/preferenceDocument';
import { getMatchDomain, getMatchVibe } from '../../src/services/match/matchCatalog';
import type { PreferenceDocument } from '../../src/models/match';

const restaurant = getMatchDomain('restaurant');
const facet = (id: string) => restaurant.facets.find((candidate) => candidate.id === id)!;

describe('normalizeFacetValues', () => {
  it('drops values the facet does not offer', () => {
    expect(normalizeFacetValues(facet('price'), ['budget', 'cheap'])).toEqual(['budget']);
  });

  it('dedupes and ignores non-strings', () => {
    expect(normalizeFacetValues(facet('cuisine'), ['italian', 'italian', 7, 'thai'])).toEqual([
      'italian',
      'thai',
    ]);
  });

  it('keeps at most one value for single-select and flag facets', () => {
    expect(normalizeFacetValues(facet('price'), ['budget', 'upscale'])).toEqual(['budget']);
    expect(normalizeFacetValues(facet('takeaway'), ['nice', 'must'])).toEqual(['nice']);
  });

  it('returns an empty array for a non-array input', () => {
    expect(normalizeFacetValues(facet('cuisine'), 'italian')).toEqual([]);
    expect(normalizeFacetValues(facet('cuisine'), null)).toEqual([]);
  });
});

describe('sanitizePreferenceDocument', () => {
  it('returns an empty document for junk input', () => {
    expect(sanitizePreferenceDocument(null)).toEqual({});
    expect(sanitizePreferenceDocument('nope')).toEqual({});
    expect(sanitizePreferenceDocument(42)).toEqual({});
  });

  it('keeps known domains, vibes, facets and options', () => {
    const raw = {
      restaurant: {
        everyday: { cuisine: ['italian', 'klingon'], price: ['budget'] },
        quick_bite: { takeaway: ['must'] },
      },
    };
    expect(sanitizePreferenceDocument(raw)).toEqual({
      restaurant: {
        everyday: { cuisine: ['italian'], price: ['budget'] },
        quick_bite: { takeaway: ['must'] },
      },
    });
  });

  it('drops unknown domains, vibes and facets', () => {
    const raw = {
      casino: { everyday: { price: ['budget'] } },
      restaurant: {
        everyday: { unknownFacet: ['x'], price: ['budget'] },
        nonexistent_vibe: { price: ['upscale'] },
      },
    };
    expect(sanitizePreferenceDocument(raw)).toEqual({
      restaurant: { everyday: { price: ['budget'] } },
    });
  });

  it('drops empty scopes so the document stays minimal', () => {
    expect(sanitizePreferenceDocument({ restaurant: { everyday: { cuisine: [] } } })).toEqual({});
  });
});

describe('withFacetValues', () => {
  const base: PreferenceDocument = { restaurant: { everyday: { cuisine: ['italian'] } } };

  it('adds a facet without touching the rest of the document', () => {
    const next = withFacetValues(base, 'restaurant', 'everyday', 'price', ['budget']);
    expect(next.restaurant?.everyday).toEqual({ cuisine: ['italian'], price: ['budget'] });
    // Immutability: the input document is untouched.
    expect(base.restaurant?.everyday).toEqual({ cuisine: ['italian'] });
  });

  it('deletes the facet when the last value is removed', () => {
    const next = withFacetValues(base, 'restaurant', 'everyday', 'cuisine', []);
    expect(next).toEqual({});
  });

  it('writes into a vibe scope independently of everyday', () => {
    const next = withFacetValues(base, 'restaurant', 'quick_bite', 'price', ['budget']);
    expect(next.restaurant?.quick_bite).toEqual({ price: ['budget'] });
    expect(next.restaurant?.everyday).toEqual({ cuisine: ['italian'] });
  });

  it('ignores unknown facets and vibes', () => {
    expect(withFacetValues(base, 'restaurant', 'everyday', 'nope', ['x'])).toBe(base);
    expect(withFacetValues(base, 'restaurant', 'park' as never, 'price', ['budget'])).toBe(base);
  });

  it('normalises before writing', () => {
    const next = withFacetValues(base, 'restaurant', 'everyday', 'price', ['budget', 'junk']);
    expect(next.restaurant?.everyday.price).toEqual(['budget']);
  });
});

describe('toggle helpers', () => {
  it('toggles a flag on and off', () => {
    expect(toggleFlagValue([], 'must')).toEqual(['must']);
    expect(toggleFlagValue(['must'], 'must')).toEqual([]);
    expect(toggleFlagValue(['must'], 'nice')).toEqual(['nice']);
  });

  it('adds and removes multi values without mutating the input', () => {
    const values = ['italian'];
    expect(toggleMultiValue(values, 'thai')).toEqual(['italian', 'thai']);
    expect(toggleMultiValue(values, 'italian')).toEqual([]);
    expect(values).toEqual(['italian']);
  });
});

describe('copyScope', () => {
  const documentWithEveryday: PreferenceDocument = {
    restaurant: { everyday: { cuisine: ['italian'], price: ['budget'] } },
  };

  it('copies everyday into a vibe scope', () => {
    const next = copyScope(documentWithEveryday, 'restaurant', 'everyday', 'special_occasion');
    expect(next.restaurant?.special_occasion).toEqual({
      cuisine: ['italian'],
      price: ['budget'],
    });
    expect(next.restaurant?.everyday).toEqual(documentWithEveryday.restaurant?.everyday);
  });

  it('returns the same document when the source is empty', () => {
    expect(copyScope({}, 'restaurant', 'everyday', 'quick_bite')).toEqual({});
  });

  it('returns the same document when copying a scope onto itself', () => {
    expect(copyScope(documentWithEveryday, 'restaurant', 'everyday', 'everyday')).toBe(
      documentWithEveryday,
    );
  });
});

describe('counts and labels', () => {
  const document: PreferenceDocument = {
    restaurant: {
      everyday: { cuisine: ['italian'], price: ['budget'] },
      group_fun: { capacity: ['6'] },
    },
    gym: { everyday: { opens24h: ['must'] } },
  };

  it('counts configured facets across scopes', () => {
    expect(countConfiguredFacets(document, 'restaurant')).toBe(3);
    expect(countConfiguredFacets(document, 'gym')).toBe(1);
    expect(countConfiguredFacets(document, 'park')).toBe(0);
    expect(countConfiguredFacets(EMPTY_PREFERENCES, 'restaurant')).toBe(0);
  });

  it('lists the configured domains in catalog order', () => {
    expect(configuredDomains(document)).toEqual(['restaurant', 'gym']);
  });

  it('labels scopes with the catalog labels', () => {
    expect(scopeLabel('restaurant', 'everyday')).toBe(getMatchVibe(restaurant, 'everyday').label);
    expect(scopeLabel('restaurant', 'group_fun')).toBe(getMatchVibe(restaurant, 'group_fun').label);
  });
});
