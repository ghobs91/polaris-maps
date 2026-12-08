# Polaris Maps — Product Roadmap

> Living document, refreshed daily by an automated analysis run.
> Last updated: 2026-12-08 · Run 2 · basis: `a3443b7` on `main`

## What this is

A prioritized, evidence-grounded list of what Polaris Maps should build next, written so each item can be handed to a coding agent as a single pull request. It is not a feature wish list: every proposal below points at a file or commit where the gap is visible today, and every one was checked against the tree so it does not duplicate something already shipped.

Scope of this run: `README.md`, `AGENTS.md`, `docs/` (architecture, scaling-p2p, relay, app-store-submission, privacy-policy), `app.json`, `package.json`, `jest.config.js`, the `.github/workflows/` set, `app/` and `src/` (navigation, routing, traffic, imagery, regions, privacy, diagnostics, dashboard), `plugins/`, and `git log` back to the last run. Priorities assume the project's stated constraints hold: no Polaris-operated backend, offline-first, privacy by default, App Store rules, and `.specify/memory/constitution.md`'s rule that a change is not done until it has been exercised in a real runtime.

## Where it stands today

- **No code moved between runs.** HEAD is still `a3443b7` ("fix(screenshots): reject per-slot folders with off-size files", 2026-12-06) — the same commit run 1 was based on. Everything below was re-verified against the tree, not carried over on trust.
- **The working tree is dirty at 1.0.** `git status` shows modified `ios/PolarisMaps.xcodeproj/project.pbxproj`, `ios/PolarisMaps/Info.plist` and `ios/PolarisMapsLiveActivity/Info.plist`, plus an untracked `product-roadmap.md`. Any claim about what 1.0 contains is therefore a claim about an uncommitted tree, not about `a3443b7`.
- **1.0 is cut in config and code-complete on the store side.** `app.json` carries `version: "1.0"`; `docs/app-store-submission.md` records the deployed site, the Captured CarPlay card (1920×720) and the scripted artefact gate (`0be0a92`, `e402b72`, `c0cc109`). What remains there is human work: apex DNS, two more iPad screenshots, the device archive, and the manual submission.
- **Five-tab native app, Expo SDK 57 / RN 0.86, MapLibre renderer.** `app/(tabs)/` holds map, navigation, search, places and profile; TypeScript strict; 73 runtime dependencies.
- **Routing is a four-tier cascade** — on-device Valhalla → OSRM → MapKit (iOS) → FOSSGIS Valhalla — with the winning tier and failure reasons exposed in developer mode (`src/services/routing/README.md`, `RoutingTierBadge.tsx`). Route alternatives are computed and rendered (`navigationStore.ts:59,127`, `FloatingSearchPanel.tsx:1668`).
- **Traffic is a six-tier cascade** with strict probe provenance, and the P2P layer is bounded: Hyperswarm geohash4 topics in a Bare worklet, Nostr (`20100`/`20101`) only with no swarm peer, per-device daily budgets in MMKV (`publishBudget.ts`: `PROBE_BUDGET_PER_DAY = 240`, `PROFILE_BUDGET_PER_DAY = 60`).
- **Offline packs ship four mirror origins** with resumable deltas and signed manifests; every region download also pulls up to four Valhalla graphs (`routingGraphs.ts:44`, `downloadService.ts:30`).
- **CarPlay is deep and Live Activities exist.** `ios/PolarisMapsLiveActivity/NavigationLiveActivity.swift` is on disk and builds as its own target (`404192f`), which the submission doc has not caught up with.
- **Privacy surface is unusually complete**: signed kill-switch config, bounded redacted diagnostics with manual export only (`src/services/diagnostics/README.md`), review report/block/filter (`c313abd`), and a real local-data deletion path that closes the DB, wipes MMKV, keychain keys and the user-content directories (`src/services/privacy/dataDeletionService.ts`).
- **367 test files, and CI still ignores them.** 337 unit specs and 26 integration specs exist; `.github/workflows/ios-testflight.yml:203-208` runs `pnpm test` with `continue-on-error: true` and a comment explaining that the suite has "pre-existing failures (jest transform config for ESM deps and unrelated unit failures)".

## Gaps and tensions

