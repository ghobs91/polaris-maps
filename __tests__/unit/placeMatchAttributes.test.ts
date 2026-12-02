/**
 * Tag reading. These values are the only inputs the scorer has, so the rules
 * for OSM's free-text tags are pinned here: `only`/`required`/`wlan` all mean
 * "yes", and an absent tag must stay unknown rather than become "no".
 */

import {
  attributesFromOsmPoi,
  attributesFromOsmTags,
  attributesFromPlace,
  categoryFromOsm,
  emptyMatchAttributes,
} from '../../src/services/match/placeMatchAttributes';
import type { OsmPoi } from '../../src/services/poi/osmFetcher';

describe('categoryFromOsm', () => {
  it('maps the primary OSM pairs onto place categories', () => {
    expect(categoryFromOsm('amenity', 'restaurant')).toBe('restaurant');
    expect(categoryFromOsm('amenity', 'fast_food')).toBe('fast_food');
    expect(categoryFromOsm('shop', 'supermarket')).toBe('supermarket');
    expect(categoryFromOsm('shop', 'convenience')).toBe('convenience');
    expect(categoryFromOsm('tourism', 'hotel')).toBe('hotel');
    expect(categoryFromOsm('leisure', 'playground')).toBe('playground');
  });

  it('resolves the ambiguous viewpoint pair deterministically', () => {
    expect(categoryFromOsm('tourism', 'viewpoint')).toBe('viewpoint');
  });

  it('falls back to "other" for unknown or incomplete pairs', () => {
    expect(categoryFromOsm('amenity', 'casino')).toBe('other');
    expect(categoryFromOsm(undefined, 'restaurant')).toBe('other');
    expect(categoryFromOsm('amenity', undefined)).toBe('other');
  });
});

describe('attributesFromOsmTags', () => {
  it('returns all-unknown attributes for an empty tag map', () => {
    const attributes = attributesFromOsmTags({});
    expect(attributes.category).toBe('other');
    expect(attributes.cuisines).toBeNull();
    expect(attributes.priceLevel).toBeNull();
    expect(attributes.takeaway).toBeNull();
    expect(attributes.quickService).toBeNull();
    expect(attributes.tagCount).toBe(0);
  });

  it('reads cuisine lists and normalises aliases', () => {
    expect(attributesFromOsmTags({ cuisine: 'italian;pizza' }).cuisines).toEqual([
      'italian',
      'pizza',
    ]);
    // `burger` is an alias of `burgers`; `kebab` implies Turkish food.
    expect(attributesFromOsmTags({ cuisine: 'burger' }).cuisines).toEqual(['burgers']);
    expect(attributesFromOsmTags({ cuisine: 'kebab' }).cuisines).toEqual([
      'turkish',
      'middle_eastern',
    ]);
  });

  it('clamps price_level into 1..4 and rejects junk', () => {
    expect(attributesFromOsmTags({ price_level: '2' }).priceLevel).toBe(2);
    expect(attributesFromOsmTags({ price_level: '0' }).priceLevel).toBeNull();
    expect(attributesFromOsmTags({ price_level: 'cheap' }).priceLevel).toBeNull();
    expect(attributesFromOsmTags({ price_level: '9' }).priceLevel).toBe(4);
  });

  it('treats "only"/"limited"/"required"/"wlan" as supported', () => {
    const attributes = attributesFromOsmTags({
      takeaway: 'only',
      delivery: 'yes',
      reservation: 'required',
      wifi: 'no',
      internet_access: 'wlan',
      wheelchair: 'limited',
      dog: 'leashed',
      outdoor_seating: 'yes',
    });
    expect(attributes.takeaway).toBe(true);
    expect(attributes.delivery).toBe(true);
    expect(attributes.reservation).toBe(true);
    // `wifi` wins over `internet_access`, so an explicit "no" must stick.
    expect(attributes.wifi).toBe(false);
    expect(attributes.wheelchairAccessible).toBe(true);
    expect(attributes.dogFriendly).toBe(true);
    expect(attributes.outdoorSeating).toBe(true);
  });

  it('keeps an absent flag unknown instead of false', () => {
    const attributes = attributesFromOsmTags({ amenity: 'restaurant' });
    expect(attributes.outdoorSeating).toBeNull();
    expect(attributes.takeaway).toBeNull();
    expect(attributes.wifi).toBeNull();
  });

  it('reads dietary support, including the vegan→vegetarian implication', () => {
    const attributes = attributesFromOsmTags({
      'diet:vegan': 'only',
      'diet:gluten_free': 'no',
      'diet:halal': 'yes',
    });
    expect(attributes.diets.vegan).toBe(true);
    expect(attributes.diets.vegetarian).toBe(true);
    expect(attributes.diets.gluten_free).toBe(false);
    expect(attributes.diets.halal).toBe(true);
    expect(attributes.diets.kosher).toBeNull();
  });

  it('keeps a vegetarian "no" when vegan is not tagged', () => {
    const attributes = attributesFromOsmTags({ 'diet:vegetarian': 'no' });
    expect(attributes.diets.vegetarian).toBe(false);
    expect(attributes.diets.vegan).toBeNull();
  });

  it('detects 24/7 opening hours only', () => {
    expect(attributesFromOsmTags({ opening_hours: '24/7' }).opens24h).toBe(true);
    expect(attributesFromOsmTags({ opening_hours: 'Mo-Fr 09:00-17:00' }).opens24h).toBeNull();
    expect(attributesFromOsmTags({}).opens24h).toBeNull();
  });

  it('reads stars and capacity as numbers', () => {
    const attributes = attributesFromOsmTags({ stars: '4', capacity: '120' });
    expect(attributes.stars).toBe(4);
    expect(attributes.capacity).toBe(120);
  });

  it('infers the category from the primary tag when none is supplied', () => {
    expect(attributesFromOsmTags({ shop: 'supermarket' }).category).toBe('supermarket');
    expect(attributesFromOsmTags({ amenity: 'cafe' }).category).toBe('cafe');
  });

  it('prefers an explicit category over tag inference', () => {
    expect(attributesFromOsmTags({ amenity: 'restaurant' }, { category: 'cafe' }).category).toBe(
      'cafe',
    );
  });

  it('marks fast food as counter service and table service as not', () => {
    expect(attributesFromOsmTags({}, { category: 'fast_food' }).quickService).toBe(true);
    expect(attributesFromOsmTags({}, { category: 'restaurant' }).quickService).toBe(false);
    expect(attributesFromOsmTags({}, { category: 'grocery' }).quickService).toBeNull();
  });

  it('counts the source tags it read', () => {
    expect(
      attributesFromOsmTags({ amenity: 'restaurant', cuisine: 'thai', takeaway: 'yes' }).tagCount,
    ).toBe(3);
  });
});

