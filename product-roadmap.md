# Polaris Maps — Product Roadmap

> Living document, refreshed daily by an automated analysis run.
> Last updated: 2026-12-09 · Run 3 · basis: `7e8d2dd` on `main` (+ uncommitted working tree: `ios/PolarisMaps.xcodeproj/project.pbxproj`, `ios/PolarisMaps/Info.plist`, `ios/PolarisMapsLiveActivity/Info.plist`)

## What this is

A prioritized, evidence-grounded list of what Polaris Maps should build next, written so each item can be handed to a coding agent as a single pull request. It is not a feature wish list: every proposal below points at a file or commit where the gap is visible today, and every one was checked against the tree so it does not duplicate something already shipped.

Scope of this run: `README.md`, `AGENTS.md`, `docs/` (architecture, privacy-policy, app-store-submission, app-store-privacy-answers, development), `app.json`, `package.json`, the four `jest.*.config.js` files, `fastlane/Fastfile`, `.github/workflows/`, `app/` and `src/` (navigation, routing, traffic, imagery, regions, settings, carplay, dashboard), `ios/PolarisMapsLiveActivity/`, and `git log` since `a3443b7`. Constraints assumed throughout: no Polaris-operated backend, offline-first, privacy by default, App Store rules, and `.specify/memory/constitution.md`'s rule that a change is not done until it has been exercised in a real runtime.

## Where it stands today

- **HEAD moved 11 commits since run 2**, `a3443b7` → `7e8d2dd`, all dated 2026-12-08. None of the active proposals shipped: R2's default is still `includeGoogle = query.includeGoogle !== false` (`src/services/imagery/streetViewService.ts:311`), R14's CI step still says "Run tests (advisory)" with `continue-on-error: true` (`.github/workflows/ios-testflight.yml:203-208`), and R15's copy is unchanged (`src/components/regions/RegionGate.tsx:111,122`).
- **Traffic ETA was rebuilt around one number and one reference provider.** `c26e761` made the phone, directions feed and CarPlay quote the same traffic-priced remainder; `3346d30` stopped pricing a 50 m bubble per reading and prices the whole route (`src/utils/etaCalculator.ts`); `3232108` forbids a reading from speeding a road up; `378ec20` made Google's traffic model the reference above TomTom (new `src/services/traffic/googleRouteEta.ts`, `routeEtaReference.ts`, `src/hooks/useRouteTrafficWindows.ts`); `7e8d2dd` let a single real drive outrank a provider cell. The parity contract is now pinned by `__tests__/integration/etaSurfaceParity.test.tsx`.
- **A new outbound data flow arrived with that work, and it is not disclosed.** When `EXPO_PUBLIC_GOOGLE_ROUTES_API_KEY` is set, `useTrafficEta` asks `fetchReferenceRouteEta` on every refresh regardless of local coverage (`src/hooks/useTrafficEta.ts:121-123`), which POSTs the whole encoded route geometry to `routes.googleapis.com` (`googleRouteEta.ts:6`, field mask `routes.duration,routes.staticDuration`) every 120 s while navigating. The privacy policy's third-party table lists Google only under Street View imagery (`docs/privacy-policy.md:93-108`); there is no toggle, and `.env.example:4` documents only the TomTom key.
- **Historical traffic now trusts thin evidence for up to a month.** `HISTORICAL_THIN_EVIDENCE_RATIO = 0.9` lets a row with `sampleCount: 1` and `probeSamples: 1` answer its cell, and `regularRows` still applies `HISTORICAL_MAX_AGE_DAYS = 31` to it (`src/models/trafficHistory.ts`, `src/services/traffic/trafficHistoryService.ts` `regularRows`). The asymmetry is deliberate; the retention window that goes with it was not reconsidered in the same commit.
- **The store artefact path is now scripted.** `cb8d716` added `scripts/render-store-hero.mjs` and `scripts/check-listing-assets.mjs` (metadata limits, exact screenshot slots, live URL checks) and wired the check into the `verify_listing` lane (`fastlane/Fastfile:494`, `:456-463`); `18a8e01` committed the hero PNGs (`screenshots/store/header-5244x2950.png`, `search-results-3840x1646.png`, `search-results-5244x2950.png`). iPad 13" cards are still 1 of 3 (`screenshots/out/ipad-01-explore.png`; `docs/app-store-submission.md:70-73`).
- **Live Activity versioning now flows through the config plugins.** `e98f0c6` versions the extension with the app instead of `0.1.0` (`plugins/withLiveActivities.js`, `plugins/native/PolarisMapsLiveActivity/Info.plist`) and `1900a89` makes Fastlane treat the generated plist as lane-owned. The working tree nevertheless carries an uncommitted `project.pbxproj` with a "Recovered References" group and `fileEncoding = 525260721385` values — an Xcode session rewrote generated state that the plugins do not reproduce.
- **Test volume grew, blocking power did not.** 369 test files now (was 367), four Jest configs exist at the root, and `package.json` still declares `test:e2e:ios` / `test:e2e:android` for a Detox harness with no `.detoxrc` and no `e2e/`.
- **Android is unchanged.** `startBackgroundNavSession` still returns early on non-iOS (`src/services/navigation/backgroundLocationTask.ts:128,193,210`), `app.json` still sets only `locationAlwaysAndWhenInUsePermission`, and `src/services/regions/downloadService.ts` still imports and calls `downloadRoutingGraphsForRegion` unconditionally while the Valhalla engine remains iOS-only (`plugins/withValhalla.js`; `src/native/valhalla/index.ts:33`).
- **1.0 is still cut in config and blocked on humans.** `app.json:5` is `version: "1.0"`; the remaining submission work is apex DNS, two iPad cards, the device archive and the manual submit (`docs/app-store-submission.md` § Remaining).

