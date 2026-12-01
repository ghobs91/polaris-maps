import Foundation
import React
import CarPlay
import MapKit
import UIKit

// MARK: - Numeric safety

/// Sanitises every number that crosses the JS → native boundary.
///
/// Values arrive as `NSNumber` from JS and are consumed by code that traps or
/// terminates on non-finite input:
/// * `Int(Double.nan)` / `Int(1.0 / 0.0)` trap (SIGILL) — the process dies in
///   `String(format:)`, `rounded()` or the arithmetic feeding them;
/// * MapLibre serialises coordinates to JSON: a NaN latitude raises
///   `NSInvalidArgumentException: Invalid number value (nan) in JSON write`, and
///   mbgl's camera math terminates on a non-finite vertex.
/// A single bad value (a route with no geometry, a GPS tick before the first
/// course, a torn-down trip) is enough, so the check lives at the boundary
/// instead of at every call site. Rejections are logged through
/// `noteRejected` so a device-console capture can show whether the app is being
/// fed garbage — that log line is the evidence a real drive needs.
enum CarPlaySafe {
  /// Number of values rejected as non-finite (device-log diagnostics).
  private(set) static var rejectedCount = 0

  /// `value` when it is finite, otherwise `fallback`.
  static func finite(_ value: Double, _ fallback: Double = 0) -> Double {
    value.isFinite ? value : fallback
  }

  /// Integer conversion that never traps: NaN, ±Infinity and overflow all
  /// return `fallback`.
  static func int(_ value: Double, fallback: Int = 0) -> Int {
    guard value.isFinite else { return fallback }
    let rounded = value.rounded()
    // `Int(Double)` traps outside Int's range; 2^53 is the largest exactly
    // representable integer, which is far beyond anything these fields hold.
    guard abs(rounded) <= 9_007_199_254_740_992 else { return fallback }
    return Int(rounded)
  }

  /// A coordinate MapKit/CarPlay can place without raising, or nil.
  static func coordinate(latitude: Double, longitude: Double) -> CLLocationCoordinate2D? {
    guard latitude.isFinite, longitude.isFinite,
      abs(latitude) <= 90, abs(longitude) <= 180
    else { return nil }
    return CLLocationCoordinate2D(latitude: latitude, longitude: longitude)
  }

  /// A latitude the map-plane math stays finite at: `cos(lat)` collapses to 0 at
  /// the poles, which turns every longitude offset into ±Infinity.
  static func clampedLatitude(_ latitude: Double) -> Double {
    min(max(finite(latitude), -85), 85)
  }

  static func clamped(_ coordinate: CLLocationCoordinate2D) -> CLLocationCoordinate2D {
    CLLocationCoordinate2D(
      latitude: clampedLatitude(coordinate.latitude),
      longitude: min(max(finite(coordinate.longitude), -180), 180))
  }

  /// A ring `MLNPolygon` can build (`count >= 3`, every vertex finite).
  static func isSafeRing(_ ring: [CLLocationCoordinate2D]) -> Bool {
    guard ring.count >= 3 else { return false }
    return ring.allSatisfy {
      $0.latitude.isFinite && $0.longitude.isFinite
        && abs($0.latitude) <= 90 && abs($0.longitude) <= 180
    }
  }

  /// Records a rejected value. Throttled: the first 20 and then every 100th are
  /// logged, so a runaway producer can't flood the log.
  static func noteRejected(_ field: String, _ value: Double) {
    rejectedCount += 1
    if rejectedCount <= 20 || rejectedCount % 100 == 0 {
      NSLog(
        "[PolarisCarPlay] rejected non-finite %@=%@ (total %d)", field, "\(value)",
        rejectedCount)
    }
  }
}

/// Native bridge exposing CarPlay to the JS `carPlayManager`.
///
/// The CarPlay scene can connect before the React Native bridge attaches this
/// module, so scene state is buffered in static storage and replayed via
/// `attachPendingSceneIfNeeded()` once an instance exists.
@objc(PolarisCarPlay)
class PolarisCarPlay: RCTEventEmitter {

  // MARK: - Scene state buffering

  private static var pendingInterfaceController: CPInterfaceController?
  private static var pendingWindow: CPWindow?
  private static var pendingDashboardWindow: UIWindow?
  private static var isSceneConnected = false
  /// The Dashboard scene can connect without the full-screen template scene
  /// (and outlive it): the driver can start a trip from its Home/Work
  /// shortcut buttons while the app is not open on the CarPlay screen, so it
  /// is tracked separately.
  private static var isDashboardSceneConnected = false
  /// True once `carPlayConnected` has been delivered for the current CarPlay
  /// session, whether the template or the Dashboard scene brought it up.
  private static var hasPublishedSceneConnection = false
  /// A search query typed before the RN bridge attached (cold launch). The
  /// CarPlay template can be live with no React Native module, when `emit` is
  /// a no-op — buffered here and replayed once JS attaches, mirroring the
  /// `carPlayConnected` replay.
  private static var pendingSearchQuery: String?
  private static weak var instance: PolarisCarPlay?
  /// Last content style delivered to JS, so the post-connect re-reads below
  /// don't re-push (and reload the CarPlay map style) when nothing changed.
  /// Cleared when a fresh JS runtime attaches and when the session ends.
  private static var lastEmittedContentStyleDark: Bool?

  private static let mapTemplateManager = CarPlayTemplateManager()

  /// True while any CarPlay scene (full-screen template or Dashboard) is
  /// connected to the app.
  private static var isAnySceneConnected: Bool {
    isSceneConnected || isDashboardSceneConnected
  }

  override init() {
    super.init()
    Self.instance = self
    NSLog("[PolarisCarPlay] module init")
    // Activation is safe before JS attaches (the template is native), but the
    // connection event waits for `startObserving` so it isn't emitted into a
    // void: RCTEventEmitter drops events with no listeners, which would also
    // consume a buffered search query.
    Self.attachPendingSceneIfNeeded()
    Self.attachPendingDashboardIfNeeded()
  }

  private static func emit(_ event: String, _ body: Any) {
    guard let instance else {
      // JS-backed CarPlay controls silently do nothing without the bridge.
      // Log it so a device-console capture can tell a missing bridge apart
      // from a tap that never reached the app.
      NSLog("[PolarisCarPlay] dropping %@: React Native module not attached", event)
      return
    }
    instance.sendEvent(withName: event, body: body)
  }

  /// Publishes a buffered scene connection. Always activates on the main
  /// thread: `init` and `startObserving` run on RN bridge queues, and
  /// UIKit/CarPlay calls made off-main raise and abort the process (SIGABRT on
  /// CarPlay connect).
  ///
  /// Activation deliberately does NOT wait for the RN-managed instance. A
  /// cold launch from the CarPlay home screen may create only the CarPlay
  /// template scene, never the phone window scene — so React Native (and this
  /// module) can attach much later. Gating on `instance` left the app icon
  /// unresponsive; the template is purely native, and `carPlayConnected` is
  /// replayed to JS once the module attaches and starts observing.
  static func attachPendingSceneIfNeeded() {
    guard pendingInterfaceController != nil, pendingWindow != nil else { return }
    guard Thread.isMainThread else {
      DispatchQueue.main.async { Self.attachPendingSceneIfNeeded() }
      return
    }
    mapTemplateManager.activate(
      interfaceController: pendingInterfaceController!, window: pendingWindow!)
    publishSceneConnectionIfNeeded()
  }

  /// Publishes `carPlayConnected` once per CarPlay session, from whichever
  /// scene connected first (full-screen template or Dashboard) — and replays
  /// it when the React Native module attaches later. A query typed before JS
  /// attached is replayed right after, now that the manager's connected flag
  /// is set.
  private static func publishSceneConnectionIfNeeded() {
    guard instance != nil, isAnySceneConnected, !hasPublishedSceneConnection else { return }
    guard Thread.isMainThread else {
      DispatchQueue.main.async { Self.publishSceneConnectionIfNeeded() }
      return
    }
    hasPublishedSceneConnection = true
    emitContentStyle(dark: mapTemplateManager.contentStyleIsDark)
    emit("carPlayConnected", ["connected": true])
    // Replay a query the driver typed before JS attached (cold launch), now
    // that `carPlayConnected` has set the manager's connected flag.
    if let query = pendingSearchQuery {
      pendingSearchQuery = nil
      emit("searchQuery", ["query": query])
    }
  }

  /// Tears the session down and notifies JS once no CarPlay scene remains.
  private static func publishSceneDisconnectionIfNeeded() {
    guard !isAnySceneConnected else { return }
    mapTemplateManager.deactivate()
    pendingDashboardWindow = nil
    pendingSearchQuery = nil
    if hasPublishedSceneConnection {
      hasPublishedSceneConnection = false
      emit("carPlayDisconnected", ["connected": false])
    }
    // The next session re-publishes the content style from scratch.
    lastEmittedContentStyleDark = nil
  }

  /// Attaches the buffered CarPlay Dashboard window to a second map host so
  /// the split view shows the Polaris map (Apple/Google Maps parity). Counts
  /// as a CarPlay connection on its own: the Dashboard can be the only scene
  /// attached, and its Home/Work shortcut buttons are JS-driven.
  static func dashboardSceneDidConnect(
    window: UIWindow, dashboardController: CPDashboardController
  ) {
    NSLog("[PolarisCarPlay] dashboard scene connected")
    isDashboardSceneConnected = true
    pendingDashboardWindow = window
    DispatchQueue.main.async {
      Self.mapTemplateManager.dashboardControllerDidConnect(dashboardController)
      Self.attachPendingDashboardIfNeeded()
      // The dashboard scene can connect on its own; make sure the head unit's
      // light/dark content style is known before publishing the connection so
      // the dashboard map isn't forced to light.
      Self.mapTemplateManager.ensureSessionConfiguration()
      Self.publishSceneConnectionIfNeeded()
      Self.scheduleContentStyleRefresh()
    }
  }

  static func dashboardSceneDidDisconnect() {
    NSLog("[PolarisCarPlay] dashboard scene disconnected")
    DispatchQueue.main.async {
      Self.isDashboardSceneConnected = false
      Self.mapTemplateManager.dashboardControllerDidDisconnect()
      Self.mapTemplateManager.detachDashboard()
      Self.pendingDashboardWindow = nil
      Self.publishSceneDisconnectionIfNeeded()
    }
  }

  private static func attachPendingDashboardIfNeeded() {
    guard let window = pendingDashboardWindow else { return }
    guard Thread.isMainThread else {
      DispatchQueue.main.async { Self.attachPendingDashboardIfNeeded() }
      return
    }
    mapTemplateManager.attachDashboard(window: window)
  }

  // MARK: - Scene lifecycle (called by CarPlaySceneDelegate)

  static func sceneDidConnect(interfaceController: CPInterfaceController, window: CPWindow) {
    NSLog("[PolarisCarPlay] template scene connected")
    pendingInterfaceController = interfaceController
    pendingWindow = window
    isSceneConnected = true
    DispatchQueue.main.async {
      Self.attachPendingSceneIfNeeded()
      Self.scheduleContentStyleRefresh()
    }
  }

  /// The CarPlay scene became active (fires on a cold launch from the CarPlay
  /// home screen too). Re-assert the map window and retry the built-in style if
  /// it never loaded — otherwise a cold launch shows a blank map until the
  /// phone app is opened and pushes the phone style.
  static func sceneDidBecomeActive() {
    DispatchQueue.main.async {
      Self.mapTemplateManager.refreshPresentation()
      Self.refreshContentStyle()
    }
  }

  /// Re-reads the head unit's light/dark content style and pushes it to JS.
  ///
  /// `CPSessionConfiguration.contentStyle` is not necessarily populated the
  /// instant the configuration is created, and a steady-state car never fires
  /// `contentStyleChanged`. A Dashboard-only session (the Dashboard scene is
  /// the only one attached) would therefore keep the initial "light" value and
  /// its split-view map stayed light until the full-screen scene presented and
  /// corrected it. Re-reading on scene activation closes that gap.
  static func refreshContentStyle() {
    emitContentStyle(dark: mapTemplateManager.contentStyleIsDark)
  }

  /// Delays for the post-connect content-style re-reads. Bounded: a session
  /// whose head unit never reports a style settles on the CarPlay window's
  /// trait collection (see `contentStyleIsDark`) instead of polling forever.
  private static let contentStyleRefreshDelays: [TimeInterval] = [0.5, 2, 5, 10, 30]

