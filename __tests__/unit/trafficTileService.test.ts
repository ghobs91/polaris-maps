import {
  clampTrafficZoom,
  tilesForViewport,
  trafficRasterCoverZoom,
} from '../../src/services/traffic/trafficTileMath';

describe('tilesForViewport', () => {
  it('returns tiles around the map center at the zoom MapLibre requests', () => {
    // NYC-ish coordinates at zoom 10. MapLibre covers the 256px raster source
    // one level deeper than the map zoom, so z11 is what it actually asks for.
    const tiles = tilesForViewport(40.7, -74.0, 10, 390, 844);
    expect(tiles.length).toBeGreaterThan(0);
    // 5x8 coverage plus the one-tile margin the range math adds on each edge.
    expect(tiles.length).toBeLessThanOrEqual(72);
    for (const t of tiles) {
      expect(t.z).toBe(11);
      expect(t.x).toBeGreaterThanOrEqual(0);
      expect(t.y).toBeGreaterThanOrEqual(0);
      expect(t.x).toBeLessThan(Math.pow(2, 11));
      expect(t.y).toBeLessThan(Math.pow(2, 11));
    }
  });

  it('clamps zoom to the supported range', () => {
    expect(tilesForViewport(40.7, -74.0, 22, 390, 844)[0].z).toBe(14);
    expect(tilesForViewport(40.7, -74.0, 0, 390, 844)[0].z).toBe(4);
  });

  it('seeds the zoom level MapLibre actually requests', () => {
    // Maps a map zoom to the tile zoom MapLibre covers a 256px raster source
    // at: round(zoom + log2(512/256)) = round(zoom + 1), clamped to the levels
    // we hold. The values below are the ones measured on a simulator with a
    // tile-request proxy: a z11.6 view requested z13, a z12.5 view requested
    // z14. Seeding floor(zoom) answered with a 2-level-coarser ancestor that
    // MapLibre magnified into soft bands.
    expect(trafficRasterCoverZoom(11.6)).toBe(13);
    expect(trafficRasterCoverZoom(12.5)).toBe(14);
    expect(tilesForViewport(40.7, -74.0, 11.6, 390, 844)[0].z).toBe(13);
    expect(tilesForViewport(40.7, -74.0, 12.5, 390, 844)[0].z).toBe(14);
    // The floor-level helper is retained for callers that want it.
    expect(clampTrafficZoom(13.6)).toBe(13);
    expect(clampTrafficZoom(12.2)).toBe(12);
    // 14.x stays at the cap the raster source is told to overzoom from.
    expect(clampTrafficZoom(14.9)).toBe(14);
    expect(clampTrafficZoom(Number.NaN)).toBe(14);
    expect(trafficRasterCoverZoom(14.9)).toBe(14);
    expect(trafficRasterCoverZoom(Number.NaN)).toBe(14);
  });

  it('sorts tiles center-first', () => {
    const tiles = tilesForViewport(40.7, -74.0, 12, 390, 844);
    // First tile is the one containing the center coordinate
    const first = tiles[0];
    expect(first.z).toBe(13);
    // The center tile must be closest to the computed center — check that
    // its coordinates match the Web Mercator projection of the center.
    const n = Math.pow(2, 13);
    const cx = Math.floor(((-74.0 + 180) / 360) * n);
    const latRad = (40.7 * Math.PI) / 180;
    const cy = Math.floor(
      ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n,
    );
    expect(first.x).toBe(cx);
    expect(first.y).toBe(cy);
  });

  it('wraps tile ranges at the map edges', () => {
    // Near the international date line
    const tiles = tilesForViewport(0, 179.9, 8, 390, 844);
    expect(tiles.length).toBeGreaterThan(0);
    for (const t of tiles) {
      expect(t.z).toBe(9);
      expect(t.x).toBeGreaterThanOrEqual(0);
      expect(t.x).toBeLessThan(Math.pow(2, 9));
    }
  });

  it('handles small screens with at least a few tiles', () => {
    const tiles = tilesForViewport(51.5, -0.12, 11, 100, 100);
    expect(tiles.length).toBeGreaterThanOrEqual(4);
  });
});