## Gaps and tensions

1. **The best ETA now depends on an undisclosed trip upload.** `useTrafficEta.ts:121` only short-circuits for TomTom; when a Google key exists the reference call runs on every 120 s window even at 100 % local coverage, and it sends the complete route geometry — effectively origin, destination and path — to Google. The privacy policy names Google only for Street View (`docs/privacy-policy.md:105`), the answers doc does not mention Routes at all, and no Settings control exists. A privacy-first product cannot have its headline number priced by an undeclared cloud call.
2. **The key that enables it is a bundle-inlined secret.** `googleRoutesApiKey` reads `EXPO_PUBLIC_GOOGLE_ROUTES_API_KEY` (`src/constants/config.ts:87`), and `EXPO_PUBLIC_*` is inlined at build time — the same reasoning that put commercial traffic keys under "Explicitly not doing" in run 2. A shipped key is extractable from the IPA and billable by anyone.
3. **One bad drive can define a cell for a month.** The newest traffic commit deliberately lets a single slow probe answer a 5 km × 30 min bucket; with `HISTORICAL_MAX_AGE_DAYS = 31` that row keeps answering for 31 days without ever consulting a provider (the cascade returns at the local-history tier). A one-off crash crawl becomes a month of phantom congestion on that weekday/hour.
4. **Verification debt is still the weakest link.** 369 specs cannot fail a release (`.github/workflows/ios-testflight.yml:208`), the declared e2e command cannot run, and the documents agents are told to trust still say the opposite of `ls`: `AGENTS.md:119` and `:159` call `jest.integration.config.js`, `jest.contract.config.js` and `jest.benchmark.config.js` missing (all four configs are at the root), and `docs/app-store-submission.md:86` still describes `ios/` as having no extension target while `ios/PolarisMapsLiveActivity/` builds (`404192f`).
5. **Generated native state and the plugins disagree.** The uncommitted `project.pbxproj` adds MapLibre/Valhalla framework references and a "Recovered References" group and rewrites `fileEncoding` to `525260721385`; none of that can be regenerated from `app.json` + `plugins/`. Whoever commits it commits Xcode's opinion, not the project's.
6. **The platform story is unchanged from run 2.** Guidance dies on Android screen-lock (R1) and Android still pays 1–2 GB per region for routing graphs it cannot load (R15) while `RegionGate` sells "offline maps, routing and local search" (`:111`).

## Proposed improvements

| ID  | Proposal                                               | Why                                                                                 | Size | Confidence | Status   |
| --- | ------------------------------------------------------ | ----------------------------------------------------------------------------------- | ---- | ---------- | -------- |
| R2  | Make both Google data paths explicit opt-in            | Street View is default-on and the new Routes reference is undisclosed and always-on | M    | high       | proposed |
| R15 | Stop promising offline routing on Android              | The download screen sells routing the platform cannot run, and pays 1–2 GB for it   | S    | high       | proposed |
| R16 | Let one-off traffic observations expire faster         | A single slow drive currently prices a cell for 31 days                             | S    | high       | proposed |
| R5  | Toll and ferry badges on route choices                 | Route-level metadata is already parsed and thrown away                              | S    | high       | proposed |
| R14 | Make the unit suite blocking again                     | 369 specs exist and CI ignores their result                                         | M    | medium     | proposed |
| R12 | Make the docs match the tree                           | Agents and contributors are steered by claims `ls` disproves                        | S    | high       | proposed |
| R1  | Android background navigation via a foreground service | Screen-lock kills guidance on a platform the README supports                        | L    | high       | proposed |
| R4  | Recent destinations and trip history                   | Uses the dead `route_history` table; every nav app has this                         | M    | high       | proposed |
| R6  | Contribution ledger and standing on the profile        | Makes "your phone is a node" measurable in-app                                      | M    | high       | proposed |
| R3  | Peer-reported closures steer the route                 | Turns signed incident data into a routing decision                                  | M    | medium     | proposed |
| R10 | Spoken maneuver announcements for screen-reader users  | No `AccessibilityInfo` announcement exists in navigation                            | S    | medium     | proposed |
| R11 | Restore the Detox e2e harness with one smoke spec      | The declared e2e command cannot run today                                           | S    | high       | proposed |
| R7  | On-device face/plate blur to re-enable P2P imagery     | The privacy-safe imagery path is off; only Mapillary works                          | L    | medium     | proposed |
| R8  | Share a live trip with peers over the mesh             | The one P2P feature users would feel daily                                          | L    | medium     | proposed |

### R2 — Make both Google data paths explicit opt-in

(Size M · confidence high · status proposed)

