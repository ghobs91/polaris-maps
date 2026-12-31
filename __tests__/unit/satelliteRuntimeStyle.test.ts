/**
 * Tests for the runtime satellite layer manager: viewport eligibility via the
 * tile router, resolution/fall-through stack ordering, and the built style.
 */

import { SATELLITE_STYLE_JSON, buildSatelliteStyleJson } from '../../src/constants/satelliteStyle';
import { REGIONAL_ORTHOPHOTO_SOURCES } from '../../src/constants/orthophotoSources';
import {
  DEFAULT_MAX_VIEWPORT_SOURCES,
  buildViewportSatelliteStyle,
  selectViewportRegionalSources,
  viewportImageryAttributions,
  viewportRegionalSourceIds,
} from '../../src/services/map/satelliteRuntimeStyle';
import type { BBox } from '../../src/services/map/tileRouter';

const ZURICH: BBox = [8.5, 47.35, 8.58, 47.4];
const ROME: BBox = [12.4, 41.85, 12.55, 41.95];
const ITALY_WIDE: BBox = [6.6, 35.5, 18.6, 47.1];
const MID_ATLANTIC: BBox = [-30, -10, -25, -5];

describe('selectViewportRegionalSources', () => {
  it('returns the providers covering the viewport', () => {
    const ids = viewportRegionalSourceIds(ZURICH, 14);
    expect(ids).toContain('ortho-ch');
    // Far-away providers are not mounted.
    expect(ids).not.toContain('ortho-nz');
    expect(ids).not.toContain('ortho-om');
    expect(ids).not.toContain('ortho-qa');
  });

  it('returns nothing over a viewport no provider covers', () => {
    expect(selectViewportRegionalSources(MID_ATLANTIC, 12)).toEqual([]);
  });

  it('drops providers whose minzoom is above the current zoom', () => {
    // Italy national starts at z11 and Lazio at z15; Switzerland at z10.
    // None serve a z5 view, but France (no minzoom) does.
    const ids = viewportRegionalSourceIds(ITALY_WIDE, 5);
    expect(ids).not.toContain('ortho-it');
    expect(ids).not.toContain('ortho-it-lazio');
    expect(ids).not.toContain('ortho-ch');
    expect(ids).toContain('ortho-fr');
  });

  it('stacks providers coarsest-first so the finest draws on top', () => {
    // Both Italian providers fall through (transparentBlank), so they sort by
    // resolution: national PCN 2012 (0.5 m) below Lazio 2023 (0.2 m).
    const ids = selectViewportRegionalSources(ROME, 16).map((s) => s.id);
    expect(ids).toContain('ortho-it');
    expect(ids).toContain('ortho-it-lazio');
    expect(ids.indexOf('ortho-it')).toBeLessThan(ids.indexOf('ortho-it-lazio'));
  });

  it('stacks the Berlin true-ortho above Brandenburg and gates Hesse at its native zoom', () => {
    const berlin: BBox = [13.3, 52.45, 13.5, 52.55];
    const berlinIds = viewportRegionalSourceIds(berlin, 14);
    expect(berlinIds).toContain('ortho-de-bb');
    expect(berlinIds).toContain('ortho-de-be');
    expect(berlinIds.indexOf('ortho-de-bb')).toBeLessThan(berlinIds.indexOf('ortho-de-be'));

    const hesse: BBox = [8.62, 50.08, 8.74, 50.14];
    expect(
      JSON.parse(buildViewportSatelliteStyle(hesse, 14)).sources['ortho-de-he'],
    ).toBeUndefined();
    const detail = JSON.parse(buildViewportSatelliteStyle(hesse, 16));
    expect(detail.sources['ortho-de-he']).toBeDefined();
    expect(detail.sources['ortho-de-he'].tiles[0]).toContain('format=image/png');
    expect(detail.sources['ortho-de-he'].tiles[0]).toContain('TRANSPARENT=TRUE');
  });

  it('mounts the new regional orthophoto sources in their viewports', () => {
    const expectProvider = (bbox: BBox, zoom: number, id: string) => {
      expect(viewportRegionalSourceIds(bbox, zoom)).toContain(id);
    };
    expectProvider([16.35, 48.19, 16.4, 48.22], 14, 'ortho-at-wien');
    expectProvider([11.38, 47.25, 11.43, 47.28], 14, 'ortho-at-tirol');
    expectProvider([-0.41, 39.44, -0.33, 39.5], 14, 'ortho-es-vc');
    expectProvider([-1.68, 42.79, -1.6, 42.84], 14, 'ortho-es-nc');
    expectProvider([11.32, 46.47, 11.39, 46.52], 14, 'ortho-it-bz');
    expectProvider([11.68, 44.32, 11.75, 44.38], 14, 'ortho-it-er');
    expectProvider([152.99, -27.5, 153.06, -27.44], 14, 'ortho-au-qld');
    expectProvider([151.18, -33.9, 151.24, -33.84], 14, 'ortho-au-nsw');
    expectProvider([-17.0, 32.6, -16.85, 32.7], 12, 'ortho-pt-madeira');
  });

  it('only promotes fall-through providers above their overlaps', () => {
    // Spain (0.15 m) is finer than Portugal (0.25 m), but only Spain falls
    // through, so Spain draws on top of Portugal; an opaque provider is never
    // promoted above a neighbour it would mask.
    const ids = selectViewportRegionalSources([-8.7, 41.0, -8.5, 41.2], 14).map((s) => s.id);
    expect(ids).toContain('ortho-pt');
    expect(ids).toContain('ortho-es');
    expect(ids.indexOf('ortho-pt')).toBeLessThan(ids.indexOf('ortho-es'));
  });
});

