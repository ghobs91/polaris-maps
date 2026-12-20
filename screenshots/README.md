# App Store screenshots

Automated pipeline that captures the app on a 6.9" iOS simulator and composes
App Store cards in the Polaris marketing style (purple card, title, icon, phone
bezel, callout bubble).

## Layout

| Path                    | What                                                                                                           |
| ----------------------- | -------------------------------------------------------------------------------------------------------------- |
| `raw/`                  | Full-resolution captures: iPhone 1320×2868, iPad 2064×2752 (gitignored)                                        |
| `out/`                  | Composed 1320×2868 cards + `08-carplay.png` + `ipad-*.png` + `_contact-sheet.png` (gitignored) — the 6.9" slot |
| `out/iphone-1206x2622/` | Same 7 cards downscaled for the 6.3" (iPhone 16/17 Pro) slot                                                   |
| `out/iphone-1179x2556/` | Same 7 cards downscaled for the 6.1"/6.3" (iPhone 15/16 Pro) slot                                              |
| `store/`                | Committed Store hero images (Header + Search Results)                                                          |
| `compose.py`            | Renders each card from a raw capture, then writes the extra size sets                                          |
| `contact_sheet.py`      | Builds the dark multi-card preview sheet                                                                       |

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

Crowd-sourced live traffic · Transit directions and live schedules · Satellite imagery
· Walk the street before you go (street-level, Panoramax + Mapillary) · The best
route, right now (navigation) · Rich details, without the clutter (place details)
· Download offline maps (North America → United States expanded).

**CarPlay** card: `08-carplay.png`, 1920x720 (the size App Store Connect accepts
for CarPlay), copied verbatim from `raw/carplay.png` (already 1920x720; no
crop/resize) — a live guidance screen with the maneuver banner, arrival bar and
app carousel. `scripts/check-listing-assets.mjs` fails the listing when this
slot is empty.

Raw sources live in `screenshots/raw/` (gitignored): `live-traffic-2026-10-29.png`
(the current traffic capture; the older undated `live-traffic.png` is broken
and unused), `transit.png`, `satellite.png`, `street-level.png`, `navigation.png`,
`place-details.png`, `regions.png`, `carplay.png`.

Edit the `CARDS` list in `compose.py` to change titles, icons, callouts, or the
raw screen each card uses.

## iPad (2064×2752)

Tablet support is on (`app.json` `ios.supportsTablet: true`), so App Store Connect
exposes the 13" iPad Pro slot (2064×2752) and it needs its own set.
`compose_ipad()` renders the same card style on a 2064×2752 canvas and
`IPAD_CARDS` mirrors the iPhone set 1:1 (`ipad-01`…`ipad-07`), reading
`raw/ipad-*.png`.

Captured from the iPad Pro 13" (M5) simulator in portrait at native resolution
(2064×2752, no scaling), status bar overridden to 9:41. One trap worth knowing:
the `Map Layers` popup is a `GlassView` that is invisible to the accessibility
tree and it sits on top of the layers rail button — close it by tapping the rail
button that has slid down below the popup, not by tapping the popup itself.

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

**Header safe area.** iOS App Store product pages do not show the full 16:9
Header: they crop it to a top-anchored 3:2 window — x∈[1205, 4046], y∈[0, 1863]
of the 5244×2950 canvas (measured against the live listing). The header layout
keeps the whole wordmark lockup and both devices inside x∈[1516, 3728],
y∈[0, 1863], which also fits a centred 3:4 crop, and treats the rest of the
canvas as full-bleed backdrop. Any new content must stay in that box or it
will be cut off on iOS.

**Link/share previews.** The thumbnail shown for an App Store link is chosen by
Apple from the listing (a 3:4 card pulled from the iPad screenshot set, in
practice `ipad-01`); no file in this repo or ASC Header slot controls it.
Keep the `ipad-*` screenshots current if the preview must not look stale.

Regenerate with headless Chrome (system SF Pro does the type, ImageMagick strips
metadata and re-encodes losslessly as PNG):

```bash
pnpm store:hero                                   # all three
node scripts/render-store-hero.mjs --only=search  # both Search Results sizes
node scripts/render-store-hero.mjs --keep-html    # keeps the composed HTML for inspection
```

Everything in them is the app's own pixels: `raw/live-traffic-2026-10-29.png` for the dark
traffic map backdrop and the front device, `raw/satellite.png` for the back
device, `assets/icon.png` for the lockup. The backdrop is cropped above the
bottom sheet and blurred hard on purpose — a light blur leaves legible street
names floating behind the wordmark.

`scripts/check-listing-assets.mjs` fails the listing if the Header image is
missing, if no Search Results image exists (one of the two sizes is sufficient),
if any present hero image has the wrong pixel size, or if a `.jpg`/`.jpeg`
appears in `store/`.
