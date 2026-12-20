#!/usr/bin/env node
/**
 * Render the two App Store Connect "hero" assets that are not screenshots:
 *
 *   Header         5244×2950  — product page header image
 *   Search Results 3840×1646  — image shown in App Store search results
 *
 * Both are composed from the app's own pixels (captures in `screenshots/raw/`,
 * `assets/icon.png`) so the marketing art cannot drift from what ships. Type is
 * rendered by headless Chrome with the system SF Pro, then losslessly stripped
 * and re-encoded as PNG by ImageMagick.
 *
 * Usage:
 *   node scripts/render-store-hero.mjs                     # both assets
 *   node scripts/render-store-hero.mjs --only=header
 *   node scripts/render-store-hero.mjs --keep-html         # inspect the source
 *
 * Output: screenshots/store/{header-5244x2950,search-results-3840x1646}.png
 *
 * PNG, not JPEG: App Store Connect rejects the JPEG re-export of these slots
 * with "File has an invalid extension" (reported 2026-12-08 against .jpg), and
 * the rest of the listing pipeline is PNG already.
 * Requires: Google Chrome, ImageMagick (`magick`), macOS system fonts.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const RAW = join(root, 'screenshots', 'raw');
const OUT = join(root, 'screenshots', 'store');

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// ── brand ───────────────────────────────────────────────────────────────────
const BRAND = {
  ink: '#0B0E13',
  inkSoft: '#141A24',
  primary: '#007AFF',
  trailCyan: '#7FE3F5',
  trailPink: '#FF3D8A',
  text: '#F5F8FF',
  textDim: '#AFBDD3',
};

const ASSETS = {
  icon: join(root, 'assets', 'icon.png'),
  // Dated capture: the un-dated live-traffic.png was an earlier broken-traffic
  // capture with no road colour overlay and must not be used.
  backdrop: join(RAW, 'live-traffic-2026-10-29.png'),
  phoneA: join(RAW, 'live-traffic-2026-10-29.png'),
  phoneB: join(RAW, 'satellite.png'),
  phoneC: join(RAW, 'navigation.png'),
};

const fileUrl = (path) => pathToFileURL(path).href;

/**
 * The backdrop is a real app capture of the dark map with traffic ribbons on
 * it — the product's most recognisable surface. Two things are done to it:
 *
 *   1. crop above the bottom sheet so no UI chrome leaks into the art;
 *   2. blur hard enough (`-blur 0x16` here plus `filter: blur()` in CSS) that
 *      the street/POI labels dissolve. A light blur leaves giant legible place
 *      names floating behind the wordmark, which reads as a bug. Saturation and
 *      contrast go up first so the road network and traffic ribbons survive the
 *      blur as texture.
 */
function prepareBackdrop(work) {
  const out = join(work, 'backdrop.png');
  execFileSync('magick', [
    ASSETS.backdrop,
    '-crop',
    '1320x1500+0+0',
    '+repage',
    '-resize',
    '3000x',
    '-modulate',
    '108,125,100',
    '-sigmoidal-contrast',
    '3x45%',
    '-blur',
    '0x16',
    out,
  ]);
  return out;
}

/** Top slice of a capture: everything above the bottom sheet. */
function prepareScreen(work, source, name, keepPercent = 52) {
  const out = join(work, `${name}.png`);
  execFileSync('magick', [source, '-crop', `100%x${keepPercent}%+0+0`, '+repage', out]);
  return out;
}