**Problem.** Two Google paths are on without a user decision. (a) Street View: `includeGoogle` defaults to on because it is computed as `query.includeGoogle !== false` (`src/services/imagery/streetViewService.ts:311`), so every panorama open fans out to Google alongside Panoramax and Mapillary, and `src/services/imagery/streetlevelService.ts:255` calls undocumented Google endpoints with no key and a spoofed browser UA; `docs/app-store-submission.md` § Remaining already flags the 5.2.1 content-rights exposure. (b) Traffic: `378ec20` made Google's Routes API the reference ETA, and `src/hooks/useTrafficEta.ts:121-123` calls it whenever a key is configured — even when 100 % of the route is locally covered — sending the whole encoded geometry to `routes.googleapis.com` every 120 s. The privacy policy lists Google only for imagery (`docs/privacy-policy.md:105`), the toggle does not exist, and `.env.example` never mentions the Routes key.

**Proposal.** Default both paths off and make each a named switch under Settings → Privacy, with copy stating what leaves the device. (a) Street View: `includeGoogle` defaults `false`; keep the Panoramax → Mapillary → Polaris order and the empty state that names the toggle. (b) Traffic reference: add `trafficReferenceProvider: 'off' | 'google' | 'tomtom'` (default `off`), and only call Google when it is `google` **and** `trafficMatchRatio` is below the existing 10 % coverage threshold, so a well-covered route never pays the call. Add the Routes row to the privacy table and the answers doc. Both switches get a sub-flag in `src/services/config/remoteConfig.ts` so either can be killed without a release. Do not add a bundled key as part of this PR; the ETA degrades to the local/TomTom path by design.

**Touch points.** `src/services/imagery/streetViewService.ts`, `src/services/imagery/streetlevelService.ts`, `src/hooks/useTrafficEta.ts`, `src/services/traffic/routeEtaReference.ts`, `src/components/settings/SettingsContent.tsx` (Privacy section), `src/components/settings/categoryCatalog.ts`, `src/stores/settingsStore.ts` (`PermissionPreferences`), `src/services/config/remoteConfig.ts`, `docs/privacy-policy.md`, `docs/app-store-privacy-answers.md`, `.env.example`, `__tests__/unit/` (defaults + flag interaction).

**Acceptance.** On a fresh install with both switches off, opening ten panoramas makes zero requests to a `streetlevel` host and navigating makes zero requests to `routes.googleapis.com` (fetch spy over a simulated trip); with Street View on, Google panos render with the existing `GOOGLE_ATTRIBUTION` string; with traffic reference on and `trafficMatchRatio ≥ 0.1`, the 120 s reference call is skipped; with it on and coverage sparse, one call is made and the ETA equals the reference floored at free flow. The unconfigured-key path stays inert. `etaSurfaceParity.test.tsx` still passes with the reference off.

**Risk.** Users in regions without Panoramax/Mapillary see an empty street-view layer, and ETA quality drops where the local mesh is thin. Both are the honest trade; compensate with explicit empty/quality states rather than silent blanks, keep the remote kill-switch, and note the revert path (flip the sub-flag) in the PR body.

### R15 — Stop promising offline routing on Android

(Size S · confidence high · status proposed)

**Problem.** `src/components/regions/RegionGate.tsx:111` promises "One download gives you offline maps, routing and local search for your area" and `:122` repeats "Offline maps, routing and search — no size limit", but the Valhalla engine exists only on iOS (`plugins/withValhalla.js` copies sources into `ios/`; `grep -rli valhalla android/app/src/main` returns nothing) and `src/native/valhalla/index.ts:33` sets `isAvailable = NativePolarisValhalla != null`. `src/services/regions/downloadService.ts` still calls `downloadRoutingGraphsForRegion` unconditionally (imported at `:30`), so an Android user downloads up to four routing graphs per region (`MAX_ROUTING_GRAPHS_PER_REGION`, `src/services/routing/routingGraphs.ts:44`) that can never load, and `RegionCard.tsx:75` reinforces the promise with a "Routing" size.

**Proposal.** Make the graph download conditional on the engine being present (`isAvailable()`), and make the region surface honest per platform: on Android show "Offline maps and search" with a one-line "offline routing arrives with a later release", hide the routing-size row, and record the skip reason through `routingGraphStatus.ts` so the routing badge can explain it. On iOS nothing changes. Do not delete graphs installed by earlier builds — leave `pruneUnusedRoutingGraphs()` to reclaim them.

**Touch points.** `src/services/regions/downloadService.ts`, `src/services/routing/routingGraphs.ts` (`downloadRoutingGraphsForRegion`), `src/services/routing/routingGraphStatus.ts`, `src/components/regions/RegionGate.tsx` (`:111`, `:122`), `src/components/regions/RegionCard.tsx` (`:75`), `app/regions/offline.tsx` (routing-size sum), `__tests__/unit/` (routing-graph selection tests already exist).

**Acceptance.** With the Valhalla module absent (simulated by `isAvailable === false`), downloading a region issues zero `map-data-*` routing-asset requests and the install result reports a skip reason; the gate and card copy no longer claim routing on that platform; on iOS the download set and copy are byte-identical to today. A test asserts the decision is module availability, not `Platform.OS`.

**Risk.** If Android Valhalla lands soon the copy change is wasted work; the gating change is not. Ensure `pruneUnusedRoutingGraphs` still reclaims graphs installed by earlier builds after the routing row is hidden.

### R16 — Let one-off traffic observations expire faster

(Size S · confidence high · status proposed)