1. **Android guidance dies when the screen locks.** `src/services/navigation/backgroundLocationTask.ts` returns early on every non-iOS path (`:128`, `:193`, `:210`); `app.json`'s Android block never enables a foreground service and `android/app/src/main/AndroidManifest.xml` declares `ACCESS_BACKGROUND_LOCATION` but no `FOREGROUND_SERVICE*`. `openspec/changes/add-background-navigation-ios/proposal.md` says this out loud: "iOS only for this change… Android's foreground-service wiring is deferred." The README still badges Android 7+.
2. **Android is promised offline routing it structurally cannot do.** `src/components/regions/RegionGate.tsx:111` tells the user "One download gives you offline maps, routing and local search for your area", and `routingGraphs.ts` installs graphs with no platform gate (`downloadService.ts:30` calls it unconditionally). But `grep -rli valhalla android/app/src/main` returns nothing — the Valhalla engine is iOS-only (`plugins/withValhalla.js` copies sources into `ios/` only), so on Android each region pack downloads 1–2 GB of routing graphs that `isAvailable === false` (`src/native/valhalla/index.ts:33`) can never load.
3. **The app computes far more than it uses or shows.** Signed `road_closure` incidents are exchanged, drawn and announced but never reach a routing decision (the only costing inputs are `use_tolls`/`use_highways`/`use_ferry`, `routingService.ts:527`). `hasToll`/`hasFerry` are parsed by two engines into `src/models/route.ts:98-99` and read by no component. `route_history` is created at `src/services/database/init.ts:156` with a model and zero reads or writes. And the mesh's own counters — `remainingPublishBudget()` (`publishBudget.ts:174`), `getSeedSummary()` (`seedDiagnostics.ts:145`), the reputation score — are rendered nowhere: `NodeDashboard.tsx` shows peers, feeds, data served, cache, uptime and regions only.
4. **Verification debt contradicts the project's own bar.** The unit suite cannot block a release (`.github/workflows/ios-testflight.yml:208`), `package.json` declares `test:e2e:ios`/`test:e2e:android` for a Detox harness that does not exist (no `.detoxrc`, no `e2e/`), and the documents agents are told to trust are stale: `AGENTS.md` → Known Unknowns still calls `jest.integration.config.js`, `jest.contract.config.js` and `jest.benchmark.config.js` missing (all three are at the repo root), `docs/app-store-submission.md` § Remaining 5 still says `ios/` has no widget extension target, and `docs/architecture.md:135` still says the atproto role "was not established".
5. **The privacy story has one documented exception that ships on by default.** `streetViewService.ts:311` computes `includeGoogle = query.includeGoogle !== false`, `streetlevelService.ts` calls Google's undocumented `streetlevel` endpoints with no key and a spoofed browser UA (`:255`), and no Settings control exists (`grep` for `streetViewGoogle` returns nothing). `docs/app-store-submission.md` § Remaining 7 already calls this a 5.2.1 content-rights exposure on the same screen as the "no corporate cloud" pitch.
6. **The remaining 1.0 work is human-only.** `docs/app-store-submission.md` § Remaining is apex DNS, two iPad screenshots, a device archive and the manual submit — none of which a coding agent can do. Engineering capacity is therefore free to move to the next release, but the roadmap should not spend it on store polish that is blocked elsewhere.

## Proposed improvements

| ID  | Proposal                                               | Why                                                                               | Size | Confidence | Status   |
| --- | ------------------------------------------------------ | --------------------------------------------------------------------------------- | ---- | ---------- | -------- |
| R2  | Make Google Street View an explicit opt-in             | Removes a live 5.2.1 content-rights exposure from a default path                  | S    | high       | proposed |
| R15 | Stop promising offline routing on Android              | The download screen sells routing the platform cannot run, and pays 1–2 GB for it | S    | high       | proposed |
| R5  | Toll and ferry badges on route choices                 | Route-level metadata is already parsed and thrown away                            | S    | high       | proposed |
| R14 | Make the unit suite blocking again                     | 367 specs exist and CI ignores their result                                       | M    | medium     | proposed |
| R12 | Make the docs match the tree                           | Agents and contributors are steered by claims `ls` disproves                      | S    | high       | proposed |
| R1  | Android background navigation via a foreground service | Screen-lock kills guidance on a platform the README supports                      | L    | high       | proposed |
| R4  | Recent destinations and trip history                   | Uses the dead `route_history` table; every nav app has this                       | M    | high       | proposed |
| R6  | Contribution ledger and standing on the profile        | Makes "your phone is a node" measurable in-app (absorbs former R9)                | M    | high       | proposed |
| R11 | Restore the Detox e2e harness with one smoke spec      | The declared e2e command cannot run today                                         | S    | high       | proposed |
| R3  | Peer-reported closures steer the route                 | Turns signed incident data into a routing decision                                | M    | medium     | proposed |
| R10 | Spoken maneuver announcements for screen-reader users  | No `AccessibilityInfo` announcement exists in navigation                          | S    | medium     | proposed |
| R7  | On-device face/plate blur to re-enable P2P imagery     | The privacy-safe imagery path is off; only Mapillary works                        | L    | medium     | proposed |
| R8  | Share a live trip with peers over the mesh             | The one P2P feature users would feel daily                                        | L    | medium     | proposed |
| R13 | Localization scaffolding plus one non-English locale   | Every string is an inline literal; labels and TTS are already locale-aware        | L    | medium     | proposed |

### R1 — Android background navigation via a foreground service

(Size L · confidence high · status proposed)

**Problem.** Guidance is explicitly iOS-only. `startBackgroundNavSession` and its companions return before doing anything when `Platform.OS !== 'ios'` (`src/services/navigation/backgroundLocationTask.ts:128,193,210`), `app.json`'s `expo-location` block sets only `locationAlwaysAndWhenInUsePermission`, and the manifest carries `ACCESS_BACKGROUND_LOCATION` but no `FOREGROUND_SERVICE` / `FOREGROUND_SERVICE_LOCATION`. A user who locks the phone mid-route stops getting maneuvers — and expo-location's Android background delivery needs a foreground service with a visible notification, which is not declared.