// ── shared CSS ──────────────────────────────────────────────────────────────
const css = (w, h) => `
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0;
    width: ${w}px; height: ${h}px;
    overflow: hidden;
    background: ${BRAND.ink};
    font-family: -apple-system, "SF Pro Display", "Helvetica Neue", sans-serif;
    -webkit-font-smoothing: antialiased;
    text-rendering: geometricPrecision;
  }
  .stage { position: absolute; inset: 0; background: ${BRAND.ink}; }

  /* real map capture, blurred into a texture */
  .map {
    position: absolute; inset: -8%;
    background-size: cover;
    background-position: 50% 34%;
    filter: blur(13px) saturate(1.15) brightness(.55) contrast(1.12);
    transform: scale(1.05);
  }
  .scrim {
    position: absolute; inset: 0;
    background:
      radial-gradient(120% 90% at 18% 50%, rgba(6,9,14,.94) 0%, rgba(6,9,14,.72) 38%, rgba(6,9,14,.28) 62%, rgba(6,9,14,.55) 100%),
      linear-gradient(102deg, ${BRAND.ink} 0%, rgba(11,14,19,.86) 30%, rgba(11,14,19,.18) 62%, rgba(11,14,19,.55) 100%),
      linear-gradient(0deg, rgba(4,6,10,.9) 0%, rgba(4,6,10,0) 34%);
  }

  /* peer-mesh motif: thin signalled links between nodes, echoing the icon orbit */
  .mesh { position: absolute; inset: 0; width: 100%; height: 100%; opacity: .55; }

  .vignette {
    position: absolute; inset: 0;
    box-shadow: inset 0 0 ${Math.round(h * 0.28)}px ${Math.round(h * 0.12)}px rgba(3,5,9,.85);
  }

  .icon {
    display: block;
    border-radius: 23.5%;
    box-shadow: 0 0 0 1px rgba(255,255,255,.10), 0 40px 90px rgba(0,0,0,.55);
  }

  h1 {
    margin: 0;
    color: ${BRAND.text};
    font-weight: 600;
    letter-spacing: -.028em;
    line-height: .94;
  }
  .tag { margin: 0; color: ${BRAND.textDim}; font-weight: 400; letter-spacing: -.012em; }

  .pill {
    display: inline-flex; align-items: center; gap: .45em;
    color: ${BRAND.text};
    background: rgba(255,255,255,.075);
    border: 1px solid rgba(255,255,255,.14);
    border-radius: 999px;
    backdrop-filter: blur(18px);
    white-space: nowrap;
  }
  .dot { border-radius: 50%; background: ${BRAND.primary}; flex: none; }

  /* device frames: raw simulator captures, rounded + edged like real hardware */
  .device {
    position: absolute;
    overflow: hidden;
    background: #000;
    border: 0;
    box-shadow:
      0 0 0 2px rgba(255,255,255,.13),
      0 0 0 12px #05070b,
      0 90px 160px rgba(0,0,0,.72),
      0 30px 60px rgba(0,0,0,.5);
    border-radius: 8.5%/4%;
  }
  .device img { width: 100%; height: 100%; object-fit: cover; display: block; }
`;

// ── header ──────────────────────────────────────────────────────────────────
function headerHtml(backdropPath, screens) {
  const W = 5244;
  const H = 2950;
  // iOS App Store product pages crop this canvas to a top-anchored 3:2 window
  // (verified against the live listing: the 1179×780 card displays the source
  // region x∈[1205,4046], y∈[0,1863]). Everything essential therefore lives in
  // `.safe` inside x∈[1516,3728] (the also-safe centred 3:4 window) and
  // y∈[0,1863]; the rest of the 16:9 canvas stays as full-bleed backdrop for
  // presentations that show the whole image.
  return `<!doctype html><html><head><meta charset="utf-8"><style>${css(W, H)}
    .safe { position: absolute; left: 1202px; top: 0; width: 2840px; height: 1863px;
            display: flex; align-items: center; justify-content: center; gap: 60px; }
    .lockup { flex: none; width: 790px; display: flex; flex-direction: column; }
    .devices { position: relative; flex: none; width: 1360px; height: 1520px; }
  </style></head>
<body>
  <div class="stage">
    <div class="map" style="background-image:url('${fileUrl(backdropPath)}')"></div>
    <div class="scrim" style="background:
      radial-gradient(70% 75% at 34% 32%, rgba(6,9,14,.90) 0%, rgba(6,9,14,.62) 45%, rgba(6,9,14,.26) 75%, rgba(6,9,14,.10) 100%),
      linear-gradient(90deg, rgba(11,14,19,.55) 0%, rgba(11,14,19,0) 18%, rgba(11,14,19,0) 82%, rgba(11,14,19,.55) 100%),
      linear-gradient(0deg, rgba(4,6,10,.92) 0%, rgba(4,6,10,.35) 26%, rgba(4,6,10,0) 52%);"></div>

    <!-- soft brand glow behind the composition centre (2622, 931) -->
    <div style="position:absolute;left:500px;top:-50px;width:2600px;height:1900px;
                background:radial-gradient(50% 50% at 50% 50%, rgba(0,122,255,.16) 0%, rgba(0,122,255,0) 70%)"></div>
    <div style="position:absolute;left:2250px;top:550px;width:1800px;height:900px;
                background:radial-gradient(50% 50% at 50% 50%, rgba(127,227,245,.10) 0%, rgba(127,227,245,0) 70%)"></div>

    <div class="safe">
      <div class="lockup">
        <img class="icon" src="${fileUrl(ASSETS.icon)}" style="width:170px;height:170px;margin-bottom:56px">
        <h1 style="font-size:180px">Polaris<br>Maps</h1>
        <p class="tag" style="margin-top:46px;font-size:66px;line-height:1.24;max-width:790px">
          Maps owned by the people<br>who use them.
        </p>
        <div style="margin-top:56px;display:flex;gap:16px">
          <span class="pill" style="font-size:30px;padding:15px 27px"><span class="dot" style="width:9px;height:9px"></span>No ads</span>
          <span class="pill" style="font-size:30px;padding:15px 27px"><span class="dot" style="width:9px;height:9px;background:${BRAND.trailCyan}"></span>No tracking</span>
          <span class="pill" style="font-size:30px;padding:15px 27px"><span class="dot" style="width:9px;height:9px;background:${BRAND.trailPink}"></span>No account</span>
        </div>
      </div>

      <div class="devices">
        <!-- back: map-only slice, dimmed for depth -->
        <div class="device" style="width:583px;height:1266px;left:470px;top:70px;transform:rotate(-7deg);opacity:.9">
          <img src="${fileUrl(screens.mapOnly)}" style="object-position:50% 42%">
          <div style="position:absolute;inset:0;background:rgba(4,6,10,.34)"></div>
        </div>
        <!-- front: live traffic + search sheet -->
        <div class="device" style="width:606px;height:1317px;left:660px;top:150px;transform:rotate(5deg)">
          <img src="${fileUrl(screens.traffic)}">
        </div>
      </div>
    </div>

    <div class="vignette"></div>
  </div>
</body></html>`;
}