**Problem.** `7e8d2dd` made the sample gate asymmetric on purpose: one probe-derived observation reporting real delay (`avgCongestionRatio ≤ HISTORICAL_THIN_EVIDENCE_RATIO`, `0.9`) answers its cell and prevents the provider call. But the retention window was not reconsidered — `regularRows` still admits any row newer than `HISTORICAL_MAX_AGE_DAYS = 31` (`src/services/traffic/trafficHistoryService.ts`), so a single accident crawl recorded on one Tuesday at 15:00 makes every Tuesday 15:00 for the next month report that jam, and because local-history answers first the provider is never asked. The logic that stops a lone _fast_ drive from erasing a jam has no counterpart for a lone _slow_ drive creating one.

**Proposal.** Add `THIN_EVIDENCE_MAX_AGE_DAYS` (start at 7) to `src/models/trafficHistory.ts` and apply it in `regularRows` only to rows below `HISTORICAL_MIN_SAMPLES`: a thin row answers within the short window, then stops answering until a second observation merges in and it crosses the sample gate, at which point the 31-day rule applies again. Keep the asymmetric ratio untouched, keep holiday rows on `HISTORICAL_MIN_SAMPLES_HOLIDAY = 1` with their own 400-day window, and expose the window through `TrafficHistoryOptions` for tests.

**Touch points.** `src/models/trafficHistory.ts`, `src/services/traffic/trafficHistoryService.ts` (`regularRows`, `TrafficHistoryOptions`), `src/services/traffic/README.md` (the retention table), `__tests__/unit/trafficHistoryService.test.ts` (fixtures with `sampleCount: 1` already exist).

**Acceptance.** Unit tests with an injected clock: a `sampleCount: 1` delayed row answers at day 0 and day 6, does not answer at day 9; after a second observation merges (`sampleCount: 2`, still below the regular gate) the row answers again at day 9 and at day 20; an expired thin row lets the cascade fall through, so `TrafficSourceBreakdown.providerRequests` becomes 1 where it was 0; a thin _fast_ row still never answers. No change to holiday behaviour (existing tests stay green).

**Risk.** Seven days may be short for a road driven weekly. Make the constant the single knob with a comment naming the trade, and do not touch the ratio — the commit's point (a real drive beats a provider cell) stays intact; only its shelf life shrinks.

### R5 — Toll and ferry badges on route choices

(Size S · confidence high · status proposed)

**Problem.** Both engines compute route-level `hasToll` and `hasFerry` (`src/services/routing/routingService.ts:603-604` from Valhalla, `src/services/routing/osrmClient.ts:246-260` from OSRM) and put them on the model (`src/models/route.ts:98-99`), yet no component reads them — the chooser shows time and distance and nothing about the toll road.

**Proposal.** Render a "Tolls" / "Ferry" chip on each alternative row in the route chooser and in the navigation ETA header, driven purely from the existing summary flags. No new fetch, no new provider. When "Avoid tolls" is on but the winning route still has `hasToll` (possible when every alternative tolls), say so explicitly instead of silently ignoring the preference.

**Touch points.** `src/components/map/FloatingSearchPanel.tsx` (alternative rows), `src/components/navigation/EtaDisplay.tsx`, `src/components/navigation/NavigationStepsList.tsx` (header line), `src/models/route.ts`, `src/constants/theme.ts` (chip tokens).

**Acceptance.** With a fixture route whose summary has `hasToll: true`, the chooser shows the chip and the accessibility label includes "has tolls"; a route with both flags shows both; a route with neither shows nothing; with `avoidTolls` on and a toll route winning, the chooser says the preference could not be honoured. A test asserts rendering derives from `route.summary` (no fetcher is called).

**Risk.** Route-level flags are coarse — a toll bridge on an otherwise free route reads as "Tolls". Label it "Includes tolls" rather than implying the whole route is charged.

### R14 — Make the unit suite blocking again

(Size M · confidence medium · status proposed)

**Problem.** CI runs the suite and then ignores the answer: `.github/workflows/ios-testflight.yml:203-208` labels the step "Run tests (advisory)" with `continue-on-error: true` and a comment blaming "jest transform config for ESM deps and unrelated unit failures". That was never fixed, so 369 spec files — the project's entire regression net — cannot fail a build. `jest.config.js` relies on `jest-expo`'s default `transformIgnorePatterns`, the usual cause of "Unexpected token 'export'" across `@noble/*`, `@atproto/*`, `multiformats` and `bare-*`.

**Proposal.** Split the suite into an explicit blocking unit project and the existing `jest.integration.config.js`, fix `transformIgnorePatterns` for the named ESM packages, and — for whatever genuinely fails after that — record the file and owner in one `testPathIgnorePatterns` block with a comment tying each to a tracking issue, rather than an open-ended `continue-on-error`. Then delete `continue-on-error` so a red unit test fails the job. Print `N passing / M quarantined` in the job summary; do not silently skip.

**Touch points.** `.github/workflows/ios-testflight.yml`, `jest.config.js`, `jest.integration.config.js`, `package.json`, `docs/development.md`, and the failing files under `__tests__/unit/`.

**Acceptance.** `pnpm test` exits 0 on a clean checkout; the CI step no longer carries `continue-on-error` and a deliberately broken assertion turns the job red (prove on a scratch branch, then revert); the job summary prints `N passing / M quarantined`; quarantined files are a named, shrinking list.

**Risk.** The exact failing set cannot be known without running the suite (this run executed nothing), so the first PR may be larger than it looks. If quarantine would swallow more than ~10 % of files, stop and treat the fix as its own multi-PR effort.

### R12 — Make the docs match the tree