describe('attributesFromOsmPoi', () => {
  it('uses the poi type and subtype for the category', () => {
    const poi: OsmPoi = {
      id: 1,
      lat: 0,
      lng: 0,
      name: 'Corner Bistro',
      type: 'amenity',
      subtype: 'restaurant',
      tags: { cuisine: 'french', price_level: '3' },
    };
    const attributes = attributesFromOsmPoi(poi);
    expect(attributes.category).toBe('restaurant');
    expect(attributes.cuisines).toEqual(['french']);
    expect(attributes.priceLevel).toBe(3);
  });
});

describe('attributesFromPlace / emptyMatchAttributes', () => {
  it('only knows the category for a stored place', () => {
    const attributes = attributesFromPlace({ category: 'restaurant' });
    expect(attributes.category).toBe('restaurant');
    expect(attributes.tagCount).toBe(0);
    expect(attributes.quickService).toBe(false);
    expect(attributes.cuisines).toBeNull();
  });

  it('builds an empty attribute set with the same shape', () => {
    const attributes = emptyMatchAttributes('gym');
    expect(attributes).toEqual(attributesFromPlace({ category: 'gym' }));
  });
});

describe('opening hours → opensLate', () => {
  const opensLate = (openingHours: string | undefined) =>
    attributesFromOsmTags({
      amenity: 'restaurant',
      ...(openingHours === undefined ? {} : { opening_hours: openingHours }),
    }).opensLate;

  it.each([
    ['Mo-Su 11:00-22:00', true],
    ['Mo-Fr 17:00-23:30', true],
    ['Fr-Sa 18:00-02:00', true],
    ['24/7', true],
    ['Mo-Su 08:00-15:00', false],
    ['Mo-Su 11:00-21:30', false],
    ['by appointment', null],
  ])('reads %s as %s', (openingHours, expected) => {
    expect(opensLate(openingHours)).toBe(expected);
  });

  it('stays unknown without the tag', () => {
    expect(opensLate(undefined)).toBeNull();
  });
});

describe('payment tags → cardPayment', () => {
  const cardPayment = (tags: Record<string, string>) =>
    attributesFromOsmTags({ amenity: 'restaurant', ...tags }).cardPayment;

  it.each([
    [{ 'payment:credit_cards': 'yes' }, true],
    [{ 'payment:debit_cards': 'yes' }, true],
    [{ 'payment:contactless': 'yes' }, true],
    [{ 'payment:cash': 'only' }, false],
    [{ 'payment:none': 'yes' }, false],
    [{ 'payment:credit_cards': 'no' }, null],
    [{ 'payment:bitcoin': 'yes' }, null],
  ])('reads %j as %s', (tags, expected) => {
    expect(cardPayment(tags)).toBe(expected);
  });

  it('prefers card acceptance over a cash tag when both are present', () => {
    expect(cardPayment({ 'payment:cash': 'yes', 'payment:credit_cards': 'yes' })).toBe(true);
  });
});
