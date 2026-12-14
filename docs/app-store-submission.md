# App Store submission — checklist

Living status of the submission path for `com.polarismaps.app` (App Store ID
6760763483, team XTXZ3CYRPX). Last revised **December 4, 2026**, after the
privacy/policy/moderation pass on branch `feat/app-store-submission-readiness`.

## Scope

What the repository can prove versus what only a human with Apple, DNS or the
Netlify account can do. Everything in "Done" below was executed and observed;
everything in "Remaining" was not, and is labelled as such.

## Status at a glance

### Done (verified in a run)

- **Release lane unblocked.** The pre-existing `__tests__/unit/mapStyles.test.ts`
  failure was a wrong contract for cached ArcGIS pyramids; the test now asserts
  template pass-through for `/tile/{z}/{y}/{x}` providers and format checks only
  for providers that carry `format=`. Commit `8c63354`. Full suite: 357 passed,
  1 skipped.
- **App Review 1.2 UGC surface.** Report (published as a Mangrove `report_abuse`
  claim), block reviewer (persisted in `moderation_v1`), a content filter that
  hides/refuses objectionable text, a support page with a moderation contact, and
  a published app-side moderation description.
- **Account/data deletion (5.1.1(v)).** Settings → Privacy → **Delete my data**
  wipes MMKV settings, the three SQLite databases, capture/dashcam/review-media
  directories and the seven keychain entries, and revokes the Bluesky OAuth
  session server-side. Published content that cannot be recalled is named in the
  confirmation.
- **Privacy answers made true.** Precise Location is now declared _linked_
  (probes/incidents are signed by a stable per-install key), and Search History +
  Audio Data are declared. `PrivacyInfo.xcprivacy` and
  `docs/app-store-privacy-answers.md` agree.
- **iCloud entitlement bug fixed.** `plugins/withCarPlay.js` rewrote the
  entitlements files from a template and silently dropped the iCloud container
  and associated-domains added by `withCloudStore` / `withUniversalLinks` (which
  is why build 513 shipped without them). It now merges instead of overwriting,
  with unit tests.
- **Blur claim is now honest.** No on-device face/plate blur exists, so the P2P
  imagery upload path refuses to publish unblurred photos and every user-facing
  "blurred on device" string was corrected (Mapillary blurs server-side).
- **Info.plist cleanup.** `NSAllowsArbitraryLoads` removed (local networking
  kept for the loopback tile server), audio background mode retained for locked-screen
  voice guidance, dev-server local-network string replaced, camera string matches reality.
  The stale `fetch` background mode was removed from `ios/PolarisMaps/Info.plist` on
  2026-12-13: nothing in the app uses background fetch and `app.json` never declared it,
  so the shipped plist was drift from an older prebuild.
- **Map-visible ODbL credit.** `MapAttribution` now renders a `©` pill on the map in every
  non-navigation mode, backed by `BASEMAP_ATTRIBUTIONS` in `src/services/map/basemapSource.ts`;
  satellite sources are appended when that style is active. Previously the credit existed
  only in Settings → About, which does not satisfy ODbL's "visible next to the map" rule.
- **Legal surface.** `docs/privacy-policy.md` and
  `netlify-deploy/privacy/index.html` rewritten to match the code; new
  `netlify-deploy/support/index.html`; canonical host is the one that resolves
  (`app.polarismaps.app`) in `src/constants/config.ts`, the metadata URLs and the
  sitemap.
- **Listing correctness gates.** `fastlane verify_release_artifact` inspects the
  exported IPA (privacy manifest, entitlements, ATS, background modes) and fails
  the release when they lie; `fastlane verify_listing` →
  `scripts/check-listing-assets.mjs` checks metadata lengths, required files,
  screenshot slot sizes and that every listing URL answers 2xx. Both were run
  and both reproduce real defects.
- **Review notes corrected** (Bluesky is optional account linking; reviews go to
  Mangrove; Report/Block/telemetry/delete described), and
  `primary_category.txt` (`Navigation`) + `secondary_category.txt` (`Travel`)
  added.

### Remaining (needs a human with access; not done here)

1. **Point the apex at the site.** The site is deployed (`netlify deploy --prod`
   from `netlify-deploy/`, 2026-12-04): `/`, `/privacy/`, `/terms/`, `/support/`,
   `/sitemap.xml`, the AASA and the OAuth client metadata all answer 200 on
   `app.polarismaps.app`. The apex `polarismaps.app` still answers with a Porkbun
   parking page / TLS failure, so `SITE_BASE_URL` stays on the app host until DNS
   redirects.
2. ~~**iPad 13" screenshots**~~ — **not required for the 1.0 launch.** The app
   ships iPhone-only (`app.json` `ios.supportsTablet: false`,
   `TARGETED_DEVICE_FAMILY = 1`), so App Store Connect removes the iPad 13"
   slot and `scripts/check-listing-assets.mjs` stops demanding it. Only 1 of the
   3 cards exists (`screenshots/out/ipad-01-explore.png`); re-enable tablet
   support and capture the rest when iPad returns — instructions in section 2.
3. **CarPlay card** — captured: `screenshots/raw/carplay.png` (1920x720, active
   guidance with the maneuver banner, arrival bar and carousel) and copied to
   `screenshots/out/08-carplay.png`. `scripts/check-listing-assets.mjs` now
   enforces the 1920x720 CarPlay slot.
