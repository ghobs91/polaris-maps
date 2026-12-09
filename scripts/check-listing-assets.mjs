#!/usr/bin/env node
/**
 * Pre-submission listing check.
 *
 * App Store Connect rejects or silently drops listing pieces that are the wrong
 * size or too long, and it never tells you that a support URL is dead. This
 * script checks the pieces the repo owns before anyone opens App Store Connect:
 *
 *   - metadata character limits (name, subtitle, keywords, promo, description)
 *   - required metadata files, including the App Store category
 *   - screenshot counts and exact pixel sizes per display slot
 *   - every URL in the metadata (privacy, support, marketing) answers 2xx
 *
 * Usage:
 *   node scripts/check-listing-assets.mjs            # includes URL checks
 *   node scripts/check-listing-assets.mjs --offline  # skip network
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const metadataDir = join(root, 'fastlane', 'metadata', 'en-US');
const reviewDir = join(root, 'fastlane', 'metadata', 'review_information');
const shotsDir = join(root, 'screenshots', 'out');
const storeDir = join(root, 'screenshots', 'store');
const offline = process.argv.includes('--offline');

// A slot is only required when the binary actually targets that device family.
// `expo.ios.supportsTablet` drives `TARGETED_DEVICE_FAMILY` at prebuild time, so
// an iPhone-only build makes the iPad screenshot slot disappear from ASC — and
// demanding iPad shots here would be a false blocker on every submission.
const expo = JSON.parse(readFileSync(join(root, 'app.json'), 'utf8')).expo ?? {};
const supportsTablet = expo.ios?.supportsTablet === true;

const LIMITS = {
  'name.txt': 30,
  'subtitle.txt': 30,
  'keywords.txt': 100,
  'promotional_text.txt': 170,
  'description.txt': 4000,
  'release_notes.txt': 4000,
};

const REQUIRED = [
  'name.txt',
  'subtitle.txt',
  'keywords.txt',
  'description.txt',
  'privacy_url.txt',
  'support_url.txt',
  'marketing_url.txt',
  'primary_category.txt',
];

// Exact sizes App Store Connect accepts, per display slot.
const SHOT_SLOTS = [
  { name: 'iPhone 6.9"', width: 1320, height: 2868, minimum: 3, label: 'iphone-6.9' },
  // CarPlay guidance screens are only accepted at 1920x720 (and 800x480).
  { name: 'CarPlay', width: 1920, height: 720, minimum: 1, label: 'carplay' },
  {
    name: 'iPad 13"',
    width: 2064,
    height: 2752,
    minimum: 3,
    label: 'ipad-13',
    requiresTabletSupport: true,
  },
];

const requiredSlots = SHOT_SLOTS.filter((slot) => !slot.requiresTabletSupport || supportsTablet);
const skippedSlots = SHOT_SLOTS.filter((slot) => !requiredSlots.includes(slot));

// App Store Connect's Header and Search Results images are not screenshots and
// fill no display slot, but they are dimension-checked just as strictly.
const HERO_ASSETS = [
  // PNG only: ASC rejected the .jpg of these slots with "File has an invalid
  // extension", so the guard checks the exact filenames that are accepted.
  {
    file: 'header-5244x2950.png',
    width: 5244,
    height: 2950,
    label: 'Header (16:9)',
    required: true,
  },
  // ASC also answered 3840x1646 in the Search Results slot with "File
  // dimensions are invalid", so both candidate sizes are rendered; one of them
  // is enough to satisfy the check.
  {
    file: 'search-results-3840x1646.png',
    width: 3840,
    height: 1646,
    label: 'Search Results (21:9)',
  },
  {
    file: 'search-results-5244x2950.png',
    width: 5244,
    height: 2950,
    label: 'Search Results (16:9)',
  },
];

const problems = [];
const notes = [];

function readText(name) {
  const path = join(metadataDir, name);
  if (!existsSync(path)) return null;
  return readFileSync(path, 'utf8').trim();
}

function pngSize(path) {
  const buffer = readFileSync(path);
  if (buffer.toString('ascii', 1, 4) !== 'PNG') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

// ── metadata ────────────────────────────────────────────────────────────────
for (const name of REQUIRED) {
  if (!readText(name)) problems.push(`missing metadata file: fastlane/metadata/en-US/${name}`);
}

for (const [name, limit] of Object.entries(LIMITS)) {
  const value = readText(name);
  if (value === null) continue;
  // App Store counts characters, not bytes.
  const length = [...value].length;
  if (length > limit) problems.push(`${name} is ${length} characters (limit ${limit})`);
  else notes.push(`${name}: ${length}/${limit}`);
}

const reviewNotes = readText('../review_information/notes.txt') ?? '';
if (!existsSync(join(reviewDir, 'notes.txt'))) {
  problems.push('missing fastlane/metadata/review_information/notes.txt');
} else if ([...reviewNotes].length > 4000) {
  problems.push(`review notes are ${[...reviewNotes].length} characters (limit 4000)`);
}

// ── screenshots ─────────────────────────────────────────────────────────────
if (!existsSync(shotsDir)) {
  problems.push(
    'screenshots/out is missing — run the capture + compose pipeline (screenshots/README.md)',
  );
} else {
  const files = readdirSync(shotsDir).filter(
    // Files starting with `_` are preview contact sheets, not upload cards.
    (name) => name.endsWith('.png') && !name.startsWith('_'),
  );
  const sizes = files.map((name) => ({ name, ...(pngSize(join(shotsDir, name)) ?? {}) }));

  for (const slot of requiredSlots) {
    const matching = sizes.filter((s) => s.width === slot.width && s.height === slot.height);
    if (matching.length < slot.minimum) {
      problems.push(
        `${slot.name} slot needs ${slot.minimum} screenshots at ${slot.width}×${slot.height}, found ${matching.length}`,
      );
    } else {
      notes.push(`${slot.name}: ${matching.length} screenshot(s)`);
    }
  }

  for (const slot of skippedSlots) {
    notes.push(`${slot.name} slot not required (ios.supportsTablet is not true)`);
  }

  // Stray detection still uses every known slot, so an iPad screenshot left
  // behind from a tablet build is reported as legitimate rather than "unknown".
  const stray = sizes.filter(
    (s) => !SHOT_SLOTS.some((slot) => slot.width === s.width && slot.height === slot.height),
  );
  if (stray.length > 0) {
    problems.push(
      `${stray.length} screenshot(s) match no App Store slot: ${stray
        .map((s) => `${s.name} (${s.width}×${s.height})`)
        .join(', ')}`,
    );
  }

  // The per-slot folders are dragged into App Store Connect whole, so a single
  // off-by-a-few-pixels downscale there rejects the entire upload.
  for (const dir of readdirSync(shotsDir).filter((name) => name.startsWith('iphone-'))) {
    const [width, height] = dir.replace('iphone-', '').split('x').map(Number);
    const wrong = readdirSync(join(shotsDir, dir))
      .filter((name) => name.endsWith('.png'))
      .map((name) => ({ name, ...(pngSize(join(shotsDir, dir, name)) ?? {}) }))
      .filter((s) => s.width !== width || s.height !== height);
    if (wrong.length > 0) {
      problems.push(
        `${dir}: ${wrong.length} file(s) are not ${width}×${height}: ${wrong
          .map((s) => `${s.name} (${s.width}×${s.height})`)
          .join(', ')}`,
      );
    }
  }
}

// ── store hero assets ───────────────────────────────────────────────────────
if (!existsSync(storeDir)) {
  problems.push('screenshots/store is missing — run `node scripts/render-store-hero.mjs`');
} else {
  let searchVariants = 0;
  for (const asset of HERO_ASSETS) {
    const path = join(storeDir, asset.file);
    if (!existsSync(path)) {
      if (asset.required) problems.push(`missing Header image (screenshots/store/${asset.file})`);
      continue;
    }
    if (asset.file.startsWith('search-results-')) searchVariants += 1;
    const size = pngSize(path);
    if (!size) problems.push(`screenshots/store/${asset.file} is not a readable PNG`);
    else if (size.width !== asset.width || size.height !== asset.height) {
      problems.push(
        `${asset.label} image is ${size.width}x${size.height}, expected ${asset.width}x${asset.height}`,
      );
    } else notes.push(`${asset.label} image: ${size.width}x${size.height}`);
  }
  if (searchVariants === 0) {
    problems.push('no Search Results image (screenshots/store/search-results-*.png)');
  }
  // A JPEG in this folder is a real hazard: it is the format ASC rejected.
  for (const name of readdirSync(storeDir).filter((n) => /\.jpe?g$/i.test(n))) {
    problems.push(`screenshots/store/${name} is a JPEG — ASC rejects these slots as .jpg`);
  }
}

// ── URLs ────────────────────────────────────────────────────────────────────
const urls = ['privacy_url.txt', 'support_url.txt', 'marketing_url.txt']
  .map((name) => readText(name))
  .filter(Boolean);

async function checkUrl(url) {
  // Apple's servers follow redirects; a parked domain often answers 200 only
  // after one. `redirect: 'manual'` would call that a failure, so follow.
  const response = await fetch(url, {
    method: 'GET',
    redirect: 'follow',
    headers: { 'user-agent': 'polaris-listing-check/1.0' },
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.text();
  const parked = /parked|domain is for sale|porkbun/i.test(body);
  return { status: response.status, parked };
}

if (offline) {
  notes.push(`URL checks skipped (--offline): ${urls.join(', ')}`);
} else {
  for (const url of urls) {
    try {
      const { status, parked } = await checkUrl(url);
      if (status < 200 || status >= 300) problems.push(`${url} returned HTTP ${status}`);
      else if (parked) problems.push(`${url} serves a parked-domain page`);
      else notes.push(`${url} → ${status}`);
    } catch (error) {
      problems.push(`${url} is unreachable (${error.message})`);
    }
  }
}

// ── report ──────────────────────────────────────────────────────────────────
for (const note of notes) console.log(`  ok   ${note}`);
for (const problem of problems) console.error(`  FAIL ${problem}`);

if (problems.length > 0) {
  console.error(`\n${problems.length} listing problem(s) — fix before uploading metadata.`);
  process.exit(1);
}
console.log('\nListing assets OK.');
