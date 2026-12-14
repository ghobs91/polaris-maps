/**
 * Bounds for the list detail map.
 *
 * The map pane frames the list's places with `fitBounds`. A list with one
 * place — or every place on one street — gives a zero-area box, which MapLibre
 * answers by zooming to max zoom. These tests pin the padding that keeps such a
 * list framed like a neighbourhood, plus the `0,0` sentinel that imported
 * places carry when they have no location.
 */

import {
  MIN_BOUNDS_SPAN_DEGREES,
  boundsForPlaces,
  hasCoordinates,
  placesWithCoordinates,
} from '../../src/utils/placeListBounds';
import type { SavedPlace } from '../../src/models/placeList';

function place(id: string, lat: number, lng: number): SavedPlace {
  return { id, name: id, lat, lng, addedAt: 0 };
}

describe('placeListBounds', () => {
  describe('hasCoordinates', () => {
    it('accepts a real coordinate', () => {
      expect(hasCoordinates(place('a', 40.7, -74.0))).toBe(true);
    });

    it('rejects the 0,0 sentinel used for places saved without a location', () => {
      expect(hasCoordinates(place('a', 0, 0))).toBe(false);
    });

    it('accepts a place on the prime meridian or equator', () => {
      expect(hasCoordinates(place('a', 0, -74.0))).toBe(true);
      expect(hasCoordinates(place('a', 51.5, 0))).toBe(true);
    });

    it('rejects non-finite coordinates', () => {
      expect(hasCoordinates(place('a', Number.NaN, -74.0))).toBe(false);
      expect(hasCoordinates(place('a', 40.7, Number.POSITIVE_INFINITY))).toBe(false);
    });
  });

  describe('placesWithCoordinates', () => {
    it('drops unlocated places and keeps list order', () => {
      const places = [place('a', 40.7, -74), place('b', 0, 0), place('c', 40.8, -73.9)];
      expect(placesWithCoordinates(places).map((p) => p.id)).toEqual(['a', 'c']);
    });
  });

  describe('boundsForPlaces', () => {
    it('returns null when no place has a location', () => {
      expect(boundsForPlaces([])).toBeNull();
      expect(boundsForPlaces([place('a', 0, 0)])).toBeNull();
    });

    it('covers the extent of many places', () => {
      const bounds = boundsForPlaces([
        place('a', 40.7, -74.02),
        place('b', 40.75, -73.95),
        place('c', 40.72, -74.1),
      ]);
      expect(bounds).toEqual([-74.1, 40.7, -73.95, 40.75]);
    });

    it('ignores unlocated places when framing the rest', () => {
      const bounds = boundsForPlaces([place('a', 0, 0), place('b', 51.5, -0.12)]);
      expect(bounds).not.toBeNull();
      const [minLng, minLat, maxLng, maxLat] = bounds as [number, number, number, number];
      expect((minLat + maxLat) / 2).toBeCloseTo(51.5, 6);
      expect((minLng + maxLng) / 2).toBeCloseTo(-0.12, 6);
    });

    it('pads a single place to a neighbourhood-sized box so fitBounds does not max-zoom', () => {
      const [minLng, minLat, maxLng, maxLat] = boundsForPlaces([place('a', 40.7484, -73.9857)]) as [
        number,
        number,
        number,
        number,
      ];

      expect(maxLat - minLat).toBeCloseTo(MIN_BOUNDS_SPAN_DEGREES, 10);
      expect(maxLng - minLng).toBeCloseTo(MIN_BOUNDS_SPAN_DEGREES, 10);
      expect((minLat + maxLat) / 2).toBeCloseTo(40.7484, 10);
      expect((minLng + maxLng) / 2).toBeCloseTo(-73.9857, 10);
    });

    it('pads only the degenerate axis when every place shares a street', () => {
      // Same latitude, two longitudes: the latitude axis must be padded, the
      // longitude extent preserved.
      const [minLng, minLat, maxLng, maxLat] = boundsForPlaces([
        place('a', 40.7, -74.0),
        place('b', 40.7, -73.99),
      ]) as [number, number, number, number];

      expect(minLng).toBe(-74.0);
      expect(maxLng).toBe(-73.99);
      expect(maxLat - minLat).toBeCloseTo(MIN_BOUNDS_SPAN_DEGREES, 10);
    });
  });
});