describe('buildViewportSatelliteStyle', () => {
  it('emits the global base, labels, and only the viewport providers', () => {
    const style = JSON.parse(buildViewportSatelliteStyle(ZURICH, 14));
    expect(style.version).toBe(8);
    expect(style.sources['satellite-global']).toBeDefined();
    expect(style.sources['satellite-naip']).toBeDefined();
    expect(style.sources['ortho-ch']).toBeDefined();
    expect(style.sources['ortho-nz']).toBeUndefined();

    const labels = style.layers.filter((l: any) => l.type === 'symbol');
    expect(labels.length).toBeGreaterThan(0);
    const lastRaster = style.layers
      .map((l: any, i: number) => ({ l, i }))
      .filter(({ l }) => l.type === 'raster')
      .map(({ i }) => i)
      .pop() as number;
    expect(lastRaster).toBeLessThan(style.layers.findIndex((l: any) => l.type === 'symbol'));
  });

  it('omits every regional source over an uncovered viewport', () => {
    const style = JSON.parse(buildViewportSatelliteStyle(MID_ATLANTIC, 12));
    for (const provider of REGIONAL_ORTHOPHOTO_SOURCES) {
      expect(style.sources[provider.id]).toBeUndefined();
    }
    expect(style.sources['satellite-global']).toBeDefined();
  });

  it('layers the fast New York state ortho above the slow USGS hires at z17+', () => {
    // The USGS NAIP ImageServer renders a novel z17+ tile in 20–90 s and the
    // map shows the overzoomed z16 cache until it lands. The NY state service
    // answers in ~0.3 s, so it must be mounted and drawn on top in NY.
    const levittown: BBox = [-73.55, 40.7, -73.48, 40.74];
    const ids = selectViewportRegionalSources(levittown, 18).map((s) => s.id);
    expect(ids).toContain('ortho-us-ny');

    const style = JSON.parse(buildViewportSatelliteStyle(levittown, 18));
    const ny = style.layers.findIndex((l: any) => l.id === 'ortho-us-ny-tiles');
    const hires = style.layers.findIndex((l: any) => l.id === 'satellite-naip-hires-tiles');
    expect(ny).toBeGreaterThan(hires);

    // `transparentBlank` must rewrite the JPEG URL: the state service answers
    // with opaque white outside its coverage, which would otherwise paint white
    // blocks over NJ/PA/CT wherever the state bbox is on screen.
    const url: string = style.sources['ortho-us-ny'].tiles[0];
    expect(url).toContain('format=png32');
    expect(url).toContain('transparent=true');
  });

  it('covers New York counties from the flight that actually flew there', () => {
    // NYS mosaics one flight per year, and each county lands in the year it was
    // flown: measured at z17 the 2023 flight is blank over Queens/Syracuse/
    // Albany/Buffalo while 2022 has Queens/Syracuse and 2021 has Buffalo/Albany.
    // All four entries share the state bounds, so every county must be served
    // without depending on a single year.
    const nyIds = (bbox: BBox) => viewportRegionalSourceIds(bbox, 18);
    const queens: BBox = [-73.83, 40.71, -73.76, 40.75];
    const buffalo: BBox = [-78.91, 42.87, -78.84, 42.91];

    for (const bbox of [queens, buffalo]) {
      const ids = nyIds(bbox);
      expect(ids).toEqual(expect.arrayContaining(['ortho-us-ny-2021', 'ortho-us-ny-2022']));
      expect(ids).toEqual(expect.arrayContaining(['ortho-us-ny', 'ortho-us-ny-latest']));
    }

    // The cached per-year services must use the global tile ladder; the
    // uncached `Latest` composite uses export, and the 2023 service keeps its
    // transparent PNG rewrite.
    const style = JSON.parse(buildViewportSatelliteStyle(queens, 18));
    expect(style.sources['ortho-us-ny-2022'].tiles[0]).toContain(
      'wms/2022/MapServer/tile/{z}/{y}/{x}',
    );
    expect(style.sources['ortho-us-ny-latest'].tiles[0]).toContain('bbox={bbox-epsg-3857}');

    // Freshest first on top: the 0.5 m composite must sit below the 0.3 m
    // flights, and among the equal-resolution flights the newer one draws last.
    const index = (id: string) => style.layers.findIndex((l: any) => l.id === `${id}-tiles`);
    expect(index('ortho-us-ny-latest')).toBeLessThan(index('ortho-us-ny-2021'));
    expect(index('ortho-us-ny-2021')).toBeLessThan(index('ortho-us-ny-2022'));
    expect(index('ortho-us-ny-2022')).toBeLessThan(index('ortho-us-ny'));
    expect(index('ortho-us-ny-latest')).toBeGreaterThan(
      style.layers.findIndex((l: any) => l.id === 'satellite-naip-hires-tiles'),
    );
  });

  it('mounts the state ortho for its own state and never for a state without one', () => {
    // Boston at z18: Massachusetts' statewide layer must mount and draw above
    // the USGS hires layer, exactly like the NY case.
    const boston: BBox = [-71.1, 42.34, -71.03, 42.38];
    expect(viewportRegionalSourceIds(boston, 18)).toContain('ortho-us-ma');
    const bostonStyle = JSON.parse(buildViewportSatelliteStyle(boston, 18));
    expect(bostonStyle.sources['ortho-us-ma'].tiles[0]).toContain(
      'Massachusetts_Aerial_Imagery_2025',
    );
    expect(bostonStyle.layers.findIndex((l: any) => l.id === 'ortho-us-ma-tiles')).toBeGreaterThan(
      bostonStyle.layers.findIndex((l: any) => l.id === 'satellite-naip-hires-tiles'),
    );

    // Houston has no verified statewide service, so nothing US-state is mounted
    // there — the map falls back to the USGS layers instead of a neighbour's
    // rectangle.
    const houston: BBox = [-95.4, 29.75, -95.35, 29.78];
    const texasIds = viewportRegionalSourceIds(houston, 18);
    expect(texasIds.filter((id) => id.startsWith('ortho-us-'))).toEqual([]);
  });

  it('keeps every US state ortho entry usable at z17+ and transparent outside coverage', () => {
    const states = REGIONAL_ORTHOPHOTO_SOURCES.filter((s) => s.id.startsWith('ortho-us-'));
    expect(states.length).toBeGreaterThanOrEqual(20);
    expect(new Set(states.map((s) => s.id)).size).toBe(states.length);

    for (const source of states) {
      // z17+ is the zoom the state layers exist for; anything shallower would
      // leave the common "zoom in" case on the slow USGS path.
      expect(source.maxzoom).toBeGreaterThanOrEqual(17);
      expect(source.minzoom ?? 0).toBeLessThanOrEqual(14);
      // Opaque no-data tiles would paint blocks over neighbouring providers.
      expect(source.transparentBlank).toBe(true);
      expect(source.tiles[0].startsWith('https://')).toBe(true);
      expect(source.tiles[0]).toMatch(/\{z\}\/\{y\}\/\{x\}|bbox=\{bbox-epsg-3857\}/);

      const [west, south, east, north] = source.bounds as [number, number, number, number];
      expect(west).toBeLessThan(east);
      expect(south).toBeLessThan(north);
      // CONUS, so a bad sign or swapped axis cannot mount a US layer in Europe.
      expect(west).toBeGreaterThanOrEqual(-126);
      expect(east).toBeLessThanOrEqual(-66);
      expect(south).toBeGreaterThanOrEqual(24);
      expect(north).toBeLessThanOrEqual(50);
      expect(source.resolutionM).toBeGreaterThan(0);
      expect(Date.parse(source.acquiredAt)).not.toBeNaN();
    }
  });

  it('layers OpenAerialMap above the regional providers when coverage exists', () => {
    const coverage: BBox = [12.4, 41.85, 12.5, 41.9];
    const style = JSON.parse(buildViewportSatelliteStyle(ROME, 16, { coverage }));
    const oam = style.sources['oam'];
    expect(oam).toBeDefined();
    expect(oam.bounds).toEqual(coverage);
    expect(oam.attribution).toContain('OpenAerialMap');

    const oamIdx = style.layers.findIndex((l: any) => l.id === 'oam-tiles');
    const regionalIdx = style.layers.findIndex((l: any) => l.id === 'ortho-it-tiles');
    expect(oamIdx).toBeGreaterThan(regionalIdx);
  });

  it('does not mount OpenAerialMap without coverage', () => {
    const style = JSON.parse(buildViewportSatelliteStyle(ROME, 16));
    expect(style.sources['oam']).toBeUndefined();
  });

  it('does not layer OpenAerialMap below its minimum zoom', () => {
    const coverage: BBox = [12.4, 41.85, 12.5, 41.9];
    const style = JSON.parse(buildViewportSatelliteStyle(ROME, 8, { coverage }));
    expect(style.sources['oam']).toBeUndefined();
  });

  it('reproduces the static style when built with the full registry', () => {
    // The refactored builder must reproduce the static style exactly.
    expect(JSON.parse(buildSatelliteStyleJson())).toEqual(JSON.parse(SATELLITE_STYLE_JSON));

    const staticStyle = JSON.parse(SATELLITE_STYLE_JSON);
    // Env-gated providers are omitted when their credentials are unset.
    for (const provider of REGIONAL_ORTHOPHOTO_SOURCES.filter((p) => !p.auth)) {
      expect(staticStyle.sources[provider.id]).toBeDefined();
    }
  });
});