  /// Re-reads the head unit's content style a few times after a scene attaches,
  /// in case it resolves late — the Dashboard scene in particular can connect
  /// long before the full-screen scene that used to correct it. The emit is
  /// deduped, so a steady value costs nothing.
  private static func scheduleContentStyleRefresh() {
    for delay in contentStyleRefreshDelays {
      DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
        guard isAnySceneConnected else { return }
        refreshContentStyle()
      }
    }
  }

  static func sceneDidDisconnect(interfaceController: CPInterfaceController) {
    NSLog("[PolarisCarPlay] template scene disconnected")
    DispatchQueue.main.async {
      Self.isSceneConnected = false
      Self.pendingInterfaceController = nil
      Self.pendingWindow = nil
      if Self.isDashboardSceneConnected {
        // The Dashboard scene can outlive the full-screen one: keep its map
        // host (and the active trip it renders) alive.
        Self.mapTemplateManager.detachTemplateScene()
      }
      Self.publishSceneDisconnectionIfNeeded()
    }
  }

  // MARK: - RCTEventEmitter

  override static func requiresMainQueueSetup() -> Bool {
    return false
  }

  override func supportedEvents() -> [String]! {
    return [
      "carPlayConnected", "carPlayDisconnected", "searchQuery", "searchResultSelected",
      "searchResultAddStop", "carPlayRouteStart", "carPlayContentStyleChanged",
      "carPlayToggleMute", "carPlayArrivalDismiss", "carPlayFasterRouteAccept",
      "carPlayFasterRouteDismiss", "carPlayDashboardFavorite",
      "carPlayNavigationCancelled", "carPlayLocateRequest", "carPlayReportIncident",
    ]
  }

  override func startObserving() {
    NSLog("[PolarisCarPlay] startObserving: JS bridge attached")
    Self.attachPendingSceneIfNeeded()
    // A fresh JS runtime (first attach, or a fast refresh) needs the current
    // connection state even if an earlier publish went to a previous runtime —
    // `init` may have emitted before JS subscribed, and RCTEventEmitter drops
    // events with no listeners.
    if Self.isAnySceneConnected {
      Self.hasPublishedSceneConnection = false
    }
    // A fresh runtime has not seen the content style yet, so the dedupe must
    // not suppress the publish below.
    Self.lastEmittedContentStyleDark = nil
    Self.publishSceneConnectionIfNeeded()
    Self.attachPendingDashboardIfNeeded()
    Self.scheduleContentStyleRefresh()
  }

  // MARK: - JS API (mirrors NativePolarisCarPlay.ts)

  @objc func updateNavigation(_ data: NSDictionary) {
    let payload = CarPlayNavigationUpdate(from: data)
    DispatchQueue.main.async { Self.mapTemplateManager.applyNavigationUpdate(payload) }
  }

  @objc func startNavigation(_ data: NSDictionary) {
    DispatchQueue.main.async { Self.mapTemplateManager.startNavigation(with: data) }
  }

  @objc func endNavigation() {
    DispatchQueue.main.async { Self.mapTemplateManager.endNavigation() }
  }

  @objc func showTripPreview(_ data: NSDictionary) {
    DispatchQueue.main.async { Self.mapTemplateManager.showTripPreview(with: data) }
  }

  @objc func hideTripPreview() {
    DispatchQueue.main.async { Self.mapTemplateManager.hideTripPreview() }
  }

  @objc func showArrival(_ data: NSDictionary) {
    DispatchQueue.main.async { Self.mapTemplateManager.showArrival(with: data) }
  }

  @objc func showIncidentAlert(_ data: NSDictionary) {
    DispatchQueue.main.async { Self.mapTemplateManager.showIncidentAlert(with: data) }
  }

  @objc func showFasterRouteAlert(_ data: NSDictionary) {
    DispatchQueue.main.async { Self.mapTemplateManager.showFasterRouteAlert(with: data) }
  }

  @objc func updateIncidents(_ incidents: NSArray) {
    let markers = incidents.compactMap { element -> CarPlayIncidentMarker? in
      guard let dict = element as? NSDictionary,
        let lat = (dict["lat"] as? NSNumber)?.doubleValue,
        let lng = (dict["lng"] as? NSNumber)?.doubleValue
      else { return nil }
      guard let coordinate = CarPlaySafe.coordinate(latitude: lat, longitude: lng) else {
        CarPlaySafe.noteRejected("incident.lat", lat)
        return nil
      }
      return CarPlayIncidentMarker(
        coordinate: coordinate,
        type: dict["type"] as? String ?? "other"
      )
    }
    DispatchQueue.main.async { Self.mapTemplateManager.updateIncidents(markers) }
  }

  private static func parseSearchItems(_ results: NSArray) -> [CarPlaySearchItem] {
    results.compactMap { element -> CarPlaySearchItem? in
      guard let dict = element as? NSDictionary,
        let name = dict["name"] as? String,
        let lat = (dict["lat"] as? NSNumber)?.doubleValue,
        let lng = (dict["lng"] as? NSNumber)?.doubleValue
      else { return nil }
      // A result row is only useful if tapping it can start a place: a
      // non-finite coordinate reaches MKPlacemark/MapKit and raises.
      guard CarPlaySafe.coordinate(latitude: lat, longitude: lng) != nil else {
        CarPlaySafe.noteRejected("searchResult.lat", lat)
        return nil
      }
      return CarPlaySearchItem(
        name: name,
        subtitle: dict["subtitle"] as? String ?? "",
        lat: lat,
        lng: lng,
        kind: dict["kind"] as? String ?? "",
        section: dict["section"] as? String ?? ""
      )
    }
  }

  @objc func pushSearchResults(_ results: NSArray, query: String, isFinal: Bool) {
    let items = Self.parseSearchItems(results)
    NSLog(
      "[PolarisCarPlay] pushSearchResults '\(query)' raw=\(results.count) parsed=\(items.count) final=\(isFinal)"
    )
    DispatchQueue.main.async {
      Self.mapTemplateManager.replaceSearchResults(items, query: query, isFinal: isFinal)
    }
  }

  /// Pre-search suggestions (Pinned + Recents) for the floating map panel.
  @objc func updateHomeSuggestions(_ results: NSArray) {
    let items = Self.parseSearchItems(results)
    DispatchQueue.main.async { Self.mapTemplateManager.updateHomeSuggestions(items) }
  }

  private static func parseSearchShortcuts(_ shortcuts: NSArray) -> [CarPlaySearchShortcut] {
    shortcuts.compactMap { element -> CarPlaySearchShortcut? in
      guard let dict = element as? NSDictionary,
        let name = dict["name"] as? String,
        let query = dict["query"] as? String
      else { return nil }
      return CarPlaySearchShortcut(
        name: name,
        query: query,
        kind: dict["kind"] as? String ?? ""
      )
    }
  }

  /// Add-stop shortcuts (Gas / EV charging / Fast food / Coffee) shown at the
  /// top of the empty search list and in the floating map panel.
  @objc func updateSearchShortcuts(_ shortcuts: NSArray) {
    let items = Self.parseSearchShortcuts(shortcuts)
    DispatchQueue.main.async { Self.mapTemplateManager.updateSearchShortcuts(items) }
  }

  /// Dashboard shortcut buttons (Home / Work / first custom place) pushed from
  /// JS so the split-view card mirrors the app's favorites instead of a fixed
  /// pair. CarPlay shows at most two, so JS sends at most two.
  @objc func updateDashboardShortcuts(_ results: NSArray) {
    let items = Self.parseDashboardShortcuts(results)
    DispatchQueue.main.async { Self.mapTemplateManager.updateDashboardShortcuts(items) }
  }

  private static func parseDashboardShortcuts(_ results: NSArray) -> [CarPlayDashboardShortcut] {
    results.compactMap { element -> CarPlayDashboardShortcut? in
      guard let dict = element as? NSDictionary,
        let id = dict["id"] as? String,
        let title = dict["title"] as? String
      else { return nil }
      return CarPlayDashboardShortcut(
        id: id,
        kind: dict["kind"] as? String ?? "",
        title: title,
        subtitle: dict["subtitle"] as? String ?? ""
      )
    }
  }

  @objc func updateMapCenter(_ lat: Double, lng: Double, heading: Double, speedMps: Double) {
    // The bridge converts every JS number, including NaN/Infinity, straight to
    // a Double: validate here so nothing downstream has to.
    guard CarPlaySafe.coordinate(latitude: lat, longitude: lng) != nil else {
      CarPlaySafe.noteRejected("updateMapCenter.lat", lat)
      return
    }
    let safeHeading = heading.isFinite ? heading : -1
    let safeSpeed = CarPlaySafe.finite(speedMps)
    DispatchQueue.main.async {
      Self.mapTemplateManager.updateCamera(
        lat: lat, lng: lng, heading: safeHeading, speedMps: safeSpeed)
    }
  }

  @objc func updateMapStyle(_ json: String) {
    DispatchQueue.main.async { Self.mapTemplateManager.applyMapStyle(json) }
  }

  @objc func updateRouteTraffic(_ ranges: NSArray) {
    let parsed = ranges.compactMap { element -> RouteTrafficRange? in
      guard let dict = element as? NSDictionary,
        let hex = dict["color"] as? String,
        let from = (dict["from"] as? NSNumber)?.intValue,
        let to = (dict["to"] as? NSNumber)?.intValue,
        let color = UIColor(hexString: hex)
      else { return nil }
      return RouteTrafficRange(color: color, hex: hex, from: from, to: to)
    }
    DispatchQueue.main.async { Self.mapTemplateManager.applyRouteTraffic(parsed) }
  }

  @objc func showReroutingAlert() {
    DispatchQueue.main.async { Self.mapTemplateManager.showReroutingAlert() }
  }

  @objc func hideNavigationAlert() {
    DispatchQueue.main.async { Self.mapTemplateManager.hideNavigationAlert() }
  }

  @objc
  func isConnected(
    _ resolve: @escaping RCTPromiseResolveBlock,
    rejecter reject: @escaping RCTPromiseRejectBlock
  ) {
    resolve(Self.isAnySceneConnected)
  }
}

// MARK: - Payload models

struct CarPlaySearchItem {
  let name: String
  let subtitle: String
  let lat: Double
  let lng: Double
  /// Row icon kind ("home" / "work" / "pin" / "recent"); "" for typed results.
  let kind: String
  /// Section the row belongs to ("pinned" / "recent"); "" for typed results.
  let section: String
}

/// One pre-search shortcut row (Gas / EV charging / Fast food / Coffee).
/// Tapping it runs `query` through the same unified search as typed text.
struct CarPlaySearchShortcut {
  /// Row title, e.g. "Gas Stations".
  let name: String
  /// Category query run through the unified search on tap.
  let query: String
  /// Row icon kind ("fuel" / "charging_station" / "fast_food" / "cafe").
  let kind: String
}

/// One CarPlay Dashboard shortcut button, mirroring a phone favorite. The `id`
/// is the favorite's storage id (`home` / `work` / `pin-…`), so a tap routes to
/// exactly the place the button shows.
struct CarPlayDashboardShortcut {
  let id: String
  /// Favorite kind ("home" / "work" / "pin"); drives the button icon.
  let kind: String
  let title: String
  let subtitle: String
}

struct CarPlayLaneInfo {
  let laneCount: Int
  let activeLanes: [Int]
  let laneDirections: [String]

  init?(from data: NSDictionary) {
    guard
      let count = (data["laneCount"] as? NSNumber)?.intValue,
      let directions = data["laneDirections"] as? NSArray
    else { return nil }
    laneCount = count
    activeLanes = Set((data["activeLanes"] as? NSArray ?? []).compactMap { ($0 as? NSNumber)?.intValue }).sorted()
    laneDirections = directions.compactMap { $0 as? String }
  }

  var isUsable: Bool { laneCount >= 2 && laneDirections.count >= 2 }
}

struct CarPlayNavigationUpdate {
  let isNavigating: Bool
  let instruction: String
  let displayInstruction: String
  let maneuverType: String
  let distanceToTurnMeters: Double
  let durationToTurnSeconds: Double
  let etaSeconds: Double
  let remainingDistanceMeters: Double
  let nextInstruction: String?
  let nextManeuverType: String?
  let nextDistanceMeters: Double
  let nextStreetNames: [String]
  let speedLimitValue: Double?
  let speedLimitUnit: String
  let laneGuidance: CarPlayLaneInfo?
  let isRerouting: Bool
  let muted: Bool
  /// Overall route traffic color for the ETA pill: green/orange/red/default.
  let etaColor: String
  /// Highway exit number/label for exit maneuvers (e.g. "91B").
  let highwayExitLabel: String?
  /// Phone unit preference (imperial vs metric) for travel-estimate distances.
  let useMetric: Bool

  init(from data: NSDictionary) {
    isNavigating = (data["isNavigating"] as? NSNumber)?.boolValue ?? false
    instruction = data["instruction"] as? String ?? ""
    // Phone-banner text (verbal-first); fall back to the raw instruction.
    let display = data["displayInstruction"] as? String ?? ""
    displayInstruction = display.isEmpty ? instruction : display
    maneuverType = data["maneuverType"] as? String ?? ""
    distanceToTurnMeters = CarPlaySafe.finite((data["distanceToTurnMeters"] as? NSNumber)?.doubleValue ?? 0)
    durationToTurnSeconds = CarPlaySafe.finite(
      (data["durationToTurnSeconds"] as? NSNumber)?.doubleValue ?? 0)
    etaSeconds = CarPlaySafe.finite((data["etaSeconds"] as? NSNumber)?.doubleValue ?? 0)
    remainingDistanceMeters = CarPlaySafe.finite(
      (data["remainingDistanceMeters"] as? NSNumber)?.doubleValue ?? 0)
    nextInstruction = data["nextInstruction"] as? String
    nextManeuverType = data["nextManeuverType"] as? String
    nextDistanceMeters = CarPlaySafe.finite((data["nextDistanceMeters"] as? NSNumber)?.doubleValue ?? 0)
    nextStreetNames = (data["nextStreetNames"] as? NSArray ?? []).compactMap { $0 as? String }
    // Preferred unit-aware fields; falls back to the legacy mph field.
    let rawLimit = CarPlaySafe.finite(
      (data["speedLimitValue"] as? NSNumber)?.doubleValue
        ?? (data["speedLimitMph"] as? NSNumber)?.doubleValue ?? 0)
    if rawLimit > 0 {
      speedLimitValue = rawLimit
      let unit = data["speedLimitUnit"] as? String ?? "mph"
      speedLimitUnit = unit == "km/h" ? "km/h" : "mph"
    } else {
      speedLimitValue = nil
      speedLimitUnit = "mph"
    }
    if let lanes = data["laneGuidance"] as? NSDictionary {
      laneGuidance = CarPlayLaneInfo(from: lanes)
    } else {
      laneGuidance = nil
    }
    isRerouting = (data["isRerouting"] as? NSNumber)?.boolValue ?? false
    muted = (data["muted"] as? NSNumber)?.boolValue ?? false
    etaColor = data["etaColor"] as? String ?? "default"
    let exit = data["highwayExitLabel"] as? String ?? ""
    highwayExitLabel = exit.isEmpty ? nil : exit
    useMetric = (data["useMetric"] as? NSNumber)?.boolValue ?? false
  }

  /// Identity of the maneuver pair. Distance/ETA changes must NOT create new
  /// maneuver objects — they go through `updateEstimates(for:)` instead, or
  /// CarPlay re-renders the guidance card on every update (visible flicker).
  var signature: String {
    "\(maneuverType)|\(displayInstruction)|\(nextManeuverType ?? "")|\(nextInstruction ?? "")|\(laneGuidance != nil)"
  }
}

struct CarPlayManeuverStep {
  let instruction: String
  /// Phone-banner text (verbal-first); preferred for display.
  let displayInstruction: String
  let maneuverType: String
  let distanceMeters: Double
  let durationSeconds: Double
  /// Mirrors the update-path signature so the first live update is flicker-free.
  let hasLaneGuidance: Bool
}

/// One traffic-colored run over the route shape. `from`/`to` are inclusive
/// indices into the precision-6 decoded polyline, matching the JS builder.
struct RouteTrafficRange {
  let color: UIColor
  let hex: String
  let from: Int
  let to: Int
}

/// A crowd-reported incident to draw on the CarPlay map.
struct CarPlayIncidentMarker {
  let coordinate: CLLocationCoordinate2D
  let type: String
}

extension UIColor {
  /// Parses `#RRGGBB` / `RRGGBB` (and `#RGB` shorthand). Returns nil for junk.
  convenience init?(hexString: String) {
    var hex = hexString.trimmingCharacters(in: .whitespacesAndNewlines)
    if hex.hasPrefix("#") { hex.removeFirst() }
    if hex.count == 3 {
      hex = hex.map { "\($0)\($0)" }.joined()
    }
    guard hex.count == 6, let value = UInt32(hex, radix: 16) else { return nil }
    self.init(
      red: CGFloat((value & 0xFF0000) >> 16) / 255,
      green: CGFloat((value & 0x00FF00) >> 8) / 255,
      blue: CGFloat(value & 0x0000FF) / 255,
      alpha: 1
    )
  }
}

struct CarPlayStartNavigationPayload {
  let destinationName: String
  let destinationLat: Double
  let destinationLng: Double
  let encodedPolyline: String
  /// Phone route-preview summary ("26 min · 13.8 mi"); preferred over local formatting.
  let routeSummary: String?
  /// Phone unit preference (imperial vs metric) for travel-estimate distances.
  let useMetric: Bool
  let maneuvers: [CarPlayManeuverStep]

  init?(from data: NSDictionary) {
    guard
      let name = data["destinationName"] as? String,
      let lat = (data["destinationLat"] as? NSNumber)?.doubleValue,
      let lng = (data["destinationLng"] as? NSNumber)?.doubleValue,
      let polyline = data["encodedPolyline"] as? String,
      CarPlaySafe.coordinate(latitude: lat, longitude: lng) != nil,
      !polyline.isEmpty
    else { return nil }
    destinationName = name
    destinationLat = lat
    destinationLng = lng
    encodedPolyline = polyline
    routeSummary = data["routeSummary"] as? String
    useMetric = (data["useMetric"] as? NSNumber)?.boolValue ?? false
    var steps: [CarPlayManeuverStep] = []
    if let list = data["maneuvers"] as? NSArray {
      for entry in list {
        guard let m = entry as? NSDictionary,
          let instruction = m["instruction"] as? String
        else { continue }
        let display = m["displayInstruction"] as? String ?? ""
        steps.append(
          CarPlayManeuverStep(
            instruction: instruction,
            displayInstruction: display.isEmpty ? instruction : display,
            maneuverType: m["maneuverType"] as? String ?? "",
            distanceMeters: CarPlaySafe.finite(
              (m["distanceMeters"] as? NSNumber)?.doubleValue ?? 0),
            durationSeconds: CarPlaySafe.finite(
              (m["durationSeconds"] as? NSNumber)?.doubleValue ?? 0),
            hasLaneGuidance: (m["hasLaneGuidance"] as? NSNumber)?.boolValue ?? false
          ))
      }
    }
    maneuvers = steps
  }
}

