import fs from 'node:fs';
import path from 'node:path';

const repoRoot = path.resolve(__dirname, '../..');

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

describe('CarPlay iOS configuration', () => {
  it('keeps CarPlay scene registration while explicitly re-signing simulator builds with CarPlay entitlements', () => {
    const infoPlist = readRepoFile('ios/PolarisMaps/Info.plist');
    const packageJson = readRepoFile('package.json');
    const installScript = readRepoFile('scripts/install-carplay-simulator.sh');
    const resignScript = readRepoFile('scripts/resign-carplay-simulator-app.sh');
    const doctorScript = readRepoFile('scripts/doctor-carplay-simulator.sh');
    const scheme = readRepoFile(
      'ios/PolarisMaps.xcodeproj/xcshareddata/xcschemes/PolarisMaps.xcscheme',
    );
    const xcodeProject = readRepoFile('ios/PolarisMaps.xcodeproj/project.pbxproj');
    const simulatorEntitlements = readRepoFile(
      'ios/PolarisMaps/PolarisMaps.SimulatorCarPlay.entitlements',
    );
    const debugEntitlements = readRepoFile('ios/PolarisMaps/PolarisMaps.Debug.entitlements');
    const releaseEntitlements = readRepoFile('ios/PolarisMaps/PolarisMaps.entitlements');

    expect(infoPlist).toContain('<key>UISupportsCarPlay</key>');
    expect(infoPlist).toContain('CPTemplateApplicationSceneSessionRoleApplication');
    expect(infoPlist).toContain('CarPlaySceneDelegate');
    // Dashboard + instrument-cluster scenes (iOS 13.4 / 15.4).
    expect(infoPlist).toContain('CPTemplateApplicationDashboardSceneSessionRoleApplication');
    // Apple's opt-in for the Dashboard split view; without it the system keeps
    // showing Apple Maps instead of this app's navigation map.
    expect(infoPlist).toContain('<key>CPSupportsDashboardNavigationScene</key>');
    expect(infoPlist).toContain(
      'CPTemplateApplicationInstrumentClusterSceneSessionRoleApplication',
    );
    expect(infoPlist).toContain('CarPlayDashboardSceneDelegate');
    expect(infoPlist).toContain('CarPlayInstrumentClusterSceneDelegate');
    const appDelegate = readRepoFile('ios/PolarisMaps/AppDelegate.swift');
    expect(appDelegate).toContain('CarPlayDashboardSceneDelegate');
    expect(appDelegate).toContain('CarPlayInstrumentClusterSceneDelegate');

    expect(packageJson).toContain('"carplay:sim": "sh scripts/install-carplay-simulator.sh"');
    expect(packageJson).toContain(
      '"carplay:resign": "CARPLAY_SKIP_BUILD=1 sh scripts/install-carplay-simulator.sh"',
    );
    expect(packageJson).toContain('"carplay:doctor": "sh scripts/doctor-carplay-simulator.sh"');
    expect(installScript).toContain(
      'DERIVED_DATA_PATH="$IOS_DIR/build/carplay-simulator-derived-data"',
    );
    expect(installScript).toContain(
      'RESIGN_SCRIPT="$ROOT_DIR/scripts/resign-carplay-simulator-app.sh"',
    );
    expect(installScript).toContain('APP_IDENTIFIER_KEY="application-identifier"');
    expect(installScript).toContain('CARPLAY_SKIP_BUILD');
    expect(installScript).toContain('find_latest_simulator_app()');
    expect(installScript).toContain('has_carplay_entitlement()');
    expect(installScript).toContain('has_application_identifier_entitlement()');
    expect(installScript).toContain('needs_resign=0');
    expect(installScript).toContain('xcrun simctl bootstatus "$DEVICE_ID" -b');
    expect(installScript).toContain('"$RESIGN_SCRIPT" "$APP_PATH"');
    expect(installScript).toContain('xcrun simctl install "$DEVICE_ID" "$APP_PATH"');
    expect(installScript).toContain('xcrun simctl get_app_container "$DEVICE_ID" "$BUNDLE_ID"');

    expect(resignScript).toContain('MERGED_ENTITLEMENTS_PATH');
    expect(resignScript).toContain('APP_IDENTIFIER_KEY="application-identifier"');
    expect(resignScript).toContain('/usr/libexec/PlistBuddy');
    expect(resignScript).toContain('Delete :$APP_IDENTIFIER_KEY');
    expect(resignScript).toContain('codesign --force --sign - --entitlements');
    expect(resignScript).toContain('com.apple.developer.carplay-maps');
    expect(resignScript).toContain('com.apple.developer.carplay-navigation');

    expect(doctorScript).toContain('CarPlay simulator diagnosis');
    expect(doctorScript).toContain('application-identifier');
    expect(doctorScript).toContain('SBMainWorkspace');
    expect(doctorScript).toContain('CPTemplateApplicationSceneSessionRoleApplication');
    expect(doctorScript).toContain('pnpm carplay:resign or pnpm carplay:sim');
    // CarPlay Simulator eligibility: sign with a Development profile that grants
    // carplay-maps, falling back to ad-hoc stripping when none is installed.
    const profileSignScript = readRepoFile('scripts/sign-carplay-simulator-app-with-profile.sh');
    expect(installScript).toContain('SIGN_WITH_PROFILE_SCRIPT');
    expect(installScript).toContain('sign-carplay-simulator-app-with-profile.sh');
    expect(profileSignScript).toContain('com.apple.developer.carplay-maps');
    expect(profileSignScript).toContain('get-task-allow');
    expect(profileSignScript).toContain('embedded.mobileprovision');
    expect(profileSignScript).toContain('CARPLAY_PROVISIONING_PROFILE');
    expect(resignScript).toContain('embedded.mobileprovision');
    expect(doctorScript).toContain('has_embedded_profile');

    expect(scheme).not.toContain('Re-sign CarPlay simulator app');
    expect(scheme).not.toContain('resign-carplay-simulator-app.sh');

    expect(xcodeProject).toContain('CarPlaySceneDelegate.swift in Sources');
    expect(xcodeProject).toContain('PolarisCarPlay.swift in Sources');
    expect(xcodeProject).toContain('PolarisCarPlay-Bridging.m in Sources');
    expect(xcodeProject).toContain(
      '"CODE_SIGN_ENTITLEMENTS[sdk=iphonesimulator*]" = PolarisMaps/PolarisMaps.SimulatorCarPlay.entitlements;',
    );
    expect(xcodeProject).toContain('app-Simulated.xcent');
    const workaroundPhaseReferences =
      xcodeProject.match(/\/\* Remove signature files \(Xcode workaround\) \*\//g) ?? [];
    expect(workaroundPhaseReferences).toHaveLength(2);

    expect(simulatorEntitlements).not.toContain(
      '<key>com.apple.developer.carplay-navigation</key>',
    );
    expect(simulatorEntitlements).not.toContain('<key>com.apple.developer.carplay-maps</key>');
    // Device builds carry carplay-maps: this App ID's "CarPlay Navigation"
    // capability is provisioned by Apple as the carplay-maps entitlement, so a
    // generated App Store profile for the bundle id grants carplay-maps and
    // NOT carplay-navigation. Requesting the latter fails code signing.
    expect(debugEntitlements).toContain('<key>com.apple.developer.carplay-maps</key>');
    expect(debugEntitlements).not.toContain('<key>com.apple.developer.carplay-navigation</key>');
    expect(releaseEntitlements).toContain('<key>com.apple.developer.carplay-maps</key>');
    expect(releaseEntitlements).not.toContain('<key>com.apple.developer.carplay-navigation</key>');
  });

  it('buffers CarPlay scene state until the React Native module attaches', () => {
    const sceneDelegate = readRepoFile('ios/PolarisMaps/CarPlaySceneDelegate.swift');
    const nativeModule = readRepoFile('ios/PolarisMaps/PolarisCarPlay.swift');

    expect(sceneDelegate).toContain('PolarisCarPlay.sceneDidConnect');
    expect(sceneDelegate).toContain('PolarisCarPlay.sceneDidDisconnect');
    expect(nativeModule).toContain('private static var pendingInterfaceController');
    expect(nativeModule).toContain('private static var isSceneConnected = false');
    expect(nativeModule).toContain('attachPendingSceneIfNeeded()');
    expect(nativeModule).toContain('resolve(Self.isAnySceneConnected)');
  });

  it('treats the CarPlay Dashboard scene as a connection of its own', () => {
    // The Dashboard scene can be the only CarPlay scene attached (and can
    // outlive the full-screen template scene). Its Home/Work shortcut buttons
    // are JS-driven, so a Dashboard-only session must reach `carPlayConnected`
    // and still be able to start navigation without a `CPMapTemplate`.
    for (const root of ['plugins/native/PolarisMaps', 'ios/PolarisMaps']) {
      const nativeModule = readRepoFile(`${root}/PolarisCarPlay.swift`);
      expect(nativeModule).toContain('private static var isDashboardSceneConnected = false');
      expect(nativeModule).toContain('Self.publishSceneConnectionIfNeeded()');
      expect(nativeModule).toContain('Self.publishSceneDisconnectionIfNeeded()');
      expect(nativeModule).toContain('resolve(Self.isAnySceneConnected)');
      // Dashboard map survives a template-scene disconnect; the trip start no
      // longer requires a template, and a navigation session is only started
      // for a trip that is actually on screen.
      expect(nativeModule).toContain('func detachTemplateScene()');
      expect(nativeModule).toContain('if let template = mapTemplate,');
    }
  });

  it('attaches the buffered CarPlay scene on the main thread', () => {
    // startObserving/init run on RN bridge queues; activating UIKit templates
    // off-main raises and aborts the process (SIGABRT on CarPlay connect).
    const nativeModule = readRepoFile('ios/PolarisMaps/PolarisCarPlay.swift');

    expect(nativeModule).toContain('Thread.isMainThread');
    expect(nativeModule).toContain(
      'DispatchQueue.main.async { Self.attachPendingSceneIfNeeded() }',
    );
  });

  it('keeps staged search results connected to the CarPlay completion handler', () => {
    const nativeModule = readRepoFile('plugins/native/PolarisMaps/PolarisCarPlay.swift');

    expect(nativeModule).toContain('private var pendingSearchCompletion');
    expect(nativeModule).toContain('finishPendingSearch()');
    // Staged batches are scoped to the query the driver is typing.
    expect(nativeModule).toContain(
      'func replaceSearchResults(_ items: [CarPlaySearchItem], query: String, isFinal: Bool)',
    );
    // The first non-empty batch completes early (local-first); the final batch
    // completes again so the full ranked list replaces the partial one.
    expect(nativeModule).toContain('completion(makeSearchListItems(from: items))');
    expect(nativeModule).toContain('if isFinal {');
    expect(nativeModule).toContain('pendingSearchCompletion = completionHandler');
    expect(nativeModule).toContain('completionHandler: @escaping ([CPListItem]) -> Void');
    // No client-side substring re-filtering of the ranked pipeline results.
    expect(nativeModule).not.toContain('listItems(for searchText');
  });

  it('never blanks the search list for an unanswered or partially answered query', () => {
    for (const root of ['plugins/native/PolarisMaps', 'ios/PolarisMaps']) {
      const nativeModule = readRepoFile(`${root}/PolarisCarPlay.swift`);
      // An empty intermediate batch keeps the rows already on screen instead of
      // clearing the list mid-query (only a non-empty or final batch replaces it).
      expect(nativeModule).toContain('private var lastNonEmptySearchItems');
      expect(nativeModule).toContain('searchItems = lastNonEmptySearchItems');
      // Submit pushes what is on screen, not an empty "No Results" list, when
      // the batch for the submitted text has not landed yet.
      expect(nativeModule).toContain('if searchItems.isEmpty && !lastNonEmptySearchItems.isEmpty');
      // A query that produced no answer at all is asked again: the debounced
      // network merge cannot run while iOS has the JS timers frozen.
      expect(nativeModule).toContain('private var searchReaskTimer');
      expect(nativeModule).toContain('emitSearchQuery(self.activeSearchText)');
    }
  });

  it('buffers a search query typed before the RN module attaches', () => {
    // A cold launch from the CarPlay home screen can run the native template
    // with no React Native module, when `emit` is a no-op. A query typed then
    // must not be dropped.
    for (const root of ['plugins/native/PolarisMaps', 'ios/PolarisMaps']) {
      const nativeModule = readRepoFile(`${root}/PolarisCarPlay.swift`);
      expect(nativeModule).toContain('private static var pendingSearchQuery');
      expect(nativeModule).toContain('pendingSearchQuery = query');
      // Replayed right after carPlayConnected, so JS's connected flag is set.
      expect(nativeModule).toContain('if let query = pendingSearchQuery');
      expect(nativeModule).toContain('emit("searchQuery", ["query": query])');
    }
  });

  it('keeps the committed ios/ CarPlay sources in sync with the plugin sources', () => {
    // CI builds ios/ without running prebuild, so withCarPlay's copy step is
    // bypassed: both copies must be identical by hand.
    for (const file of [
      'PolarisCarPlay.swift',
      'PolarisCarPlayMapView.swift',
      'CarPlaySceneDelegate.swift',
      'AppDelegate.swift',
    ]) {
      expect(readRepoFile(`ios/PolarisMaps/${file}`)).toBe(
        readRepoFile(`plugins/native/PolarisMaps/${file}`),
      );
    }
  });

  it('declares every emitted CarPlay event in supportedEvents', () => {
    // RCTEventEmitter throws when JS subscribes to an event that isn't listed
    // in supportedEvents(); this catches a missing declaration at test time.
    for (const root of ['plugins/native/PolarisMaps', 'ios/PolarisMaps']) {
      const nativeModule = readRepoFile(`${root}/PolarisCarPlay.swift`);
      const supportedStart = nativeModule.indexOf(
        'return [',
        nativeModule.indexOf('supportedEvents'),
      );
      const supportedEnd = nativeModule.indexOf(']', supportedStart);
      const supported = nativeModule.slice(supportedStart, supportedEnd);
      const emitted = new Set(
        [...nativeModule.matchAll(/emit\(\s*"([^"]+)"/g)].map((match) => match[1]),
      );
      expect(emitted.size).toBeGreaterThan(0);
      for (const name of emitted) {
        expect(supported).toContain(`"${name}"`);
      }
    }
  });

  it('bridges every native CarPlay method the JS manager calls', () => {
    // Every @objc method must have an RCT_EXTERN_METHOD declaration, otherwise
    // the JS call silently no-ops (map style, route traffic, reroute alert).
    const swift = readRepoFile('plugins/native/PolarisMaps/PolarisCarPlay.swift');
    const bridge = readRepoFile('plugins/native/PolarisMaps/PolarisCarPlay-Bridging.m');
    const methods = [...swift.matchAll(/@objc\s+func\s+(\w+)/g)].map((match) => match[1]);
    expect(methods.length).toBeGreaterThan(0);
    for (const method of methods) {
      expect(bridge).toContain(`RCT_EXTERN_METHOD(${method}`);
    }
    expect(readRepoFile('ios/PolarisMaps/PolarisCarPlay-Bridging.m')).toBe(bridge);
  });

  it('mirrors the phone UI on CarPlay: summaries, banner text, map style, add-stop', () => {
    for (const root of ['plugins/native/PolarisMaps', 'ios/PolarisMaps']) {
      const nativeModule = readRepoFile(`${root}/PolarisCarPlay.swift`);
      const mapView = readRepoFile(`${root}/PolarisCarPlayMapView.swift`);

      // Phone route-preview summary + banner text ride the start payload.
      expect(nativeModule).toContain('routeSummary');
      expect(nativeModule).toContain('displayInstruction');
      expect(nativeModule).toContain('payload.routeSummary');
      // Phone map style (dark/light, satellite) applied to the CarPlay map.
      expect(nativeModule).toContain('func updateMapStyle(_ json: String)');
      expect(nativeModule).toContain('func applyMapStyle(_ json: String)');
      expect(nativeModule).toContain('appliedStyleHash');
      expect(mapView).toContain('func applyStyle(json: String)');
      expect(mapView).toContain('polaris-carplay-style-');
      // Route + destination render as style layers (mirroring the phone's
      // TrafficRouteLayer), which is what reliably paints in the CarPlay window.
      expect(mapView).toContain('MLNLineStyleLayer');
      expect(mapView).toContain('MLNShapeSource');
      expect(mapView).toContain('rebuildRouteLayers');
      expect(mapView).toContain('polaris-route-destination-symbol');
      // Failed styles never park the route forever.
      expect(mapView).toContain('mapViewDidFailLoadingMap');
      // Search results offer Start vs Add Stop like the phone place card.
      expect(nativeModule).toContain('searchResultAddStop');
      expect(nativeModule).toContain('Add Stop');
      expect(nativeModule).toContain('Start Navigation');
      expect(nativeModule).toContain('popToRootTemplate');
      // Apple/Google-style trip preview with route choices + Go.
      expect(nativeModule).toContain('showTripPreview');
      expect(nativeModule).toContain('selectedPreviewFor');
      expect(nativeModule).toContain('startedTrip');
      expect(mapView).toContain('polaris-route-alternates');
      // CarPlay chrome parity: guidance tint, car light/dark, nav-bar buttons.
      expect(nativeModule).toContain('guidanceBackgroundColor');
      expect(nativeModule).toContain('contentStyleChanged');
      // A Dashboard-only session reports the head unit's content style late (or
      // as an empty one), so it is re-read after a scene connects, on scene
      // activation, and on every position push — deduped so the CarPlay map
      // style isn't reloaded for nothing.
      expect(nativeModule).toContain('scheduleContentStyleRefresh');
      expect(nativeModule).toContain('lastEmittedContentStyleDark');
      expect(nativeModule).toContain('traitCollection.userInterfaceStyle');
      // The Dashboard placeholder map follows the head unit's light/dark, so a
      // cold launch isn't a light surface on a dark head unit.
      expect(mapView).toContain('defaultStyleJSON(dark:');
      expect(nativeModule).toContain('leadingNavigationBarButtons');
      expect(nativeModule).toContain('showPanningInterface');
      // Arrival card, incident warnings, and native lane guidance (17.4+).
      expect(nativeModule).toContain('showArrival');
      expect(nativeModule).toContain('carPlayArrivalDismiss');
      expect(nativeModule).toContain('showIncidentAlert');
      expect(nativeModule).toContain('linkedLaneGuidance');
      expect(nativeModule).toContain('highwayExitLabel');
      expect(nativeModule).toContain('updateIncidents');
      expect(mapView).toContain('polaris-incident-');
      // Polyline decoding must match src/utils/polyline.ts zig-zag, or the
      // route decodes to the wrong hemisphere while the camera follows GPS.
      expect(mapView).toContain('(dLat & 1) != 0 ? ~(dLat >> 1) : (dLat >> 1)');
      expect(mapView).not.toContain('~(dLat >> 1) ^');
    }
  });

  it('keeps first-maneuver guidance and repeatable navigation alerts working', () => {
    for (const root of ['plugins/native/PolarisMaps', 'ios/PolarisMaps']) {
      const nativeModule = readRepoFile(`${root}/PolarisCarPlay.swift`);
      // Speed limit + native lanes refresh on every update, including the
      // steady-state path that the first maneuver takes — not only on rebuild.
      expect(nativeModule).toContain('mapViewHost.showSpeedLimit(value: update.speedLimitValue');
      // A duration-based alert that auto-dismisses must clear the manager's
      // record, or it suppresses every later incident/reroute alert.
      expect(nativeModule).toContain('didDismiss navigationAlert: CPNavigationAlert');
      // Empty search field shows Pinned/Recents above the add-stop shortcuts,
      // the only pre-search surface on iOS < 27 where the floating map panel
      // doesn't exist.
      expect(nativeModule).toContain(
        'let shortcutRows = searchShortcuts.map { makeShortcutListItem(from: $0) }',
      );
      expect(nativeModule).toContain(
        'completionHandler(makeSearchListItems(from: homeSuggestions) + shortcutRows)',
      );
    }
  });

  it('puts favorites above the quick categories and defers a start until the map is up', () => {
    for (const root of ['plugins/native/PolarisMaps', 'ios/PolarisMaps']) {
      const nativeModule = readRepoFile(`${root}/PolarisCarPlay.swift`);
      // The floating panel renders Pinned/Recents before the Nearby shortcut
      // grid, matching the empty search list.
      const panelStart = nativeModule.indexOf('private func makeHomePanel()');
      const pinnedSection = nativeModule.indexOf(
        'for (section, items) in Self.groupedSections',
        panelStart,
      );
      const nearbySection = nativeModule.indexOf('CPMapPanelSection(title: "Nearby"', panelStart);
      expect(pinnedSection).toBeGreaterThan(panelStart);
      expect(nearbySection).toBeGreaterThan(pinnedSection);
      // A head-unit pick can arrive while the search/results template is still
      // popping; starting guidance then raised on the head unit. The payload is
      // held until the map template appears.
      expect(nativeModule).toContain('private var pendingNavigationStart: NSDictionary?');
      expect(nativeModule).toContain('interfaceController?.topTemplate !== template');
      expect(nativeModule).toContain('flushPendingNavigationStart()');
      // The destination pick waits for the pop instead of emitting mid-flight.
      expect(nativeModule).toContain('controller.popToRootTemplate(animated: true) { _, _ in');
      // Every push carries a completion block, which is mandatory: CarPlay
      // throws when a push fails without one.
      expect(nativeModule).not.toContain('pushTemplate(search, animated: true, completion: nil)');
      expect(nativeModule).not.toContain('pushTemplate(template, animated: true, completion: nil)');
      expect(nativeModule).not.toContain('pushTemplate(detail, animated: true, completion: nil)');
    }
  });

  it('starts the CarPlay template without waiting for the RN module to attach', () => {
    // Tapping the home-screen app icon must open the map even on a cold
    // launch, when no phone window scene (and so no React Native module)
    // exists yet. Activation was previously gated on `instance != nil`, which
    // left the icon unresponsive.
    for (const root of ['plugins/native/PolarisMaps', 'ios/PolarisMaps']) {
      const nativeModule = readRepoFile(`${root}/PolarisCarPlay.swift`);
      expect(nativeModule).not.toContain(
        'guard instance != nil, pendingInterfaceController != nil',
      );
      expect(nativeModule).toContain(
        'guard pendingInterfaceController != nil, pendingWindow != nil',
      );
      expect(nativeModule).toContain('Self.attachPendingSceneIfNeeded()');
    }
  });

  it('renders the Dashboard map while idle and shows the moving 3D view', () => {
    for (const root of ['plugins/native/PolarisMaps', 'ios/PolarisMaps']) {
      const nativeModule = readRepoFile(`${root}/PolarisCarPlay.swift`);
      const mapView = readRepoFile(`${root}/PolarisCarPlayMapView.swift`);
      // The Dashboard map host attaches on scene connect and survives trip end,
      // so an idle Dashboard isn't blank (it used to be gated on a live trip).
      expect(nativeModule).toContain('guard dashboardHost == nil, let window = dashboardWindow');
      expect(nativeModule).not.toContain(
        'guard navigationActive, dashboardHost == nil, let window = dashboardWindow',
      );
      // Idle driving (moving, no trip) uses the same pitched 3D camera and nav
      // puck as navigation, derived from the pushed speed. A valid course flips
      // it as soon as the car rolls instead of waiting for ~7 km/h, and an
      // unknown course (-1) keeps the previous orientation.
      expect(mapView).toContain('isDriving');
      expect(mapView).toContain('drivingMinSpeedMps');
      expect(mapView).toContain('let hasCourse = heading.isFinite');
      expect(mapView).toContain('hasCourse && targetSpeedMps > Self.coastMinSpeedMps');
      expect(mapView).toContain(
        'applyFollowFrame(coordinate: coordinate, heading: resolvedHeading)',
      );
      expect(mapView).toContain('isNavigating || isDriving');
    }
  });

  it('surfaces the iOS 27 multi-stop ETA card and CarPlay incident reporting', () => {
    for (const root of ['plugins/native/PolarisMaps', 'ios/PolarisMaps']) {
      const nativeModule = readRepoFile(`${root}/PolarisCarPlay.swift`);

      // iOS 27 makes the ETA/trip tray tappable; the card offers exactly the
      // two actions Polaris supports.
      expect(nativeModule).toContain('mapTemplateShouldProvideMultiStopRouting');
      expect(nativeModule).toContain('didRequestMultiStopCardConfigurationWithCompletion');
      expect(nativeModule).toContain('CPMultiStopCardConfiguration(title: "Add Stop"');
      expect(nativeModule).toContain('CPTextButton(title: "Add Stop"');
      expect(nativeModule).toContain('CPTextButton(title: "Report"');
      // Report grid + a Report map button while navigating.
      expect(nativeModule).toContain('CPGridTemplate(title: "Report"');
      expect(nativeModule).toContain('exclamationmark.bubble.fill');
      expect(nativeModule).toContain('carPlayReportIncident');
    }

    // JS subscribes to the report event and shares the same signed incident as
    // the phone's report panel.
    const manager = readRepoFile('src/services/carplay/carPlayManager.ts');
    expect(manager).toContain("'carPlayReportIncident',");
    expect(manager).toContain("guardCarPlay('onReportIncident', onReportIncident)");
    expect(manager).toContain('reportIncident(position.lat, position.lng, type');
  });

  it('dismisses the CarPlay search keyboard and marks End navigation red', () => {
    for (const root of ['plugins/native/PolarisMaps', 'ios/PolarisMaps']) {
      const nativeModule = readRepoFile(`${root}/PolarisCarPlay.swift`);

      // Tapping the keyboard's search button pushes the results as a list,
      // which leaves the search template and dismisses the keyboard.
      expect(nativeModule).toContain('func searchTemplateSearchButtonPressed');
      expect(nativeModule).toContain('showSearchResultsList()');
      expect(nativeModule).toContain('CPListTemplate(title: "Results"');
      // Later search batches keep the pushed list current.
      expect(nativeModule).toContain('updateSections([searchResultsSection()])');

      // The End control is a red disc with a white × (opaque-colored, not the
      // template-tinted system symbol).
      expect(nativeModule).toContain('cancelNavigationImage()');
      expect(nativeModule).toContain(
        'UIColor(red: 0xFF / 255, green: 0x3B / 255, blue: 0x30 / 255, alpha: 1)',
      );
      expect(nativeModule).toContain('withTintColor(.white, renderingMode: .alwaysOriginal)');
      expect(nativeModule).not.toContain('makeMapButton(systemName: "xmark.circle.fill")');
    }
  });

  it('starts React Native when the CarPlay scene cold-launches the app', () => {
    // A cold launch from the CarPlay home screen creates only the CarPlay
    // scene: the phone window scene never connects, so React Native must start
    // from the CarPlay scene (headlessly, with no phone window) or the native
    // template renders with every JS-backed feature dead until the phone app is
    // opened.
    for (const root of ['plugins/native/PolarisMaps', 'ios/PolarisMaps']) {
      const appDelegate = readRepoFile(`${root}/AppDelegate.swift`);
      const sceneDelegate = readRepoFile(`${root}/CarPlaySceneDelegate.swift`);

      // One-shot, headless-capable startup owned by the app delegate.
      expect(appDelegate).toContain('func startReactNativeIfNeeded(in window: UIWindow?)');
      expect(appDelegate).toContain('private var hasStartedReactNative = false');
      expect(appDelegate).toContain('reactNativeRootViewController');
      // The phone scene adopts the CarPlay-started instance instead of starting
      // a second bridge.
      expect(appDelegate).toContain('appDelegate.startReactNativeIfNeeded(in: window)');

      // Both CarPlay surfaces can be the only scene, so both start React Native.
      const startCalls = sceneDelegate.match(/startReactNativeIfNeeded\(in: nil\)/g) ?? [];
      expect(startCalls).toHaveLength(2);
      expect(sceneDelegate).toContain('PolarisCarPlay.sceneDidConnect');
      expect(sceneDelegate).toContain('PolarisCarPlay.dashboardSceneDidConnect');
    }
  });
});