const EUROPE_WIDE: BBox = [-10, 35, 30, 60];

describe('provider cap', () => {
  it('mounts at most the default maximum over a wide viewport', () => {
    const ids = viewportRegionalSourceIds(EUROPE_WIDE, 10);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.length).toBeLessThanOrEqual(DEFAULT_MAX_VIEWPORT_SOURCES);
  });

  it('honours an explicit maxSources', () => {
    const ids = viewportRegionalSourceIds(EUROPE_WIDE, 10, { maxSources: 2 });
    expect(ids.length).toBeLessThanOrEqual(2);
  });

  it('never leaves a fall-through provider below a coarser provider it overlaps', () => {
    const sources = selectViewportRegionalSources(EUROPE_WIDE, 10);
    expect(sources.length).toBeLessThanOrEqual(DEFAULT_MAX_VIEWPORT_SOURCES);
    const overlaps = (
      a: [number, number, number, number],
      b: [number, number, number, number],
    ): boolean => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
    for (let i = 0; i < sources.length; i += 1) {
      const finer = sources[i];
      if (finer.transparentBlank !== true) continue;
      for (let j = i + 1; j < sources.length; j += 1) {
        const coarser = sources[j];
        expect(
          coarser.resolutionM > finer.resolutionM && overlaps(finer.bounds, coarser.bounds),
        ).toBe(false);
      }
    }
  });
});