/// One route the driver can pick from the CarPlay trip preview.
struct CarPlayTripPreviewRoute {
  let encodedPolyline: String
  let summary: String
  let distanceMeters: Double
  let durationSeconds: Double
}

struct CarPlayTripPreviewPayload {
  let destinationName: String
  let destinationLat: Double
  let destinationLng: Double
  let routes: [CarPlayTripPreviewRoute]
  /// Phone unit preference (imperial vs metric) for the displayed distances.
  let useMetric: Bool

  init?(from data: NSDictionary) {
    guard
      let name = data["destinationName"] as? String,
      let lat = (data["destinationLat"] as? NSNumber)?.doubleValue,
      let lng = (data["destinationLng"] as? NSNumber)?.doubleValue,
      let rawRoutes = data["routes"] as? NSArray,
      CarPlaySafe.coordinate(latitude: lat, longitude: lng) != nil
    else { return nil }
    destinationName = name
    destinationLat = lat
    destinationLng = lng
    useMetric = (data["useMetric"] as? NSNumber)?.boolValue ?? false
    var parsed: [CarPlayTripPreviewRoute] = []
    for entry in rawRoutes {
      guard
        let route = entry as? NSDictionary,
        let polyline = route["encodedPolyline"] as? String,
        !polyline.isEmpty
      else { continue }
      parsed.append(
        CarPlayTripPreviewRoute(
          encodedPolyline: polyline,
          summary: route["summary"] as? String ?? "",
          distanceMeters: CarPlaySafe.finite(
            (route["distanceMeters"] as? NSNumber)?.doubleValue ?? 0),
          durationSeconds: CarPlaySafe.finite(
            (route["durationSeconds"] as? NSNumber)?.doubleValue ?? 0)
        ))
    }
    routes = parsed
  }
}

// MARK: - Templates and navigation session management