**Proposal.** Add the Android half of the same session manager: declare `FOREGROUND_SERVICE` + `FOREGROUND_SERVICE_LOCATION` and the `location` service type through an Expo config plugin (not by hand-editing `android/`), enable `isAndroidBackgroundLocationEnabled` and `isAndroidForegroundServiceEnabled` for `expo-location` in `app.json`, create a low-importance "Navigation active" notification channel with an end-navigation action, and drop the iOS-only guards so `processFix` runs from the headless task on both platforms. Keep the existing zombie-session reconcile logic intact — it is why a headless relaunch does not loop.

**Touch points.** `src/services/navigation/backgroundLocationTask.ts`, `app.json`, a new `plugins/withAndroidNavigationService.js`, `src/stores/navigationStore.ts` (start/stop), `src/services/tts/ttsService.ts` (audio focus so prompts duck music), `android/app/src/main/AndroidManifest.xml` (generated — verify, do not edit), `__tests__/unit/trackingService.test.ts`.

**Acceptance.** On a physical Android 14 device: start a route, press Home, lock the screen, drive 500 m — each maneuver is spoken, `currentManeuver` advances, the ongoing notification shows destination and ETA, and ending navigation from the notification stops the service (`adb shell dumpsys activity services` shows no Polaris navigation service). A Jest test asserts the session-start decision is platform-symmetric (iOS and Android both start; web does not).

**Risk.** Android 14 enforces foreground-service _type_ declaration and `POST_NOTIFICATIONS`, and OEM battery managers still kill services. Document a "keep Polaris running" note rather than pretending it is universal. Largest item here; do not attempt without a real device in the loop.

### R2 — Make Google Street View an explicit opt-in

(Size S · confidence high · status proposed)