describe('viewportImageryAttributions', () => {
  it('lists the base, visible providers, and labels for the viewport', () => {
    const attrs = viewportImageryAttributions(ROME, 16);
    expect(attrs[0]).toContain('EOX');
    expect(attrs.some((a) => a.includes('PCN'))).toBe(true);
    expect(attrs.some((a) => a.includes('Lazio'))).toBe(true);
    expect(attrs).toContain('© OpenStreetMap contributors · OpenFreeMap');
  });

  it('includes the NAIP attribution only inside CONUS', () => {
    const conus: BBox = [-100, 35, -95, 40];
    expect(viewportImageryAttributions(conus, 12).some((a) => a.includes('USGS'))).toBe(true);
    expect(viewportImageryAttributions(ROME, 16).some((a) => a.includes('USGS'))).toBe(false);
  });

  it('adds the OpenAerialMap attribution when coverage is layered', () => {
    const coverage: BBox = [12.4, 41.85, 12.5, 41.9];
    const attrs = viewportImageryAttributions(ROME, 16, { coverage });
    expect(attrs.some((a) => a.includes('OpenAerialMap'))).toBe(true);
  });

  it('does not add the OpenAerialMap attribution below its minimum zoom', () => {
    const coverage: BBox = [12.4, 41.85, 12.5, 41.9];
    const attrs = viewportImageryAttributions(ROME, 8, { coverage });
    expect(attrs.some((a) => a.includes('OpenAerialMap'))).toBe(false);
  });
});
