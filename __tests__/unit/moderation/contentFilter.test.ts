/**
 * Unit tests for the on-device objectionable-content filter (Guideline 1.2).
 */

import {
  containsObjectionableLanguage,
  findObjectionableTerms,
  normalizeForFilter,
} from '../../../src/services/moderation/contentFilter';

describe('normalizeForFilter', () => {
  it('lowercases, strips accents and punctuation', () => {
    expect(normalizeForFilter('  Café, CRÈME!! ')).toBe('cafe creme');
  });

  it('undoes common leetspeak substitutions', () => {
    expect(normalizeForFilter('n1gg3r')).toBe('nigger');
    expect(normalizeForFilter('a$$hole')).toBe('asshole');
  });

  it('collapses long character runs but keeps double letters', () => {
    expect(normalizeForFilter('fuuuck')).toBe('fuck');
    expect(normalizeForFilter('class')).toBe('class');
  });
});

describe('containsObjectionableLanguage', () => {
  it.each([
    'this place is shit',
    'SH1T service',
    'what a fuuucking joke',
    'you should kill yourself',
    'onlyfans spam',
  ])('flags %p', (text) => {
    expect(containsObjectionableLanguage(text)).toBe(true);
  });

  it.each([
    'Great tacos, quick service.',
    'The classic route is faster.',
    'Nice ambiance and a good espresso.',
    'Scunthorpe is a town in England.',
    '',
  ])('does not flag %p', (text) => {
    expect(containsObjectionableLanguage(text)).toBe(false);
  });

  it('matches only whole words, so substrings do not trip it', () => {
    expect(findObjectionableTerms('assassin')).toEqual([]);
    expect(findObjectionableTerms('pomegranate')).toEqual([]);
  });

  it('reports each matched term once', () => {
    expect(findObjectionableTerms('shit, shit, and more shit')).toEqual(['shit']);
  });
});
