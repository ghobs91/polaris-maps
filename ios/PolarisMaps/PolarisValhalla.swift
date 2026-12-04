import Foundation
import Valhalla
import ValhallaModels
import ValhallaConfigModels

/// React Native NativeModule wrapping the valhalla-mobile library for on-device routing.
///
/// This module provides the primary offline routing path for Polaris Maps.
/// When local tiles are available, routing is computed entirely on-device
/// using Valhalla's C++ engine via the valhalla-mobile library.
/// When the native module is not available or fails, the JS layer falls
/// back to the public OSM Valhalla HTTP API at valhalla1.openstreetmap.de.
@objc(PolarisValhalla)
class PolarisValhalla: NSObject {
    private var valhallaInstance: Valhalla?
    private var isInitialized = false

    /// Serial queue for thread-safe access to the Valhalla instance.
    private let serialQueue = DispatchQueue(label: "com.polarismaps.valhalla")

    // MARK: - React Native Bridge

    @objc static func requiresMainQueueSetup() -> Bool { return false }

    // MARK: - initialize

    @objc func initialize(_ config: NSDictionary, resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
        serialQueue.async { [weak self] in
            guard let self = self else { return }

            do {
                let graphTilePath = config["graphTilePath"] as? String ?? ""

                // Determine if the path is a tar file or extracted directory
                var valhallaConfig: ValhallaConfigModels.ValhallaConfig
                if graphTilePath.hasSuffix(".tar") {
                    valhallaConfig = try ValhallaConfigModels.ValhallaConfig(tileExtractTar: URL(fileURLWithPath: graphTilePath))
                } else {
                    valhallaConfig = try ValhallaConfigModels.ValhallaConfig(tilesDir: URL(fileURLWithPath: graphTilePath))
                }

                // Dispose previous instance if re-initializing
                self.valhallaInstance = nil

                self.valhallaInstance = try Valhalla(valhallaConfig)
                self.isInitialized = true
                resolve(nil)
            } catch let error {
                self.isInitialized = false
                reject("VALHALLA_INIT_ERROR", "Failed to initialize Valhalla: \(error.localizedDescription)", error)
            }
        }
    }

    // MARK: - computeRoute

    @objc func computeRoute(_ waypoints: NSArray, costing: NSString, options: NSDictionary?, resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
        serialQueue.async { [weak self] in
            guard let self = self, self.isInitialized, let valhalla = self.valhallaInstance else {
                reject("VALHALLA_NOT_INITIALIZED", "Valhalla routing engine is not initialized. Call initialize() first.", nil)
                return
            }

            // A non-finite or out-of-range waypoint used to travel straight into
            // Valhalla, then trap in `Int(_:)` while the response shape was
            // re-encoded (`encodePolyline6`). RN bridges a JS NaN as a real NaN
            // NSNumber, so this is reachable from a single bad fix.
            guard Self.hasValidWaypoints(waypoints) else {
                reject(
                    "VALHALLA_INVALID_WAYPOINT",
                    "Valhalla route requested with a non-finite or out-of-range waypoint.",
                    nil
                )
                return
            }

            do {
                let request = self.buildRouteRequest(waypoints: waypoints, costing: costing as String, options: options)
                let (response, extras) = try self.routeWithExtras(valhalla, request: request)
                let mapped = self.mapRouteResponseToNative(response, waypoints: waypoints, extras: extras)
                resolve(mapped)
            } catch let error {
                reject("VALHALLA_ROUTE_ERROR", "Route computation failed: \(error.localizedDescription)", error)
            }
        }
    }

    // MARK: - reroute

    @objc func reroute(_ currentPosition: NSDictionary, destination: NSDictionary, costing: NSString, resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
        serialQueue.async { [weak self] in
            guard let self = self, self.isInitialized, let valhalla = self.valhallaInstance else {
                reject("VALHALLA_NOT_INITIALIZED", "Valhalla routing engine is not initialized.", nil)
                return
            }

            do {
                let fromLat = (currentPosition["lat"] as? NSNumber)?.doubleValue ?? 0
                let fromLng = (currentPosition["lng"] as? NSNumber)?.doubleValue ?? 0
                let toLat = (destination["lat"] as? NSNumber)?.doubleValue ?? 0
                let toLng = (destination["lng"] as? NSNumber)?.doubleValue ?? 0

                guard
                    Self.isValidCoordinate(lat: fromLat, lng: fromLng),
                    Self.isValidCoordinate(lat: toLat, lng: toLng)
                else {
                    reject(
                        "VALHALLA_INVALID_WAYPOINT",
                        "Reroute requested with a non-finite or out-of-range position or destination.",
                        nil
                    )
                    return
                }

                let request = RouteRequest(
                    locations: [
                        RoutingWaypoint(lat: fromLat, lon: fromLng),
                        RoutingWaypoint(lat: toLat, lon: toLng),
                    ],
                    costing: self.mapCostingModel(costing as String),
                    units: .km,
                    directionsType: .instructions,
                    format: .json
                )

                let (response, extras) = try self.routeWithExtras(valhalla, request: request)
                let mapped = self.mapSingleRouteToNative(response, extras: extras)
                resolve(mapped)
            } catch let error {
                reject("VALHALLA_REROUTE_ERROR", "Reroute failed: \(error.localizedDescription)", error)
            }
        }
    }