/// Owns the CPMapTemplate / CPSearchTemplate and the active navigation
/// session. All methods must run on the main thread.
final class CarPlayTemplateManager: NSObject, CPSearchTemplateDelegate,
  CPMapTemplateDelegate, CPSessionConfigurationDelegate, CPInterfaceControllerDelegate
{
  private var interfaceController: CPInterfaceController?
  /// The controller that has already received our root template. Presenting a
  /// root template twice on one `CPInterfaceController` raises
  /// `NSInvalidArgumentException`, and a reconnect can hand back the same
  /// controller with a new window.
  private var rootTemplateOwner: ObjectIdentifier?
  private var mapTemplate: CPMapTemplate?
  private var searchTemplate: CPSearchTemplate?
  private var sessionConfiguration: CPSessionConfiguration?

  private var navigationSession: CPNavigationSession?
  private var activeTrip: CPTrip?
  private var activePolyline = ""
  private var maneuverSignature = ""
  private var previewTrip: CPTrip?
  private var previewRoutes: [CarPlayTripPreviewRoute] = []
  private var previewDestination: CLLocationCoordinate2D?
  private var activeAlert: CPNavigationAlert?
  private var muteButton: CPBarButton?
  private var overviewButton: CPBarButton?
  private var recenterBarButton: CPBarButton?
  private var isMuted = false
  private var isOverview = false

  /// Phone NextTurnBanner base colour (rgba(26,47,62,0.72) flattened).
  private static let guidanceBackgroundColor = UIColor(
    red: 26 / 255, green: 47 / 255, blue: 62 / 255, alpha: 1)
  private var searchItems: [CarPlaySearchItem] = []
  /// The last batch that had rows. An empty intermediate batch (or a Submit
  /// before the answer for the current text lands) must never blank the list,
  /// so the rows already on screen are kept here until a final empty answer
  /// clears them.
  private var lastNonEmptySearchItems: [CarPlaySearchItem] = []
  /// Pre-search suggestions (Pinned + Recents) shown in the floating map panel.
  private var homeSuggestions: [CarPlaySearchItem] = []
  /// Add-stop shortcuts (Gas / Charging / Fast food / Coffee), pushed by JS.
  /// Static config: rendered above the Pinned/Recents rows.
  private var searchShortcuts: [CarPlaySearchShortcut] = []
  private var activeSearchText = ""
  private var pendingSearchCompletion: (([CPListItem]) -> Void)?
  /// The results list pushed when the driver taps the keyboard's search button
  /// (leaves the search template, which dismisses the keyboard). Later search
  /// batches update it in place.
  private var searchResultsTemplate: CPListTemplate?
  /// Bounds a JS search round-trip so the list settles instead of spinning
  /// forever when the bridge never answers.
  private var searchDeadlineTimer: Timer?
  /// One-shot re-ask when a query produced no answer at all (e.g. the phone's
  /// display is asleep and iOS froze the JS debounce timer).
  private var searchReaskTimer: Timer?
  private var appliedStyleHash = 0
  /// The floating Pinned/Recents overlay (iOS 27 `CPMapPanel`). Stored as
  /// `Any?` so the property itself doesn't require the iOS 27 availability.
  private var homePanel: Any?
  private var homePanelVisible = false
  /// Latest navigation start that arrived while the map template was not the
  /// top template (the pop back from search/results is animated). Starting a
  /// guidance session on a map template CarPlay isn't presenting can raise, so
  /// the payload waits here until `templateDidAppear` shows the map.
  private var pendingNavigationStart: NSDictionary?

  private lazy var mapViewHost = CarPlayMapViewHost(mode: .full)
  private weak var templateWindow: UIWindow?
  private var dashboardWindow: UIWindow?
  private var dashboardHost: CarPlayMapViewHost?
  /// The Dashboard scene's controller (managed by the connected scene). Held so
  /// favorite changes pushed from JS can refresh the shortcut card live.
  private var dashboardController: CPDashboardController?
  /// Latest shortcut config pushed from JS; replayed to each dashboard scene
  /// (it can connect before or after JS attaches and pushes favorites).
  private var dashboardShortcuts: [CarPlayDashboardShortcut] = []
  /// Last values pushed to the map hosts, replayed to a dashboard tile that
  /// attaches after the template scene (CarPlay connects the two scenes
  /// independently).
  private var lastStyleJson: String?
  private var routeState: (encoded: String, destination: CLLocationCoordinate2D?, alternates: [String])?
  private var trafficState: [RouteTrafficRange] = []
  private var incidentState: [CarPlayIncidentMarker] = []
  private var cameraState: (lat: Double, lng: Double, heading: Double, speedMps: Double)?
  private var navigationActive = false
  /// Phone unit preference, mirrored so travel-estimate distances match the
  /// phone (miles vs km) instead of CarPlay's raw meters.
  private var useMetric = false

  /// Creates the CarPlay session configuration on demand.
  ///
  /// This object is the only source of the head unit's light/dark content
  /// style, and it was previously created only in `activate` (the full-screen
  /// template scene). When the Dashboard scene is the only attached scene (the
  /// app never opened to full screen), `sessionConfiguration` was nil, so the
  /// connection publish reported a false "light" style and the dashboard map
  /// was forced light until the full-screen scene connected. Creating it here
  /// lets the dashboard alone report the real content style.
  @discardableResult
  func ensureSessionConfiguration() -> CPSessionConfiguration {
    if let existing = sessionConfiguration { return existing }
    let config = CPSessionConfiguration(delegate: self)
    sessionConfiguration = config
    return config
  }

  func activate(interfaceController: CPInterfaceController, window: CPWindow) {
    // Reconnect on a controller that already has our root template: a second
    // `setRootTemplate` is an unsuccessful presentation and raises. Reuse the
    // presented template and only repaint the window content.
    let owner = ObjectIdentifier(interfaceController)
    if rootTemplateOwner == owner {
      NSLog("[PolarisCarPlay] root template already presented; reusing it")
      self.interfaceController = interfaceController
      interfaceController.delegate = self
      templateWindow = window
      mapViewHost.activate(in: window, dark: contentStyleIsDark)
      mapViewHost.isNavigating = navigationActive
      configureHost(mapViewHost)
      mapViewHost.reassertWindowContent()
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
        self?.mapViewHost.reassertWindowContent()
      }
      return
    }
    if self.interfaceController != nil {
      // Same scene re-activating: nothing to rebuild.
      if self.interfaceController === interfaceController, templateWindow === window { return }
      // A reconnect can arrive without a matching disconnect callback (older
      // builds only implemented the no-window disconnect variant), leaving a
      // stale interface controller and a window the system has already
      // cleared. Tear the stale full-screen scene down and build a fresh one;
      // the route/camera/style caches are preserved so the new host repaints
      // immediately.
      NSLog("[PolarisCarPlay] replacing stale template scene")
      detachTemplateScene()
    }
    self.interfaceController = interfaceController
    interfaceController.delegate = self
    templateWindow = window
    rootTemplateOwner = owner

    mapViewHost.activate(in: window, dark: contentStyleIsDark)
    mapViewHost.isNavigating = navigationActive

    let template = CPMapTemplate()
    template.mapDelegate = self
    template.mapButtons = makeMapButtons()
    // Base tint for the guidance banner, matching the phone's NextTurnBanner.
    template.guidanceBackgroundColor = Self.guidanceBackgroundColor
    // Apple Maps keeps the map full-bleed and auto-hides the top bar during
    // navigation; the mute/overview controls reappear when the driver taps.
    template.automaticallyHidesNavigationBar = true
    configureNavigationBar(template)
    mapTemplate = template

    let search = CPSearchTemplate()
    search.delegate = self
    searchTemplate = search

    ensureSessionConfiguration()

    // Reconnecting while the Dashboard scene kept the session alive leaves JS
    // believing CarPlay was never disconnected, so replay the current
    // style/route/camera into the fresh full-screen host.
    configureHost(mapViewHost)

    // Reconnecting mid-trip: re-open the navigation session so the guidance
    // card resumes instead of showing only the bare route until the next JS
    // update arrives.
    if navigationActive, let trip = activeTrip {
      navigationSession = template.startNavigationSession(for: trip)
    }

    // Presenting the root template can clear the CPWindow's content (the map),
    // so re-assert it as soon as the template is up, and once more shortly
    // after in case the system clears it during the presentation animation.
    interfaceController.setRootTemplate(template, animated: false) { [weak self] _, _ in
      self?.mapViewHost.reassertWindowContent()
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
      self?.mapViewHost.reassertWindowContent()
    }
  }

  /// Drops the full-screen template scene while keeping the trip/route/camera
  /// caches (and the Dashboard map host) alive: the Dashboard scene can outlive
  /// the template scene, and a reconnect that arrives without a disconnect
  /// callback still needs the cached state to repaint immediately.
  func detachTemplateScene() {
    mapViewHost.deactivate()
    templateWindow = nil
    interfaceController = nil
    mapTemplate = nil
    searchTemplate = nil
    // Keep `sessionConfiguration` alive: the Dashboard scene can outlive the
    // full-screen template scene and still needs head-unit light/dark updates.
    // Finish the session first: leaving it dangling keeps the guidance card
    // alive for a trip that no longer has a template (and the next reconnect
    // starts a second session for the same trip).
    navigationSession?.finishTrip()
    navigationSession = nil
    maneuverSignature = ""
    activeAlert = nil
    isOverview = false
    muteButton = nil
    overviewButton = nil
    recenterButton = nil
    recenterBarButton = nil
    searchMapButton = nil
    endMapButton = nil
    reportMapButton = nil
    searchItems = []
    activeSearchText = ""
    pendingSearchCompletion = nil
    searchResultsTemplate = nil
    lastNonEmptySearchItems = []
    searchDeadlineTimer?.invalidate()
    searchDeadlineTimer = nil
    searchReaskTimer?.invalidate()
    searchReaskTimer = nil
    homePanel = nil
    homePanelVisible = false
    pendingNavigationStart = nil
  }

  func deactivate() {
    endNavigation()
    // A fresh session must present a root template again.
    rootTemplateOwner = nil
    activeTrip = nil
    activePolyline = ""
    maneuverSignature = ""
    appliedStyleHash = 0
    isMuted = false
    isOverview = false
    muteButton = nil
    overviewButton = nil
    recenterButton = nil
    recenterBarButton = nil
    searchMapButton = nil
    endMapButton = nil
    reportMapButton = nil
    detachDashboard()
    templateWindow = nil
    lastStyleJson = nil
    routeState = nil
    trafficState = []
    incidentState = []
    cameraState = nil
    navigationActive = false
    mapViewHost.deactivate()
    interfaceController = nil
    mapTemplate = nil
    searchTemplate = nil
    sessionConfiguration = nil
    searchItems = []
    activeSearchText = ""
    pendingSearchCompletion = nil
    searchResultsTemplate = nil
    lastNonEmptySearchItems = []
    searchDeadlineTimer?.invalidate()
    searchDeadlineTimer = nil
    searchReaskTimer?.invalidate()
    searchReaskTimer = nil
    pendingNavigationStart = nil
  }

  /// CarPlay scene activation / cold-launch recovery: re-assert the map window
  /// and retry the built-in style when JS never pushed one.
  func refreshPresentation() {
    mapViewHost.refreshPresentation()
  }

  // MARK: Map hosts (template + CarPlay Dashboard split view)

  private var renderHosts: [CarPlayMapViewHost] {
    var hosts = [mapViewHost]
    if let dashboard = dashboardHost { hosts.append(dashboard) }
    return hosts
  }

  private func forEachHost(_ body: (CarPlayMapViewHost) -> Void) {
    renderHosts.forEach(body)
  }

  /// Records the CarPlay Dashboard window and renders the live Polaris map into
  /// it — idle or navigating (Apple Maps shows its map on the Dashboard when no
  /// trip is active too). The host is kept for the lifetime of the scene, so an
  /// idle Dashboard shows the map and the moving 3D view instead of a blank tile.
  func attachDashboard(window: UIWindow) {
    dashboardWindow = window
    attachDashboardHostIfNeeded()
  }

  func detachDashboard() {
    detachDashboardHost()
    dashboardWindow = nil
  }

  // MARK: Dashboard shortcut buttons (Home / Work / first custom place)

  /// Records the connected Dashboard controller and applies the latest shortcut
  /// config. JS may push favorites before or after the scene connects.
  func dashboardControllerDidConnect(_ controller: CPDashboardController) {
    dashboardController = controller
    applyDashboardShortcuts()
  }

  /// The Dashboard scene went away; drop the controller but keep the last
  /// shortcut config so a reconnect repaints immediately.
  func dashboardControllerDidDisconnect() {
    dashboardController = nil
  }

  /// Rebuilds the Dashboard card from the favorite shortcuts JS pushed.
  func updateDashboardShortcuts(_ shortcuts: [CarPlayDashboardShortcut]) {
    dashboardShortcuts = shortcuts
    applyDashboardShortcuts()
  }

  private func applyDashboardShortcuts() {
    guard let controller = dashboardController else { return }
    // CarPlay displays at most two buttons; JS already caps the list at two,
    // but an out-of-contract call from JS must not reach the framework.
    controller.shortcutButtons = dashboardShortcuts.prefix(2).map { shortcut in
      CPDashboardButton(
        titleVariants: [shortcut.title],
        subtitleVariants: [shortcut.subtitle],
        image: Self.dashboardIcon(for: shortcut.kind)
      ) { _ in
        PolarisCarPlay.emitDashboardFavorite(id: shortcut.id, kind: shortcut.kind)
      }
    }
  }

  private static func dashboardIcon(for kind: String) -> UIImage {
    let symbol: String
    switch kind {
    case "home": symbol = "house.fill"
    case "work": symbol = "briefcase.fill"
    default: symbol = "mappin.and.ellipse"
    }
    return UIImage(systemName: symbol) ?? UIImage()
  }

  private func attachDashboardHostIfNeeded() {
    guard dashboardHost == nil, let window = dashboardWindow else { return }
    // Defensive: never render a second map over the main template window.
    guard window !== templateWindow else { return }
    let host = CarPlayMapViewHost(mode: .dashboard)
    host.activate(in: window, dark: contentStyleIsDark)
    // Match the current trip state. Idle driving is derived by the host from the
    // live speed, so an idle Dashboard renders the moving 3D view too.
    host.isNavigating = navigationActive
    dashboardHost = host
    configureHost(host)
  }

  private func detachDashboardHost() {
    guard let host = dashboardHost else { return }
    host.deactivate()
    dashboardHost = nil
    dashboardWindow?.rootViewController = nil
  }

  /// Replays the current rendering state into a host that attached late.
  private func configureHost(_ host: CarPlayMapViewHost) {
    if let style = lastStyleJson { host.applyStyle(json: style) }
    if let route = routeState {
      host.showRoute(
        encodedPolyline: route.encoded,
        destination: route.destination,
        alternates: route.alternates)
    }
    host.showTraffic(trafficState)
    host.showIncidents(incidentState)
    if let camera = cameraState {
      host.updateCenter(
        lat: camera.lat, lng: camera.lng, heading: camera.heading, speedMps: camera.speedMps)
    }
  }

  private func presentRoute(
    encodedPolyline: String, destination: CLLocationCoordinate2D?, alternates: [String] = []
  ) {
    routeState = (encodedPolyline, destination, alternates)
    forEachHost {
      $0.showRoute(
        encodedPolyline: encodedPolyline, destination: destination, alternates: alternates)
    }
  }

  private func removeRoute() {
    routeState = nil
    trafficState = []
    incidentState = []
    forEachHost { $0.clearRoute() }
  }

  private func setNavigating(_ value: Bool) {
    navigationActive = value
    if value {
      attachDashboardHostIfNeeded()
    }
    // Keep the Dashboard host alive across trip end: it must render the idle
    // map (and the moving 3D view) too, instead of going blank.
    forEachHost { $0.isNavigating = value }
    // End control is trip-only; re-assert the full-screen map window and drop
    // the idle-only panel.
    updateMapButtons()
    mapViewHost.reassertWindowContent()
    refreshHomePanel()
  }

  // MARK: Map buttons

  private var recenterButton: CPMapButton?
  private var searchMapButton: CPMapButton?
  private var endMapButton: CPMapButton?
  private var reportMapButton: CPMapButton?

  private func makeMapButtons() -> [CPMapButton] {
    let recenter = makeMapButton(systemName: "location.fill") { [weak self] in
      self?.recenter()
    }
    recenterButton = recenter
    let search = makeMapButton(systemName: "magnifyingglass") { [weak self] in
      self?.presentSearch()
    }
    searchMapButton = search
    let report = makeMapButton(systemName: "exclamationmark.bubble.fill") { [weak self] in
      self?.presentReportOptions()
    }
    reportMapButton = report
    let end = makeMapButton(image: Self.cancelNavigationImage()) { [weak self] in
      self?.endNavigationFromCarPlay()
    }
    endMapButton = end
    // End is added only while navigating (see `updateMapButtons`).
    return [recenter, search]
  }

  /// Rebuilds the always-visible map buttons. The End control appears only
  /// during an active trip so the driver always has a way to stop navigation.
  private func updateMapButtons() {
    guard let template = mapTemplate else { return }
    var buttons: [CPMapButton] = []
    if let search = searchMapButton { buttons.append(search) }
    // Report is a driving aid: only surface it while a trip is active, next to
    // the other nav controls (CarPlay caps the stack at four buttons).
    if navigationActive, let report = reportMapButton { buttons.append(report) }
    if navigationActive, let end = endMapButton { buttons.append(end) }
    // Recenter last so it sits at the bottom of the stack: CarPlay lays map
    // buttons top-to-bottom, and the panning interface's arrows cover the
    // upper buttons, which previously hid the recenter control.
    if let recenter = recenterButton { buttons.append(recenter) }
    template.mapButtons = buttons
  }

  /// Ends the trip from a CarPlay control and mirrors the state to the phone.
  private func endNavigationFromCarPlay() {
    NSLog("[PolarisCarPlay] end navigation from CarPlay")
    endNavigation()
    PolarisCarPlay.emitNavigationCancelled()
  }

  /// Returns to vehicle-follow and leaves the panning interface, like the
  /// recenter control in Apple/Google Maps. Also asks JS for a fresh GPS fix
  /// so the first locate isn't stuck on the map host's (0, 0) default.
  private func recenter() {
    mapViewHost.recenter()
    PolarisCarPlay.emitLocateRequest()
    updateRecenterButton()
    if mapTemplate?.isPanningInterfaceVisible == true {
      mapTemplate?.dismissPanningInterface(animated: true)
    }
  }

  private func updateRecenterButton() {
    let image = UIImage(systemName: mapViewHost.isFollowing ? "location.fill" : "location")
    recenterButton?.image = image
    recenterBarButton?.image = image
  }

  private func makeMapButton(systemName: String, handler: @escaping () -> Void) -> CPMapButton {
    let button = CPMapButton { _ in handler() }
    button.image = UIImage(systemName: systemName)
    return button
  }

  private func makeMapButton(image: UIImage?, handler: @escaping () -> Void) -> CPMapButton {
    let button = CPMapButton { _ in handler() }
    button.image = image
    return button
  }

  /// A red disc with a white "×" for the End control, so ending the trip reads
  /// as the destructive action it is (Apple/Google Maps' red End button). Drawn
  /// with opaque colors so CarPlay shows the red instead of tinting the glyph.
  private static func cancelNavigationImage() -> UIImage? {
    let size = CGSize(width: 30, height: 30)
    let format = UIGraphicsImageRendererFormat()
    format.opaque = false
    let image = UIGraphicsImageRenderer(size: size, format: format).image { _ in
      // App danger red (matches the phone), not the dynamic system red.
      UIColor(red: 0xFF / 255, green: 0x3B / 255, blue: 0x30 / 255, alpha: 1).setFill()
      UIBezierPath(ovalIn: CGRect(origin: .zero, size: size)).fill()

      let config = UIImage.SymbolConfiguration(pointSize: 13, weight: .bold)
      if let glyph = UIImage(systemName: "xmark", withConfiguration: config)?
        .withTintColor(.white, renderingMode: .alwaysOriginal)
      {
        let rect = CGRect(
          x: (size.width - glyph.size.width) / 2,
          y: (size.height - glyph.size.height) / 2,
          width: glyph.size.width,
          height: glyph.size.height)
        glyph.draw(in: rect)
      }
    }
    return image.withRenderingMode(.alwaysOriginal)
  }

  // MARK: Navigation bar buttons (mute + route overview)

  /// The vehicle's light/dark preference, so JS can resolve the phone map style
  /// to match the head unit instead of the phone's theme.
  ///
  /// A Dashboard-only session can report an empty content style until the
  /// full-screen scene presents, which reads as "light" and keeps the
  /// split-view map light. The CarPlay window's trait collection already
  /// reflects the head unit, so fall back to it rather than assuming light.
  var contentStyleIsDark: Bool {
    if let contentStyle = sessionConfiguration?.contentStyle, !contentStyle.isEmpty {
      return contentStyle.contains(.dark)
    }
    let window = dashboardWindow ?? templateWindow
    return window?.traitCollection.userInterfaceStyle == .dark
  }

  private func configureNavigationBar(_ template: CPMapTemplate) {
    let mute = CPBarButton(image: UIImage(systemName: "speaker.wave.2.fill") ?? UIImage()) {
      [weak self] _ in self?.toggleMute()
    }
    muteButton = mute
    let overview = CPBarButton(image: UIImage(systemName: "map.fill") ?? UIImage()) {
      [weak self] _ in self?.toggleOverview()
    }
    overviewButton = overview
    let recenter = CPBarButton(image: UIImage(systemName: "location.fill") ?? UIImage()) {
      [weak self] _ in self?.recenter()
    }
    recenterBarButton = recenter
    template.leadingNavigationBarButtons = [mute]
    template.trailingNavigationBarButtons = [overview, recenter]
  }

  private func toggleMute() {
    isMuted.toggle()
    updateMuteButton()
    PolarisCarPlay.emitToggleMute()
  }

  private func updateMuteButton() {
    muteButton?.image = UIImage(
      systemName: isMuted ? "speaker.slash.fill" : "speaker.wave.2.fill")
  }

  /// Zooms out to the whole route; pressing again (or recentering) returns to
  /// the follow camera.
  private func toggleOverview() {
    if isOverview {
      isOverview = false
      mapViewHost.recenter()
      overviewButton?.image = UIImage(systemName: "map.fill")
    } else {
      isOverview = true
      mapViewHost.showRouteOverview()
      overviewButton?.image = UIImage(systemName: "location.fill")
    }
    updateRecenterButton()
  }

  private func presentSearch() {
    guard let search = searchTemplate else { return }
    // A fresh search starts from the search field: neither a stale pushed
    // results list nor the previous session's rows may seed it.
    searchResultsTemplate = nil
    searchItems = []
    lastNonEmptySearchItems = []
    interfaceController?.pushTemplate(search, animated: true) { success, error in
      if !success {
        NSLog(
          "[PolarisCarPlay] search push failed: \(error?.localizedDescription ?? "unknown")"
        )
      }
    }
  }

  /// Rows for the pushed results list, each opening the same Start/Add Stop
  /// place card as a row in the search template.
  private func searchResultsSection() -> CPListSection {
    let rows = searchItems.prefix(12).map { item -> CPListItem in
      let row = makeListItem(from: item)
      row.handler = { [weak self] _, done in
        // Finish the selection before `presentDestinationActions` can pop this
        // list; popping from inside the selection callback leaves CarPlay
        // mid-transition when JS starts guidance.
        done()
        self?.presentDestinationActions(name: item.name, lat: item.lat, lng: item.lng)
      }
      return row
    }
    return CPListSection(items: rows)
  }

  // MARK: Incident reporting

  /// Reportable incident types, mirroring the phone's `IncidentReportPanel`
  /// (labels from `incidentWire.INCIDENT_TYPE_LABELS`). `type` is the wire value
  /// JS signs; the symbol matches the phone's `INCIDENT_TYPE_ICONS`.
  private static let reportIncidentTypes: [(type: String, title: String, symbol: String)] = [
    ("accident", "Accident", "car.fill"),
    ("hazard", "Hazard", "exclamationmark.triangle.fill"),
    ("police", "Police", "shield.fill"),
    ("road_closure", "Road Closure", "nosign"),
    ("construction", "Construction", "hammer.fill"),
    ("other", "Other", "ellipsis.circle.fill"),
  ]

  /// Presents the CarPlay report grid. Selecting a type reports at the
  /// vehicle's current position via `carPlayReportIncident` (the same signed
  /// P2P incident the phone's `IncidentReportPanel` submits).
  private func presentReportOptions() {
    guard let interfaceController else { return }
    let buttons = Self.reportIncidentTypes.map { entry in
      CPGridButton(
        titleVariants: [entry.title],
        image: UIImage(systemName: entry.symbol) ?? UIImage()
      ) { [weak self] _ in
        self?.submitIncidentReport(type: entry.type)
      }
    }
    let grid = CPGridTemplate(title: "Report", gridButtons: buttons)
    interfaceController.pushTemplate(grid, animated: true) { success, error in
      if !success {
        NSLog(
          "[PolarisCarPlay] report grid push failed: \(error?.localizedDescription ?? "unknown")"
        )
      }
    }
  }

  /// Reports at the live vehicle position and returns to the map. The native
  /// coordinate is the map host's current fix; JS falls back to the tracking
  /// position / GPS when it is missing (cold launch, pre-fix).
  private func submitIncidentReport(type: String) {
    let coordinate = mapViewHost.currentCoordinate
    // A non-finite fix must never reach the signed incident payload or the
    // tracking fallback: report at 0,0 instead, which JS already treats as
    // "use the phone's GPS".
    let hasFix =
      mapViewHost.hasCenter
      && CarPlaySafe.coordinate(latitude: coordinate.latitude, longitude: coordinate.longitude)
        != nil
      && !(coordinate.latitude == 0 && coordinate.longitude == 0)
    PolarisCarPlay.emitReportIncident(
      type: type,
      lat: hasFix ? coordinate.latitude : 0,
      lng: hasFix ? coordinate.longitude : 0
    )
    // Apple's header: with no completion block an unsuccessful pop raises an
    // exception, which ends the app the moment the report grid dismisses.
    interfaceController?.popToRootTemplate(animated: true) { success, error in
      if !success {
        NSLog(
          "[PolarisCarPlay] popToRootTemplate after report failed: \(error?.localizedDescription ?? "unknown")"
        )
      }
    }
  }

  // MARK: Navigation

  func startNavigation(with data: NSDictionary) {
    // The Dashboard scene can start a trip on its own (its Home/Work shortcut
    // buttons): the map still renders into the Dashboard window, only the
    // full-screen template's navigation session is skipped.
    guard let payload = CarPlayStartNavigationPayload(from: data) else { return }

    // A head-unit destination pick can reach JS while the search/results list
    // is still on screen: the pop back to the map is animated, so JS starts the
    // trip before the map template is presented. Starting a guidance session on
    // a template CarPlay isn't showing raises (the app disappears back to the
    // map, then the CarPlay app terminates). Hold the payload until the map
    // template appears, then apply it exactly once.
    if let template = mapTemplate, interfaceController?.topTemplate !== template {
      NSLog("[PolarisCarPlay] deferring navigation start until the map template is visible")
      pendingNavigationStart = data
      return
    }
    pendingNavigationStart = nil

    useMetric = payload.useMetric

    // Ignore duplicate starts for the route already on screen. Restarting the
    // session tears down the guidance card and the route overlay, which reads
    // as a flashing banner with no route. A trip preview that the driver
    // already started leaves a session with no maneuver card, so fill it in.
    if navigationSession != nil && payload.encodedPolyline == activePolyline {
      applyManeuvers(payload.maneuvers)
      return
    }

    // An idle start has nothing to tear down. `endNavigation` drives
    // `setNavigating(false)`, which re-shows the floating Pinned/Recents panel
    // for a frame before `setNavigating(true)` hides it again — the map visibly
    // flashes between the panel and the new trip.
    let hadActiveTrip =
      navigationSession != nil || activeTrip != nil || previewTrip != nil
      || !activePolyline.isEmpty
    if hadActiveTrip {
      endNavigation()
    }

    // A phone-side navigation session may connect before its first position
    // update reaches CarPlay. Use the route start instead of leaving the trip
    // origin at the map host's (0, 0) default.
    if !mapViewHost.hasCenter, let firstCoordinate = PolylineDecoder.decode(payload.encodedPolyline).first {
      forEachHost { $0.seedCoordinate(firstCoordinate) }
    }

    let origin = MKMapItem(
      placemark: MKPlacemark(
        coordinate: CarPlaySafe.coordinate(
          latitude: mapViewHost.currentCoordinate.latitude,
          longitude: mapViewHost.currentCoordinate.longitude)
          ?? CLLocationCoordinate2D(
            latitude: payload.destinationLat, longitude: payload.destinationLng)))
    origin.name = "Current location"
    let destination = MKMapItem(
      placemark: MKPlacemark(
        coordinate: CLLocationCoordinate2D(latitude: payload.destinationLat, longitude: payload.destinationLng))
    )
    destination.name = payload.destinationName

    let totalDistance = payload.maneuvers.reduce(0.0) {
      $0 + CarPlaySafe.finite($1.distanceMeters)
    }
    let totalTime = totalDuration(payload)
    // Phone route-preview summary ("26 min · 13.8 mi") so units and order
    // always match the phone; legacy km formatting is the fallback.
    let summary =
      payload.routeSummary
      ?? String(
        format: "%.1f km · %d min", CarPlaySafe.finite(totalDistance) / 1000,
        CarPlaySafe.int(totalTime / 60))
    let routeChoice = CPRouteChoice(
      summaryVariants: [summary],
      additionalInformationVariants: [],
      selectionSummaryVariants: [payload.destinationName]
    )
    routeChoice.userInfo = payload.encodedPolyline

    let trip = CPTrip(origin: origin, destination: destination, routeChoices: [routeChoice])
    let destinationCoordinate = CLLocationCoordinate2D(
      latitude: payload.destinationLat, longitude: payload.destinationLng)

    presentRoute(encodedPolyline: payload.encodedPolyline, destination: destinationCoordinate)
    setNavigating(true)
    activeTrip = trip
    activePolyline = payload.encodedPolyline

    if let template = mapTemplate, interfaceController?.topTemplate === template {
      navigationSession = template.startNavigationSession(for: trip)
      // Publish overall trip estimates so the arrival pill shows a real ETA
      // instead of "now".
      let tripEstimates = CPTravelEstimates(
        distanceRemaining: distanceMeasurement(totalDistance),
        timeRemaining: totalTime
      )
      template.updateEstimates(tripEstimates, for: trip)
    }

    // Show the full maneuver list from the start — the current maneuver is
    // index 0, and per-update sync narrows it to the live pair.
    applyManeuvers(payload.maneuvers)
  }

  func applyNavigationUpdate(_ update: CarPlayNavigationUpdate) {
    guard let session = navigationSession, let template = mapTemplate else { return }
    useMetric = update.useMetric
    if !update.isNavigating {
      endNavigation()
      return
    }

    // Keep the mute button in sync when the phone toggles voice guidance.
    if update.muted != isMuted {
      isMuted = update.muted
      updateMuteButton()
    }

    // Refresh the speed-limit sign and native lane guidance on every update.
    // The steady-state path below returns early, so doing this only in the
    // rebuild branch meant the first maneuver (and the first after a reroute)
    // never showed a speed limit or native lanes.
    mapViewHost.showSpeedLimit(value: update.speedLimitValue, unit: update.speedLimitUnit)
    let nativeLanes = supportsNativeLaneGuidance(update.laneGuidance)
    if #available(iOS 17.4, *) {
      session.currentLaneGuidance =
        nativeLanes ? update.laneGuidance.flatMap { makeLaneGuidance($0) } : nil
    }

    // Steady-state path: the maneuver pair hasn't changed, so only refresh
    // numbers in place. Replacing `upcomingManeuvers` on every tick makes the
    // guidance card visibly flicker.
    if update.signature == maneuverSignature, let current = session.upcomingManeuvers.first {
      session.updateEstimates(
        travelEstimates(distanceMeters: update.distanceToTurnMeters, seconds: update.durationToTurnSeconds),
        for: current
      )
      if let trip = activeTrip {
        template.update(
          travelEstimates(distanceMeters: update.remainingDistanceMeters, seconds: update.etaSeconds),
          for: trip,
          with: timeRemainingColor(update.etaColor)
        )
      }
      return
    }

    var upcoming: [CPManeuver] = []
    if !update.displayInstruction.isEmpty {
      upcoming.append(
        makeManeuver(
          instruction: update.displayInstruction,
          shortInstruction: update.instruction,
          maneuverType: update.maneuverType,
          distanceMeters: update.distanceToTurnMeters,
          durationSeconds: update.durationToTurnSeconds,
          laneGuidance: nativeLanes ? update.laneGuidance : nil,
          highwayExitLabel: update.highwayExitLabel
        ))
    }
    if let next = update.nextInstruction, !next.isEmpty {
      // On iOS 17.4+ the current maneuver carries native lane guidance
      // (`linkedLaneGuidance`), so the second "Then" slot only needs the
      // rasterized lane strip as a fallback on older systems.
      let lanes = update.laneGuidance
      let fallbackLanes = !nativeLanes && lanes?.isUsable == true ? lanes : nil
      upcoming.append(
        makeManeuver(
          instruction: next,
          shortInstruction: update.nextStreetNames.first,
          maneuverType: update.nextManeuverType ?? "",
          distanceMeters: update.nextDistanceMeters,
          durationSeconds: 0,
          laneImage: fallbackLanes.map { LaneStripImage.make(from: $0) } ?? nil
        ))
    }
    guard !upcoming.isEmpty else { return }
    maneuverSignature = update.signature
    session.upcomingManeuvers = upcoming
    if let trip = activeTrip {
      template.update(
        travelEstimates(distanceMeters: update.remainingDistanceMeters, seconds: update.etaSeconds),
        for: trip,
        with: timeRemainingColor(update.etaColor)
      )
    }
  }

  /// Maps the JS traffic color for the ETA pill to the CarPlay enum.
  private func timeRemainingColor(_ raw: String) -> CPTimeRemainingColor {
    switch raw {
    case "green": return .green
    case "orange": return .orange
    case "red": return .red
    default: return .default
    }
  }

  func endNavigation() {
    // A start that was waiting for the map template must not fire after the
    // trip was ended (e.g. the driver cancelled while search was still up).
    pendingNavigationStart = nil
    if navigationSession != nil {
      navigationSession?.finishTrip()
    }
    navigationSession = nil
    hideNavigationAlert()
    activeTrip = nil
    activePolyline = ""
    maneuverSignature = ""
    previewTrip = nil
    previewRoutes = []
    previewDestination = nil
    // Leave the whole-route overview state behind with the trip, or the next
    // trip's overview button starts inverted.
    isOverview = false
    overviewButton?.image = UIImage(systemName: "map.fill")
    setNavigating(false)
    removeRoute()
  }

  // MARK: Trip preview (Apple/Google-style route options before starting)

  /// Shows the CarPlay trip preview with one route choice per computed route,
  /// drawing the primary route and the rest as grey alternates. The driver
  /// picks a route and taps Go; `mapTemplate(_:startedTrip:using:)` then emits
  /// `carPlayRouteStart` so JS starts the matching phone-side navigation.
  func showTripPreview(with data: NSDictionary) {
    guard let template = mapTemplate, let payload = CarPlayTripPreviewPayload(from: data),
      !payload.routes.isEmpty
    else { return }
    useMetric = payload.useMetric

    endNavigation()

    let origin = MKMapItem(
      placemark: MKPlacemark(
        coordinate: CarPlaySafe.coordinate(
          latitude: mapViewHost.currentCoordinate.latitude,
          longitude: mapViewHost.currentCoordinate.longitude)
          ?? CLLocationCoordinate2D(
            latitude: payload.destinationLat, longitude: payload.destinationLng)))
    origin.name = "Current location"
    let destinationCoordinate = CLLocationCoordinate2D(
      latitude: payload.destinationLat, longitude: payload.destinationLng)
    let destination = MKMapItem(placemark: MKPlacemark(coordinate: destinationCoordinate))
    destination.name = payload.destinationName

    // A single trip whose route choices are shown with CarPlay's route-choice
    // panel — Apple/Google Maps' route options, not a destination trip list.
    // Per-route time/distance rides the choice text (unit-aware) because
    // per-choice travel estimates aren't available before iOS 27.
    var choices: [CPRouteChoice] = []
    for (index, route) in payload.routes.enumerated() {
      let duration = durationString(route.durationSeconds)
      let detail =
        "\(arrivalTimeString(route.durationSeconds)) ETA · "
        + formatDistanceText(route.distanceMeters, metric: payload.useMetric)
      let summary = route.summary.isEmpty ? duration : route.summary
      let choice = CPRouteChoice(
        // Longest first; CarPlay picks the first variant that fits.
        summaryVariants: [summary, duration],
        additionalInformationVariants: [detail],
        selectionSummaryVariants: [index == 0 ? "Fastest" : "Alternate"]
      )
      choice.userInfo = index
      choices.append(choice)
    }

    let trip = CPTrip(origin: origin, destination: destination, routeChoices: choices)
    previewTrip = trip
    previewRoutes = payload.routes
    previewDestination = destinationCoordinate

    presentRoute(
      encodedPolyline: payload.routes[0].encodedPolyline,
      destination: destinationCoordinate,
      alternates: payload.routes.dropFirst().map { $0.encodedPolyline }
    )

    let text = CPTripPreviewTextConfiguration(
      startButtonTitle: "Go",
      additionalRoutesButtonTitle: "Routes",
      overviewButtonTitle: "Overview"
    )
    template.showRouteChoicesPreview(for: trip, textConfiguration: text)
    // Re-assert the whole-route fit: presenting the panel can dismiss the
    // panning interface, whose delegate snaps the camera back to the vehicle.
    // Inset the left edge so the route clears the route-choice panel.
    mapViewHost.fitRouteOverview(leftInsetFraction: 0.4)
    DispatchQueue.main.async { [weak self] in
      self?.mapViewHost.fitRouteOverview(leftInsetFraction: 0.4)
    }
    // A route preview owns the screen; hide the idle Pinned/Recents panel.
    refreshHomePanel()
  }

  /// Dismisses the trip preview. The map route is only cleared when no
  /// navigation session is active, so starting a trip doesn't wipe the line.
  func hideTripPreview() {
    previewTrip = nil
    previewRoutes = []
    previewDestination = nil
    mapTemplate?.hideTripPreviews()
    if navigationSession == nil {
      removeRoute()
    }
    // Back to the idle map: restore the floating Pinned/Recents panel.
    refreshHomePanel()
  }

  // MARK: Navigation alerts (rerouting, incidents, arrival)

  func showReroutingAlert() {
    guard mapTemplate != nil, activeAlert == nil else { return }
    // The SDK requires at least a primary action on navigation alerts.
    let dismiss = CPAlertAction(title: "Dismiss", style: .cancel) { [weak self] _ in
      self?.hideNavigationAlert()
    }
    presentAlert(
      CPNavigationAlert(
        titleVariants: ["Rerouting…"],
        subtitleVariants: ["Finding the best route"],
        image: nil,
        primaryAction: dismiss,
        secondaryAction: nil,
        duration: 0
      ))
  }

  func hideNavigationAlert() {
    guard activeAlert != nil, let template = mapTemplate else {
      activeAlert = nil
      return
    }
    activeAlert = nil
    template.dismissNavigationAlert(animated: true, completion: { _ in })
  }

  /// Transient crowd-reported incident warning, mirroring the phone's
  /// `IncidentAheadBanner` (auto-dismisses after the minimum duration).
  func showIncidentAlert(with data: NSDictionary) {
    guard mapTemplate != nil, activeAlert == nil else { return }
    let label = data["label"] as? String ?? "Incident"
    let distanceMeters = (data["distanceMeters"] as? NSNumber)?.doubleValue ?? 0
    let dismiss = CPAlertAction(title: "Dismiss", style: .cancel) { [weak self] _ in
      self?.hideNavigationAlert()
    }
    presentAlert(
      CPNavigationAlert(
        titleVariants: ["\(label) ahead"],
        subtitleVariants: [formattedDistance(distanceMeters)],
        image: nil,
        primaryAction: dismiss,
        secondaryAction: nil,
        duration: CPNavigationAlertMinimumDuration
      ))
  }

  /// Traffic-aware faster-route suggestion. "Take it" adopts the phone's
  /// suggested route (via `carPlayFasterRouteAccept`); "Dismiss" declines it
  /// and starts the phone's anti-thrash cooldown.
  func showFasterRouteAlert(with data: NSDictionary) {
    guard mapTemplate != nil, activeAlert == nil else { return }
    let savingSeconds = (data["savingSeconds"] as? NSNumber)?.doubleValue ?? 0
    let take = CPAlertAction(title: "Take it", style: .default) { [weak self] _ in
      self?.hideNavigationAlert()
      PolarisCarPlay.emitFasterRouteAccept()
    }
    let dismiss = CPAlertAction(title: "Dismiss", style: .cancel) { [weak self] _ in
      self?.hideNavigationAlert()
      PolarisCarPlay.emitFasterRouteDismiss()
    }
    presentAlert(
      CPNavigationAlert(
        titleVariants: ["Faster route"],
        subtitleVariants: ["Save \(durationString(savingSeconds))"],
        image: nil,
        primaryAction: take,
        secondaryAction: dismiss,
        duration: 0
      ))
  }

  /// Arrival card shown when the destination is reached. "Done" ends the trip
  /// on both surfaces (the phone mirror stops via `carPlayArrivalDismiss`).
  func showArrival(with data: NSDictionary) {
    let name = data["destinationName"] as? String ?? "your destination"
    let done = CPAlertAction(title: "Done", style: .default) { [weak self] _ in
      self?.endNavigation()
      PolarisCarPlay.emitArrivalDismiss()
    }
    // Arrival replaces any transient alert still on screen.
    replaceAlert(
      CPNavigationAlert(
        titleVariants: ["You have arrived"],
        subtitleVariants: [name],
        image: nil,
        primaryAction: done,
        secondaryAction: nil,
        duration: 0
      ))
  }

  private func presentAlert(_ alert: CPNavigationAlert) {
    // Every alert goes through the dismiss-then-present path: presenting while
    // another alert is visible is a documented no-op (CPMapTemplate.h) and used
    // to strand `activeAlert` on an alert the driver never saw.
    replaceAlert(alert)
  }

  private func replaceAlert(_ alert: CPNavigationAlert) {
    guard let template = mapTemplate else { return }
    guard activeAlert != nil else {
      activeAlert = alert
      template.present(navigationAlert: alert, animated: true)
      return
    }
    // `present(navigationAlert:)` has no effect while another alert is
    // visible (CPMapTemplate.h), and the dismissal only clears the system's
    // alert after its completion runs. Presenting synchronously stranded the
    // new alert and suppressed every later one, so present from the completion.
    activeAlert = nil
    template.dismissNavigationAlert(animated: false) { [weak self] _ in
      guard let self, let template = self.mapTemplate else { return }
      self.activeAlert = alert
      template.present(navigationAlert: alert, animated: true)
    }
  }

  /// Locale-aware distance for alert subtitles (mirrors `MKDistanceFormatter`).
  private func formattedDistance(_ meters: Double) -> String {
    let formatter = MKDistanceFormatter()
    formatter.unitStyle = .abbreviated
    return formatter.string(fromDistance: meters)
  }

  /// Local arrival clock time for a route duration ("6:10 PM"), used in the
  /// trip-preview additional-information line like Apple Maps.
  private func arrivalTimeString(_ durationSeconds: Double) -> String {
    let arrival = Date().addingTimeInterval(max(durationSeconds, 0))
    let formatter = DateFormatter()
    formatter.timeStyle = .short
    formatter.dateStyle = .none
    return formatter.string(from: arrival)
  }

  /// Trip-preview route duration ("18 min", "1 h 5 min"), matching the phone's
  /// `formatDuration`.
  private func durationString(_ seconds: Double) -> String {
    let total = max(CarPlaySafe.finite(seconds), 0)
    let minutes = max(CarPlaySafe.int(total / 60), 0)
    if minutes < 60 { return "\(minutes) min" }
    let hours = minutes / 60
    let remainder = minutes % 60
    return remainder > 0 ? "\(hours) h \(remainder) min" : "\(hours) h"
  }

  /// Unit-aware distance text mirroring the phone's `formatDistance`: miles (or
  /// feet) unless the user prefers metric.
  private func formatDistanceText(_ meters: Double, metric: Bool) -> String {
    let safeMeters = CarPlaySafe.finite(meters)
    if metric {
      if safeMeters < 1000 { return "\(CarPlaySafe.int(max(safeMeters, 0))) m" }
      return String(format: "%.1f km", safeMeters / 1000)
    }
    let miles = safeMeters / 1609.344
    if miles < 0.1 {
      let feet = CarPlaySafe.int((safeMeters / 0.3048) / 50) * 50
      return "\(max(feet, 50)) ft"
    }
    return String(format: "%.1f mi", miles)
  }

  private func applyManeuvers(_ steps: [CarPlayManeuverStep]) {
    guard let session = navigationSession else { return }
    let maneuvers = steps.map { step in
      makeManeuver(
        instruction: step.displayInstruction,
        shortInstruction: step.displayInstruction != step.instruction ? step.instruction : nil,
        maneuverType: step.maneuverType,
        distanceMeters: step.distanceMeters,
        durationSeconds: step.durationSeconds
      )
    }
    guard !maneuvers.isEmpty else { return }
    // Seed the signature from the live pair so the first steady-state update
    // takes the flicker-free estimates path instead of rebuilding. Shape
    // matches CarPlayNavigationUpdate.signature: display text for the
    // current maneuver, raw instruction for the next, lane presence flag.
    let first = steps[0]
    let second = steps.count > 1 ? steps[1] : nil
    maneuverSignature =
      "\(first.maneuverType)|\(first.displayInstruction)|\(second?.maneuverType ?? "")|\(second?.instruction ?? "")|\(first.hasLaneGuidance)"
    session.upcomingManeuvers = maneuvers
  }

  private func travelEstimates(distanceMeters: Double, seconds: Double) -> CPTravelEstimates {
    let time = seconds > 0 ? seconds : distanceMeters / (40_000 / 3600)
    return CPTravelEstimates(
      distanceRemaining: distanceMeasurement(distanceMeters),
      timeRemaining: max(time, 0)
    )
  }

  /// Phone-consistent distance measurement: miles unless the user prefers
  /// metric, so CarPlay doesn't render every distance as "17,117 meter".
  private func distanceMeasurement(_ meters: Double) -> Measurement<UnitLength> {
    if useMetric { return Measurement(value: max(meters, 0), unit: UnitLength.meters) }
    return Measurement(value: max(meters, 0) / 1609.344, unit: UnitLength.miles)
  }

  private func makeManeuver(
    instruction: String,
    shortInstruction: String?,
    maneuverType typeName: String,
    distanceMeters: Double,
    durationSeconds: Double,
    laneImage: UIImage? = nil,
    laneGuidance: CarPlayLaneInfo? = nil,
    highwayExitLabel: String? = nil
  ) -> CPManeuver {
    let maneuver = CPManeuver()
    // Long-to-short variants so CarPlay picks the longest string that fits,
    // mirroring the phone banner's full instruction + compact fallback.
    if let short = shortInstruction, !short.isEmpty, short != instruction {
      maneuver.instructionVariants = [instruction, short]
    } else {
      maneuver.instructionVariants = [instruction]
    }
    // Maneuver metadata (17.4+) feeds instrument-cluster/HUD sharing and
    // helps head units pick the right symbol. Guarded for the 16.4 target.
    if #available(iOS 17.4, *) {
      maneuver.maneuverType = maneuverType(for: typeName)
      maneuver.junctionType = typeName.contains("roundabout") ? .roundabout : .intersection
      if let exit = highwayExitLabel, !exit.isEmpty {
        maneuver.highwayExitLabel = exit
      }
      if let lanes = laneGuidance, let guide = makeLaneGuidance(lanes) {
        maneuver.linkedLaneGuidance = guide
      }
    }
    if let lanes = laneImage {
      maneuver.symbolImage = lanes
      maneuver.userInfo = ["laneGuidance": true]
    } else {
      maneuver.symbolImage = maneuverSymbol(for: typeName)
    }
    maneuver.initialTravelEstimates = travelEstimates(
      distanceMeters: distanceMeters, seconds: durationSeconds)
    return maneuver
  }

  /// True when the OS can render lanes natively (`CPLaneGuidance`, 17.4+).
  /// When it can, we skip the rasterized lane-strip fallback to avoid
  /// showing the lanes twice.
  private func supportsNativeLaneGuidance(_ lanes: CarPlayLaneInfo?) -> Bool {
    guard #available(iOS 17.4, *), let lanes = lanes, lanes.isUsable else { return false }
    return makeLaneGuidance(lanes) != nil
  }

  /// Builds CarPlay's native lane guidance from the phone's lane model.
  @available(iOS 17.4, *)
  private func makeLaneGuidance(_ lanes: CarPlayLaneInfo) -> CPLaneGuidance? {
    guard lanes.laneCount >= 2, lanes.laneDirections.count >= 2 else { return nil }
    var result: [CPLane] = []
    for (index, direction) in lanes.laneDirections.enumerated() {
      let angle = Measurement(value: laneAngleDegrees(for: direction), unit: UnitAngle.degrees)
      let preferred = lanes.activeLanes.contains(index)
      if #available(iOS 18.0, *) {
        // iOS 18+ splits the highlighted angle out of `angles`; preferred
        // lanes carry the angle, the rest are plain `notGood` lanes.
        if preferred {
          result.append(CPLane(angles: [], highlightedAngle: angle, isPreferred: true))
        } else {
          result.append(CPLane(angles: [angle]))
        }
      } else {
        let lane = CPLane()
        lane.status = preferred ? .preferred : .notGood
        lane.primaryAngle = angle
        result.append(lane)
      }
    }
    guard !result.isEmpty else { return nil }
    let guidance = CPLaneGuidance()
    guidance.lanes = result
    guidance.instructionVariants = ["Use the highlighted lane"]
    return guidance
  }

  /// Screen degrees (0 = straight, negative = left) mirroring the phone's
  /// lane glyph rotations in `LaneStripImage`.
  private func laneAngleDegrees(for direction: String) -> Double {
    switch direction {
    case "left": return -90
    case "slight_left": return -45
    case "slight_right": return 45
    case "right": return 90
    case "merge_left": return -30
    case "merge_right": return 30
    case "u_turn": return 180
    default: return 0
    }
  }

  /// Maps Valhalla maneuver type strings (see src/models/route.ts) to the
  /// CarPlay maneuver taxonomy so head units render the right symbol/label.
  @available(iOS 17.4, *)
  private func maneuverType(for typeName: String) -> CPManeuverType {
    switch typeName {
    case "start": return .startRoute
    case "destination": return .arriveAtDestination
    case "turn_left": return .leftTurn
    case "turn_right": return .rightTurn
    case "sharp_left": return .sharpLeftTurn
    case "sharp_right": return .sharpRightTurn
    case "slight_left": return .slightLeftTurn
    case "slight_right": return .slightRightTurn
    case "continue": return .straightAhead
    case "name_change": return .followRoad
    case "u_turn": return .uTurn
    case "merge_left", "enter_highway": return .keepLeft
    case "merge_right": return .keepRight
    case "enter_roundabout": return .enterRoundabout
    case "exit_roundabout": return .exitRoundabout
    case "exit_highway": return .offRamp
    case "ferry": return .enter_Ferry
    default: return .noTurn
    }
  }

  private func maneuverSymbol(for typeName: String) -> UIImage? {
    let name: String
    switch typeName {
    case "turn_left", "sharp_left", "slight_left", "merge_left": name = "arrow.turn.up.left"
    case "turn_right", "sharp_right", "slight_right", "merge_right": name = "arrow.turn.up.right"
    case "u_turn": name = "arrow.uturn.left"
    case "enter_roundabout", "exit_roundabout": name = "arrow.clockwise"
    case "enter_highway", "exit_highway": name = "arrow.up.right"
    case "destination": name = "flag.checkered"
    case "start": name = "location.fill"
    case "ferry": name = "ferry.fill"
    default: name = "arrow.up"
    }
    return UIImage(systemName: name)
  }

  private func totalDuration(_ payload: CarPlayStartNavigationPayload) -> TimeInterval {
    // A `reduce` over unvalidated numbers propagates NaN, and `NaN > 0` is
    // false, so the fallback would run and `Int(NaN)` traps in the caller.
    let fromManeuvers = payload.maneuvers.reduce(0.0) {
      $0 + CarPlaySafe.finite($1.durationSeconds)
    }
    if fromManeuvers > 0 { return fromManeuvers }
    // Fall back to a rough urban average of 40 km/h.
    let distance = payload.maneuvers.reduce(0.0) { $0 + CarPlaySafe.finite($1.distanceMeters) }
    return distance / (40_000 / 3600)
  }

  // MARK: Camera

  func updateCamera(lat: Double, lng: Double, heading: Double, speedMps: Double) {
    // Defence in depth: the bridge validates, but a stale non-finite value
    // cached in `cameraState` is replayed into a newly attached host, and
    // MapLibre terminates on a NaN camera.
    guard CarPlaySafe.coordinate(latitude: lat, longitude: lng) != nil else {
      CarPlaySafe.noteRejected("camera.lat", lat)
      return
    }
    let safeHeading = heading.isFinite ? heading : -1
    let safeSpeed = max(CarPlaySafe.finite(speedMps), 0)
    cameraState = (lat, lng, safeHeading, safeSpeed)
    // The head unit's content style can resolve after the session connects, and
    // a Dashboard-only session may never fire `contentStyleChanged`; the ~1 Hz
    // position push is a free, reliable place to re-read it (deduped in
    // `emitContentStyle`).
    PolarisCarPlay.refreshContentStyle()
    forEachHost {
      $0.updateCenter(lat: lat, lng: lng, heading: safeHeading, speedMps: safeSpeed)
    }
  }

  // MARK: Map style (phone parity: dark/light + satellite preference)

  /// Applies the phone's resolved map style JSON. Dedupes by content hash so
  /// repeated pushes are free; the host reloads the style in place and keeps
  /// route/traffic annotations.
  func applyMapStyle(_ json: String) {
    guard !json.isEmpty else { return }
    let hash = json.hashValue
    guard hash != appliedStyleHash else { return }
    appliedStyleHash = hash
    lastStyleJson = json
    forEachHost { $0.applyStyle(json: json) }
  }

  // MARK: Route traffic

  func applyRouteTraffic(_ ranges: [RouteTrafficRange]) {
    trafficState = ranges
    forEachHost { $0.showTraffic(ranges) }
  }

  // MARK: Incident markers

  func updateIncidents(_ markers: [CarPlayIncidentMarker]) {
    incidentState = markers
    forEachHost { $0.showIncidents(markers) }
  }

  // MARK: Search

  /// Applies a staged batch of results for the query the driver is typing.
  ///
  /// `isFinal` marks the last emission for that query. The first non-empty
  /// batch completes the pending search request immediately (local-first
  /// suggestions), and the final batch completes it again so the full ranked
  /// list replaces the partial one. Results for a superseded query (the driver
  /// typed on) are ignored.
  private func normalizedSearchText(_ text: String) -> String {
    text.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  func replaceSearchResults(_ items: [CarPlaySearchItem], query: String, isFinal: Bool) {
    // JS trims the query before searching, so compare normalized on both
    // sides. Newlines matter: a keyboard "Search" commit can append one, and a
    // mismatch here silently drops every batch for the query.
    let normalized = normalizedSearchText(query)
    guard normalized == normalizedSearchText(activeSearchText) else {
      NSLog(
        "[PolarisCarPlay] search batch '\(normalized)' (\(items.count), final=\(isFinal)) ignored; active query is '\(activeSearchText)'"
      )
      return
    }
    if !items.isEmpty {
      searchItems = items
      lastNonEmptySearchItems = items
    } else if !isFinal {
      // An empty intermediate batch says nothing new: keep the rows already on
      // screen instead of blanking the list mid-query.
      searchItems = lastNonEmptySearchItems
    } else {
      // A final empty answer for this text really is "no results".
      searchItems = []
      lastNonEmptySearchItems = []
    }
    // The driver submitted the search (keyboard dismissed, results pushed):
    // keep the pushed list in step as later batches land. Before the pending
    // completion below, which may already be nil after the final batch.
    if let results = searchResultsTemplate, interfaceController?.topTemplate === results {
      results.updateSections([searchResultsSection()])
    }
    guard let completion = pendingSearchCompletion else {
      NSLog(
        "[PolarisCarPlay] search batch '\(normalized)' (\(items.count), final=\(isFinal)) has no pending request"
      )
      return
    }
    if !items.isEmpty || isFinal {
      completion(makeSearchListItems(from: items))
      // The request has been answered: a later final batch still replaces the
      // list (the pending completion stays set), but the deadline must not
      // force it empty after the driver already has rows.
      searchDeadlineTimer?.invalidate()
      searchDeadlineTimer = nil
      searchReaskTimer?.invalidate()
      searchReaskTimer = nil
    }
    if isFinal {
      pendingSearchCompletion = nil
    }
  }

  /// Pre-search suggestions (Pinned + Recents) for the floating map panel.
  func updateHomeSuggestions(_ items: [CarPlaySearchItem]) {
    homeSuggestions = items
    refreshHomePanel()
  }

  /// Add-stop shortcut rows pushed from JS (static: refreshed on connect).
  /// The floating panel is rendered by the following home-suggestions push, so
  /// both sections land in the same panel render.
  func updateSearchShortcuts(_ shortcuts: [CarPlaySearchShortcut]) {
    searchShortcuts = shortcuts
  }

  private func makeListItem(from item: CarPlaySearchItem) -> CPListItem {
    let listItem = CPListItem(text: item.name, detailText: item.subtitle)
    listItem.setImage(Self.searchIcon(for: item.kind))
    listItem.userInfo = ["lat": item.lat, "lng": item.lng, "name": item.name]
    return listItem
  }

  /// A shortcut row carries the category query instead of a coordinate: the
  /// selection handler runs it as if the driver had typed it.
  private func makeShortcutListItem(from shortcut: CarPlaySearchShortcut) -> CPListItem {
    let listItem = CPListItem(text: shortcut.name, detailText: nil)
    listItem.setImage(Self.searchIcon(for: shortcut.kind))
    listItem.userInfo = ["shortcutQuery": shortcut.query, "name": shortcut.name]
    return listItem
  }

  /// Runs a pre-search shortcut (Gas / Charging / Fast food / Coffee): push the
  /// results list and ask JS for rows for this query. Batches tagged with the
  /// same query update that list in place.
  private func runSearchShortcut(_ query: String) {
    activeSearchText = query
    searchItems = []
    lastNonEmptySearchItems = []
    pendingSearchCompletion = nil
    searchDeadlineTimer?.invalidate()
    searchDeadlineTimer = nil
    showSearchResultsList()
    PolarisCarPlay.emitSearchQuery(query)
    // Same resilience as a typed query: a locked phone can freeze the JS
    // debounce timer, so ask once more when nothing answered. A repeat makes
    // JS run the full pipeline immediately.
    searchReaskTimer?.invalidate()
    searchReaskTimer = Timer.scheduledTimer(withTimeInterval: 0.9, repeats: false) {
      [weak self] _ in
      guard let self, self.searchItems.isEmpty else { return }
      guard self.normalizedSearchText(self.activeSearchText) == self.normalizedSearchText(query)
      else { return }
      self.searchReaskTimer = nil
      PolarisCarPlay.emitSearchQuery(self.activeSearchText)
    }
  }

  /// Rows for the search template, preserving the JS relevance order. Results
  /// are shown exactly as the unified pipeline ranked them — no client-side
  /// substring re-filtering, so semantic matches (e.g. "coffee" → "Starbucks")
  /// and category/address hits are not dropped.
  private func makeSearchListItems(from items: [CarPlaySearchItem]) -> [CPListItem] {
    items.prefix(12).map { makeListItem(from: $0) }
  }

  /// Items grouped by `section`, preserving first-seen order.
  private static func groupedSections(
    _ items: [CarPlaySearchItem]
  ) -> [(section: String, items: [CarPlaySearchItem])] {
    var order: [String] = []
    var bySection: [String: [CarPlaySearchItem]] = [:]
    for item in items where !item.section.isEmpty {
      if bySection[item.section] == nil { order.append(item.section) }
      bySection[item.section, default: []].append(item)
    }
    return order.map { ($0, bySection[$0] ?? []) }
  }

  // MARK: Floating home panel (Pinned + Recents, iOS 27)

  /// Shows/hides the floating Pinned/Recents overlay to match the current
  /// state: visible on the idle map, hidden while navigating, previewing a
  /// route, or in the search template.
  private func refreshHomePanel() {
    guard #available(iOS 27.0, *) else { return }
    guard shouldShowHomePanel else {
      hideHomePanel()
      return
    }
    showHomePanel(makeHomePanel())
  }

  private var shouldShowHomePanel: Bool {
    guard mapTemplate != nil, !navigationActive, previewTrip == nil,
      !homeSuggestions.isEmpty || !searchShortcuts.isEmpty
    else { return false }
    // Only overlay the map when the map template is actually on screen.
    return interfaceController?.topTemplate === mapTemplate
  }

  @available(iOS 27.0, *)
  private func makeHomePanel() -> CPMapPanel {
    var sections: [CPMapPanelSection] = []
    // Saved places first (Home → Work → pins), then Recents, then the quick
    // category shortcuts. The driver's own places stay at the top of the
    // panel instead of being pushed below the Nearby row.
    for (section, items) in Self.groupedSections(homeSuggestions) {
      let rows: [CPMapPanelItem] = items.prefix(6).map { item in
        let listItem = makeListItem(from: item)
        listItem.handler = { [weak self] _, done in
          // Finish the selection first: `startIdleDestination` may pop the
          // search/results template, and mutating the stack from inside the
          // selection callback leaves CarPlay mid-transition.
          done()
          self?.presentDestinationActions(name: item.name, lat: item.lat, lng: item.lng)
        }
        return CPMapPanelItem(listItem: listItem)
      }
      sections.append(
        CPMapPanelSection(title: section == "pinned" ? "Pinned" : "Recents", items: rows))
    }
    if !searchShortcuts.isEmpty {
      // A grid item is CarPlay's horizontal shortcut row (there is no
      // horizontal CPListSection). Four buttons keep the panel compact.
      let buttons: [CPGridButton] = searchShortcuts.prefix(4).map { shortcut in
        CPGridButton(
          titleVariants: [shortcut.name],
          image: Self.searchIcon(for: shortcut.kind) ?? UIImage()
        ) { [weak self] _ in
          self?.runSearchShortcut(shortcut.query)
        }
      }
      sections.append(
        CPMapPanelSection(title: "Nearby", items: [CPMapPanelItem(gridButtons: buttons)]))
    }
    // No panel button config: search stays on the map template's search button.
    return CPMapPanel(title: nil, sections: sections, buttonConfiguration: nil)
  }

  @available(iOS 27.0, *)
  private func showHomePanel(_ panel: CPMapPanel) {
    guard let template = mapTemplate, !homePanelVisible else { return }
    homePanel = panel
    // Assume shown until the completion says otherwise: a false `success` must
    // not strand a presented overlay that we then refuse to hide.
    homePanelVisible = true
    template.showPanel(panel) { [weak self] success, _ in
      self?.homePanelVisible = success
    }
  }

  @available(iOS 27.0, *)
  private func hideHomePanel() {
    guard let template = mapTemplate else { return }
    let hadPanel = homePanelVisible || homePanel != nil
    homePanelVisible = false
    homePanel = nil
    // Only hide an overlay on a template CarPlay is presenting. `hideHomePanel`
    // is also called when the map template disappears (the driver opened
    // search), where the system already removed the panel — asking again can
    // raise and take the CarPlay app down.
    guard hadPanel, interfaceController?.topTemplate === template else { return }
    template.hidePanel { _, _ in }
  }

  // MARK: CPInterfaceControllerDelegate

  func templateDidAppear(_ template: CPTemplate, animated: Bool) {
    guard template === mapTemplate else { return }
    // The full-screen map window can lose its content across template
    // transitions; re-assert it before (re)showing the panel.
    mapViewHost.reassertWindowContent()
    if flushPendingNavigationStart() { return }
    refreshHomePanel()
  }

  /// Applies a navigation start that was held while a search/results template
  /// was being popped. Returns true when a pending start was applied.
  @discardableResult
  private func flushPendingNavigationStart() -> Bool {
    guard let data = pendingNavigationStart else { return false }
    guard let template = mapTemplate, interfaceController?.topTemplate === template else {
      return false
    }
    pendingNavigationStart = nil
    startNavigation(with: data)
    return true
  }

  func templateDidDisappear(_ template: CPTemplate, animated: Bool) {
    guard template === mapTemplate else { return }
    if #available(iOS 27.0, *) {
      hideHomePanel()
    }
  }

  /// Start/Add Stop chooser mirroring the phone's place card.
  private func presentDestinationActions(name: String?, lat: Double, lng: Double) {
    // Idle: selecting a destination *is* the trip. Start it directly instead of
    // asking Start vs Add stop and then waiting for a Go tap on the phone.
    if !navigationActive {
      startIdleDestination(name: name, lat: lat, lng: lng)
      return
    }

    // An active drive keeps the choice: replace the trip or add a stop to it.
    let startItem = CPListItem(
      text: "Start Navigation",
      detailText: name,
      image: UIImage(systemName: "car.fill")
    )
    startItem.handler = { [weak self] _, done in
      done()
      self?.returnToMap {
        PolarisCarPlay.emitSearchResultSelected(name: name, lat: lat, lng: lng)
      }
    }
    let addStopItem = CPListItem(
      text: "Add Stop",
      detailText: "Add to your current drive",
      image: UIImage(systemName: "plus.circle.fill")
    )
    addStopItem.handler = { [weak self] _, done in
      done()
      self?.returnToMap {
        PolarisCarPlay.emitSearchResultAddStop(name: name, lat: lat, lng: lng)
      }
    }
    let section = CPListSection(items: [startItem, addStopItem])
    let detail = CPListTemplate(title: name ?? "Destination", sections: [section])
    // Always pass a completion: CarPlay raises when a push fails without one
    // (`CPInterfaceController.pushTemplate`), and a push can be rejected while
    // another template transition is still running.
    interfaceController?.pushTemplate(detail, animated: true) { success, error in
      if !success {
        NSLog(
          "[PolarisCarPlay] destination chooser push failed: \(error?.localizedDescription ?? "unknown")"
        )
      }
    }
  }

  /// Emits a head-unit destination pick once the map template is on screen.
  ///
  /// A pick can come from the floating home panel (map already presented) or
  /// from the search/results list. In the latter case the trip must not start
  /// during the animated pop: `startNavigation` would begin a guidance session
  /// on a template CarPlay isn't presenting, which flashes the map and then
  /// takes the CarPlay app down.
  private func startIdleDestination(name: String?, lat: Double, lng: Double) {
    returnToMap {
      PolarisCarPlay.emitSearchResultSelected(name: name, lat: lat, lng: lng)
    }
  }

  /// Runs `body` once the map template is the presented template, popping any
  /// search/results templates first. The body always runs — a pick must never
  /// be dropped — and the native manager defers the navigation start as a
  /// second guard if the pop still hasn't settled.
  private func returnToMap(_ body: @escaping () -> Void) {
    guard let controller = interfaceController, controller.topTemplate !== mapTemplate else {
      body()
      return
    }
    controller.popToRootTemplate(animated: true) { _, _ in
      body()
    }
  }

  /// Circular colored row icon (Apple Maps style): a blue house for Home, a
  /// brown briefcase for Work, a red pin for saved places, a grey clock for
  /// recents, and category-tinted glyphs for typed-query POI results (mirrors
  /// the phone's `getPoiCategory`, with a neutral pin fallback).
  private static func searchIcon(for kind: String) -> UIImage? {
    let color: UIColor
    let symbol: String
    switch kind {
    case "home":
      color = UIColor(red: 0, green: 0x7A / 255, blue: 0xFF / 255, alpha: 1)
      symbol = "house.fill"
    case "work":
      color = UIColor(red: 0xA2 / 255, green: 0x84 / 255, blue: 0x5E / 255, alpha: 1)
      symbol = "briefcase.fill"
    case "recent":
      color = UIColor(red: 0x8E / 255, green: 0x8E / 255, blue: 0x93 / 255, alpha: 1)
      symbol = "clock.fill"
    case "pin":
      color = UIColor(red: 0xFF / 255, green: 0x3B / 255, blue: 0x30 / 255, alpha: 1)
      symbol = "mappin"
    case "restaurant", "food_court", "fast_food", "deli", "sandwich":
      color = iconColor("#FF6B35")
      symbol = "fork.knife"
    case "cafe", "coffee_shop", "bakery":
      color = iconColor("#8B5E3C")
      symbol = "cup.and.saucer.fill"
    case "bar", "pub", "nightclub":
      color = iconColor("#9B4DCA")
      symbol = "wineglass.fill"
    case "fuel":
      color = iconColor("#F2994A")
      symbol = "fuelpump.fill"
    case "charging_station":
      color = iconColor("#27AE60")
      symbol = "bolt.fill"
    case "parking":
      color = iconColor("#607D8B")
      symbol = "parkingsign.circle.fill"
    case "supermarket", "convenience", "shop":
      color = iconColor("#27AE60")
      symbol = "cart.fill"
    case "hotel", "hostel", "motel":
      color = iconColor("#2D9CDB")
      symbol = "bed.double.fill"
    case "pharmacy", "hospital", "clinic", "doctors", "dentist", "veterinary":
      color = iconColor("#EB5757")
      symbol = "cross.case.fill"
    case "bank", "atm":
      color = iconColor("#2D9CDB")
      symbol = "banknote.fill"
    case "railway", "station":
      color = iconColor("#2D9CDB")
      symbol = "tram.fill"
    case "tourism", "attraction", "museum", "viewpoint":
      color = iconColor("#F2C94C")
      symbol = "star.fill"
    case "leisure", "park", "garden":
      color = iconColor("#27AE60")
      symbol = "leaf.fill"
    case "amenity":
      color = iconColor("#FF6B35")
      symbol = "mappin.circle.fill"
    default:
      color = iconColor("#8E8E93")
      symbol = "mappin.circle.fill"
    }
    let size = CGSize(width: 40, height: 40)
    let format = UIGraphicsImageRendererFormat()
    format.opaque = false
    return UIGraphicsImageRenderer(size: size, format: format).image { _ in
      let circle = UIBezierPath(ovalIn: CGRect(origin: .zero, size: size))
      color.setFill()
      circle.fill()
      if let glyph = UIImage(systemName: symbol), glyph.size.width > 0 {
        let scale = min(20 / glyph.size.width, 20 / glyph.size.height)
        let drawSize = CGSize(width: glyph.size.width * scale, height: glyph.size.height * scale)
        let rect = CGRect(
          x: (size.width - drawSize.width) / 2,
          y: (size.height - drawSize.height) / 2,
          width: drawSize.width,
          height: drawSize.height)
        glyph.withTintColor(.white, renderingMode: .alwaysOriginal).draw(in: rect)
      }
    }
  }

  /// Phone palette color from a hex string, falling back to system grey.
  private static func iconColor(_ hex: String) -> UIColor {
    UIColor(hexString: hex) ?? UIColor(white: 0x8E / 255, alpha: 1)
  }

  private func finishPendingSearch() {
    searchDeadlineTimer?.invalidate()
    searchDeadlineTimer = nil
    searchReaskTimer?.invalidate()
    searchReaskTimer = nil
    guard let completion = pendingSearchCompletion else { return }
    pendingSearchCompletion = nil
    completion(makeSearchListItems(from: searchItems))
  }

  // MARK: CPSearchTemplateDelegate

  func searchTemplate(
    _ searchTemplate: CPSearchTemplate,
    updatedSearchText searchText: String,
    completionHandler: @escaping ([CPListItem]) -> Void
  ) {
    // Complete the previous request before replacing it. CarPlay invokes this
    // delegate for each keystroke, while the JS search pipeline is async.
    finishPendingSearch()
    activeSearchText = searchText
    searchItems = []
    pendingSearchCompletion = completionHandler
    NSLog("[PolarisCarPlay] search text '%@'", searchText)
    // An empty field has no query to run: show the add-stop shortcuts and the
    // Pinned/Recents suggestions instead. They are the only pre-search surface
    // on iOS < 27 (the floating map panel is 27+), and Apple/Google Maps show
    // saved places here too.
    guard !normalizedSearchText(searchText).isEmpty else {
      pendingSearchCompletion = nil
      let shortcutRows = searchShortcuts.map { makeShortcutListItem(from: $0) }
      // CPSearchTemplate only accepts CPListItem, so it cannot render the map
      // panel's horizontal shortcut row. Put Pinned/Recents first so the saved
      // places appear above the quick categories; the shortcuts stay one scroll
      // below and remain the only pre-search surface on iOS < 27.
      completionHandler(makeSearchListItems(from: homeSuggestions) + shortcutRows)
      return
    }
    PolarisCarPlay.emitSearchQuery(searchText)
    // Ask once more when nothing at all answers this text. The local pass is
    // instant, but the pipeline's debounced network merge cannot run while iOS
    // has the JS timers frozen (phone display asleep), so the driver would be
    // left with an empty list. A second ask makes the woken JS run the full
    // search immediately (see `onSearchQuery`'s repeated-query branch).
    searchReaskTimer?.invalidate()
    searchReaskTimer = Timer.scheduledTimer(withTimeInterval: 0.9, repeats: false) {
      [weak self] _ in
      guard let self, self.pendingSearchCompletion != nil else { return }
      self.searchReaskTimer = nil
      NSLog("[PolarisCarPlay] search '\(self.activeSearchText)' unanswered; asking again")
      PolarisCarPlay.emitSearchQuery(self.activeSearchText)
    }
    // Fallback: if the JS bridge never answers (bridge not attached, pipeline
    // error), surface the current (usually empty) list so the driver isn't
    // left on a spinner. The pending completion stays armed, so a late network
    // batch still replaces the list when it lands.
    searchDeadlineTimer?.invalidate()
    searchDeadlineTimer = Timer.scheduledTimer(withTimeInterval: 4.0, repeats: false) {
      [weak self] _ in
      guard let self, let completion = self.pendingSearchCompletion else { return }
      NSLog("[PolarisCarPlay] search '\(self.activeSearchText)' timed out; showing current list")
      self.searchDeadlineTimer = nil
      completion(self.makeSearchListItems(from: self.searchItems))
    }
  }

  func searchTemplate(_ searchTemplate: CPSearchTemplate, selectedResult item: CPListItem, completionHandler: @escaping () -> Void) {
    completionHandler()
    // Add-stop shortcut row: run its category query instead of opening a
    // destination sheet (there is no place to show yet).
    if let userInfo = item.userInfo as? [String: Any],
      let shortcutQuery = userInfo["shortcutQuery"] as? String
    {
      runSearchShortcut(shortcutQuery)
      return
    }
    // Show a detail sheet mirroring the phone's place card: navigate now or add
    // as a stop on the active drive (JS falls back to fresh navigation when
    // idle).
    guard
      let userInfo = item.userInfo as? [String: Any],
      let lat = userInfo["lat"] as? Double,
      let lng = userInfo["lng"] as? Double
    else { return }
    presentDestinationActions(name: userInfo["name"] as? String, lat: lat, lng: lng)
  }

  /// The driver tapped the keyboard's search button. Apple's guidance is to
  /// push a list of the current results — which also leaves the search template
  /// and dismisses the keyboard so it stops covering the results.
  func searchTemplateSearchButtonPressed(_ searchTemplate: CPSearchTemplate) {
    searchDeadlineTimer?.invalidate()
    searchDeadlineTimer = nil
    searchReaskTimer?.invalidate()
    searchReaskTimer = nil
    pendingSearchCompletion = nil
    // The answer for the submitted text may still be in flight (typing faster
    // than the pipeline answers). Push the rows already on screen instead of an
    // empty "No Results" list; later batches still update it in place.
    if searchItems.isEmpty && !lastNonEmptySearchItems.isEmpty {
      searchItems = lastNonEmptySearchItems
    }
    showSearchResultsList()
  }

  /// Pushes the current results as a full list (keyboard dismissed). Later
  /// batches update it in place via `replaceSearchResults`.
  private func showSearchResultsList() {
    guard let interfaceController else { return }
    let template = CPListTemplate(title: "Results", sections: [searchResultsSection()])
    template.emptyViewTitleVariants = ["No Results"]
    searchResultsTemplate = template
    // Completion required: a rejected push without one raises.
    interfaceController.pushTemplate(template, animated: true) { success, error in
      if !success {
        NSLog(
          "[PolarisCarPlay] results list push failed: \(error?.localizedDescription ?? "unknown")"
        )
      }
    }
  }

  // MARK: CPMapTemplateDelegate

  func mapTemplate(_ mapTemplate: CPMapTemplate, displayStyleFor maneuver: CPManeuver) -> CPManeuverDisplayStyle {
    // Lane-guidance strips render symbol-only, like the phone's lane row.
    if let info = maneuver.userInfo as? [String: Any], info["laneGuidance"] as? Bool == true {
      return .symbolOnly
    }
    return .leadingSymbol
  }

  func mapTemplate(
    _ mapTemplate: CPMapTemplate, selectedPreviewFor trip: CPTrip, using routeChoice: CPRouteChoice
  ) {
    guard let index = routeChoice.userInfo as? Int, previewRoutes.indices.contains(index) else {
      return
    }
    let route = previewRoutes[index]
    let alternates = previewRoutes.enumerated()
      .filter { $0.offset != index }
      .map { $0.element.encodedPolyline }
    presentRoute(
      encodedPolyline: route.encodedPolyline,
      destination: previewDestination,
      alternates: alternates
    )
  }

  func mapTemplate(
    _ mapTemplate: CPMapTemplate, startedTrip trip: CPTrip, using routeChoice: CPRouteChoice
  ) {
    let index = (routeChoice.userInfo as? Int) ?? 0
    guard previewRoutes.indices.contains(index) else { return }
    let route = previewRoutes[index]

    // Start the session here so CarPlay leaves the preview UI immediately. The
    // JS `startNavigation` that follows fills in the maneuver card.
    navigationSession = mapTemplate.startNavigationSession(for: trip)
    activeTrip = trip
    activePolyline = route.encodedPolyline
    setNavigating(true)
    presentRoute(encodedPolyline: route.encodedPolyline, destination: previewDestination)
    mapTemplate.updateEstimates(
      CPTravelEstimates(
        distanceRemaining: distanceMeasurement(route.distanceMeters),
        timeRemaining: route.durationSeconds
      ),
      for: trip
    )

    previewTrip = nil
    previewRoutes = []
    previewDestination = nil
    PolarisCarPlay.emitRouteStart(index)
  }

  // MARK: Map interaction (look around, zoom, rotate)

  /// Any look-around gesture stops the follow camera and shows the panning UI;
  /// `recenter()` clears both.
  private func beginMapInteraction(_ mapTemplate: CPMapTemplate) {
    mapViewHost.beginUserInteraction()
    updateRecenterButton()
    if !mapTemplate.isPanningInterfaceVisible {
      mapTemplate.showPanningInterface(animated: true)
    }
  }

  func mapTemplateDidShowPanningInterface(_ mapTemplate: CPMapTemplate) {
    mapViewHost.beginUserInteraction()
    updateRecenterButton()
  }

  func mapTemplateDidDismissPanningInterface(_ mapTemplate: CPMapTemplate) {
    // Snap back to the vehicle only if the driver was actually looking around.
    // A dismissal while the camera is already following, or while a whole-route
    // fit is active (the system closes the interface when a route preview
    // appears), must not clobber the route fit.
    if !mapViewHost.isFollowing && !mapViewHost.isRouteOverviewActive {
      mapViewHost.recenter()
    }
    updateRecenterButton()
  }

  func mapTemplate(_ mapTemplate: CPMapTemplate, panWith direction: CPMapTemplate.PanDirection) {
    beginMapInteraction(mapTemplate)
    mapViewHost.pan(direction: direction)
  }

  func mapTemplate(_ mapTemplate: CPMapTemplate, panBeganWith direction: CPMapTemplate.PanDirection) {
    beginMapInteraction(mapTemplate)
  }

  func mapTemplate(_ mapTemplate: CPMapTemplate, panEndedWith direction: CPMapTemplate.PanDirection) {
    beginMapInteraction(mapTemplate)
    mapViewHost.pan(direction: direction)
  }

  func mapTemplateDidBeginPanGesture(_ mapTemplate: CPMapTemplate) {
    beginMapInteraction(mapTemplate)
  }

  func mapTemplate(
    _ mapTemplate: CPMapTemplate, didUpdatePanGestureWithTranslation translation: CGPoint,
    velocity: CGPoint
  ) {
    mapViewHost.pan(byScreenTranslation: translation)
  }

  func mapTemplate(_ mapTemplate: CPMapTemplate, didEndPanGestureWithVelocity velocity: CGPoint) {
  }

  @available(iOS 26.0, *)
  func mapTemplateDidBeginZoomGesture(_ mapTemplate: CPMapTemplate) {
    beginMapInteraction(mapTemplate)
    mapViewHost.resetGestureTracking()
  }

  @available(iOS 26.0, *)
  func mapTemplate(
    _ mapTemplate: CPMapTemplate, didUpdateZoomGestureWithCenter center: CGPoint, scale: CGFloat,
    velocity: CGFloat
  ) {
    mapViewHost.applyZoomGesture(scale: scale)
  }

  @available(iOS 26.0, *)
  func mapTemplate(_ mapTemplate: CPMapTemplate, didEndZoomGestureWithVelocity velocity: CGFloat) {
    mapViewHost.resetGestureTracking()
  }

  @available(iOS 26.0, *)
  func mapTemplateDidBeginRotationGesture(_ mapTemplate: CPMapTemplate) {
    beginMapInteraction(mapTemplate)
    mapViewHost.resetGestureTracking()
  }

  @available(iOS 26.0, *)
  func mapTemplate(
    _ mapTemplate: CPMapTemplate, didRotateWithCenter center: CGPoint, rotation: CGFloat,
    velocity: CGFloat
  ) {
    mapViewHost.applyRotationGesture(rotation: rotation)
  }

  @available(iOS 26.0, *)
  func mapTemplate(_ mapTemplate: CPMapTemplate, rotationDidEndWithVelocity velocity: CGFloat) {
    mapViewHost.resetGestureTracking()
  }

  @available(iOS 26.0, *)
  func mapTemplateDidBeginPitchGesture(_ mapTemplate: CPMapTemplate) {
    beginMapInteraction(mapTemplate)
  }

  @available(iOS 26.0, *)
  func mapTemplate(_ mapTemplate: CPMapTemplate, pitchWithCenter center: CGPoint) {
    mapViewHost.beginUserInteraction()
  }

  @available(iOS 26.0, *)
  func mapTemplate(_ mapTemplate: CPMapTemplate, pitchEndedWithCenter center: CGPoint) {
  }

  func mapTemplateDidCancelNavigation(_ mapTemplate: CPMapTemplate) {
    // The driver ended the trip from CarPlay (system control); mirror the
    // phone's state so the phone stops navigating instead of silently
    // continuing.
    NSLog("[PolarisCarPlay] system cancelled navigation")
    endNavigationFromCarPlay()
  }

  // MARK: Multi-stop routing (iOS 27 ETA-tray card)

  /// CarPlay asks whether tapping the ETA tray should offer multi-stop routing.
  /// Enable it only while a trip is active so the map template always starts a
  /// card (and never shows one over an idle map).
  @available(iOS 27.0, *)
  func mapTemplateShouldProvideMultiStopRouting(_ mapTemplate: CPMapTemplate) -> Bool {
    return navigationSession != nil && mapTemplate === self.mapTemplate
  }

  /// Supplies the card the driver gets when tapping the trip/ETA tray:
  /// **Add Stop** opens search (its result sheet already offers "Add Stop"),
  /// and **Report** opens the incident report grid. Apple caps the card at two
  /// buttons, which matches exactly the two actions Polaris supports.
  @available(iOS 27.0, *)
  func mapTemplate(
    _ mapTemplate: CPMapTemplate,
    didRequestMultiStopCardConfigurationWithCompletion completion:
      @escaping (CPMultiStopCardConfiguration) -> Void
  ) {
    let addStop = CPTextButton(title: "Add Stop", textStyle: .normal) { [weak self] _ in
      self?.presentSearch()
    }
    let report = CPTextButton(title: "Report", textStyle: .normal) { [weak self] _ in
      self?.presentReportOptions()
    }
    completion(CPMultiStopCardConfiguration(title: "Add Stop", buttons: [addStop, report]))
  }

  /// The system dismissed a navigation alert — a duration-based incident
  /// warning timed out, or the driver tapped a button. Clear our record so the
  /// next reroute/incident alert is not suppressed for the rest of the trip.
  func mapTemplate(
    _ mapTemplate: CPMapTemplate,
    didDismiss navigationAlert: CPNavigationAlert,
    dismissalContext: CPNavigationAlert.DismissalContext
  ) {
    if activeAlert === navigationAlert {
      activeAlert = nil
    }
  }

  // MARK: CPSessionConfigurationDelegate

  func sessionConfiguration(
    _ sessionConfiguration: CPSessionConfiguration,
    limitedUserInterfacesChanged limitedUserInterfaces: CPLimitableUserInterface
  ) {
  }

  /// The head unit switched light/dark; JS resolves the matching phone map
  /// style so CarPlay tracks the car, not the phone.
  func sessionConfiguration(
    _ sessionConfiguration: CPSessionConfiguration, contentStyleChanged contentStyle: CPContentStyle
  ) {
    PolarisCarPlay.emitContentStyle(dark: contentStyle.contains(.dark))
  }
}

