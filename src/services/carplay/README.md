# CarPlay Integration

CarPlay dashboard for navigation state, search, and maneuver display.

## Overview

The CarPlay manager bridges the app's navigation and search capabilities to the CarPlay interface:

1. **Navigation sync** — mirrors the phone's active navigation view to CarPlay in real time:
   - Maneuver card: display text (verbal-first), live distance countdown (bucketed tracking updates applied as in-place `updateEstimates`, never card rebuilds) plus a proportional live time-to-turn countdown, next-turn "Then" row, lane-guidance strip as the symbol-only second maneuver, maneuver symbols + 17.4 metadata
   - Trip bar: traffic-scaled remaining ETA exactly like the phone's `EtaDisplay` (full-route TomTom ETA × remaining-distance fraction), published on start and every update, tinted green/orange/red by the phone's overall route traffic color
   - Route choice: phone route-preview summary (`"26 min · 13.8 mi"` via `formatDistance`) so units/order match the phone; start payload also carries per-maneuver banner text so the first live update is flicker-free
   - Map: phone's resolved map style JSON (an explicit phone theme — Light/Dark — wins everywhere; `System` follows the **car's** light/dark content style while attached, falling back to the phone's system appearance; satellite preference, navigation focus while a trip is active) pushed on connect, on theme/style changes, and on trip start/end; heading-up pitched follow camera that pins the vehicle at a fixed fraction of the view height (so the puck and its halo clear CarPlay's floating trip/ETA bar on both the full-screen map and the shorter dashboard tile), with a native follow ticker that glides camera + puck between JS pushes so a locked phone's ≈1 Hz GPS stream still moves smoothly instead of jumping per fix; the ticker is a 30 Hz run-loop `Timer` with tight tolerance (0.004 s) rather than a `CADisplayLink`, because a display link follows a display's vsync and the phone's stops when it locks — exactly when the glide is needed; white-cased route line with live traffic-colored segments and zoom-interpolated widths matching the phone's `TrafficRouteLayer` (index ranges from `carPlayTrafficRanges.ts`, built on the same GeoJSON matcher), phone-parity 3D nav puck (the same map-plane glow/halo/shadow/arrow fill layers the phone's `MapView` renders, ported to Swift as `NavPuckGeometry`, scaled from the live map `metersPerPoint` so it stays phone-sized on CarPlay's `acrossDistance` follow camera) that swaps to an idle location dot when stopped with no active trip (like the phone's `UserLocation`), destination flag, and a MUTCD speed-limit badge (52×68 sign, 8pt labels, 24pt value — the full stacked plate the phone no longer shows, since the phone now renders the compact `SpeedCluster` sign instead)
   - Rerouting alert (`CPNavigationAlert`) shown/hidden only on `isRerouting`/`hasDeviated` transitions; teardown (`finishTrip`) only for sessions we started
   - Chrome: guidance banner tint matching the phone's `NextTurnBanner`, an auto-hidden navigation bar (Apple Maps-style full-bleed map), a mute navigation-bar button wired to the phone's `muted` state, a route-overview button (`mapViewHost.showRouteOverview()`), a **Recenter** button (bottom map button and navigation bar, so it stays reachable when the panning interface covers the upper controls), and an always-visible **End** map button while a trip is active (a red disc with a white ×, so the destructive action reads clearly; ends the session and emits `carPlayNavigationCancelled` so the phone stops too)
   - Multi-stop ETA card (iOS 27): with a trip active, tapping the trip/ETA tray opens CarPlay's multi-stop card (enabled via `mapTemplateShouldProvideMultiStopRouting`), whose two buttons are **Add Stop** (opens the CarPlay search template, whose result sheet already offers "Add Stop") and **Report** (opens the report grid)
   - Incident reporting: the CarPlay report grid (`CPGridTemplate`, types/labels mirroring the phone's `IncidentReportPanel`) reports at the live vehicle position by emitting `carPlayReportIncident` → JS `reportIncident` (the same signed P2P incident), with `resolveReportPosition` falling back from the native fix to the tracking position / cached GPS / phone viewport
   - Lane guidance: native `CPLaneGuidance` (17.4+, via `linkedLaneGuidance`/`currentLaneGuidance`) built from the phone's lane model, with the rasterized lane strip as a fallback on older systems; highway exit labels (`exitNumber`/`exitBranch`) feed `CPManeuver.highwayExitLabel`
   - Arrival: when the phone declares arrival, CarPlay shows a "You have arrived" card; **Done** ends the trip on both surfaces
   - Incidents: the nearest crowd-reported incident ahead is announced once per incident via a transient navigation alert (reuses `findIncidentsAhead`, mirrors `IncidentAheadBanner`), and all active incidents are drawn as the same circular per-type badges as `IncidentLayer`
2. **Other CarPlay surfaces** — the Dashboard (iOS 13.4+) always renders a second live map (same style/route/traffic/incidents as the main template) into its window — idle as well as navigating — so the Apple/Google-style split view shows the map beside the turn card and Now Playing; its Home/Work shortcut buttons start navigation to that favorite directly (like Apple Maps), including when the Dashboard scene is the only CarPlay scene attached. The instrument cluster (iOS 15.4+) mirrors the active navigation session's maneuvers with an idle caption. Scene roles + delegates are declared in `Info.plist` / `CarPlaySceneDelegate.swift`.
3. **Trip preview** — selecting a destination shows an Apple/Google-style preview with one `CPRouteChoice` per computed route (primary + up to two alternatives drawn grey on the map), with the map zoomed out to fit the entire route (inset so it clears the route-choice panel). Picking one and tapping **Go** emits `carPlayRouteStart`, and JS starts the matching phone-side navigation. An in-progress phone preview is mirrored on connect.
4. **Map interaction** — pan (rotary `panWith…` and touch `didUpdatePanGestureWithTranslation`), pinch-zoom, and rotate stop the follow camera and open the system panning interface; recentering (or dismissing the interface) snaps back to vehicle-follow. The recenter map-button icon reflects follow state. **Locate** asks JS for a fresh GPS fix (`carPlayLocateRequest` → `Location.getCurrentPositionAsync`, falling back to the phone viewport) and centers the idle map; on connect JS pushes the driver's position so the map never starts at the native host's `(0, 0)` default. When idle and stationary the follow camera is flat/north-up with the location dot; once the car starts moving (no active trip) the map switches to the same pitched, heading-up 3D view and nav puck used during navigation — on both the full-screen map and the Dashboard tile — and falls back to the flat dot when the car stops. During navigation it is always pitched heading-up.
5. **Search forwarding** — CarPlay search queries are routed through the shared staged pipeline (`createSearchSession` → `src/services/search/unifiedSearch.ts`): the local-only pass resolves in milliseconds for instant auto-suggest while typing, then the debounced full network merge replaces it. The immediate full-search bypass is reserved for when `setTimeout` may not fire — the app is not `active`, or a trip is running and the navigation screen's display-driven heartbeat is stale (the phone display sleeps) — and for a template **re-ask** (the same text arriving twice), which is how a locked phone still gets its network merge. Batches are tagged with the query they answer and a `final` flag, so the native template only completes on the batch that matches what the driver is typing — and it renders the pipeline's ranking verbatim (no substring re-filtering, so semantic matches like "coffee" → "Starbucks" survive). The native side never blanks the list for an unanswered or partially answered query: an empty _intermediate_ batch keeps the rows already on screen, a query that produced no answer at all is asked once more after 0.9 s, and **Submit** pushes the rows already on screen instead of an empty "No Results" list (only a final empty batch clears the list). Rows are rich: distance + brand/address subtitle and a category-tinted POI icon mirroring the phone's `getPoiCategory`. The search context carries the live viewport bounds and GPS fix (ranking parity), and selecting a result routes from the live navigation position / GPS fix rather than the panned map centre. The phone's **Pinned** (Home / Work / saved pins, colored circular icons) and **Recents** (search history) places are shown in a **floating overlay on the idle map** (`CPMapPanel`, iOS 27 — `mapTemplate.showPanel`), refreshed on connect and whenever favorites change, instead of sitting behind the search keyboard. Selecting a result (or a panel row) while idle starts that trip immediately — a head-unit destination pick is the trip, so there is no phone-side Go tap — while an active drive keeps the **Start Navigation** / **Add Stop** choice (adds an intermediate waypoint like the phone's add-destination panel). The pick is emitted only after any search/results template has popped back to the map, and the native manager holds a start that arrives mid-transition until the map template is presented (starting a guidance session on a template CarPlay isn't showing raised on the head unit). **Gas / EV charging / Fast food / Coffee** shortcuts (pushed from JS by `updateSearchShortcuts`, the same list the phone's add-stop panel shows as chips) sit **below** the Pinned/Recents rows in the empty search list and in an iOS 27 "Nearby" panel section; tapping one runs its category query through the same pipeline and pushes the results list, so a driver can add a stop in two taps. Tapping the keyboard's search button pushes the current results as a `CPListTemplate` — which leaves the search template and dismisses the keyboard so it stops covering the results — updated in place as later batches arrive
6. **Lifecycle management** — handles CarPlay connect/disconnect events and template state transitions; the connection is mirrored into `useCarPlayStore` so screens can react. Both `didDisconnect` delegate variants are implemented (navigation apps receive the window one), and a template scene that reconnects through a missed disconnect replaces the stale scene instead of leaving the new window blank. A 1 s watchdog re-asserts the CPWindow's map content and retries a style load that failed or stalled (a cold-launch fetch can be aborted while the phone app is suspended). A CarPlay cold launch (the phone app closed) starts React Native from the CarPlay scene itself — retaining a single bridge that the phone scene later adopts instead of starting a second one. The manager is then subscribed from the bundle entry (`bootCarPlay()` in `index.js`), **not** from a React effect: with no phone window the display link never ticks, so React passive effects and `setImmediate`/`InteractionManager` callbacks do not run until the phone window attaches. Bundle-evaluation runs regardless, so JS-backed features are live without opening the phone app.
7. **Phone companion** — while a navigation session is active on CarPlay, the phone screen (`app/(tabs)/navigation.tsx`) keeps a live route overview map (so an add-stop search zooms out to the options along the route, exactly like the phone-driven flow) with the turn-by-turn step list, next-stop + whole-trip ETA, and an add-stop search bar (`CarPlayNavigationCompanion`) in a sheet over it; disconnecting restores the normal phone navigation HUD

Native sources of truth live in `plugins/native/PolarisMaps/` (`PolarisCarPlay.swift`, `PolarisCarPlayMapView.swift`, `CarPlaySceneDelegate.swift`, `PolarisCarPlay-Bridging.m`) and are copied to `ios/PolarisMaps/` by `withCarPlay` on prebuild — keep both in sync.

## Files

| File                      | Description                                                                                                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `carPlayManager.ts`       | CarPlay integration manager. Syncs navigation state (maneuvers, ETA) to CarPlay templates, forwards search queries through the unified search pipeline, and handles connect/disconnect lifecycle. |
| `bootCarPlay.ts`          | Gates and starts CarPlay initialization from the JS bundle entry; respects onboarding consent.                                                                                                    |
| `carPlayDiag.ts`          | CarPlay diagnostic snapshot and interval counters (30 s logging interval); test reset/snapshot helpers.                                                                                           |
| `carPlayTrafficRanges.ts` | Builds traffic range payloads and a stable signature for CarPlay map overlays.                                                                                                                    |

## Background / locked-phone behavior

iOS suspends JS timers (and can suspend the whole app) when the phone is
locked or the screen is off, so any CarPlay-facing JS must avoid relying on
`setTimeout`/`setInterval` alone. The areas that need it:

- **Live position/countdown** — the navigation screen's interpolation loop is
  display-driven (`requestAnimationFrame`) and stops ticking when the phone
  display sleeps. `foregroundActivity.ts` tracks whether it is actually
  ticking; `processFix` publishes the live position/bearing/countdown whenever
  it is not. `AppState` cannot be used for this: with CarPlay attached the app
  stays `active` (the CarPlay scene keeps it foreground) while the phone
  screen is locked, which previously froze the CarPlay map at the lock-time
  position.
- **Map follow** — `syncMapCenter` flushes every fix immediately whenever the
  interpolation loop is not ticking, instead of using the foreground ~33 ms
  throttle. The native map host then glides camera + puck toward each new fix
  and **coasts past it at the fix's speed** (bounded dead-reckoning hold), so
  the locked phone's ≈1 Hz stream never stalls between fixes. The glide
  duration is forward-looking: an EMA of the inter-push interval (the expected
  gap to the next fix), floored/capped — the last observed gap says nothing
  about the next one, and using it made every jittery fix cadence read as a
  per-second jolt (burst-delivered fixes with `elapsed ≈ 0` snapped outright).
  Long gaps (> 3 s, i.e. a resumed-from-suspension push stream) still snap and
  relearn the cadence. JS publishes the clamped speed and a monotonic fix id
  with each atomic `setLiveState`; duplicate re-pushes of one fix are skipped
  before they reach the native glide. The ticker itself is a 30 Hz run-loop
  `Timer` with tight tolerance (0.004 s) rather than a `CADisplayLink`, because
  a display link follows a display's vsync and the phone's stops when it locks
  — exactly when the glide is needed (see `PolarisCarPlayMapView`
  `startFollowTimer`, `followAnimationTick`, `PolarisCarPlayMapView.swift:509-524`).
- **Search** — `onSearchQuery` normally uses `session.search()` (instant local
  pass + 200 ms debounced network merge), exactly like the phone. The immediate
  `submit()` path is taken only when `setTimeout` may not fire: the app is not
  `active`, or a trip is running and the display-driven heartbeat is stale (the
  phone display sleeps) — the heartbeat is deliberately NOT consulted with no
  trip active, because that loop never ticks while idle and treating it as
  "locked" ran a full multi-source network search on every keystroke. A repeated
  query (the native template re-asking because nothing answered) always runs the
  full pipeline immediately, which is what covers a locked phone whose debounce
  timer never fired. `AppState` cannot be used alone for any of this: with
  CarPlay attached it stays `active` while the phone screen is locked.
- **Search list resilience** — the native template keeps the last non-empty
  batch, ignores empty _intermediate_ batches (so a slow/staged query never
  blanks the list mid-word), re-asks once after 0.9 s when a query produced no
  answer at all, and pushes the rows already on screen on **Submit** rather than
  an empty "No Results" list. A failed search source no longer clears a
  populated list either (`onError` only reports an empty answer for a query that
  never produced rows).
- **Arrival auto-end** — `arrivalCoordinator` drives the 8 s grace period off
  the wall clock on each location fix, not just the timer, so a locked phone
  still ends the trip.
- **Traffic refresh** — `fixDrivenRefresh` runs the throttled traffic refresh
  and congestion check off each fix whenever the interpolation loop is not
  ticking, since the screen hook's 60 s interval cannot fire with the display
  asleep.

Known limitations while locked (intentional, to stay inside the iOS watchdog;
see `trackingService` / `backgroundLocationTask`): reroutes run but are
single-flight and backoff-guarded, and some presentation-only refreshes wait
for the foreground. On a cold launch from the CarPlay home screen the app
starts React Native from the CarPlay scene itself, with no phone window and no
phone app open (`AppDelegate.startReactNativeIfNeeded`), and subscribes the
manager at bundle load (`bootCarPlay()` in `index.js`) because React effects and
timers do not run until the phone window attaches. JS-backed features (search,
starting navigation, favorites) are therefore live without opening the phone.
Only the CarPlay _manager_ is booted there, though: the headless navigation
lifecycle (the shared tracking pipeline from `backgroundSessionCoordinator`, plus
voice prompts, arrival auto-end and fix-driven refresh) would otherwise be
subscribed only by the `app/_layout.tsx` effect, so a trip started from CarPlay on
a cold launch would draw the route but never track — the map stays fitted to the
whole route instead of following the car — until the phone app is opened and
navigation is restarted there. `bootNavigation()` boots it from the same bundle
entry (`index.js`, next to `bootCarPlay()`).

Until JS pushes the resolved style the native template shows its built-in
default style, and the phone scene adopts the already-started bridge instead
of starting a second one.

## Related Files

- [`src/services/search/unifiedSearch.ts`](../search/unifiedSearch.ts) — Search pipeline used for CarPlay queries
- [`src/stores/navigationStore.ts`](../../stores/navigationStore.ts) — Active route, maneuvers, ETA
- [`src/services/routing/routingService.ts`](../routing/routingService.ts) — Valhalla routing for CarPlay directions
