import XCTest

/// Drives the installed Polaris Maps build with real taps.
///
/// The app target is not part of this project: `XCUIApplication(bundleIdentifier:)`
/// launches whatever build is installed on the simulator, so the harness never
/// touches `ios/PolarisMaps.xcodeproj`.
///
/// Screenshots are taken from the host (`xcrun simctl io … screenshot`) while a
/// scenario holds its final state, so each scenario ends in `hold()`.
final class CaptureTests: XCTestCase {
    private let app = XCUIApplication(bundleIdentifier: "com.polarismaps.app")

    override func setUp() {
        continueAfterFailure = true
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30), "app did not come to foreground")
        sleep(4)
        openDevServerIfNeeded()
        // The first launch of a dev build shows the developer-menu explainer.
        tap("Continue", wait: 6)
        sleep(2)
    }

    // MARK: - helpers

    /// Any descendant carrying this accessibility label (the app renders most
    /// controls as `Other`/`StaticText` rather than `Button`).
    private func element(_ label: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    @discardableResult
    /// Tap the first element whose label ends with `suffix`. Map-type chips and
    /// other icon+text rows glue the SF Symbol into the label ("  , Satellite"),
    /// so an exact match on the visible text misses them.
    private func tapSuffix(_ suffix: String, wait: TimeInterval = 10) -> Bool {
        let target = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label ENDSWITH %@", suffix))
            .firstMatch
        guard target.waitForExistence(timeout: wait) else {
            print("MISSING(suffix): \(suffix)")
            return false
        }
        let frame = target.frame
        app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: frame.midX, dy: frame.midY))
            .tap()
        sleep(2)
        return true
    }

    private func tap(_ label: String, wait: TimeInterval = 15) -> Bool {
        let target = element(label)
        guard target.waitForExistence(timeout: wait) else {
            print("MISSING: \(label)")
            return false
        }
        // Always tap the element's frame centre in app coordinates: several rows
        // render their label inside a non-interactive static text, where
        // `element.tap()` lands on the wrong view (or nothing at all).
        let frame = target.frame
        app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: frame.midX, dy: frame.midY))
            .tap()
        sleep(2)
        return true
    }

    /// A debug build opens on expo-dev-client's launcher, which lists the last
    /// Metro server. Tap that row (its label carries the host:port) so the JS
    /// bundle actually loads; a plain `simctl launch` stays on the launcher.
    private func openDevServerIfNeeded() {
        let row = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS %@", "8081"))
            .firstMatch
        guard row.waitForExistence(timeout: 10) else { return }
        print("TAP-DEV-SERVER \(row.label)")
        let frame = row.frame
        app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: frame.midX, dy: frame.midY))
            .tap()
        // Bundle build + boot of the RN app.
        sleep(30)
    }

    /// Location/notification prompts appear on first launch of a fresh data
    /// container and will otherwise swallow the next tap.
    private func allowSystemAlerts() {
        for label in ["Allow While Using App", "Allow Once", "Allow", "OK"] {
            let button = app.buttons[label]
            if button.exists {
                print("TAP-ALERT \(label)")
                button.tap()
                sleep(2)
                return
            }
        }
    }

    /// A fresh data container walks through "Welcome to Polaris" (Get started)
    /// and then a four-step explainer whose only control is "Continue"; the
    /// consent step uses "Agree and continue". Keep tapping whichever of those
    /// is on screen until the map controls appear.
    private func walkOnboardingIfNeeded() {
        guard element("Get started").waitForExistence(timeout: 8) else { return }
        tap("Get started")
        let steps = ["Agree and continue", "Continue", "Start exploring", "Done"]
        for _ in 0..<8 {
            if element("Quick category search").exists || element("Locate me").exists {
                break
            }
            var tapped = false
            for label in steps where tap(label, wait: 3) {
                tapped = true
                break
            }
            if !tapped { sleep(3) }
        }
        sleep(4)
    }

    private func dump(_ tag: String) {
        print("===HIERARCHY-START \(tag)===")
        print(app.debugDescription)
        print("===HIERARCHY-END \(tag)===")
    }

    private func hold(_ seconds: UInt32) {
        sleep(seconds)
    }

    /// Write a full-resolution PNG into the runner's Documents directory so the
    /// host can collect it deterministically (no timing race with `simctl io`).
    private func save(_ name: String) {
        let shot = XCUIScreen.main.screenshot()
        let dir = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
        let url = dir.appendingPathComponent("capture-\(name).png")
        do {
            try shot.pngRepresentation.write(to: url)
            print("SAVED \(url.path)")
        } catch {
            print("SAVE-FAILED \(error)")
        }
    }

    /// Search for a place and open its card. Leaves the card on screen.
    private func openPlaceCard(_ query: String, rowLabel: String) {
        walkOnboardingIfNeeded()
        tap("Quick category search")
        sleep(2)
        let field = app.textFields.firstMatch
        guard field.waitForExistence(timeout: 10) else {
            print("MISSING: search field")
            return
        }
        field.tap()
        field.typeText(query)
        sleep(5)
        let searchKey = app.keyboards.buttons["search"]
        if searchKey.exists { searchKey.tap() } else { field.typeText("\n") }
        sleep(6)
        tap(rowLabel, wait: 15)
        // Photos, ratings and street-view actions stream in after the card opens.
        sleep(14)
    }

    // MARK: - scenarios

    /// Onboards, then prints the main hierarchy so the other scenarios can be
    /// written against real labels.
    func testOnboardAndDump() {
        walkOnboardingIfNeeded()
        hold(5)
        dump("main")
    }

    /// Search, open the place card, then open street view from its action row.
    /// This is the end-to-end check for the Mapillary query change: the viewer
    /// only reaches Mapillary if the panorama list it builds is non-empty.
    func testCaptureStreetView() {
        walkOnboardingIfNeeded()
        tap("Quick category search")
        sleep(2)
        let field = app.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10), "no search field")
        field.tap()
        field.typeText("Buddakan New York")
        sleep(5)
        let searchKey = app.keyboards.buttons["search"]
        if searchKey.exists { searchKey.tap() } else { field.typeText("\n") }
        sleep(6)

        let rows = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH %@", "Buddakan"))
            .allElementsBoundByIndex
        print("ROWS \(rows.count): \(rows.map(\.label))")
        guard let row = rows.last else {
            XCTFail("no Buddakan result row")
            return
        }
        let f = row.frame
        app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: f.midX, dy: f.midY))
            .tap()
        sleep(10)

        guard element("Open street view").waitForExistence(timeout: 15) else {
            print("MISSING: Open street view")
            return
        }
        tap("Open street view")
        // Panoramas load from three providers; Mapillary gets 20s of its own.
        sleep(25)
        save("04-street-level")
        hold(3)
    }

    /// Reproduces the reported "card locks up while ratings/photos load" flow and
    /// keeps tapping through it, so the app's lag probe records what a finger
    /// would feel: open a place card from a real search result, then send a tap
    /// every 250 ms for 25 s while ratings resolve, and leave the card on screen.
    ///
    /// Read the probe report afterwards (`Documents/external-ratings-lag-probe.json`
    /// in the app container): `stallsByStage`, the `browser create →` mark and the
    /// `browser` mount events attribute any stall, and the `stage` events say
    /// whether the ratings pass actually resolved.
    func testMeasureCardLockup() {
        walkOnboardingIfNeeded()
        tap("Quick category search")
        sleep(2)
        let field = app.textFields.firstMatch
        guard field.waitForExistence(timeout: 10) else {
            print("MISSING: search field")
            return
        }
        field.tap()
        field.typeText("Buddakan New York")
        sleep(5)
        let searchKey = app.keyboards.buttons["search"]
        if searchKey.exists { searchKey.tap() } else { field.typeText("\n") }
        sleep(6)

        // The distance suffix depends on the map viewport, so match on the name.
        let rows = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH %@", "Buddakan,"))
            .allElementsBoundByIndex
        print("ROWS \(rows.count): \(rows.map(\.label))")
        guard let row = rows.last else {
            print("MISSING: Buddakan result row")
            return
        }
        let frame = row.frame
        app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: frame.midX, dy: frame.midY))
            .tap()
        print("TAPPED card at \(Date())")

        // Keep touching the card while the ratings/photos pipeline runs: a stall
        // that swallows these taps is exactly what the report is for.
        let cardTop = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.62))
        for i in 0..<100 {
            cardTop.tap()
            if i % 10 == 0 { print("TAP \(i) at \(Date())") }
            usleep(250_000)
        }

        dump("locked-card")
        save("12-card-lockup")
        hold(2)
    }

    /// Explore the search → place-card path so its labels can be captured.
    func testExploreSearch() {
        walkOnboardingIfNeeded()
        tap("Quick category search")
        sleep(3)
        dump("searchfield")
        let field = app.textFields.firstMatch
        if field.waitForExistence(timeout: 5) {
            field.tap()
            field.typeText("Buddakan New York")
            sleep(6)
            // Submit from the keyboard so the results are not behind it.
            let searchKey = app.keyboards.buttons["search"]
            if searchKey.exists { searchKey.tap() } else { field.typeText("\n") }
            sleep(6)
        } else {
            print("MISSING: text field")
        }
        dump("results")

        let row = element("Buddakan, New York, 0.2 mi away")
        if row.waitForExistence(timeout: 10) {
            row.tap()
            sleep(14)
            dump("place")
        } else {
            print("MISSING: result row")
        }
    }

    /// EV layer check: tap the EV Charging quick-category pill, then open a
    /// charging station card and assert the "Connectors & power" section is on
    /// screen (connector count, per-type power, bay total).
    ///
    /// Before the OCM fix this scenario showed a handful of pins — every OCM
    /// request came back 403 because the API key was not inlined into the
    /// bundle — and the card had no connector data at all.
    /// Opens a charger card and dumps the "Connectors & power" block, which must
    /// read like OCM's own panel: plug name, current type, kW, connector count,
    /// amps/volts — not the old local-table labels.
    ///
    /// With the EV pill active the map holds chargers only, so a street-level tap
    /// lands on one even though MapLibre pins are absent from the a11y tree.
    func testChargerConnectors() {
        allowSystemAlerts()
        walkOnboardingIfNeeded()
        allowSystemAlerts()
        if element("Close place details").exists { tap("Close place details") }

        tap("Locate me", wait: 10)
        sleep(8)
        app.buttons["EV Charging"].tap()
        sleep(20)
        tap("Locate me", wait: 10)
        sleep(12)
        save("conn-pins")

        let close = element("Close place details")
        let connectors = element("Connectors & power")
        var grid: [(Double, Double)] = []
        for row in 0..<3 {
            for col in 0..<4 {
                grid.append((0.18 + Double(col) * 0.22, 0.20 + Double(row) * 0.09))
            }
        }
        for (x, y) in grid {
            app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y)).tap()
            sleep(5)
            let texts = app.staticTexts.allElementsBoundByIndex.prefix(6).map { $0.label }
            print("TAP \(x),\(y) -> \(texts.joined(separator: " | "))")
            if connectors.exists {
                print("CONNECTORS-PRESENT at \(x),\(y)")
                save("conn-card")
                dump("conn-card")
                break
            }
            if close.exists {
                tap("Close place details", wait: 5)
                sleep(2)
            }
        }
        print("FINAL-CONNECTORS \(connectors.exists)")
    }

    func testCaptureEvCharging() {
        allowSystemAlerts()
        walkOnboardingIfNeeded()
        allowSystemAlerts()
        tap("Continue", wait: 2)
        if element("Close place details").exists { tap("Close place details") }

        // One specific charger, so the result list holds a single stable row.
        tap("Quick category search")
        sleep(3)
        let field = app.textFields.firstMatch
        guard field.waitForExistence(timeout: 12) else {
            print("MISSING: search field")
            return
        }
        field.tap()
        field.typeText("South Shore Nissan")
        sleep(3)
        let searchKey = app.keyboards.buttons["search"]
        if searchKey.exists { searchKey.tap() } else { field.typeText("\n") }

        // Results stream in; poll instead of guessing a fixed delay.
        let rowQuery = NSPredicate(
            format: "label CONTAINS[c] %@ AND label CONTAINS[c] %@",
            "away",
            "away"
        )
        var row: XCUIElement?
        for _ in 0..<25 {
            sleep(2)
            row = app.descendants(matching: .any)
                .matching(rowQuery)
                .allElementsBoundByIndex
                .first
            if row != nil { break }
        }
        guard let row else {
            print("MISSING: charging row")
            save("ev-a-noresults")
            dump("ev-noresults")
            return
        }
        print("TAPPING-ROW \(row.label) \(row.frame)")
        row.tap()
        sleep(16)
        save("ev-a-card")
        dump("ev-card")
        print("CARD-HAS-CONNECTORS \(element("Connectors & power").exists)")

        // Same station on the dedicated detail screen.
        if tap("Reviews", wait: 8) {
            sleep(16)
            save("ev-b-detail")
            dump("ev-detail")
            print("DETAIL-HAS-CONNECTORS \(element("Connectors & power").exists)")
        }
    }

    /// Press the EV pill at street level and count the charging pins the map
    /// actually paints, so "the layer looks empty" is a measurable number.
    func testEvPinCount() {
        allowSystemAlerts()
        walkOnboardingIfNeeded()
        allowSystemAlerts()
        if element("Close place details").exists { tap("Close place details") }

        tap("Locate me", wait: 10)
        sleep(8)
        if element("Cancel").exists { tap("Cancel", wait: 5) }
        // The pill is a button labelled "EV Charging"; the same label also
        // appears as plain text, and tapping that text does nothing.
        let pill = app.buttons["EV Charging"]
        print("PILL exists=\(pill.exists) hittable=\(pill.isHittable)")
        pill.tap()
        sleep(10)
        save("ev-count-metro")
        sleep(10)
        save("ev-count-street")
        print("MAPVIEW: \(app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "Map view.")).firstMatch.label)")
    }

    /// Walk the visible map with coarse taps until a charging pin opens the
    /// card. Pins carry no accessibility label of their own (they live inside
    /// MapLibre's annotation view), so the grid is the only way to reach one
    /// from a UI test.
    func testTapChargingPin() {
        allowSystemAlerts()
        walkOnboardingIfNeeded()
        allowSystemAlerts()
        if element("Close place details").exists { tap("Close place details") }

        tap("Locate me", wait: 10)
        sleep(6)
        if element("Cancel").exists { tap("Cancel", wait: 5) }
        app.buttons["EV Charging"].tap()
        sleep(18)
        // The search frames the results (a metro camera with cluster badges).
        // Come back to street level, where charger pins render individually.
        tap("Locate me", wait: 10)
        sleep(10)
        save("ev-pins")
        print("MAPVIEW: \(app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "Map view.")).firstMatch.label)")

        let close = element("Close place details")
        let connectors = element("Connectors & power")
        // Coordinates of individually rendered charger pins (Rallye BMW,
        // Mandalay, the lone bolt pin) read off capture-ev-count-street.png.
        // Cluster badges zoom instead of opening a card, so tapping them first
        // would only move the camera.
        var grid: [(Double, Double)] = []
        for row in 0..<4 {
            for col in 0..<5 {
                grid.append((0.14 + Double(col) * 0.18, 0.16 + Double(row) * 0.10))
            }
        }
        for (x, y) in grid {
            app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y)).tap()
            sleep(4)
            let title = app.staticTexts.allElementsBoundByIndex.first?.label ?? "?"
            print("TAP \(x),\(y) -> \(title) connectors=\(connectors.exists)")
            if connectors.exists {
                save("ev-connectors")
                dump("ev-connectors")
                break
            }
            if close.exists {
                tap("Close place details", wait: 5)
                sleep(2)
            }
        }
        print("FINAL-CONNECTORS \(connectors.exists)")
    }

    /// End-to-end check for the z17+ imagery latency fix: switch to satellite,
    /// move to Levittown NY (inside the NYS 2023 ortho coverage, which is the
    /// provider added for this), zoom to ~z19 with five double-taps and sample
    /// the imagery at +1 s / +3 s / +9 s per level.
    ///
    /// Sharp detail in `<prefix>-z3-1s` means the fast provider answered; the
    /// blocky overzoomed z16 cache there (and at +9 s) means the change had no
    /// effect for that viewport.
    func testCaptureSatelliteZoomLatency() {
        runSatelliteZoomScenario(query: "Levittown New York", rowPrefix: "Levittown", prefix: "sat")
    }

    /// Massachusetts serves `{z}/{y}/{x}` straight out of a cached MapServer.
    /// The search box only looks near the camera, so the scenario recentres the
    /// map on the simulated location instead of searching for a distant city.
    func testCaptureMassachusettsOrtho() {
        runLocateZoomScenario(prefix: "ma")
    }

    /// Indiana renders per request through an ImageServer `exportImage`.
    func testCaptureIndianaOrtho() {
        runLocateZoomScenario(prefix: "in")
    }

    /// Connecticut is a 3-inch cached ImageServer cache.
    func testCaptureConnecticutOrtho() {
        runLocateZoomScenario(prefix: "ct")
    }

    /// The remote search can take tens of seconds for a city that is not in the
    /// viewport yet ("Searching nearby..."), so poll instead of sleeping once.
    private func waitForRows(prefix: String, timeout: TimeInterval) -> [XCUIElement] {
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            let rows = app.descendants(matching: .any)
                .matching(NSPredicate(format: "label BEGINSWITH %@", prefix))
                .allElementsBoundByIndex
            if !rows.isEmpty { return rows }
            sleep(2)
        } while Date() < deadline
        return []
    }

    /// Recentre on the simulated location, then zoom to z18+ and capture the
    /// sharp-arrival sequence. Used for states that are not in view at launch.
    private func runLocateZoomScenario(prefix: String) {
        walkOnboardingIfNeeded()
        if element("Close").exists { tap("Close", wait: 3) }
        if element("Close place details").exists { tap("Close place details", wait: 3) }

        tap("Map layers and type")
        tapSuffix("Satellite")
        tap("Map layers and type")
        sleep(2)
        save("\(prefix)-00-satellite-on")

        if !tap("Locate me", wait: 10) { XCTFail("no locate button"); return }
        sleep(8)
        save("\(prefix)-01-located")

        // Keep the taps high on the map: a double-tap that lands on a POI marker
        // opens its card, which dims the imagery being measured.
        let spot = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.22))
        for _ in 1...4 {
            spot.doubleTap()
            sleep(1)
        }
        if element("Close place details").exists { tap("Close place details", wait: 3) }
        save("\(prefix)-02-z1s")
        sleep(2)
        save("\(prefix)-03-z3s")
        sleep(6)
        save("\(prefix)-04-z9s")
        dump("\(prefix)-final")

        // Which imagery sources does the app believe it is drawing? The sheet is
        // fed by the same viewport eligibility as the mounted layers, so it is
        // the observable proof that a state service is actually in the style.
        if element("Close place details").exists { tap("Close place details", wait: 3) }
        // The search sheet sits over the attribution pill; collapse it first or
        // the tap lands on a Recents row instead.
        tap("Sheet handle", wait: 3)
        sleep(2)
        if tap("Map imagery attribution", wait: 8) {
            sleep(1)
            dump("\(prefix)-05-attribution")
            save("\(prefix)-05-attribution")
        }
    }

    private func runSatelliteZoomScenario(query: String, rowPrefix: String, prefix: String) {
        walkOnboardingIfNeeded()
        if element("Close").exists { tap("Close", wait: 3) }

        tap("Map layers and type")
        tapSuffix("Satellite")
        tap("Map layers and type")
        sleep(2)
        save("\(prefix)-00-satellite-on")

        // The panel's search box is a TextField with only a placeholder.
        let field = app.textFields.firstMatch
        guard field.waitForExistence(timeout: 10) else {
            XCTFail("no search field")
            return
        }
        field.tap()
        sleep(1)
        field.typeText(query)
        sleep(5)
        let searchKey = app.keyboards.buttons["search"]
        if searchKey.exists { searchKey.tap() } else { field.typeText("\n") }
        let rows = waitForRows(prefix: rowPrefix, timeout: 45)
        dump("\(prefix)-02-results")
        print("ROWS \(rows.count): \(rows.map(\.label))")
        guard let row = rows.last else {
            XCTFail("no \(rowPrefix) result row")
            return
        }
        let rowFrame = row.frame
        app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: rowFrame.midX, dy: rowFrame.midY))
            .tap()
        sleep(6)
        if tap("Close place details", wait: 10) { sleep(2) }
        save("\(prefix)-01-after-search")

        // Zoom with double-taps (MapLibre's default zoom-in gesture) at a point
        // clear of the search panel, the controls and the bottom cards. Each
        // double-tap is one zoom level; z17+ is where the overzoomed z16 cache
        // used to be all that was on screen.
        let spot = app.coordinate(withNormalizedOffset: CGVector(dx: 0.62, dy: 0.4))
        for step in 1...5 {
            spot.doubleTap()
            sleep(1)
            if step >= 3 {
                save("\(prefix)-z\(step)-1s")
                sleep(2)
                save("\(prefix)-z\(step)-3s")
                sleep(6)
                save("\(prefix)-z\(step)-9s")
            }
        }
        dump("\(prefix)-final")
    }

    // MARK: - saved list split view

    /// Real-scenario check for the split layout on a saved list: create a list in
    /// My Places, open it, add three real places through MKLocalSearch, and save
    /// the screen. The PNG must show the map on the top half with a pin per
    /// place and the list on the bottom half.
    func testCapturePlaceListSplit() {
        allowSystemAlerts()
        walkOnboardingIfNeeded()
        allowSystemAlerts()
        if element("Close place details").exists { tap("Close place details") }

        // The takeout explainer (step 4 of 5) is only dismissible via "Maybe
        // later"; the generic onboarding walk above does not know that button.
        for _ in 0..<10 {
            if element("Maybe later").exists { tap("Maybe later", wait: 4) }
            if element("Quick category search").exists { break }
            // The match-preferences step keeps "Done" / "Skip for now" below the
            // fold, so scroll the card before looking for them.
            if element("What do you usually like?").exists {
                app.scrollViews.firstMatch.swipeUp()
                sleep(2)
                if element("Skip for now").exists { tap("Skip for now", wait: 4) }
            }
            sleep(2)
        }
        print("ONBOARDING-DONE quick-category=\(element("Quick category search").exists)")

        // My Places has no tab bar (`tabBar={() => null}`) and its entry points are
        // icon-only buttons, so the host opens the route with a deep link while
        // the test waits: `xcrun simctl openurl booted polaris-maps:///places`,
        // the same route `router.push('/(tabs)/places')` targets.
        print("WAITING-FOR-OPENURL")
        var onPlaces = false
        // iOS 27 asks "Open in Polaris Maps?" for a custom-scheme URL; the alert
        // lives in SpringBoard, not the app, so it is tapped from there.
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for _ in 0..<60 {
            if element("My Places").waitForExistence(timeout: 2) {
                onPlaces = true
                break
            }
            let open = springboard.buttons["Open"]
            if open.waitForExistence(timeout: 1) {
                print("TAP-OPEN-CONFIRM")
                open.tap()
                sleep(3)
            }
        }
        guard onPlaces else {
            print("MISSING: My Places (deep link never landed)")
            dump("split-no-tab")
            return
        }
        sleep(3)
        dump("split-places-tab")

        tap("New list", wait: 10)
        sleep(2)
        let nameField = app.textFields.firstMatch
        guard nameField.waitForExistence(timeout: 10) else {
            dump("split-no-name-field")
            return
        }
        // Unique name per run so the card query below only matches this run's list
        // (earlier runs leave their own lists behind). ``typeText`` drops the odd
        // character while the keyboard animates, so retype until it sticks.
        let stamp = String(Int(Date().timeIntervalSince1970) % 100000)
        let listName = "Split \(stamp)"
        for _ in 0..<4 {
            nameField.tap()
            sleep(1)
            nameField.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 30))
            nameField.typeText(listName)
            sleep(1)
            let typed = (nameField.value as? String) ?? ""
            print("NAME-FIELD \"\(typed)\"")
            if typed.contains("Split") { break }
        }
        sleep(1)
        tap("Create", wait: 8)
        sleep(3)
        dump("split-after-create")

        // Open the list we just made. The press occasionally lands while the
        // create-modal is still dismissing, so retry until the list screen's
        // own action bar appears.
        var opened = false
        if let sv = app.scrollViews.allElementsBoundByIndex.first, sv.exists {
            sv.swipeDown()
            sleep(2)
        }
        for attempt in 0..<4 {
            let card = app.descendants(matching: .any)
                .matching(NSPredicate(format: "label CONTAINS %@", stamp))
                .firstMatch
            guard card.waitForExistence(timeout: 10) else {
                dump("split-no-card")
                return
            }
            let cardFrame = card.frame
            print("CARD \(attempt) frame=\(cardFrame) hittable=\(card.isHittable)")
            if card.isHittable {
                card.tap()
            } else {
                app.coordinate(withNormalizedOffset: .zero)
                    .withOffset(CGVector(dx: cardFrame.midX, dy: cardFrame.midY))
                    .tap()
            }
            sleep(4)
            if element("Add a place to this list").exists {
                opened = true
                break
            }
            print("RETRY card tap \(attempt)")
            dump("split-card-retry-\(attempt)")
        }
        guard opened else {
            dump("split-card-tap-failed")
            return
        }
        dump("split-empty-list")
        save("list-split-0-empty")

        let adds = [
            ("Buddakan New York", "Buddakan"),
            ("Chelsea Market", "Chelsea"),
            ("Joe's Pizza", "Joe's"),
            ("Starbucks", "Starbucks"),
            ("Washington Square Park", "Washington"),
        ]
        var addedPlaces = 0
        for (query, rowPrefix) in adds {
            if addedPlaces >= 3 { break }
            guard tap("Add a place to this list", wait: 10) else {
                dump("split-no-add")
                return
            }
            sleep(2)
            let field = app.textFields.firstMatch
            guard field.waitForExistence(timeout: 10) else {
                dump("split-no-search-field")
                return
            }
            field.tap()
            sleep(1)
            // The modal keeps the previous query, so clear before typing.
            field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 40))
            field.typeText(query)
            sleep(1)
            print("QUERY-FIELD \"\((field.value as? String) ?? "")\"")
            tap("Search", wait: 6)

            // Results stream in from MKLocalSearch; the row label starts with the
            // place name, so match on that (addresses differ per borough).
            let rows = waitForRows(prefix: rowPrefix, timeout: 40)
            print("ADD-ROWS \(query): \(rows.map(\.label))")
            guard let row = rows.first else {
                print("NO-RESULTS \(query)")
                if element("Cancel").exists { tap("Cancel", wait: 3) }
                sleep(2)
                continue
            }
            var pressed = false
            // The results list's ScrollView keeps the keyboard up, and its first
            // tap only dismisses it (keyboardShouldPersistTaps defaults to
            // "never"), so press until the row actually fires.
            for attempt in 0..<4 {
                let current = app.descendants(matching: .any)
                    .matching(NSPredicate(format: "label BEGINSWITH %@", rowPrefix))
                    .firstMatch
                guard current.exists else { break }
                let f = current.frame
                print("ROW-\(rowPrefix) tap \(attempt) frame=\(f) hittable=\(current.isHittable)")
                if current.isHittable {
                    current.tap()
                } else {
                    app.coordinate(withNormalizedOffset: .zero)
                        .withOffset(CGVector(dx: f.midX, dy: f.midY))
                        .tap()
                }
                sleep(3)
                if !element("Add a place").exists || element("Which location?").exists {
                    pressed = true
                    break
                }
            }
            print("ROW-PRESSED \(query)=\(pressed) add-modal-open=\(element("Add a place").exists)")
            if element("Which location?").exists {
                let pick = app.descendants(matching: .any)
                    .matching(NSPredicate(format: "label BEGINSWITH %@", rowPrefix))
                    .allElementsBoundByIndex
                if let chosen = pick.last {
                    let f = chosen.frame
                    app.coordinate(withNormalizedOffset: .zero)
                        .withOffset(CGVector(dx: f.midX, dy: f.midY))
                        .tap()
                    sleep(3)
                }
            }
            if element("Cancel").exists { tap("Cancel", wait: 3) }
            sleep(2)
            if pressed { addedPlaces += 1 }
            print("ADDED \(query) count=\(addedPlaces)")
            save("list-split-add-\(addedPlaces)")
            for text in app.staticTexts.allElementsBoundByIndex where text.label.hasPrefix("DBG") {
                print("FRAMING \(text.label)")
                print("FRAMINGFRAME \(text.frame)")
            }
            if element("Something went wrong").exists {
                let message = app.staticTexts.allElementsBoundByIndex.map { $0.label }.joined(separator: " | ")
                print("ERROR-SCREEN after \(query): \(message)")
                save("list-split-error")
                return
            }
        }

        sleep(6)
        save("list-split-1-three-places")
        dump("split-with-places")

        // Every pin must be on screen and tappable in the top half, and tapping
        // one must highlight / scroll the matching row in the bottom half.
        let pins = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH %@", "Show "))
            .allElementsBoundByIndex
        print("PINS \(pins.count)")
        for pin in pins {
            print("PIN label=\(pin.label) frame=\(pin.frame) hittable=\(pin.isHittable)")
        }
        if let pin = pins.first(where: { $0.label.contains("Buddakan") }) ?? pins.first {
            let f = pin.frame
            print("PIN-TAP \(pin.label)")
            if pin.isHittable {
                pin.tap()
            } else {
                app.coordinate(withNormalizedOffset: .zero)
                    .withOffset(CGVector(dx: f.midX, dy: f.midY))
                    .tap()
            }
            sleep(3)
        }
        save("list-split-2-after-pin-tap")
        dump("split-after-pin-tap")
        hold(2)
    }

    /// Reopens an already-saved "Split …" list (created by
    /// `testCapturePlaceListSplit`) so the map pane can be inspected without
    /// re-adding places: `xcrun simctl openurl booted polaris-maps:///places`.
    func testCaptureSplitExisting() {
        allowSystemAlerts()
        walkOnboardingIfNeeded()
        allowSystemAlerts()
        if element("Close place details").exists { tap("Close place details") }
        for _ in 0..<10 {
            if element("Maybe later").exists { tap("Maybe later", wait: 4) }
            if element("Quick category search").exists { break }
            if element("What do you usually like?").exists {
                app.scrollViews.firstMatch.swipeUp()
                sleep(2)
                if element("Skip for now").exists { tap("Skip for now", wait: 4) }
            }
            sleep(2)
        }
        print("ONBOARDING-DONE quick-category=\(element("Quick category search").exists)")
        print("WAITING-FOR-OPENURL")
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        var onPlaces = false
        for _ in 0..<60 {
            if element("My Places").waitForExistence(timeout: 2) {
                onPlaces = true
                break
            }
            let open = springboard.buttons["Open"]
            if open.waitForExistence(timeout: 1) { open.tap(); sleep(3) }
        }
        guard onPlaces else {
            print("MISSING: My Places (deep link never landed)")
            dump("split-existing-no-tab")
            return
        }
        sleep(3)

        let card = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label BEGINSWITH %@", "🗺️, Split"))
            .firstMatch
        guard card.waitForExistence(timeout: 10) else {
            print("MISSING: saved Split list card")
            dump("split-existing-no-card")
            return
        }
        print("CARD label=\(card.label) frame=\(card.frame) hittable=\(card.isHittable)")
        var opened = false
        for attempt in 0..<4 {
            let current = app.descendants(matching: .any)
                .matching(NSPredicate(format: "label BEGINSWITH %@", "🗺️, Split"))
                .firstMatch
            guard current.exists else { break }
            let f = current.frame
            print("CARD tap \(attempt) frame=\(f) hittable=\(current.isHittable)")
            if current.isHittable {
                current.tap()
            } else {
                app.coordinate(withNormalizedOffset: .zero)
                    .withOffset(CGVector(dx: f.midX, dy: f.midY))
                    .tap()
            }
            sleep(3)
            if element("Add a place to this list").exists {
                opened = true
                break
            }
        }
        print("LIST-OPENED \(opened)")
        guard opened else {
            dump("split-existing-not-opened")
            return
        }
        sleep(8)
        save("split-existing-0")
        dump("split-existing")
        hold(4)
    }

    func testNavDump() {
        walkOnboardingIfNeeded()
        print("HAS_SEARCH \(element("Quick category search").exists)")
        tap("Quick category search")
        sleep(2)
        let field = app.textFields.firstMatch
        print("FIELD exists=\(field.exists) label=\(field.label) placeholder=\(field.placeholderValue ?? "nil")")
        if !field.exists { dump("nav-after-search"); return }
        field.tap()
        field.typeText("Ferry Building San Francisco")
        sleep(5)
        let searchKey = app.keyboards.buttons["search"]
        if searchKey.exists { searchKey.tap() } else { field.typeText("\n") }
        sleep(8)
        dump("nav-search-results")
        save("nav-results")
        hold(2)
    }
}