/// Renders the phone-style lane guidance strip (one arrow per lane, recommended
/// lanes bright, the rest dimmed) as a CarPlay guidance-panel image. Stays
/// within the 120pt × 18pt full-width limit for second-maneuver symbols.
enum LaneStripImage {
  static func make(from lanes: CarPlayLaneInfo) -> UIImage? {
    let count = min(lanes.laneDirections.count, lanes.laneCount)
    guard count >= 2 else { return nil }
    let cellWidth: CGFloat = 22
    let height: CGFloat = 18
    let width = min(CGFloat(count) * cellWidth, 120)
    let format = UIGraphicsImageRendererFormat()
    format.opaque = false
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format)
    return renderer.image { ctx in
      for i in 0..<count {
        let active = lanes.activeLanes.contains(i)
        let color: UIColor = active ? .white : UIColor(white: 1, alpha: 0.35)
        let cx = CGFloat(i) * cellWidth + cellWidth / 2
        drawArrow(at: CGPoint(x: cx, y: height / 2), angle: angle(for: lanes.laneDirections[i]), color: color, in: ctx.cgContext)
      }
    }
  }

  private static func angle(for direction: String) -> CGFloat {
    // Screen radians, 0 = up. Mirrors the phone's lane glyph rotations.
    switch direction {
    case "left": return -.pi / 2
    case "slight_left": return -.pi / 4
    case "slight_right": return .pi / 4
    case "right": return .pi / 2
    case "merge_left": return -.pi / 6
    case "merge_right": return .pi / 6
    case "u_turn": return .pi
    default: return 0
    }
  }

  private static func drawArrow(at center: CGPoint, angle: CGFloat, color: UIColor, in ctx: CGContext) {
    ctx.saveGState()
    ctx.translateBy(x: center.x, y: center.y)
    ctx.rotate(by: angle)
    // Up-arrow: shaft + head, roughly 7pt wide × 14pt tall.
    let shaft = CGRect(x: -1.75, y: -1, width: 3.5, height: 9)
    let head = CGMutablePath()
    head.move(to: CGPoint(x: 0, y: -7))
    head.addLine(to: CGPoint(x: 5, y: 0))
    head.addLine(to: CGPoint(x: 2, y: 0))
    head.addLine(to: CGPoint(x: 2, y: 1))
    head.addLine(to: CGPoint(x: -2, y: 1))
    head.addLine(to: CGPoint(x: -2, y: 0))
    head.addLine(to: CGPoint(x: -5, y: 0))
    head.closeSubpath()
    ctx.setFillColor(color.cgColor)
    ctx.fill(shaft)
    ctx.addPath(head)
    ctx.fillPath()
    ctx.restoreGState()
  }
}