// ── search results ──────────────────────────────────────────────────────────
/**
 * The Search Results slot's accepted size is not the same as the Header's: ASC
 * answered 3840×1646 with "File dimensions are invalid" while the Header tab
 * lists that size as valid. Rather than guess, this layout is sized in `vmin`
 * and vertically centred, so the same markup renders correctly at every size we
 * try — `TARGETS` emits both.
 */
function searchHtml(backdropPath, screens) {
  const W = 3840;
  const H = 1646;
  return `<!doctype html><html><head><meta charset="utf-8"><style>${css(W, H)}
    .wrap { position: absolute; inset: 0; display: flex; flex-direction: column;
            align-items: center; justify-content: center; text-align: center; }
    .side { position: absolute; top: 6.7vmin; width: 42.5vmin; height: 92.4vmin; opacity: .55; }
  </style></head>
<body>
  <div class="stage">
    <div class="map" style="background-image:url('${fileUrl(backdropPath)}')"></div>
    <div class="scrim" style="background:
      radial-gradient(95% 140% at 50% 50%, rgba(6,9,14,.55) 0%, rgba(6,9,14,.30) 42%, rgba(6,9,14,.80) 100%),
      linear-gradient(90deg, rgba(11,14,19,.92) 0%, rgba(11,14,19,.22) 26%, rgba(11,14,19,.22) 74%, rgba(11,14,19,.92) 100%),
      linear-gradient(0deg, rgba(4,6,10,.72) 0%, rgba(4,6,10,0) 40%);"></div>

    <div style="position:absolute;left:50%;top:-8.5vmin;transform:translateX(-50%);
                width:134vmin;height:115vmin;
                background:radial-gradient(50% 50% at 50% 50%, rgba(0,122,255,.14) 0%, rgba(0,122,255,0) 68%)"></div>

    <!-- decorative only: both frames are cropped by the card, so a centre crop loses nothing -->
    <div class="device side" style="left:-21.9vmin;transform:rotate(8deg)">
      <img src="${fileUrl(screens.traffic)}" style="object-position:50% 30%">
    </div>
    <div class="device side" style="right:-21.9vmin;transform:rotate(-8deg)">
      <img src="${fileUrl(screens.mapOnly)}" style="object-position:50% 45%">
    </div>

    <div class="wrap">
      <img class="icon" src="${fileUrl(ASSETS.icon)}" style="width:12.1vmin;height:12.1vmin">
      <h1 style="margin-top:3.5vmin;font-size:10.8vmin">Polaris Maps</h1>
      <p class="tag" style="margin-top:2.4vmin;font-size:4vmin;letter-spacing:-.004em">
        Maps owned by the people who use them.
      </p>
    </div>

    <div class="vignette" style="box-shadow: inset 0 0 23vmin 9.7vmin rgba(3,5,9,.8)"></div>
  </div>
</body></html>`;
}

