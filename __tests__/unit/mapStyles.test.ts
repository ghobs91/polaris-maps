/**
 * Tests for dark-mode map style contrast and satellite style existence.
 *
 * Verifies that the dark map style has sufficient luminance contrast between
 * road/label/feature colors and the background, and that the satellite style
 * is well-formed.
 */

import { DARK_MAP_STYLE_JSON } from '../../src/constants/darkMapStyle';
import { LIGHT_MAP_STYLE_JSON } from '../../src/constants/lightMapStyle';
import { REGIONAL_ORTHOPHOTO_SOURCES } from '../../src/constants/orthophotoSources';
import { SATELLITE_STYLE_JSON } from '../../src/constants/satelliteStyle';

/** Parse a hex color (#RRGGBB) to relative luminance (0-1). */
function hexToLuminance(hex: string): number {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** WCAG 2.1 contrast ratio between two luminance values. */
function contrastRatio(l1: number, l2: number): number {
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function colorSpread(hex: string): number {
  const channels = [1, 3, 5].map((start) => parseInt(hex.slice(start, start + 2), 16));
  return Math.max(...channels) - Math.min(...channels);
}

describe('darkMapStyle', () => {
  const style = JSON.parse(DARK_MAP_STYLE_JSON);
  // Apple Maps-like blue-slate dark land.
  const bgColor = '#18262E';
  const bgLum = hexToLuminance(bgColor);

  it('should parse as valid JSON with version 8', () => {
    expect(style.version).toBe(8);
    expect(style.name).toBe('Polaris Dark');
    expect(style.layers.length).toBeGreaterThan(0);
  });

  it('should have a dark background color', () => {
    const bgLayer = style.layers.find((l: any) => l.id === 'background');
    expect(bgLayer).toBeDefined();
    const bg = bgLayer.paint['background-color'];
    expect(Array.isArray(bg)).toBe(true);
    expect(bg[bg.length - 1]).toBe(bgColor);
  });

  it('should have motorway road color with sufficient contrast against background', () => {
    const motorway = style.layers.find((l: any) => l.id === 'road-motorway');
    expect(motorway).toBeDefined();
    const motorwayColor = motorway.paint['line-color'];
    const ratio = contrastRatio(hexToLuminance(motorwayColor), bgLum);
    // Motorways should be clearly visible — at least 3:1 contrast
    expect(ratio).toBeGreaterThanOrEqual(3);
  });

  it('should have primary road color with at least 2.5:1 contrast', () => {
    const primary = style.layers.find((l: any) => l.id === 'road-primary');
    expect(primary).toBeDefined();
    const primaryColor = primary.paint['line-color'];
    const ratio = contrastRatio(hexToLuminance(primaryColor), bgLum);
    expect(ratio).toBeGreaterThanOrEqual(2.5);
  });

  it('should have city label color with at least 4:1 contrast', () => {
    const city = style.layers.find((l: any) => l.id === 'place-city');
    expect(city).toBeDefined();
    const cityColor = city.paint['text-color'];
    const ratio = contrastRatio(hexToLuminance(cityColor), bgLum);
    // City labels need to be easily readable
    expect(ratio).toBeGreaterThanOrEqual(4);
  });

  it('should have town label color with at least 3.5:1 contrast', () => {
    const town = style.layers.find((l: any) => l.id === 'place-town');
    expect(town).toBeDefined();
    const townColor = town.paint['text-color'];
    const ratio = contrastRatio(hexToLuminance(townColor), bgLum);
    expect(ratio).toBeGreaterThanOrEqual(3.5);
  });

  it('should have water clearly distinct from land', () => {
    const water = style.layers.find((l: any) => l.id === 'water');
    expect(water).toBeDefined();
    const waterColor = water.paint['fill-color'];
    const ratio = contrastRatio(hexToLuminance(waterColor), bgLum);
    // Water should be visibly different from land — at least 1.2:1
    expect(ratio).not.toBe(1); // not identical
    expect(ratio).toBeGreaterThanOrEqual(1.2);
  });

  it('should have road labels readable with at least 3:1 contrast', () => {
    const primaryLabel = style.layers.find((l: any) => l.id === 'road-label-primary');
    expect(primaryLabel).toBeDefined();
    const labelColor = primaryLabel.paint['text-color'];
    const ratio = contrastRatio(hexToLuminance(labelColor), bgLum);
    expect(ratio).toBeGreaterThanOrEqual(3);
  });
});

describe('highway palette', () => {
  const darkStyle = JSON.parse(DARK_MAP_STYLE_JSON);
  const lightStyle = JSON.parse(LIGHT_MAP_STYLE_JSON);

  it('uses muted blue-gray highway fills in light theme; light blue-gray ribbons in dark', () => {
    // Light theme keeps the classic muted palette.
    const motorwayLight = lightStyle.layers.find((l: any) => l.id === 'road-motorway');
    const trunkLight = lightStyle.layers.find((l: any) => l.id === 'road-trunk');
    expect(motorwayLight.paint['line-color']).not.toMatch(/F2B322|C4AA73/);
    expect(trunkLight.paint['line-color']).not.toMatch(/F2B322|B29C6C/);
    expect(colorSpread(motorwayLight.paint['line-color'])).toBeLessThanOrEqual(48);
    expect(colorSpread(trunkLight.paint['line-color'])).toBeLessThanOrEqual(48);

    // Dark theme uses Apple Maps-like light blue-gray ribbons so the road
    // network reads clearly without the old white/amber Tesla contrast.
    const motorwayDark = darkStyle.layers.find((l: any) => l.id === 'road-motorway');
    const trunkDark = darkStyle.layers.find((l: any) => l.id === 'road-trunk');
    expect(motorwayDark.paint['line-color']).toBe('#A6B3C4');
    expect(trunkDark.paint['line-color']).toBe('#94A2B4');
  });

  it('keeps dark highways brighter than primary roads (road hierarchy)', () => {
    const motorway = darkStyle.layers.find((l: any) => l.id === 'road-motorway');
    const primary = darkStyle.layers.find((l: any) => l.id === 'road-primary');

    expect(hexToLuminance(motorway.paint['line-color'])).toBeGreaterThanOrEqual(
      hexToLuminance(primary.paint['line-color']) - 0.05,
    );

    // Light theme keeps the old darker-highway hierarchy.
    const motorwayLight = lightStyle.layers.find((l: any) => l.id === 'road-motorway');
    const primaryLight = lightStyle.layers.find((l: any) => l.id === 'road-primary');
    expect(hexToLuminance(motorwayLight.paint['line-color'])).toBeLessThan(
      hexToLuminance(primaryLight.paint['line-color']),
    );
  });
});

describe('satelliteStyle', () => {
  const style = JSON.parse(SATELLITE_STYLE_JSON);

  it('should parse as valid JSON with version 8', () => {
    expect(style.version).toBe(8);
    expect(style.name).toBe('Polaris Satellite');
    expect(style.layers.length).toBeGreaterThan(0);
  });

  it('should include separate global and NAIP raster satellite sources', () => {
    // Two separate sources (not one multi-URL source) so MapLibre can't serve
    // the blurry global tiles inside NAIP-covered areas.
    expect(style.sources['satellite-global']).toBeDefined();
    expect(style.sources['satellite-global'].type).toBe('raster');
    expect(style.sources['satellite-global'].tiles[0]).toContain('s2cloudless');
    expect(style.sources['satellite-global'].attribution).toContain('EOX');

    expect(style.sources['satellite-naip']).toBeDefined();
    expect(style.sources['satellite-naip'].type).toBe('raster');
    expect(style.sources['satellite-naip'].tiles[0]).toContain('nationalmap');
    expect(style.sources['satellite-naip'].attribution).toContain('USGS');
  });

  it('should include vector source for labels', () => {
    expect(style.sources.openmaptiles).toBeDefined();
    expect(style.sources.openmaptiles.type).toBe('vector');
  });

  it('should render the global base then the NAIP overlay as the first layers', () => {
    expect(style.layers[0].id).toBe('satellite-global-tiles');
    expect(style.layers[0].type).toBe('raster');
    expect(style.layers[0].source).toBe('satellite-global');

    expect(style.layers[1].id).toBe('satellite-naip-tiles');
    expect(style.layers[1].type).toBe('raster');
    expect(style.layers[1].source).toBe('satellite-naip');
  });

  it('caps the cached NAIP overlay at its real max zoom and layers a deeper hires overlay above it', () => {
    // The USGS cached basemap stops at z16; declaring a higher maxzoom makes
    // MapLibre request z17+ tiles that 404, blanking the overlay and exposing
    // the blurry global base at ordinary city zoom levels.
    expect(style.sources['satellite-naip'].maxzoom).toBe(16);

    const hires = style.sources['satellite-naip-hires'];
    expect(hires).toBeDefined();
    expect(hires.type).toBe('raster');
    expect(hires.tiles[0]).toContain('{bbox-epsg-3857}');
    expect(hires.minzoom).toBeGreaterThanOrEqual(17);
    expect(hires.bounds).toBeDefined();

    const cacheIdx = style.layers.findIndex((l: any) => l.id === 'satellite-naip-tiles');
    const hiresIdx = style.layers.findIndex((l: any) => l.id === 'satellite-naip-hires-tiles');
    expect(cacheIdx).toBeGreaterThanOrEqual(0);
    expect(hiresIdx).toBeGreaterThan(cacheIdx);
  });

  it('makes the NAIP hires overlay fall through where it has no data', () => {
    // Resolution priority relies on the finer layer not masking the coarser one
    // beneath it: the ImageServer's no-data (lakes, gaps) must be transparent.
    const hires = style.sources['satellite-naip-hires'];
    expect(hires.tiles[0]).toContain('format=png32');
    expect(hires.tiles[0]).toContain('transparent=true');
  });

  it('should overlay road and place labels on top of satellite', () => {
    const labelLayers = style.layers.filter(
      (l: any) => l.type === 'symbol' && l.source === 'openmaptiles',
    );
    expect(labelLayers.length).toBeGreaterThan(0);
    // All label layers should come after the raster layer
    const satIndex = style.layers.findIndex((l: any) => l.id === 'satellite-naip-tiles');
    for (const label of labelLayers) {
      const labelIndex = style.layers.indexOf(label);
      expect(labelIndex).toBeGreaterThan(satIndex);
    }
  });

  it('should have white labels with dark halos for readability over imagery', () => {
    const cityLabel = style.layers.find((l: any) => l.id === 'place-city');
    expect(cityLabel).toBeDefined();
    expect(cityLabel.paint['text-color']).toBe('#FFFFFF');
    expect(cityLabel.paint['text-halo-width']).toBeGreaterThanOrEqual(2);
  });

  it('should not over-zoom the global base past its native resolution', () => {
    expect(style.sources['satellite-global'].maxzoom).toBeLessThan(19);
    expect(style.sources['satellite-global'].maxzoom).toBeGreaterThan(0);
  });

  const envReady = (provider: (typeof REGIONAL_ORTHOPHOTO_SOURCES)[number]): boolean =>
    !provider.auth || provider.auth.every((a) => Boolean(process.env[a.envVar]));

  it('should register a bounded raster source and layer for every regionally-enabled provider', () => {
    expect(REGIONAL_ORTHOPHOTO_SOURCES.length).toBeGreaterThan(1);
    for (const provider of REGIONAL_ORTHOPHOTO_SOURCES) {
      const source = style.sources[provider.id];
      if (!envReady(provider)) {
        // Free-key providers are omitted entirely when their env vars are unset.
        expect(source).toBeUndefined();
        expect(style.layers.find((l: any) => l.id === `${provider.id}-tiles`)).toBeUndefined();
        continue;
      }
      expect(source).toBeDefined();
      expect(source.type).toBe('raster');
      expect(source.bounds).toEqual(provider.bounds);
      expect(source.maxzoom).toBe(provider.maxzoom);
      expect(source.tileSize).toBe(provider.tileSize);
      expect(source.attribution).toBe(provider.attribution);

      const layer = style.layers.find((l: any) => l.id === `${provider.id}-tiles`);
      expect(layer).toBeDefined();
      expect(layer.type).toBe('raster');
      expect(layer.source).toBe(provider.id);
    }
  });

  it('registers the national Italy PCN orthophoto and draws Lazio above it', () => {
    // PCN needs the MapServer `map` CGI parameter and exposes the imagery as
    // two UTM-zone layers; it is served over HTTPS. Greece returns blank tiles
    // for every bbox and is deliberately not registered.
    expect(REGIONAL_ORTHOPHOTO_SOURCES.find((p) => p.id === 'ortho-it')).toBeDefined();
    expect(REGIONAL_ORTHOPHOTO_SOURCES.some((p) => p.id === 'ortho-gr')).toBe(false);

    const source = style.sources['ortho-it'];
    expect(source).toBeDefined();
    expect(source.type).toBe('raster');
    expect(source.tiles[0]).toContain('wms.pcn.minambiente.it');
    expect(source.tiles[0]).toContain('map=/ms_ogc');
    expect(source.tiles[0]).toContain('{bbox-epsg-3857}');
    expect(source.minzoom).toBe(11);
    expect(source.maxzoom).toBe(19);

    const nationalIdx = style.layers.findIndex((l: any) => l.id === 'ortho-it-tiles');
    const lazioIdx = style.layers.findIndex((l: any) => l.id === 'ortho-it-lazio-tiles');
    expect(nationalIdx).toBeGreaterThanOrEqual(0);
    expect(lazioIdx).toBeGreaterThan(nationalIdx);
  });

  // `transparentBlank` means "this provider's no-data tiles must not mask the
  // layers beneath", and the style builder honours it only where the tile URL
  // exposes an image-format parameter (WMS GetMap, ArcGIS `export`, ImageServer
  // `exportImage`). A cached ArcGIS pyramid (`/tile/{z}/{y}/{x}`) fixes its
  // format server-side, so appending `format=`/`transparent=` there would be a
  // no-op; probing those endpoints at z14 on 2026-12-02 showed no-data answers
  // either 404 or a 256×256 RGBA PNG (colorType 6, ~870 B), i.e. already
  // transparent. The contract below pins both halves: rewrite when possible,
  // never append a dead format parameter when it is not.
  const CACHED_TILE = /\/tile\/\{z\}\/\{y\}\/\{x\}/;

  it('should request transparent PNG for providers that paint blank no-data tiles', () => {
    for (const provider of REGIONAL_ORTHOPHOTO_SOURCES) {
      if (!provider.transparentBlank || !envReady(provider)) continue;
      const tiles: string[] = style.sources[provider.id].tiles;
      if (CACHED_TILE.test(provider.tiles[0])) {
        // Cached pyramid: the format cannot be overridden, and the template must
        // be passed through untouched rather than with a bogus format param.
        expect(tiles[0]).toBe(provider.tiles[0]);
        continue;
      }
      expect(tiles[0]).toMatch(/format=image\/png|format=png32/i);
      expect(tiles[0]).toMatch(/transparent=true/i);
    }
  });

  it('should carry the registry minzoom onto each regional source', () => {
    for (const provider of REGIONAL_ORTHOPHOTO_SOURCES) {
      if (provider.minzoom === undefined || !envReady(provider)) continue;
      expect(style.sources[provider.id].minzoom).toBe(provider.minzoom);
    }
  });

  it('should give every regional provider template valid MapLibre placeholders', () => {
    for (const provider of REGIONAL_ORTHOPHOTO_SOURCES) {
      for (const template of provider.tiles) {
        const tiled =
          template.includes('{z}') && template.includes('{x}') && template.includes('{y}');
        const wms = template.includes('{bbox-epsg-3857}');
        expect(tiled || wms).toBe(true);
      }
    }
  });

  it('should keep provider templates free of committed credentials', () => {
    for (const provider of REGIONAL_ORTHOPHOTO_SOURCES) {
      for (const template of provider.tiles) {
        expect(template).not.toMatch(/username=|password=|token=|api[-_]?key=/i);
      }
    }
  });

  it('should render every enabled regional raster layer above the global base and below all labels', () => {
    const globalIndex = style.layers.findIndex((l: any) => l.id === 'satellite-global-tiles');
    const labelIndexes = style.layers
      .map((l: any, i: number) => ({ l, i }))
      .filter(({ l }) => l.type === 'symbol')
      .map(({ i }) => i);
    expect(labelIndexes.length).toBeGreaterThan(0);
    const firstLabel = Math.min(...labelIndexes);

    for (const provider of REGIONAL_ORTHOPHOTO_SOURCES) {
      if (!envReady(provider)) continue;
      const idx = style.layers.findIndex((l: any) => l.id === `${provider.id}-tiles`);
      expect(idx).toBeGreaterThan(globalIndex);
      expect(idx).toBeLessThan(firstLabel);
    }
  });
});