extension PolarisCarPlay {
  fileprivate static func emitSearchQuery(_ query: String) {
    // No RN module yet (cold launch): buffer the latest query so it still runs
    // once JS attaches instead of being dropped.
    guard instance != nil else {
      pendingSearchQuery = query
      return
    }
    emit("searchQuery", ["query": query])
  }

  fileprivate static func emitSearchResultSelected(name: String?, lat: Double, lng: Double) {
    var body: [String: Any] = ["lat": lat, "lng": lng]
    body["name"] = name
    emit("searchResultSelected", body)
  }

  fileprivate static func emitSearchResultAddStop(name: String?, lat: Double, lng: Double) {
    var body: [String: Any] = ["lat": lat, "lng": lng]
    body["name"] = name
    emit("searchResultAddStop", body)
  }

  /// The driver picked an incident type from the CarPlay report grid. `lat`/
  /// `lng` are the vehicle's live fix (0,0 when unavailable); JS resolves the
  /// final position and signs/shares the report.
  fileprivate static func emitReportIncident(type: String, lat: Double, lng: Double) {
    emit("carPlayReportIncident", ["type": type, "lat": lat, "lng": lng])
  }

  fileprivate static func emitRouteStart(_ index: Int) {
    emit("carPlayRouteStart", ["index": index])
  }