(Size S · confidence high · status proposed)

**Problem.** The documents agents are told to trust are wrong in ways this run re-verified: `AGENTS.md:119` and `:159` still say `jest.integration.config.js`, `jest.contract.config.js` and `jest.benchmark.config.js` were "not present at the last audit" — all four configs are at the root; `docs/app-store-submission.md:86` still describes `ios/` as having no extension target while `ios/PolarisMapsLiveActivity/` builds (`404192f`, versioned by `e98f0c6`); `docs/architecture.md:135` still says the atproto role "was not established"; and `AGENTS.md:126` / `.env.example:4` omit `EXPO_PUBLIC_GOOGLE_ROUTES_API_KEY`, which `src/constants/config.ts:87` now reads.

**Proposal.** Re-verify each Known Unknown and each "Remaining" item with a command, correct or delete the stale ones, date the submission doc to the current HEAD, state the atproto/site.standard role in `docs/architecture.md`, and add the Routes key to the env documentation with one line on when it is inert. Add one line to `docs/development.md` on how to check a doc claim (`ls`, `git log -S`) so the next pass is cheap.

**Touch points.** `AGENTS.md`, `.env.example`, `docs/development.md`, `docs/architecture.md`, `docs/app-store-submission.md`, `README.md`.

**Acceptance.** Every claim in the touched sections is backed by a command whose output is pasted into the PR body and a reviewer can rerun; no section still describes a file as missing that `ls` finds; the env list matches what `src/constants/config.ts` reads.

**Risk.** Docs drift again immediately. Keep each claim in one place with a date rather than repeating status across three files.

### R1 — Android background navigation via a foreground service

(Size L · confidence high · status proposed)

**Problem.** Guidance is explicitly iOS-only. `startBackgroundNavSession` and its companions return before doing anything when `Platform.OS !== 'ios'` (`src/services/navigation/backgroundLocationTask.ts:128,193,210`), `app.json`'s `expo-location` block sets only `locationAlwaysAndWhenInUsePermission`, and the manifest carries `ACCESS_BACKGROUND_LOCATION` but no `FOREGROUND_SERVICE` / `FOREGROUND_SERVICE_LOCATION`. A user who locks the phone mid-route stops getting maneuvers.

**Proposal.** Add the Android half of the same session manager: declare `FOREGROUND_SERVICE` + `FOREGROUND_SERVICE_LOCATION` and the `location` service type through an Expo config plugin (not by hand-editing `android/`), enable `isAndroidBackgroundLocationEnabled` and `isAndroidForegroundServiceEnabled` for `expo-location` in `app.json`, create a low-importance "Navigation active" channel with an end-navigation action, and drop the iOS-only guards so `processFix` runs from the headless task on both platforms. Keep the zombie-session reconcile logic — it is why a headless relaunch does not loop.

**Touch points.** `src/services/navigation/backgroundLocationTask.ts`, `app.json`, a new `plugins/withAndroidNavigationService.js`, `src/stores/navigationStore.ts`, `src/services/tts/ttsService.ts` (audio focus so prompts duck music), `android/app/src/main/AndroidManifest.xml` (generated — verify, do not edit), `__tests__/unit/trackingService.test.ts`.

**Acceptance.** On a physical Android 14 device: start a route, press Home, lock the screen, drive 500 m — each maneuver is spoken, `currentManeuver` advances, the ongoing notification shows destination and ETA, and ending from the notification stops the service (`adb shell dumpsys activity services` shows no Polaris navigation service). A Jest test asserts the session-start decision is platform-symmetric (iOS and Android start; web does not).

**Risk.** Android 14 enforces foreground-service _type_ and `POST_NOTIFICATIONS`, and OEM battery managers still kill services. Document a "keep Polaris running" note rather than pretending it is universal. Do not attempt without a real device in the loop.

### R4 — Recent destinations and trip history

(Size M · confidence high · status proposed)

**Problem.** `route_history` exists in the schema (`src/services/database/init.ts:156`) with a matching model (`src/models/routeHistory.ts`) and is never written or read — no insert on navigation start, no repository, no screen. Search starts from query history (`searchHistoryService.ts`, last 10 selections), not from places actually navigated to, and a completed trip leaves no trace.

**Proposal.** Add `routeHistoryRepository.ts` (insert on `startNavigation`, keep 100 rows, trim by `created_at`) and surface it twice: the top five destinations in the empty search state, one tap to re-route with the stored mode, and a "Recent trips" section in Settings → General with per-row delete and "Clear all". Store geometry as-is (the column exists) so a row can redraw offline.

**Touch points.** new `src/services/navigation/routeHistoryRepository.ts`, `src/services/database/init.ts` (index on `created_at`), `src/stores/navigationStore.ts`, `src/components/map/FloatingSearchPanel.tsx`, `app/(tabs)/search.tsx`, `src/components/settings/SettingsContent.tsx`, `src/services/privacy/dataDeletionService.ts`.

**Acceptance.** Navigate to a place, force-quit, relaunch: the destination is the first recent and tapping it recomputes a route with the same mode. After 101 trips the oldest row is gone (`SELECT COUNT(*)` = 100). "Clear all" leaves zero rows and the deletion path removes them too. No network call on insert.

**Risk.** A history of destinations is sensitive. Local-only, covered by "Delete my data", excluded from diagnostics export, and named as local-only in the privacy text.

### R6 — Contribution ledger and standing on the profile