**Problem.** `streetViewService.ts:311` defaults `includeGoogle` to on, so every street-view open fans out to Google alongside Panoramax and Mapillary (the function's own docblock says "Google Street View panoramas come first"). `streetlevelService.ts` reaches undocumented Google endpoints with no key and a spoofed user agent (`:255`). The submission checklist already calls this a 5.2.1 / content-rights risk, and there is no Settings control to turn it off.

**Proposal.** Default `includeGoogle` to `false`; expose a "Google Street View" switch under Settings → Camera & imagery stating what it is and who receives the request; gate it behind a new `streetViewGoogle` sub-flag in `src/services/config/remoteConfig.ts` so it can be killed without a release; keep the Panoramax → Mapillary → Polaris order unchanged. Update the privacy answers and the review notes to say Google coverage is user-enabled.

**Touch points.** `src/services/imagery/streetViewService.ts`, `src/services/imagery/streetlevelService.ts`, `src/services/config/remoteConfig.ts`, `src/stores/settingsStore.ts`, `src/components/settings/SettingsContent.tsx`, `src/components/settings/categoryCatalog.ts`, `docs/app-store-privacy-answers.md`.

**Acceptance.** On a fresh install with the toggle off, no request to a `streetlevel` host is made while opening ten street-view panos (fetch spy, plus no `streetlevel` entry in the diagnostics log); Panoramax/Mapillary panos still render with attribution; with the toggle on, Google panos render with the existing `GOOGLE_ATTRIBUTION` string. Unit tests cover the default-off decision and the flag interaction.

**Risk.** Users in regions with no Panoramax/Mapillary coverage see an empty street-view layer. Compensate with an explicit empty state naming the toggle, not a silent blank.

### R3 — Peer-reported closures steer the route

(Size M · confidence medium · status proposed)

**Problem.** Incident exchange already carries `road_closure` with a signed `ea` (expiry) field (`src/services/traffic/incidentWire.ts`) and navigation announces it (`IncidentAheadBanner.tsx`). Routing never consults it: `computeRouteOnline` sends only `use_tolls` / `use_highways` / `use_ferry` (`routingService.ts:527`), and `rerouteService.ts` reacts to congestion only.

**Proposal.** Add a pure `closureExclusions.ts` that takes live incidents plus the remaining route geometry and returns Valhalla `exclude_polygons` (a small box around each closure within N metres of the route, expiring with `ea`, capped at a handful). Thread an `excludePolygons` option through `computeRoute` for the Valhalla tiers only (OSRM and MapKit take no exclusion), and make `trackingService` offer a reroute — the dismissible pattern `FasterRouteBanner` already uses, never a silent swap — when a fresh closure sits on the road ahead.

**Touch points.** new `src/services/traffic/closureExclusions.ts`, `src/services/routing/routingService.ts`, `src/services/routing/rerouteService.ts`, `src/services/navigation/trackingService.ts`, `src/native/valhalla/NativePolarisValhalla.ts`, `src/services/traffic/incidentExchangeService.ts`, `__tests__/unit/congestionAhead.test.ts` (sibling pattern).

**Acceptance.** Unit tests on the pure builder: a closure 40 m off-route is excluded, one 2 km off-route is not, an expired one is not, and more than the cap keeps the nearest. On device: report a closure on the active road from a second phone and within one refresh the navigation surface offers an alternative that does not cross it; declining keeps the route and does not re-prompt for that incident.

**Risk.** A malicious or stale closure could push traffic onto a worse road. Mitigate with the existing reputation weighting, a minimum reporter threshold for exclusion (announce at any trust level, exclude only above one), and a hard TTL. If native Valhalla will not accept `exclude_polygons` through `valhalla-mobile`, scope the first PR to the online tiers and gate on `getRoutingTierState()`.

### R4 — Recent destinations and trip history

(Size M · confidence high · status proposed)

**Problem.** `route_history` exists in the schema (`src/services/database/init.ts:156`) with a matching model (`src/models/routeHistory.ts`) and is never written or read — no insert on navigation start, no repository, no screen. The search panel starts from query history (`searchHistoryService.ts`, last 10 selections), not from places actually navigated to, and a completed trip leaves no trace.

**Proposal.** Add `routeHistoryRepository.ts` (insert on `startNavigation`, keep 100 rows, trim by `created_at`) and surface it twice: the top five destinations in the empty search state, one tap to re-route with the stored mode, and a "Recent trips" section in Settings → General with per-row delete and "Clear all". Store geometry as-is (the column exists) so a row can redraw offline.

**Touch points.** new `src/services/navigation/routeHistoryRepository.ts`, `src/services/database/init.ts` (index on `created_at`), `src/stores/navigationStore.ts`, `src/components/map/FloatingSearchPanel.tsx`, `app/(tabs)/search.tsx`, `src/components/settings/SettingsContent.tsx`, `src/services/privacy/dataDeletionService.ts` (assert the table is emptied).

**Acceptance.** Navigate to a place, force-quit, relaunch: the destination is the first recent and tapping it recomputes a route with the same mode. After 101 trips the oldest row is gone (`SELECT COUNT(*)` = 100). "Clear all" leaves zero rows, and the deletion path removes them too (test asserts zero after deletion). No network call on insert.

**Risk.** A history of destinations is sensitive. It stays local-only, is covered by "Delete my data", is excluded from diagnostics export, and must be named as local-only in the privacy policy text.

### R5 — Toll and ferry badges on route choices

(Size S · confidence high · status proposed)

**Problem.** Both engines compute route-level `hasToll` and `hasFerry` (`routingService.ts:603-604` from Valhalla, `osrmClient.ts:246-260,294-295` from OSRM) and put them on the model (`src/models/route.ts:98-99`), yet no component reads them — the chooser shows time and distance and nothing about the toll road.

**Proposal.** Render a "Tolls" / "Ferry" chip on each alternative row in the route chooser and in the navigation ETA header, driven purely from the existing summary flags. No new fetch, no new provider. When "Avoid tolls" is on but the winning route still has `hasToll` (possible when every alternative tolls), say so explicitly instead of silently ignoring the preference.

**Touch points.** `src/components/map/FloatingSearchPanel.tsx` (alternative rows, ~`:2451`), `src/components/navigation/EtaDisplay.tsx`, `src/components/navigation/NavigationStepsList.tsx` (header line), `src/models/route.ts`, `src/constants/theme.ts` (chip tokens).

**Acceptance.** With a fixture route whose summary has `hasToll: true`, the chooser shows the chip and the accessibility label includes "has tolls"; a route with both flags shows both; a route with neither shows nothing. A test asserts the rendering derives from `route.summary` (no fetcher is called) and that screen readers announce the chip.

**Risk.** Route-level flags are coarse — a toll bridge on an otherwise free route reads as "Tolls". Label it "Includes tolls" rather than implying the whole route is charged.

### R6 — Contribution ledger and standing on the profile

(Size M · confidence high · status proposed · absorbs former R9)

**Problem.** The strongest claim in the product — "your phone is a node" — has no in-app evidence. `publishBudget.ts` persists today's probe and profile publishes against hard caps and already exposes `remainingPublishBudget()` (`:174`); `seedDiagnostics.ts` keeps seeds, connections and availability (`getSeedSummary()`, `:145`); `reputationService.ts` computes a signature-verified score fed by `editService.ts` and `attestationService.ts`. `NodeDashboard.tsx` renders peers, feeds, data served, cache, uptime and regions — nothing about contribution — and `app/(tabs)/profile.tsx` says "reputation builds from contributions" without ever showing the number.

**Proposal.** One "Your contribution" card with two blocks. _Today_ (local-only, no network): probes published / budget, profiles published / budget, packs seeded and seed availability, announcements seen, reading the existing counters; show "quiet until tomorrow" when a budget is exhausted so the cap reads as a design choice. _Standing_ (read-only, network): the computed reputation score, the three inputs that produce it, and the last five recorded events with their effect, rendered as "unavailable" — never zero — when the Gun peer is unreachable.

**Touch points.** `src/services/traffic/publishBudget.ts` (export a read-only snapshot), `src/services/sync/seedDiagnostics.ts`, `src/services/poi/reputationService.ts`, `src/models/reputation.ts`, `src/components/dashboard/NodeDashboard.tsx`, `src/components/dashboard/MetricCard.tsx`, `app/(tabs)/profile.tsx`, `__tests__/unit/` (new ledger test).

**Acceptance.** After a session with traffic telemetry on, the card's probe count matches the persisted `traffic.publish-budget.v1` state and resets at UTC midnight (injected clock — `__setBudgetStoreForTests` already allows it); with budgets exhausted the row says so and the app still works. With a mocked Gun graph carrying two contributions and one confirmation the standing block renders the same score `computeReputationScore` returns and lists both events; with the graph unreachable it renders "unavailable"; a tampered record is ignored. The _Today_ block makes no network request.

**Risk.** Low numbers read as "not working", and a visible score invites gaming. Pair each metric with one line of meaning, never render a zero as an error, and present standing as standing — no leaderboard, no percentile.

### R7 — On-device face/plate blur to re-enable P2P imagery

(Size L · confidence medium · status proposed)

**Problem.** Street-level imagery is a headline feature, but the P2P path is disabled by construction: `blurService.blurImage` only re-encodes and reports `blurred: false`, and `uploadService.uploadImage` refuses to publish anything unblurred (`src/services/imagery/README.md:10`). The only working contributor path is Mapillary — a company — which inverts the pitch. The blur claim was removed from user-facing copy (`7d596c1`), so the feature is honest but inert.

**Proposal.** Implement a real detector behind the existing `blurImage` interface: iOS Vision (`VNDetectFaceRectanglesRequest` plus a plate pass over `VNRecognizeTextRequest` regions heuristically filtered by aspect and character set) and Android ML Kit face detection, both in a frame processor / native module so the JS thread is untouched. Blur with a strong gaussian over padded regions, re-encode, and report `blurred: true` only when the detector actually ran. Keep the refusal in `uploadService` as the invariant — never publish on a false `blurred` flag.

**Touch points.** `src/services/imagery/blurService.ts`, `src/services/imagery/uploadService.ts`, `src/services/imagery/streetViewQueue.ts`, a new native module under `src/native/`, `plugins/` (pod/gradle dependency), `src/components/settings/StreetViewSettings.tsx`, `docs/privacy-policy.md`, `__tests__/unit/` (fixture-based).

**Acceptance.** Given a fixture image containing a face, `blurImage` returns `blurred: true` and the face region's variance drops past a measured threshold while the rest of the image is unchanged within tolerance; given a detector failure it returns `blurred: false` and `uploadService` still refuses. End to end: two devices, one publishes a capture, the other finds it by geohash, and the published bytes are verified blurred.

**Risk.** Detector recall on angled plates is the entire safety property; a false negative publishes an unblurred plate. Do not report `blurred: true` until a labelled fixture set (faces, plates, neither) passes at a stated threshold, and keep Mapillary as the default path.

### R8 — Share a live trip with peers over the mesh

(Size L · confidence medium · status proposed)

**Problem.** Sharing today is a static text message (`Share.share` in `src/components/navigation/EtaDisplay.tsx:203`). There is no way to let someone watch your ETA, and no P2P feature a normal user would feel day to day — the mesh is otherwise invisible infrastructure.

**Proposal.** "Share trip" creates a random 32-byte invite secret, derives a Hyperswarm topic from `SHA-256("polaris-trip:" + secret)`, and publishes signed position/ETA packets every 5 s to peers on that topic only. No relay fallback, no persistence, no Nostr: when the last viewer disconnects or the 12-hour TTL expires, the topic dies. The invite is a deep link carrying the secret (`app.json` already registers the `polaris-maps` scheme); the viewer sees a read-only map with the traveller's puck, ETA and last-update age.

**Touch points.** new `src/services/navigation/tripShare.ts`, `src/services/sync/peerService.ts` (topic join helper), `src/services/identity/signing.ts` (packet signing), `src/services/navigation/trackingService.ts` (5 s cadence), `src/components/navigation/EtaDisplay.tsx`, new `app/trip/[invite].tsx`, `docs/scaling-p2p.md` (this path must never touch a relay).

**Acceptance.** Two devices: A shares, B opens the link, B sees A's ETA within 10 s and the puck moves as A drives; killing A's app stops updates and B shows "last seen 30 s ago" rather than a frozen position presented as live. A test asserts no trip-packet path reaches `nostrFallback`. A third device without the secret sees nothing on the same topic space.

**Risk.** Location sharing is the highest-abuse-risk feature in the app. The secret must never be guessable or logged, the viewer list must be visible and revocable, and it must be off by default with an explicit consent screen. Defer until R1 and R7 are done.

### R10 — Spoken maneuver announcements for screen-reader users

(Size S · confidence medium · status proposed)

**Problem.** Turn-by-turn is audio via `expo-speech`, but the UI itself never announces anything: there is no `AccessibilityInfo.announceForAccessibility` call anywhere in `src/` or `app/` (verified by grep; the only `AccessibilityInfo` use is reduced motion). A VoiceOver user who mutes voice guidance, or who joins mid-route, gets no maneuver information from the HUD — the banner text changes silently.

**Proposal.** Announce each maneuver transition once — "In 300 feet, turn right onto Market Street" — from the existing maneuver index, not on every GPS fix; expose the HUD cluster as a single accessibility element with a composed label (next turn, distance, ETA, speed limit); add `accessibilityLiveRegion="polite"` to the arrival and faster-route banners so they are not silent state changes.

**Touch points.** `src/components/navigation/NextTurnBanner.tsx`, `src/components/navigation/NavigationHud.tsx`, `src/components/navigation/SpeedCluster.tsx` (which already composes a partial label), `src/components/navigation/ArrivalSummary.tsx`, `src/utils/navigationManeuvers.ts`, `__tests__/unit/accessibility.test.tsx`.

**Acceptance.** With VoiceOver on, a simulated route announces exactly one utterance per maneuver index change and none on distance-only updates; the HUD exposes one element whose label includes turn, distance and ETA; arrival announces once. Tests assert announcement counts against a fixture of ten fixes across two maneuvers.

**Risk.** Duplicate speech when voice guidance is also on. Suppress announcements while `voiceGuidanceEnabled` and `expo-speech` is speaking; verify by ear on a device — this cannot be signed off from tests alone.

### R11 — Restore the Detox e2e harness with one smoke spec

(Size S · confidence high · status proposed)

**Problem.** `package.json` declares `test:e2e:ios` and `test:e2e:android` pointing at Detox configurations that do not exist: there is no `.detoxrc`, and no `e2e/` directory anywhere in the tree. The declared verification path is dead, while `.specify/memory/constitution.md` Principle II makes a real-runtime run the definition of done.

**Proposal.** Add a minimal `.detoxrc.js` matching the script names (`ios.sim.release`, `android.emu.release`), one spec that launches the app, waits for the map, searches "coffee", opens the first result and asserts the place card, and a `docs/development.md` section on building before testing (the repo already builds through Fastlane). Keep it out of the blocking path — manual workflow or nightly — so a simulator flake cannot block a release.

**Touch points.** new `.detoxrc.js`, new `e2e/smoke.e2e.ts`, `package.json`, `docs/development.md`, optionally `.github/workflows/e2e-nightly.yml`.

**Acceptance.** `pnpm test:e2e:ios` builds nothing itself and runs the smoke spec green against an already-installed release simulator build; a deliberately broken selector makes it fail (proving it is not a no-op); the documented command reproduces it from a clean checkout.

**Risk.** Detox on RN 0.86 + New Architecture is fragile. Time-box it: if the harness cannot attach within one PR, ship the spec skeleton plus a documented manual checklist instead of a half-working command.

### R12 — Make the docs match the tree

(Size S · confidence high · status proposed)

**Problem.** The documents agents are told to trust are wrong in ways this run re-verified: `AGENTS.md` → Known Unknowns says `jest.integration.config.js`, `jest.contract.config.js` and `jest.benchmark.config.js` were "not present at the last audit" (all three exist at the root, and `docs/architecture.md:136` repeats it); `docs/app-store-submission.md` § Remaining 5 says `ios/` has no widget extension target while `ios/PolarisMapsLiveActivity/` exists and builds (`404192f`); `docs/architecture.md:135` still says the atproto role "was not established" though `f577467` moved reviews to Mangrove and Bluesky is now optional linking; the README tech-stack table still lists Expo 52 against `package.json`'s 57.

**Proposal.** Re-verify each Known Unknown and each "Remaining" item with a command, correct or delete the stale ones, date the submission doc to the current HEAD, and state the atproto/site.standard role in `docs/architecture.md`. Add one line to `docs/development.md` on how to check a doc claim (`ls`, `git log -S`) so the next pass is cheap.

**Touch points.** `AGENTS.md`, `docs/development.md`, `docs/architecture.md`, `docs/app-store-submission.md`, `README.md`.

**Acceptance.** Every claim in the touched sections is backed by a command whose output is pasted into the PR body and a reviewer can rerun; no section still describes a file as missing that `ls` finds; the README table matches `package.json`'s actual versions.

**Risk.** Docs drift again immediately. Keep each claim in one place with a date rather than repeating status across three files.

### R13 — Localization scaffolding plus one non-English locale

(Size L · confidence medium · status proposed)

**Problem.** There is no i18n layer at all: no `i18n`/`i18next` dependency and no `useTranslation` (grep is empty), and user-facing strings are inline literals across `app/` and `src/components/` — the settings rows in `SettingsContent.tsx`, the whole onboarding flow, and the region gate copy. Meanwhile the map already knows label languages (`src/services/map/labelLanguage.ts`) and TTS takes a BCP-47 tag (`src/services/tts/ttsService.ts:55`): the data layer is ready and the UI is not.

**Proposal.** Add a typed dictionary (`en` authoritative, `t('nav.nextTurn', { street })` with compile-time key checking, no runtime library), extract navigation, settings and onboarding first, default to the device locale with an override in Settings → General, and ship one locale (Spanish) as proof. Leave POI/provider content alone — that is data, not UI copy.

**Touch points.** new `src/i18n/` (`index.ts`, `en.ts`, `es.ts`, `useT.ts`), `app/onboarding/`, `src/components/onboarding/OnboardingFlow.tsx`, `src/components/settings/SettingsContent.tsx`, `src/components/settings/categoryCatalog.ts`, `src/components/navigation/*`, `src/services/tts/ttsService.ts` (pass the selected locale).

**Acceptance.** A test asserts key parity between `en` and `es` and that every key used in the three surfaces exists; with the device set to Spanish the onboarding and settings render Spanish and the TTS prompt uses an `es-*` tag; the override back to English takes effect without a relaunch; `pnpm typecheck` catches a misspelled key.

**Risk.** Largest mechanical diff in this list and easy to half-finish. Land scaffolding plus one surface per PR, keep `en` authoritative, and do not translate strings carrying legal meaning without review.

### R14 — Make the unit suite blocking again

(Size M · confidence medium · status proposed)

**Problem.** CI runs the suite and then ignores the answer: `.github/workflows/ios-testflight.yml:203-208` labels the step "Run tests (advisory)" with `continue-on-error: true` and the comment "Test suite has pre-existing failures (jest transform config for ESM deps and unrelated unit failures). Make this advisory so the build pipeline can still produce TestFlight builds. Fix the suite separately." That was never fixed, so 367 spec files — the project's entire regression net — cannot fail a build. `jest.config.js` relies on `jest-expo`'s default `transformIgnorePatterns`, which is the usual cause of "Unexpected token 'export'" across `@noble/*`, `@atproto/*`, `multiformats` and `bare-*`.

**Proposal.** Split the suite into an explicit blocking unit project and the existing `jest.integration.config.js`, fix `transformIgnorePatterns` for the named ESM packages, and — for whatever genuinely fails after that — record the file and owner in one `testPathIgnorePatterns` block with a comment tying each to a tracking issue, rather than an open-ended `continue-on-error`. Then delete `continue-on-error` so a red unit test fails the job. Do not silently skip the quarantined files: print the count in the job summary.

**Touch points.** `.github/workflows/ios-testflight.yml`, `jest.config.js`, `jest.integration.config.js`, `package.json`, `docs/development.md` (how to run the split), and the failing files under `__tests__/unit/`.

**Acceptance.** `pnpm test` exits 0 on a clean checkout; the CI step no longer carries `continue-on-error` and a deliberately broken assertion turns the job red (prove it in a scratch branch, then revert); the job summary prints `N passing / M quarantined`; quarantined files are a named, shrinking list, not a glob.

**Risk.** The exact failing set cannot be known without running the suite (this run did not execute anything), so the first PR may be larger than it looks. If quarantine swallows more than ~10 % of files, stop and treat the fix as its own multi-PR effort rather than shipping a green job that tests little.

### R15 — Stop promising offline routing on Android

(Size S · confidence high · status proposed)

**Problem.** `src/components/regions/RegionGate.tsx:111` promises "One download gives you offline maps, routing and local search for your area" and `:122` repeats "Offline maps, routing and search — no size limit", but the Valhalla engine exists only on iOS (`plugins/withValhalla.js` copies sources into `ios/`; `grep -rli valhalla android/app/src/main` returns nothing) and `src/native/valhalla/index.ts:33` sets `isAvailable = NativePolarisValhalla != null`. `downloadService.ts:30` still calls `downloadRoutingGraphsForRegion` unconditionally, so an Android user downloads up to four routing graphs per region (`MAX_ROUTING_GRAPHS_PER_REGION`, `routingGraphs.ts:44`) — hundreds of megabytes to a couple of gigabytes — that can never load. `RegionCard.tsx:75` then reports a "Routing" size, reinforcing the promise.

**Proposal.** Make the graph download conditional on the engine being present (`isAvailable()`), and make the region surface honest per platform: on Android, show "Offline maps and search" with a one-line "offline routing arrives with a later release", keep the routing-size row hidden, and record the skip reason through `routingGraphStatus.ts` so the routing badge can explain it. On iOS nothing changes. Do not delete already-installed graphs on upgrade — leave `pruneUnusedRoutingGraphs()` to reclaim them.

**Touch points.** `src/services/routing/routingGraphs.ts` (`downloadRoutingGraphsForRegion`, `:350`), `src/services/regions/downloadService.ts` (`:30`), `src/services/routing/routingGraphStatus.ts`, `src/components/regions/RegionGate.tsx` (`:111`), `src/components/regions/RegionCard.tsx` (`:75`), `app/regions/offline.tsx` (`:91`, which sums `routingSizeBytes`), `__tests__/unit/` (routing-graph selection tests already exist).

**Acceptance.** With the Valhalla module absent (the Android path, simulated in Jest by `isAvailable === false`), downloading a region issues zero `map-data-*` routing-asset requests and the returned install result reports a skip reason; the region card and gate copy no longer claim routing on that platform; on iOS the download set and the copy are byte-identical to today. A test asserts the gate is decided by module availability, not by `Platform.OS` (so an eventual Android engine needs no copy change).

**Risk.** If Android Valhalla is planned imminently (nothing in `openspec/changes/` says so — `add-background-navigation-ios` is explicit about iOS-only), the copy change is wasted work; the gating change is not. If the skip also hides the routing row, ensure `pruneUnusedRoutingGraphs` still reclaims graphs installed by earlier builds.

## Sequence

**Next 2 weeks (small, high confidence, unblocks the store story)**

- R2 — Street View opt-in. A live compliance exposure on a default path; smallest diff here.
- R15 — Android offline-routing honesty. Stops a false promise and a wasted gigabyte per region.
- R5 — Toll/ferry badges. Pure rendering of data already computed.
- R14 — Blocking unit suite. Everything after this is only as trustworthy as the suite.
- R12 — Docs truth-up. Cheap, and the next four items all cite these documents.

**Next 1–2 months (product depth)**

- R1 — Android background navigation. Biggest user-visible defect on a supported platform; needs a device.
- R4 — Recents and trip history. Reuses an existing table; every competitor has it.
- R6 — Contribution ledger and standing. Cheapest way to make the P2P claim legible.
- R11 — Detox smoke. Restores the real-runtime path the constitution requires.
- R3 — Closures steer routing. First time peer data changes a decision rather than a banner.
- R10 — Screen-reader announcements. Small, and pairs with R1's audio work.

**Later (needs a design pass, a licence decision or a device farm)**

- R7 — On-device blur. Blocked on a detector meeting a recall threshold; until then Mapillary remains the only path.
- R8 — Live trip sharing. Highest abuse risk; do it after Android parity and blur.
- R13 — Localization. Do it when there is a target market, not speculatively.

## Explicitly not doing

- **Running a Polaris backend, relay or tile CDN.** `docs/relay.md` and `docs/decisions/0001-desktop-relay-primary-seeder.md` make the relay community-hosted and locally budgeted; a first-party server would invalidate the premise and the privacy answers.
- **Analytics or crash SDKs.** `src/services/diagnostics/README.md` states diagnostics are manual-export only and crashes come from App Store Connect; adding Firebase/Crashlytics/Sentry would break that contract and the privacy manifest.
- **Accounts, passwords or a social graph.** Identity is a secp256k1 key in the secure enclave (`src/services/identity/README.md`); a login server would undo the "no accounts" claim and the 5.1.1(v) deletion story.
- **A reputation leaderboard or public ranking.** Reputation weights contributions, it does not compare people; a ranking needs identity exposure the model avoids.
- **Android Auto in this cycle.** CarPlay is a substantial, separately hardened surface (`src/services/carplay/`, `plugins/withCarPlay.js`); there is no Android Auto project in the tree, and claiming parity before R1 lands would be premature.
- **Replacing MapLibre or the loopback tile server.** `backend/pmtiles.mjs` and the PMTiles unpack path are what make offline rendering work with zero third-party tile requests.
- **Shipping commercial traffic keys in the repo.** `EXPO_PUBLIC_*` values are inlined at bundle time; the app degrades to free/P2P sources without them, and a bundled shared key is both a cost and a licence problem.
- **Finishing the App Store checklist from this list.** Apex DNS, the two missing iPad cards, the device archive and the manual submit are human tasks recorded in `docs/app-store-submission.md`; they are tracked there, not here.

## Open questions

1. **Is Android a shipping target or a build target?** R1 is the top item if yes; if Android is aspirational, the honest fix is to say so in the README rather than ship a build that loses guidance on lock and sells offline routing it cannot run (R15 only makes the copy honest, not the platform complete).
2. **Was 1.0 actually submitted and accepted?** `docs/app-store-submission.md` says submission is manual and lists remaining human steps; `cf93608` only sets the version. This decides whether R2 is "before submission" or "next release".
3. **Google Street View: license, keep as opt-in, or drop?** R2 assumes opt-in; a licensing decision would turn it into a provider swap.
4. **What exactly fails in `pnpm test` today?** R14 is scoped from a CI comment, not a run. A single local `pnpm test` log would turn its size estimate from a guess into a number, and might reveal one or two real product bugs worth their own IDs.
5. **Should the two aim differently — reach or depth?** R1/R7/R8/R13 are the only items that need a device, ML work or a market decision; everything else is small enough to land in a week. If capacity is one agent, the small tier finishes in under two weeks.
6. **Should `product-roadmap.md` be tracked in git?** It is untracked today (`git ls-files` returns nothing, `git check-ignore` returns nothing), so continuity lives on one machine and every "what changed since last run" claim depends on that file surviving.
7. **Is 240 probe publishes/day the right cap?** A long commute may exhaust it before the evening; the number is a policy choice in `publishBudget.ts`, not a measurement — and R6 will make it visible, which will invite the question.

## Change log

| Date       | Run | Change                                                                                                                                                                                                                                                                                                                                                            |
| ---------- | --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-12-07 | 1   | Initial roadmap                                                                                                                                                                                                                                                                                                                                                   |
| 2026-12-08 | 2   | No commits landed since run 1 (HEAD unchanged at `a3443b7`); every item re-verified against the tree. Added R14 (blocking unit suite, from the advisory CI step) and R15 (Android sells offline routing it cannot run). Merged R9 (reputation) into R6 as its _Standing_ block — same profile surface, same services, one card. Nothing shipped, nothing dropped. |