    // MARK: - updateTrafficSpeeds

    /// valhalla-mobile does not currently support live traffic speed updates.
    /// This is a no-op that returns success; the JS layer handles traffic via TomTom API.
    @objc func updateTrafficSpeeds(_ speeds: NSDictionary, resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
        // Not supported by valhalla-mobile — traffic is handled by the JS layer
        resolve(nil)
    }

    // MARK: - hasCoverage

    /// valhalla-mobile does not expose tile coverage checking.
    /// Returns true if initialized (tiles loaded), false otherwise.
    @objc func hasCoverage(_ bounds: NSDictionary, resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
        resolve(isInitialized)
    }

    // MARK: - getLoadedRegions

    @objc func getLoadedRegions(_ resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
        // valhalla-mobile doesn't expose region tracking.
        // Return empty array; the JS layer tracks regions independently.
        resolve([])
    }

    // MARK: - dispose

    @objc func dispose(_ resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
        serialQueue.async { [weak self] in
            self?.valhallaInstance = nil
            self?.isInitialized = false
            resolve(nil)
        }
    }

    /// A coordinate that can be routed: finite and inside the valid ranges.
    private static func isValidCoordinate(lat: Double, lng: Double) -> Bool {
        lat.isFinite && lng.isFinite && abs(lat) <= 90 && abs(lng) <= 180
    }

    /// Every waypoint must carry a usable coordinate; a shorter list than two
    /// cannot produce a route anyway.
    private static func hasValidWaypoints(_ waypoints: NSArray) -> Bool {
        let valid = waypoints.filter { wp in
            guard let dict = wp as? NSDictionary else { return false }
            let lat = (dict["lat"] as? NSNumber)?.doubleValue ?? 0
            let lng = (dict["lng"] as? NSNumber)?.doubleValue ?? 0
            return isValidCoordinate(lat: lat, lng: lng)
        }
        return valid.count >= 2
    }

    // MARK: - Private Helpers

    private func buildRouteRequest(waypoints: NSArray, costing: String, options: NSDictionary?) -> RouteRequest {
        let locations = waypoints.compactMap { wp -> RoutingWaypoint? in
            guard let dict = wp as? NSDictionary else { return nil }
            let lat = (dict["lat"] as? NSNumber)?.doubleValue ?? 0
            let lng = (dict["lng"] as? NSNumber)?.doubleValue ?? 0
            // Defence in depth: callers reject first, but a coordinate that is
            // not a real place must never reach the engine.
            guard Self.isValidCoordinate(lat: lat, lng: lng) else { return nil }
            return RoutingWaypoint(lat: lat, lon: lng)
        }

        let avoidTolls = (options?["avoidTolls"] as? Bool) ?? false
        let avoidHighways = (options?["avoidHighways"] as? Bool) ?? false
        let avoidFerries = (options?["avoidFerries"] as? Bool) ?? false
        let alternates = (options?["alternates"] as? NSNumber)?.intValue ?? 0

        let costingOptions: CostingOptions? = {
            switch costing {
            case "auto":
                return CostingOptions(
                    auto: AutoCostingOptions(
                        useFerry: avoidFerries ? 0 : 1,
                        useHighways: avoidHighways ? 0 : 1,
                        useTolls: avoidTolls ? 0 : 1
                    )
                )
            default:
                return nil
            }
        }()

        return RouteRequest(
            locations: locations,
            costing: mapCostingModel(costing),
            costingOptions: costingOptions,
            units: .km,
            directionsType: .instructions,
            format: .json,
            alternates: alternates
        )
    }

    private func mapCostingModel(_ costing: String) -> CostingModel {
        switch costing {
        case "auto": return .auto
        case "pedestrian": return .pedestrian
        case "bicycle": return .bicycle
        case "transit": return .auto // valhalla-mobile doesn't support transit costing, fallback to auto
        default: return .auto
        }
    }

