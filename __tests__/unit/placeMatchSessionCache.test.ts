/**
 * The detail screen gets its attributes through this session cache because the
 * map sheet drops the OSM tags before navigating. Expiry and eviction are the
 * two ways a stale score could leak into a later screen, so both are pinned.
 */

import {
  PLACE_MATCH_CACHE_TTL_MS,
  cachePlaceMatchAttributes,
  clearPlaceMatchAttributeCache,
  getCachedPlaceMatchAttributes,
} from '../../src/services/match/placeMatchSessionCache';
import { attributesFromOsmTags } from '../../src/services/match/placeMatchAttributes';

const attributes = (priceLevel: number) =>
  attributesFromOsmTags({ amenity: 'restaurant', price_level: String(priceLevel) });

describe('placeMatchSessionCache', () => {
  beforeEach(() => {
    clearPlaceMatchAttributeCache();
  });

  it('returns null for an uncached place', () => {
    expect(getCachedPlaceMatchAttributes('nope')).toBeNull();
  });

  it('returns the cached attributes within the session', () => {
    cachePlaceMatchAttributes('p1', attributes(2));
    expect(getCachedPlaceMatchAttributes('p1')?.priceLevel).toBe(2);
  });

  it('refreshes an existing entry instead of duplicating it', () => {
    cachePlaceMatchAttributes('p1', attributes(1));
    cachePlaceMatchAttributes('p1', attributes(3));
    expect(getCachedPlaceMatchAttributes('p1')?.priceLevel).toBe(3);
  });

  it('expires entries after the TTL and removes them', () => {
    cachePlaceMatchAttributes('p1', attributes(2));
    const later = Date.now() + PLACE_MATCH_CACHE_TTL_MS + 1;
    expect(getCachedPlaceMatchAttributes('p1', later)).toBeNull();
    // The expired entry is gone, so even "now" cannot resurrect it.
    expect(getCachedPlaceMatchAttributes('p1')).toBeNull();
  });

  it('keeps entries exactly at the TTL boundary', () => {
    cachePlaceMatchAttributes('p1', attributes(2));
    expect(
      getCachedPlaceMatchAttributes('p1', Date.now() + PLACE_MATCH_CACHE_TTL_MS),
    ).not.toBeNull();
  });

  it('ignores an empty place id', () => {
    cachePlaceMatchAttributes('', attributes(2));
    expect(getCachedPlaceMatchAttributes('')).toBeNull();
  });

  it('evicts the oldest entries beyond the size cap', () => {
    for (let index = 0; index < 205; index += 1) {
      cachePlaceMatchAttributes(`place-${index}`, attributes(2));
    }
    expect(getCachedPlaceMatchAttributes('place-0')).toBeNull();
    expect(getCachedPlaceMatchAttributes('place-204')).not.toBeNull();
  });
});