(Size M · confidence high · status proposed · absorbs former R9)

**Problem.** The strongest claim in the product — "your phone is a node" — has no in-app evidence. `publishBudget.ts` persists today's probe and profile publishes against hard caps and already exposes `remainingPublishBudget()` (`:174`); `seedDiagnostics.ts` keeps seeds, connections and availability (`getSeedSummary()`, `:145`); `reputationService.ts` computes a signature-verified score. `NodeDashboard.tsx` renders peers, feeds, data served, cache, uptime and regions — nothing about contribution — and `app/(tabs)/profile.tsx` says "reputation builds from contributions" without ever showing the number.

**Proposal.** One "Your contribution" card with two blocks. _Today_ (local-only, no network): probes published / budget, profiles published / budget, packs seeded and availability, announcements seen, reading the existing counters; show "quiet until tomorrow" when a budget is exhausted. _Standing_ (read-only, network): the computed reputation score, the three inputs that produce it, and the last five events with their effect, rendered "unavailable" — never zero — when the Gun peer is unreachable.

**Touch points.** `src/services/traffic/publishBudget.ts`, `src/services/sync/seedDiagnostics.ts`, `src/services/poi/reputationService.ts`, `src/models/reputation.ts`, `src/components/dashboard/NodeDashboard.tsx`, `src/components/dashboard/MetricCard.tsx`, `app/(tabs)/profile.tsx`, `__tests__/unit/` (new ledger test).

**Acceptance.** After a session with traffic telemetry on, the probe count matches the persisted `traffic.publish-budget.v1` state and resets at UTC midnight (injected clock via `__setBudgetStoreForTests`); exhausted budgets render the quiet state and the app still works. With a mocked Gun graph carrying two contributions and one confirmation the standing block renders the same score `computeReputationScore` returns; unreachable renders "unavailable"; a tampered record is ignored. The _Today_ block makes no network request.

**Risk.** Low numbers read as "not working" and a visible score invites gaming. Pair each metric with one line of meaning, never render zero as an error, and present standing as standing — no leaderboard, no percentile.

### R3 — Peer-reported closures steer the route

(Size M · confidence medium · status proposed)

**Problem.** Incident exchange already carries `road_closure` with a signed `ea` expiry (`src/services/traffic/incidentWire.ts`) and navigation announces it (`IncidentAheadBanner.tsx`). Routing never consults it: `computeRouteOnline` sends only `use_tolls` / `use_highways` / `use_ferry` (`src/services/routing/routingService.ts:529`), and `rerouteService.ts` reacts to congestion only.

**Proposal.** Add a pure `closureExclusions.ts` that takes live incidents plus the remaining route geometry and returns Valhalla `exclude_polygons` (a small box around each closure within N metres of the route, expiring with `ea`, capped at a handful). Thread an `excludePolygons` option through `computeRoute` for the Valhalla tiers only, and make `trackingService` offer a reroute — the dismissible pattern `FasterRouteBanner` already uses — when a fresh closure sits on the road ahead.

**Touch points.** new `src/services/traffic/closureExclusions.ts`, `src/services/routing/routingService.ts`, `src/services/routing/rerouteService.ts`, `src/services/navigation/trackingService.ts`, `src/native/valhalla/NativePolarisValhalla.ts`, `src/services/traffic/incidentExchangeService.ts`, `__tests__/unit/congestionAhead.test.ts` (sibling pattern).

**Acceptance.** Unit tests on the pure builder: a closure 40 m off-route is excluded, one 2 km off-route is not, an expired one is not, and more than the cap keeps the nearest. On device: report a closure on the active road from a second phone and within one refresh the navigation surface offers an alternative that does not cross it; declining keeps the route and does not re-prompt for that incident.

**Risk.** A malicious or stale closure could push traffic onto a worse road. Use reputation weighting, require a reporter threshold for exclusion (announce at any trust level, exclude only above one), and a hard TTL. If native Valhalla will not accept `exclude_polygons` through `valhalla-mobile`, scope the first PR to the online tiers behind `getRoutingTierState()`.

### R10 — Spoken maneuver announcements for screen-reader users

(Size S · confidence medium · status proposed)

**Problem.** Turn-by-turn is audio via `expo-speech`, but the UI never announces anything: there is no `AccessibilityInfo.announceForAccessibility` call anywhere in `src/` or `app/` (verified by grep; the only `AccessibilityInfo` use is reduced motion). A VoiceOver user who mutes voice guidance, or who joins mid-route, gets no maneuver information from the HUD.

**Proposal.** Announce each maneuver transition once — "In 300 feet, turn right onto Market Street" — from the existing maneuver index, not on every GPS fix; expose the HUD cluster as a single accessibility element with a composed label (next turn, distance, ETA, speed limit); add `accessibilityLiveRegion="polite"` to the arrival and faster-route banners.

**Touch points.** `src/components/navigation/NextTurnBanner.tsx`, `NavigationHud.tsx`, `SpeedCluster.tsx`, `ArrivalSummary.tsx`, `src/utils/navigationManeuvers.ts`, `__tests__/unit/accessibility.test.tsx`.

**Acceptance.** With VoiceOver on, a simulated route announces exactly one utterance per maneuver index change and none on distance-only updates; the HUD exposes one element whose label includes turn, distance and ETA; arrival announces once. Tests assert announcement counts against ten fixes across two maneuvers.