// ── render ──────────────────────────────────────────────────────────────────
function shoot(htmlPath, outPng, w, h) {
  execFileSync(
    CHROME,
    [
      '--headless=new',
      '--disable-gpu',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      '--default-background-color=00000000',
      `--window-size=${w},${h}`,
      '--virtual-time-budget=4000',
      `--screenshot=${outPng}`,
      pathToFileURL(htmlPath).href,
    ],
    { stdio: 'pipe' },
  );
}

function pngSize(path) {
  const out = execFileSync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', path], {
    encoding: 'utf8',
  });
  const width = Number(out.match(/pixelWidth:\s*(\d+)/)?.[1]);
  const height = Number(out.match(/pixelHeight:\s*(\d+)/)?.[1]);
  return { width, height };
}

const TARGETS = [
  { key: 'header', html: headerHtml, w: 5244, h: 2950, name: 'header-5244x2950' },
  // Both sizes are offered because ASC rejected 3840×1646 in the Search Results
  // slot with "File dimensions are invalid"; upload whichever the form accepts.
  { key: 'search', html: searchHtml, w: 3840, h: 1646, name: 'search-results-3840x1646' },
  { key: 'search', html: searchHtml, w: 5244, h: 2950, name: 'search-results-5244x2950' },
];

const only = process.argv.find((a) => a.startsWith('--only='))?.split('=')[1];
const keepHtml = process.argv.includes('--keep-html');
const work = mkdtempSync(join(tmpdir(), 'polaris-hero-'));
mkdirSync(OUT, { recursive: true });

if (!existsSync(CHROME)) {
  console.error(
    `missing Chrome at ${CHROME} — install Google Chrome or edit CHROME in this script`,
  );
  process.exit(1);
}

for (const path of Object.values(ASSETS)) {
  if (!existsSync(path)) {
    console.error(
      `missing asset ${path}\n` +
        'screenshots/raw/ is gitignored — re-capture with the pipeline in screenshots/README.md',
    );
    process.exit(1);
  }
}

const backdrop = prepareBackdrop(work);
const screens = {
  traffic: prepareScreen(work, ASSETS.phoneA, 'screen-traffic'),
  navigation: prepareScreen(work, ASSETS.phoneC, 'screen-nav', 67),
  mapOnly: prepareScreen(work, ASSETS.phoneB, 'screen-map'),
};

for (const target of TARGETS) {
  if (only && only !== target.key) continue;

  const htmlPath = join(work, `${target.name}.html`);
  writeFileSync(htmlPath, target.html(backdrop, screens));

  const png = join(work, `${target.name}.png`);
  shoot(htmlPath, png, target.w, target.h);

  const size = pngSize(png);
  if (size.width !== target.w || size.height !== target.h) {
    console.error(
      `  FAIL ${target.name}: rendered ${size.width}×${size.height}, expected ${target.w}×${target.h}`,
    );
    process.exitCode = 1;
    continue;
  }

  // PNG only. ASC rejected the .jpg re-export of these slots with "File has an
  // invalid extension", and keeping a second format around is a way to upload
  // the wrong file. No lossy step: strip metadata, re-encode losslessly.
  const out = join(OUT, `${target.name}.png`);
  execFileSync('magick', [
    png,
    '-strip',
    '-colorspace',
    'sRGB',
    '-define',
    'png:compression-level=9',
    out,
  ]);

  const bytes = statSync(out).size;
  const mb = (bytes / 1024 / 1024).toFixed(2);
  const verdict = bytes > 10 * 1024 * 1024 ? 'WARN over 10 MB' : 'ok';
  console.log(`  ok   ${target.name}.png  ${size.width}×${size.height}  ${mb} MB  ${verdict}`);
}

if (!keepHtml) rmSync(work, { recursive: true, force: true });
else console.log(`composed HTML kept in ${work}`);