4. **Rebuild from the fixed tree.** Done for the simulator: `expo prebuild
--clean` runs green (entitlements carry the iCloud container, the privacy
   manifest is generated from `app.json` with 6 types, ATS keeps only local
   networking, the Live Activity extension has its own Sources phase) and a
   Release simulator build succeeds and runs. A **device** archive is still
   needed: `fastlane ios release` stops at `verify_release_artifact` unless the
   exported IPA carries those entitlements, so re-run it after the next export.
5. **Live Activities.** `app.json` registers `./plugins/withLiveActivities` and the
   JS has an activities surface, but `ios/` contains no widget extension target,
   so nothing can appear on the Lock Screen. Either add the extension or drop
   `NSSupportsLiveActivities`/the JS surface.
6. **Associated Domains capability** in the Apple Developer portal — the
   entitlement and AASA are live and the shipped profile already carries it, but
   confirm the capability is enabled on the identifier.
7. **Google Street View exposure — decided: keep as shipped.**
   `src/services/imagery/streetlevelService.ts` reaches Google's internal `streetlevel`
   endpoint with no API key and a spoofed browser UA, default-on. That is a 5.2.1 /
   content-rights risk independent of the privacy answers. On 2026-12-13 the decision was
   to keep the feature and answer the 2.1 review truthfully instead of claiming a licence:
   panoramas are shown with Google's own copyright notice, are online-only and are never
   cached or redistributed (`streetViewService.ts:6,10`). The residual 5.2.1 exposure is
   accepted; see `docs/app-store-review-response-2.1.md` → Decision log.
8. **Legal review** of the policy and terms (the terms still have no
   governing-law clause), and the **App Privacy questionnaire**, age rating and
   content-rights answers entered in App Store Connect by hand.
9. **Submit** — `fastlane ios release` only uploads (`submit_for_review: false`,
   `automatic_release: false`, `skip_metadata: true`, `skip_screenshots: true`).
   Submission is manual.

## Detailed instructions

### 1. Build and submit

1. Confirm `.env` has `APP_STORE_CONNECT_KEY_ID`, `..._ISSUER_ID`,
   `..._KEY_PATH` and signing is available (`match` or `SKIP_MATCH=1`).
2. `pnpm prebuild` if `app.json`/plugins changed (regenerates `ios/`), then
   `pnpm ios:pods`.
3. `pnpm ios:release` — runs lint, typecheck, the full test suite,
   `verify_listing`, the archive, `verify_release_artifact` and the upload.
4. In App Store Connect: add the screenshots that `verify_listing` lists as
   missing, paste review notes, complete App Privacy + age rating + content
   rights, then **Submit for Review**.

Version truth: `app.json` `version` is authoritative (`1.0`);
`ios/PolarisMaps/Info.plist` is generated and `fastlane` warns on drift. Build
numbers come from `scripts/next-build-number.mjs` (max of ASC and local) — use
that script rather than `latest_testflight_build_number + 1` if you bump by hand.

### 2. iPad 13" screenshots (only when `supportsTablet` is true again)

The 1.0 launch is iPhone-only, so this section does not apply yet. If iPad is
re-enabled, `expo prebuild` restores `TARGETED_DEVICE_FAMILY = "1,2"`, App Store
Connect requires 3 cards at 2064×2752, and the listing check fails until they
exist.

1. Install the simulator build on an iPad simulator and capture dark-mode screens:
   ```bash
   IPAD=$(xcrun simctl list devices | grep "iPad Pro 13-inch (M5)" | head -1 | awk -F'[()]' '{print $2}')
   xcrun simctl boot "$IPAD"; xcrun simctl bootstatus "$IPAD" -b
   IPHONE=96939965-9B37-4E33-8A60-C02CDE35E4DD   # device that already has the app
   APP=$(xcrun simctl get_app_container "$IPHONE" com.polarismaps.app)
   xcrun simctl install "$IPAD" "$APP"
   xcrun simctl ui "$IPAD" appearance dark
   xcrun simctl status_bar "$IPAD" override --time "09:41" --batteryState charged --batteryLevel 100
   xcrun simctl io "$IPAD" screenshot --type=png screenshots/raw/ipad-<name>.png
   ```
2. Add each raw capture to `IPAD_CARDS` in `screenshots/compose.py` (2064×2752
   canvas, same card style), then `python3 screenshots/compose.py` (needs Pillow)
   and `python3 screenshots/contact_sheet.py`.
3. Pick screens that fill the frame. The idle map does not: on iPad the "Places"
   drawer is full-height and empty below Home / Work / Add Place, which is what
   makes `ipad-01-explore.png` look unfinished. Navigation, place details or the
   regions list work better.
4. Re-run `node scripts/check-listing-assets.mjs` until the iPad slot passes.

### 3. Enter App Privacy answers

Follow `docs/app-store-privacy-answers.md` verbatim: Precise Location _linked_,
Photos/Videos _linked_, Other User Content _linked_, User ID _linked_, Search
History _not linked_, Audio Data _not linked_, tracking **No**. Privacy Policy
URL `https://app.polarismaps.app/privacy/`, Support URL
`https://app.polarismaps.app/support/`.

### 4. Evidence to keep for the submission record

- `pnpm test` output (suite + test counts) on the submitted commit.
- `fastlane verify_listing` output (URL + slot checks green).
- `fastlane verify_release_artifact` output on the uploaded IPA.
- App Store Connect build number and upload timestamp, plus a screenshot of the
  submitted-for-review state.

Without those, a submission claim is unverified — the lane uploads, it does not
prove review readiness.
