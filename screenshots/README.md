# App Store screenshots

Automated pipeline that captures the app on a 6.9" iOS simulator and composes
App Store cards in the Polaris marketing style (purple card, title, icon, phone
bezel, callout bubble).

## Layout

| Path                    | What                                                                         |
| ----------------------- | ---------------------------------------------------------------------------- |
| `raw/`                  | Full-resolution 1320×2868 simulator captures (gitignored)                    |
| `out/`                  | Composed 1320×2868 cards + `_contact-sheet.png` (gitignored) — the 6.9" slot |
| `out/iphone-1206x2622/` | Same 7 cards downscaled for the 6.3" (iPhone 16/17 Pro) slot                 |
| `out/iphone-1179x2556/` | Same 7 cards downscaled for the 6.1"/6.3" (iPhone 15/16 Pro) slot            |
| `compose.py`            | Renders each card from a raw capture, then writes the extra size sets        |
| `contact_sheet.py`      | Builds the dark multi-card preview sheet                                     |

App Store Connect rejects a card whose pixel size does not match the display
slot you drop it into ("File dimensions are invalid"). 1320×2868 is only valid
for the 6.9" slot; `compose.py` therefore also writes 1206×2622 and 1179×2556
set folders, downscaled from the same composition (never upsampled). Drag the
folder that matches the slot ASC is showing you.

## Regenerate

1. Boot a 6.9" simulator and install a build (App Store dimensions require
   1320×2868):

   ```bash
   xcrun simctl boot <iPhone-17-Pro-Max-udid>
   xcrun simctl install <udid> /path/to/PolarisMaps.app
   ```

2. Drive the app to each screen and capture full-res:

   ```bash
   xcrun simctl io <udid> screenshot --type=png screenshots/raw/03-map.png
   ```

   (UI automation is done via the `agent-device` MCP in this repo's workflow.)

3. Compose and preview:

   ```bash
   python3 screenshots/compose.py
   python3 screenshots/contact_sheet.py
   ```

## Current set (iPhone 6.9", dark mode)

Live traffic (crowd-sourced) · Every mode, one trip (transit) · Satellite imagery
· Walk the street before you go (street-level, Panoramax + Mapillary) · The best
route, right now (navigation) · Rich details, without the clutter (place details)
· Download offline maps (North America → United States expanded).

**CarPlay** card: `08-carplay.png`, 1920x720 (the size App Store Connect accepts
for CarPlay), cropped from `raw/carplay.png` — a live guidance screen with the
maneuver banner, arrival bar and the app carousel. `scripts/check-listing-assets.mjs`
fails the listing when this slot is empty.

Raw sources live in `screenshots/raw/` (gitignored): `live-traffic.png`,
`transit.png`, `satellite.png`, `street-level.png`, `navigation.png`,
`place-details.png`, `regions.png`, `carplay.png`.

Edit the `CARDS` list in `compose.py` to change titles, icons, callouts, or the
raw screen each card uses.

## iPad (2064×2752) — not shipped in 1.0

The launch build is iPhone-only (`app.json` `ios.supportsTablet: false`), so App
Store Connect has no iPad slot and nothing from `IPAD_CARDS` is uploaded.
`compose_ipad()` still renders the same card style on a 2064×2752 canvas and
`IPAD_CARDS` keeps `ipad-01-explore.png` (from `raw/ipad-map.png`), so turning
tablet support back on later is a one-line config change plus two more entries
here. The iPad captures in `raw/ipad-*.png` are all mid-transition frames with
the rail and region drawer open — re-capture clean states before using them.

## Store hero images (Header + Search Results)

App Store Connect has two marketing images that are **not** screenshots and fill
no display slot. They live in `store/` (committed — the raw captures they are
built from are gitignored, so a fresh clone can only get them from git):

| File                                 | Size      | Where it goes                     |
| ------------------------------------ | --------- | --------------------------------- |
| `store/header-5244x2950.png`         | 5244×2950 | Product page **Header**           |
| `store/search-results-3840x1646.png` | 3840×1646 | **Search Results** (21:9 attempt) |
| `store/search-results-5244x2950.png` | 5244×2950 | **Search Results** (16:9 attempt) |

**PNG only.** ASC answered the `.jpg` of these slots with `File has an invalid
extension`, so the pipeline never writes a JPEG and the listing check fails if
one appears in `store/`.

Two Search Results sizes exist because ASC answered `3840×1646` with
`File dimensions are invalid` while the Header tab lists that size as valid — the
slot's real spec was not readable from the form. The layout is sized in `vmin`
and vertically centred, so the same markup renders correctly at either canvas.
Upload whichever the form accepts, then delete the other variant.

Regenerate with headless Chrome (system SF Pro does the type, ImageMagick strips
metadata and re-encodes losslessly as PNG):

```bash
pnpm store:hero                                   # all three
node scripts/render-store-hero.mjs --only=search  # both Search Results sizes
node scripts/render-store-hero.mjs --keep-html    # keeps the composed HTML for inspection
```

Everything in them is the app's own pixels: `raw/live-traffic.png` for the dark
traffic map backdrop and the front device, `raw/satellite.png` for the back
device, `assets/icon.png` for the lockup. The backdrop is cropped above the
bottom sheet and blurred hard on purpose — a light blur leaves legible street
names floating behind the wordmark.

`scripts/check-listing-assets.mjs` fails the listing if the Header image is
missing, if a Search Results image is missing, or if any of them has the wrong
pixel size (verified: a 1000×429 search card and a stray `.jpg` are both caught).