  fileprivate static func emitContentStyle(dark: Bool) {
    // The content style is re-read after a scene connects and on every position
    // push; only tell JS when it actually changed, so those reads don't reload
    // the CarPlay map style for nothing.
    if lastEmittedContentStyleDark == dark { return }
    lastEmittedContentStyleDark = dark
    emit("carPlayContentStyleChanged", ["dark": dark])
  }

  fileprivate static func emitToggleMute() {
    emit("carPlayToggleMute", [:])
  }

  fileprivate static func emitArrivalDismiss() {
    emit("carPlayArrivalDismiss", [:])
  }

  /// The driver accepted the faster-route suggestion on the head unit; JS
  /// adopts the pending suggestion.
  fileprivate static func emitFasterRouteAccept() {
    emit("carPlayFasterRouteAccept", [:])
  }

  /// The driver declined the faster-route suggestion; JS clears it and starts
  /// the cooldown.
  fileprivate static func emitFasterRouteDismiss() {
    emit("carPlayFasterRouteDismiss", [:])
  }

  /// Called from the dashboard scene delegate (separate file), so it must be
  /// internal rather than fileprivate. `id` identifies the exact favorite; JS
  /// falls back to `kind` for older native builds.
  static func emitDashboardFavorite(id: String, kind: String) {
    NSLog("[PolarisCarPlay] dashboard shortcut tapped: %@ (%@)", id, kind)
    emit("carPlayDashboardFavorite", ["id": id, "kind": kind])
  }

  fileprivate static func emitNavigationCancelled() {
    emit("carPlayNavigationCancelled", [:])
  }

  /// Asks JS for a fresh GPS fix when the driver taps Locate (or recenter),
  /// because the map host has no position of its own outside navigation.
  fileprivate static func emitLocateRequest() {
    emit("carPlayLocateRequest", [:])
  }
}