    /// Runs a route request and also returns the raw-JSON maneuver extras the
    /// typed `RouteResponse` model drops: posted speed limit and lane guidance.
    /// The JS adapter (`src/native/routeMapping.ts`) already maps both when
    /// present, so offline routes keep their speed sign and lane strip.
    private func routeWithExtras(
        _ valhalla: Valhalla, request: RouteRequest
    ) throws -> (RouteResponse, [[[String: Any]]]) {
        let requestData = try JSONEncoder().encode(request)
        guard let requestStr = String(data: requestData, encoding: .utf8) else {
            throw NSError(
                domain: "PolarisValhalla", code: -1,
                userInfo: [NSLocalizedDescriptionKey: "Route request was not UTF-8"])
        }
        // `route` surfaces failures (unreadable config, unreachable tiles) as throws.
        let resultStr = try valhalla.route(rawRequest: requestStr)
        guard let resultData = resultStr.data(using: .utf8) else {
            throw NSError(
                domain: "PolarisValhalla", code: -1,
                userInfo: [NSLocalizedDescriptionKey: "Route response was not UTF-8"])
        }
        let response = try JSONDecoder().decode(RouteResponse.self, from: resultData)
        return (response, PolarisValhalla.maneuverExtras(from: resultData))
    }

    /// Per-leg, per-maneuver `speed_limit` / `lanes` pulled from the raw JSON,
    /// aligned with `trip.legs[].maneuvers[]` order.
    private static func maneuverExtras(from data: Data) -> [[[String: Any]]] {
        guard
            let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let trip = root["trip"] as? [String: Any],
            let legs = trip["legs"] as? [[String: Any]]
        else { return [] }
        return legs.map { leg in
            (leg["maneuvers"] as? [[String: Any]] ?? []).map { maneuver in
                var extras: [String: Any] = [:]
                if let speed = maneuver["speed_limit"] as? NSNumber {
                    extras["speed_limit"] = speed
                }
                if let lanes = maneuver["lanes"] as? [[String: Any]] {
                    extras["lanes"] = lanes
                }
                return extras
            }
        }
    }

    private func mapRouteResponseToNative(
        _ response: RouteResponse, waypoints: NSArray, extras: [[[String: Any]]] = []
    ) -> [[String: Any]] {
        // Valhalla can return alternates, but valhalla-mobile currently returns a single trip.
        // We wrap it in an array for consistency with the multi-route API.
        return [mapSingleRouteToNative(response, extras: extras)]
    }

    private func mapSingleRouteToNative(
        _ response: RouteResponse, extras: [[[String: Any]]] = []
    ) -> [String: Any] {
        let trip = response.trip
        let summary = trip.summary

        // Each leg carries its own shape with shape indices relative to that
        // leg. Stitch them into one geometry (dropping duplicated via-point
        // joints) and offset maneuver indices into the combined shape —
        // otherwise multi-stop routes only track/render the first leg.
        let legShapes = trip.legs.map { $0.shape }
        let legPointArrays = legShapes.map { decodePolyline6($0) }
        var shapeOffsets: [Int] = []
        var acc = 0
        for pts in legPointArrays {
            shapeOffsets.append(acc)
            if !pts.isEmpty { acc += pts.count - 1 }
        }
        var combinedPoints: [(Double, Double)] = []
        for pts in legPointArrays {
            guard !pts.isEmpty else { continue }
            combinedPoints.append(contentsOf: pts.dropFirst(combinedPoints.isEmpty ? 0 : 1))
        }
        let multiLeg = trip.legs.count > 1

        let legs: [[String: Any]] = trip.legs.enumerated().map { (legIdx, leg) in
            let offset = multiLeg ? (shapeOffsets[legIdx]) : 0
            let legExtras = extras.indices.contains(legIdx) ? extras[legIdx] : []
            let maneuvers: [[String: Any]] = leg.maneuvers.enumerated().map { (maneuverIdx, m) in
                var dict: [String: Any] = [
                    "type": mapManeuverType(m.type),
                    "instruction": m.instruction,
                    "distance_meters": m.length * 1000,
                    "duration_seconds": m.time,
                    "begin_shape_index": m.beginShapeIndex + offset,
                    "end_shape_index": m.endShapeIndex + offset,
                    "street_names": m.streetNames ?? [],
                    "verbal_pre_transition": m.verbalPreTransitionInstruction ?? "",
                    "verbal_post_transition": m.verbalPostTransitionInstruction as Any,
                ]
                // Speed limit / lanes the typed model drops.
                if legExtras.indices.contains(maneuverIdx) {
                    for (key, value) in legExtras[maneuverIdx] {
                        dict[key] = value
                    }
                }
                return dict
            }

            let legSummary = leg.summary
            return [
                "maneuvers": maneuvers,
                "distance_meters": legSummary.length * 1000,
                "duration_seconds": legSummary.time,
            ]
        }

        let shape: String = {
            if !multiLeg { return legShapes.first ?? "" }
            guard !combinedPoints.isEmpty else { return legShapes.first ?? "" }
            return encodePolyline6(combinedPoints)
        }()

        // RouteSummary no longer exposes hasToll/hasFerry, so derive them from maneuvers.
        var hasToll = false
        var hasFerry = false
        for leg in trip.legs {
            for m in leg.maneuvers {
                if m.toll == true { hasToll = true }
                if m.ferry == true { hasFerry = true }
            }
        }

        return [
            "summary": [
                "distance_meters": summary.length * 1000,
                "duration_seconds": summary.time,
                "has_toll": hasToll,
                "has_ferry": hasFerry,
            ] as [String: Any],
            "legs": legs,
            "geometry": shape,
            "bounding_box": [
                summary.minLon,
                summary.minLat,
                summary.maxLon,
                summary.maxLat,
            ],
        ]
    }

