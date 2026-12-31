import {
  resolveSearchCategories,
  categoryToOverpassTags,
  extractCuisineHint,
} from '../../src/services/poi/categoryResolver';

// ---------------------------------------------------------------------------
// resolveSearchCategories
// ---------------------------------------------------------------------------

describe('resolveSearchCategories', () => {
  it('resolves "coffeeshops" to cafe category', () => {
    expect(resolveSearchCategories('coffeeshops')).toEqual(['cafe']);
  });

  it('resolves "coffee" to cafe category', () => {
    expect(resolveSearchCategories('coffee')).toEqual(['cafe']);
  });

  it('resolves "coffee shop" (with space) to cafe category', () => {
    expect(resolveSearchCategories('coffee shop')).toEqual(['cafe']);
  });

  it('resolves "restaurants" to restaurant category', () => {
    expect(resolveSearchCategories('restaurants')).toEqual(['restaurant']);
  });

  it('resolves "gas station" to gas_station category', () => {
    expect(resolveSearchCategories('gas station')).toEqual(['gas_station']);
  });

  it('resolves "food" to multiple categories', () => {
    const result = resolveSearchCategories('food');
    expect(result).toEqual(['restaurant', 'fast_food', 'cafe', 'bakery']);
  });

  it('resolves "grocery" to grocery and supermarket', () => {
    const result = resolveSearchCategories('grocery');
    expect(result).toEqual(['grocery', 'supermarket']);
  });

  it('resolves "gym" to gym category', () => {
    expect(resolveSearchCategories('gym')).toEqual(['gym']);
  });

  it('resolves "ev charging" to ev_charging category', () => {
    expect(resolveSearchCategories('ev charging')).toEqual(['ev_charging']);
  });

  it('is case insensitive', () => {
    expect(resolveSearchCategories('COFFEE')).toEqual(['cafe']);
    expect(resolveSearchCategories('Restaurant')).toEqual(['restaurant']);
    expect(resolveSearchCategories('GAS STATION')).toEqual(['gas_station']);
  });

  it('returns null for unknown queries', () => {
    expect(resolveSearchCategories('xyzzy')).toBeNull();
    expect(resolveSearchCategories('asdf1234')).toBeNull();
  });

  it('returns null for empty/whitespace queries', () => {
    expect(resolveSearchCategories('')).toBeNull();
    expect(resolveSearchCategories('   ')).toBeNull();
  });

  it('resolves "chinese food" to restaurant category', () => {
    expect(resolveSearchCategories('chinese food')).toEqual(['restaurant']);
  });

  it('resolves "thai restaurant" to restaurant category', () => {
    expect(resolveSearchCategories('thai restaurant')).toEqual(['restaurant']);
  });

  it('resolves "ramen" to restaurant category', () => {
    expect(resolveSearchCategories('ramen')).toEqual(['restaurant']);
  });

  it('handles plural forms via trailing s removal', () => {
    // "bars" → strip s → "bar"
    expect(resolveSearchCategories('bars')).toEqual(['bar']);
  });

  it('resolves multi-word queries by matching individual words', () => {
    // "best coffee nearby" → word "coffee" matches cafe
    const result = resolveSearchCategories('best coffee nearby');
    expect(result).toEqual(['cafe']);
  });

  it('does not resolve proper nouns containing a category word', () => {
    // "tanger outlet deer park" should NOT be classified as a park search
    // because "park" is part of the place name "Deer Park", not the intent
    expect(resolveSearchCategories('tanger outlet deer park')).toBeNull();
    expect(resolveSearchCategories('hyde park london')).toBeNull();
    expect(resolveSearchCategories('central park zoo tickets')).toBeNull();
  });

  it('resolves "deli" to deli, convenience, and bakery categories', () => {
    const result = resolveSearchCategories('deli');
    expect(result).toContain('deli');
    expect(result).toContain('convenience');
    expect(result).toContain('bakery');
  });

  it('resolves "bagel" to deli and bakery categories', () => {
    const result = resolveSearchCategories('bagel');
    expect(result).toContain('deli');
    expect(result).toContain('bakery');
  });

  it('resolves "sandwich" to deli category', () => {
    const result = resolveSearchCategories('sandwich');
    expect(result).toContain('deli');
  });

  it('resolves "coffee and food" with multiple matching words', () => {
    // "coffee and food" → "coffee" → cafe, "food" → restaurant, fast_food, cafe, bakery
    const result = resolveSearchCategories('coffee and food');
    expect(result).toContain('cafe');
    expect(result).toContain('restaurant');
  });

  it('does not treat specific business names as category searches', () => {
    // A business name can contain the thing it sells ("PopUp Bagels",
    // "Pizza Palace", "Joe's Pizza"). The proper-name token makes it a name
    // lookup, not a browse for every deli/bakery or restaurant in the area.
    expect(resolveSearchCategories('popup bagels')).toBeNull();
    expect(resolveSearchCategories('h&h bagels')).toBeNull();
    expect(resolveSearchCategories('pizza palace')).toBeNull();
    expect(resolveSearchCategories("joe's pizza")).toBeNull();
    expect(resolveSearchCategories('coffee grind')).toBeNull();
    expect(resolveSearchCategories('chase bank')).toBeNull();
    expect(resolveSearchCategories('sushi palace')).toBeNull();
  });

  it('still resolves category phrases with modifiers and connectors', () => {
    expect(resolveSearchCategories('pizza near me')).toContain('restaurant');
    expect(resolveSearchCategories('train station near me')).toContain('train_station');
    expect(resolveSearchCategories('coffee and food')).toContain('cafe');
  });
});