**Risk.** Duplicate speech when voice guidance is also on. Suppress announcements while `voiceGuidanceEnabled` and `expo-speech` is speaking; verify by ear on a device.

### R11 — Restore the Detox e2e harness with one smoke spec

(Size S · confidence high · status proposed)

**Problem.** `package.json:24-25` declares `test:e2e:ios` and `test:e2e:android` pointing at Detox configurations that do not exist: there is no `.detoxrc`, and no `e2e/` directory. The declared verification path is dead, while `.specify/memory/constitution.md` Principle II makes a real-runtime run the definition of done.

**Proposal.** Add a minimal `.detoxrc.js` matching the script names (`ios.sim.release`, `android.emu.release`), one spec that launches the app, waits for the map, searches "coffee", opens the first result and asserts the place card, and a `docs/development.md` section on building before testing. Keep it out of the blocking path — manual workflow or nightly.

**Touch points.** new `.detoxrc.js`, new `e2e/smoke.e2e.ts`, `package.json`, `docs/development.md`, optionally `.github/workflows/e2e-nightly.yml`.

**Acceptance.** `pnpm test:e2e:ios` runs the smoke spec green against an already-installed release simulator build; a deliberately broken selector makes it fail; the documented command reproduces from a clean checkout.

**Risk.** Detox on RN 0.86 + New Architecture is fragile. Time-box: if the harness cannot attach within one PR, ship the spec skeleton plus a documented manual checklist.

### R7 — On-device face/plate blur to re-enable P2P imagery

(Size L · confidence medium · status proposed)

**Problem.** Street-level imagery is a headline feature, but the P2P path is disabled by construction: `blurService.blurImage` only re-encodes and reports `blurred: false` (`src/services/imagery/blurService.ts:11-41`), and `uploadService.uploadImage` refuses to publish anything unblurred (`src/services/imagery/README.md:10`). The only working contributor path is Mapillary — a company — which inverts the pitch.

**Proposal.** Implement a real detector behind the existing `blurImage` interface: iOS Vision (`VNDetectFaceRectanglesRequest` plus a plate pass over `VNRecognizeTextRequest` regions filtered by aspect and character set) and Android ML Kit face detection, both in a frame processor / native module. Blur with a strong gaussian over padded regions, re-encode, and report `blurred: true` only when the detector actually ran. Keep the refusal in `uploadService` as the invariant.

**Touch points.** `src/services/imagery/blurService.ts`, `uploadService.ts`, `streetViewQueue.ts`, a new native module under `src/native/`, `plugins/` (pod/gradle dependency), `src/components/settings/StreetViewSettings.tsx`, `docs/privacy-policy.md`, `__tests__/unit/` (fixture-based).

**Acceptance.** Given a fixture image containing a face, `blurImage` returns `blurred: true` and the face region's variance drops past a measured threshold while the rest is unchanged within tolerance; a detector failure returns `blurred: false` and `uploadService` still refuses. End to end: two devices, one publishes, the other finds it by geohash, and the published bytes are verified blurred.

**Risk.** Detector recall on angled plates is the entire safety property; a false negative publishes an unblurred plate. Do not report `blurred: true` until a labelled fixture set passes at a stated threshold, and keep Mapillary as the default.

### R8 — Share a live trip with peers over the mesh

(Size L · confidence medium · status proposed)

**Problem.** Sharing today is a static text message (`Share.share` in `src/components/navigation/EtaDisplay.tsx`). There is no way to let someone watch your ETA, and no P2P feature a normal user would feel day to day — the mesh is otherwise invisible infrastructure.

**Proposal.** "Share trip" creates a random 32-byte invite secret, derives a Hyperswarm topic from `SHA-256("polaris-trip:" + secret)`, and publishes signed position/ETA packets every 5 s to peers on that topic only. No relay fallback, no persistence, no Nostr: when the last viewer disconnects or the 12-hour TTL expires, the topic dies. The invite is a deep link carrying the secret (`app.json` already registers `polaris-maps`); the viewer sees a read-only map with the traveller's puck, ETA and last-update age.

**Touch points.** new `src/services/navigation/tripShare.ts`, `src/services/sync/peerService.ts` (topic join helper), `src/services/identity/signing.ts`, `src/services/navigation/trackingService.ts`, `src/components/navigation/EtaDisplay.tsx`, new `app/trip/[invite].tsx`, `docs/scaling-p2p.md`.

**Acceptance.** Two devices: A shares, B opens the link, B sees A's ETA within 10 s and the puck moves; killing A's app stops updates and B shows "last seen 30 s ago" rather than a frozen position presented as live. A test asserts no trip-packet path reaches `nostrFallback`. A third device without the secret sees nothing.

**Risk.** Location sharing is the highest-abuse-risk feature in the app. The secret must never be guessable or logged, the viewer list visible and revocable, and it must be off by default with an explicit consent screen. Defer until R1 and R7 are done.

## Sequence

**Next 2 weeks (small, high confidence, closes a live privacy story)**

- R2 — Google data paths opt-in. Two undisclosed/default-on flows in one PR; the only item here that touches a compliance claim.
- R15 — Android offline-routing honesty. Stops a false promise and a wasted gigabyte per region.
- R16 — Thin-evidence expiry. Removes a month-long phantom jam the newest commit can create.
- R5 — Toll/ferry badges. Pure rendering of data already computed.
- R12 — Docs truth-up. Cheap, and the rest of this list cites these documents.