    // MARK: - Polyline helpers (precision 6, matching Valhalla shape encoding)

    /// Decode a precision-6 encoded polyline into (lon, lat) pairs.
    private func decodePolyline6(_ encoded: String) -> [(Double, Double)] {
        var coords: [(Double, Double)] = []
        var index = encoded.unicodeScalars.startIndex
        let end = encoded.unicodeScalars.endIndex
        // Int64 accumulators: a corrupt shape must not overflow-trap.
        var lat: Int64 = 0
        var lng: Int64 = 0
        let factor = 1_000_000.0
        func nextDelta() -> Int64? {
            var shift: Int64 = 0
            var result: Int64 = 0
            while index < end {
                let byte = Int64(encoded.unicodeScalars[index].value) - 63
                index = encoded.unicodeScalars.index(after: index)
                guard byte >= 0, byte < 0x40, shift < 60 else { return nil }
                result |= (byte & 0x1f) << shift
                shift += 5
                if byte < 0x20 {
                    return (result & 1) != 0 ? ~(result >> 1) : (result >> 1)
                }
            }
            return nil
        }
        while true {
            guard let dLat = nextDelta(), let dLng = nextDelta() else { break }
            let (nextLat, latOverflow) = lat.addingReportingOverflow(dLat)
            let (nextLng, lngOverflow) = lng.addingReportingOverflow(dLng)
            guard !latOverflow, !lngOverflow else { break }
            lat = nextLat
            lng = nextLng
            let latitude = Double(lat) / factor
            let longitude = Double(lng) / factor
            guard latitude.isFinite, longitude.isFinite, abs(latitude) <= 90 else { break }
            coords.append((longitude, latitude))
            if coords.count >= 50_000 { break }
        }
        return coords
    }

    /// Encode (lon, lat) pairs into a precision-6 encoded polyline.
    private func encodePolyline6(_ coords: [(Double, Double)]) -> String {
        let factor = 1_000_000.0
        var prevLat = 0
        var prevLng = 0
        var out = ""
        func enc(_ v: Int) {
            var val = v < 0 ? ~(v << 1) : (v << 1)
            while val >= 0x20 {
                out.append(Character(UnicodeScalar((0x20 | (val & 0x1f)) + 63)!))
                val >>= 5
            }
            out.append(Character(UnicodeScalar(val + 63)!))
        }
        for (lon, lat) in coords {
            // `Int(Double)` traps on NaN/±Inf. Skip rather than trap: one lost
            // vertex is a rendering glitch, a trap is a process kill.
            guard lat.isFinite, lon.isFinite, abs(lat) <= 90, abs(lon) <= 180 else {
                NSLog("[Valhalla] rejected non-finite coordinate in route shape")
                continue
            }
            let latE = Int((lat * factor).rounded())
            let lngE = Int((lon * factor).rounded())
            enc(latE - prevLat)
            enc(lngE - prevLng)
            prevLat = latE
            prevLng = lngE
        }
        return out
    }

    /// Maps Valhalla integer maneuver type codes to ManeuverType strings
    /// matching the `ManeuverType` union in src/models/route.ts.
    private func mapManeuverType(_ code: Int) -> String {
        switch code {
        case 1, 2, 3: return "start"
        case 4, 5, 6: return "destination"
        case 7: return "name_change"
        case 8: return "continue"
        case 9: return "slight_right"
        case 10: return "turn_right"
        case 11: return "sharp_right"
        case 12, 13: return "u_turn"
        case 14: return "sharp_left"
        case 15: return "turn_left"
        case 16: return "slight_left"
        case 17, 22: return "continue"
        case 18, 19: return "enter_highway"
        case 20, 21: return "exit_highway"
        case 23: return "merge_right"
        case 24, 25: return "merge_left"
        case 26: return "enter_roundabout"
        case 27: return "exit_roundabout"
        case 28: return "ferry"
        default: return "continue"
        }
    }
}
