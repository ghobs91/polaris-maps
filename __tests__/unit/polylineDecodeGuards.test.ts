import { decodePolyline, encodePolyline } from '../../src/utils/polyline';

/**
 * `decodePolyline` runs inside native-event callbacks with provider JSON that is
 * not runtime-validated (OSRM can answer `geometry: ''`). An uncaught throw
 * there terminates a release build, so every malformed shape must degrade to
 * `[]` — never to an exception and never to garbage coordinates.
 */
describe('decodePolyline hardening', () => {
  const geometry = encodePolyline([
    [-73.98, 40.75],
    [-73.975, 40.755],
    [-73.97, 40.76],
  ]);

  it('still decodes a well-formed polyline', () => {
    expect(decodePolyline(geometry)).toEqual([
      [-73.98, 40.75],
      [-73.975, 40.755],
      [-73.97, 40.76],
    ]);
  });

  it('returns [] for a missing or empty geometry', () => {
    expect(decodePolyline(undefined as unknown as string)).toEqual([]);
    expect(decodePolyline(null as unknown as string)).toEqual([]);
    expect(decodePolyline('')).toEqual([]);
    expect(decodePolyline(42 as unknown as string)).toEqual([]);
  });

  it('returns [] when the payload is truncated mid-value', () => {
    // The last character is the terminator of the final varint; dropping it
    // leaves the value unterminated (the old decoder read past the end).
    const truncated = geometry.slice(0, -1);
    expect(() => decodePolyline(truncated)).not.toThrow();
    expect(decodePolyline(truncated)).toEqual([]);
  });

  it('returns [] for malformed bytes', () => {
    // charCodeAt - 63 < 0 and > 0x3f are both impossible varint bytes.
    expect(decodePolyline('\u0020\u0020')).toEqual([]);
    expect(decodePolyline(String.fromCharCode(63 + 70))).toEqual([]);
    expect(decodePolyline(`${geometry}\u0001`)).toEqual([]);
  });

  it('returns [] for out-of-range coordinates', () => {
    expect(decodePolyline(encodePolyline([[0, 95]]))).toEqual([]);
    expect(decodePolyline(encodePolyline([[200, 10]]))).toEqual([]);
  });

  it('never throws and never emits non-finite coordinates for random suffixes', () => {
    for (let cut = 0; cut < geometry.length; cut += 1) {
      const partial = decodePolyline(geometry.slice(0, cut));
      expect(Array.isArray(partial)).toBe(true);
      for (const [lng, lat] of partial) {
        expect(Number.isFinite(lat)).toBe(true);
        expect(Number.isFinite(lng)).toBe(true);
        expect(Math.abs(lat)).toBeLessThanOrEqual(90);
        expect(Math.abs(lng)).toBeLessThanOrEqual(180);
      }
    }
  });
});