**Next 1–2 months (product depth)**

- R14 — Blocking unit suite. Everything after this is only as trustworthy as the suite.
- R1 — Android background navigation. Biggest user-visible defect on a supported platform; needs a device.
- R4 — Recents and trip history. Reuses an existing table; every competitor has it.
- R6 — Contribution ledger and standing. Cheapest way to make the P2P claim legible.
- R11 — Detox smoke. Restores the real-runtime path the constitution requires.
- R3 — Closures steer routing. First time peer data changes a decision rather than a banner.
- R10 — Screen-reader announcements. Small, and pairs with R1's audio work.

**Later (needs a design pass, an ML threshold or a device farm)**

- R7 — On-device blur. Blocked on a detector meeting a recall threshold; until then Mapillary remains the only path.
- R8 — Live trip sharing. Highest abuse risk; do it after Android parity and blur.

## Explicitly not doing

- **Running a Polaris backend, relay or tile CDN.** `docs/relay.md` and `docs/decisions/0001-desktop-relay-primary-seeder.md` make the relay community-hosted and locally budgeted; a first-party server would invalidate the premise and the privacy answers.
- **Analytics or crash SDKs.** `src/services/diagnostics/README.md` states diagnostics are manual-export only and crashes come from App Store Connect.
- **Accounts, passwords or a social graph.** Identity is a secp256k1 key in the secure enclave (`src/services/identity/README.md`); a login server would undo the "no accounts" claim and the 5.1.1(v) deletion story.
- **A reputation leaderboard or public ranking.** Reputation weights contributions, it does not compare people.
- **Android Auto in this cycle.** CarPlay is a substantial, separately hardened surface (`src/services/carplay/`, `plugins/withCarPlay.js`); there is no Android Auto project in the tree, and claiming parity before R1 would be premature.
- **Replacing MapLibre or the loopback tile server.** `backend/pmtiles.mjs` and the PMTiles unpack path are what make offline rendering work with zero third-party tile requests.
- **Shipping a commercial traffic key in the bundle.** `EXPO_PUBLIC_*` is inlined at build time and extractable from the IPA; R2 makes the reference an opt-in that works with a developer-supplied key, and the app degrades to free/P2P sources without one.
- **Finishing the App Store checklist from this list.** Apex DNS, the two missing iPad cards, the device archive and the manual submit are human tasks recorded in `docs/app-store-submission.md`.
- **Hand-fixing `ios/` project files.** `ios/` and `android/` are generated from `app.json` + `plugins/` (`AGENTS.md` § Safety Constraints); the uncommitted `pbxproj` churn is an Xcode artifact to discard, not to commit.

## Open questions

1. **Is Android a shipping target or a build target?** R1 is the top item if yes; if Android is aspirational, the honest fix is to say so in the README rather than ship a build that loses guidance on lock and sells offline routing it cannot run (R15 only makes the copy honest).
2. **Should the Google Routes reference ever ship with a key?** R2 assumes no bundled key. A key improves ETA quality but is extractable and billable by third parties; if the owner wants it, the decision is a licensing/cost one, and the toggle plus disclosure are still required.
3. **What exactly fails in `pnpm test` today?** R14 is scoped from a CI comment, not a run. One local `pnpm test` log would turn its size estimate into a number and might reveal real product bugs worth their own IDs.
4. **Was 1.0 actually submitted and accepted?** `docs/app-store-submission.md` says submission is manual and lists remaining human steps. This decides whether R2 is "before submission" or "next release".
5. **Should the two aim differently — reach or depth?** R1/R7/R8 are the only items that need a device, ML work or an abuse model; everything else is small enough to land in a week.
6. **Should `product-roadmap.md` be tracked in git?** It was committed in `f9cb3ed`, so continuity now survives a machine — but it is updated outside normal feature commits, so reviewers should expect roadmap-only commits.
7. **Is 240 probe publishes/day the right cap?** A long commute may exhaust it before evening; the number is a policy choice in `publishBudget.ts`, and R6 will make it visible.
8. **Does the uncommitted `project.pbxproj` hide a real build change?** It adds MapLibre/Valhalla framework references and a "Recovered References" group; if a needed framework link is only in that diff, a clean `expo prebuild` build would fail and the fix belongs in `plugins/`, not in the project file.

## Change log

| Date       | Run | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------- | --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-07 | 1   | Initial roadmap                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 2026-12-08 | 2   | No commits since run 1 (HEAD `a3443b7`); all items re-verified. Added R14 (blocking unit suite) and R15 (Android sells offline routing it cannot run). Merged R9 (reputation) into R6. Nothing shipped, nothing dropped.                                                                                                                                                                                                                                                                                                                                                                                    |
| 2026-12-09 | 3   | HEAD moved `a3443b7` → `7e8d2dd` (11 commits, 2026-12-08: traffic ETA unification `c26e761`/`3346d30`/`3232108`, Google reference `378ec20`, thin-evidence gate `7e8d2dd`, Live Activity versioning `e98f0c6`/`1900a89`, store hero + listing check `cb8d716`/`18a8e01`). No active proposal shipped — R2, R14, R15 re-verified unchanged. Expanded R2 to cover the new, default-on, undisclosed Google Routes reference path. Added R16 (thin-evidence traffic rows expire). Dropped R13 (localization: no target market named anywhere in the repo; largest mechanical diff for an unvalidated audience). |