// ---------------------------------------------------------------------------
// categoryToOverpassTags
// ---------------------------------------------------------------------------

describe('categoryToOverpassTags', () => {
  it('returns correct tags for cafe', () => {
    const tags = categoryToOverpassTags('cafe');
    expect(tags).toEqual([
      ['amenity', 'cafe'],
      ['shop', 'coffee'],
    ]);
  });

  it('returns correct tags for restaurant', () => {
    const tags = categoryToOverpassTags('restaurant');
    expect(tags).toEqual([['amenity', 'restaurant']]);
  });

  it('returns correct tags for bar', () => {
    const tags = categoryToOverpassTags('bar');
    expect(tags).toEqual([
      ['amenity', 'bar'],
      ['amenity', 'pub'],
    ]);
  });

  it('returns correct tags for gas_station', () => {
    const tags = categoryToOverpassTags('gas_station');
    expect(tags).toEqual([['amenity', 'fuel']]);
  });

  it('returns correct tags for ev_charging', () => {
    const tags = categoryToOverpassTags('ev_charging');
    expect(tags).toEqual([['amenity', 'charging_station']]);
  });

  it('returns correct tags for deli', () => {
    const tags = categoryToOverpassTags('deli');
    expect(tags).toEqual([
      ['shop', 'deli'],
      ['shop', 'sandwich'],
      ['amenity', 'fast_food'],
    ]);
  });

  it('returns fallback for unknown categories', () => {
    const tags = categoryToOverpassTags('other');
    // Falls through to the default: ['amenity', category]
    expect(tags).toEqual([['amenity', 'other']]);
  });
});

// ---------------------------------------------------------------------------
// extractCuisineHint
// ---------------------------------------------------------------------------

describe('extractCuisineHint', () => {
  it('extracts "chinese" from "chinese food"', () => {
    expect(extractCuisineHint('chinese food')).toBe('chinese');
  });

  it('extracts "chinese" from "chinese restaurant"', () => {
    expect(extractCuisineHint('chinese restaurant')).toBe('chinese');
  });

  it('extracts "mexican" from "mexican food"', () => {
    expect(extractCuisineHint('mexican food')).toBe('mexican');
  });

  it('extracts "sushi" from "sushi"', () => {
    expect(extractCuisineHint('sushi')).toBe('sushi');
  });

  it('returns null for generic queries', () => {
    expect(extractCuisineHint('food')).toBeNull();
    expect(extractCuisineHint('restaurant')).toBeNull();
    expect(extractCuisineHint('coffee')).toBeNull();
  });

  it('is case-insensitive', () => {
    expect(extractCuisineHint('Chinese Food')).toBe('chinese');
    expect(extractCuisineHint('THAI')).toBe('thai');
  });

  it('extracts cuisine from "middle eastern food"', () => {
    expect(extractCuisineHint('middle eastern food')).toBe('middle_eastern');
  });

  it('matches cuisine words only as whole words', () => {
    // "pho" must not match "phone".
    expect(extractCuisineHint('phone')).toBeNull();
    expect(extractCuisineHint('phone repair')).toBeNull();
    expect(extractCuisineHint('pho')).toBe('vietnamese');
  });
});
