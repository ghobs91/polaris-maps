import { create } from 'zustand';
import type { ValhallaRoute, ValhallaManeuver, CostingModel } from '../models/route';

export type Waypoint = { lat: number; lng: number; name?: string; subtitle?: string };

/** A traffic-aware alternative route the user can adopt mid-navigation. */
export interface FasterRouteSuggestion {
  route: ValhallaRoute;
  /** Seconds the alternative saves versus the current route's remaining time. */
  savingSeconds: number;
}

interface NavigationState {
  activeRoute: ValhallaRoute | null;
  alternateRoutes: ValhallaRoute[];
  currentStepIndex: number;
  currentManeuver: ValhallaManeuver | null;
  etaSeconds: number | null;
  remainingDistanceMeters: number | null;
  isNavigating: boolean;
  isRerouting: boolean;
  hasDeviated: boolean;
  /** In-navigation mute; independent of the global voiceGuidanceEnabled setting. */
  muted: boolean;
  /** True once destination arrival has been declared for the current trip. */
  hasArrived: boolean;
  costing: CostingModel;
  destination: { lat: number; lng: number; name?: string } | null;

  // Multi-destination waypoints (intermediate stops between origin & destination)
  waypoints: Waypoint[];
  currentLegIndex: number;

  // Traffic-adjusted ETA
  trafficEtaSeconds: number | null;
  freeFlowEtaSeconds: number | null;
  trafficMatchRatio: number | null;
  /**
   * How far to scale the locally priced ETA to match the reference provider
   * (Google's traffic model when a key is configured, else null).
   *
   * The local readings know *where* the road is slow; the reference knows *how
   * much* delay a trip at this hour really carries. One factor reconciles them:
   * `null` means "trust the local pricing unaided". Clamped by the producer, so
   * a provider outlier cannot invent a 10x ETA.
   */
  trafficReferenceScale: number | null;

  // Faster-route suggestion (traffic-aware alternative offered during navigation)
  fasterRouteSuggestion: FasterRouteSuggestion | null;

  // Route preview (directions mode, before turn-by-turn)
  routePreview: ValhallaRoute | null;
  routePreviewAlternates: ValhallaRoute[];
  routePreviewDestination: { lat: number; lng: number; name?: string } | null;
  routePreviewWaypoints: Waypoint[];
  routePreviewCosting: CostingModel;
  routePreviewTrafficEta: number | null;
  /**
   * Fraction of the previewed route that matched live traffic. `null` until an
   * ETA has been seeded, and carried into `trafficMatchRatio` by
   * `startNavigation` so the HUD never claims "live traffic" for a number that
   * is actually free flow.
   */
  routePreviewTrafficMatchRatio: number | null;

  setRoutePreview: (
    route: ValhallaRoute,
    alternates: ValhallaRoute[],
    destination: NavigationState['destination'],
    costing: CostingModel,
    waypoints?: Waypoint[],
  ) => void;
  setRoutePreviewWaypoints: (waypoints: Waypoint[]) => void;
  setRoutePreviewTrafficEta: (seconds: number | null, matchRatio?: number | null) => void;
  clearRoutePreview: () => void;
  startNavigation: (
    route: ValhallaRoute,
    alternates: ValhallaRoute[],
    destination: NavigationState['destination'],
    costing: CostingModel,
    waypoints?: Waypoint[],
  ) => void;
  advanceLeg: () => void;
  stopNavigation: () => void;
  advanceStep: () => void;
  setCurrentStep: (index: number) => void;
  setDeviated: (deviated: boolean) => void;
  setRerouting: (rerouting: boolean) => void;
  setMuted: (muted: boolean) => void;
  setArrived: (arrived: boolean) => void;
  updateEta: (etaSeconds: number, remainingMeters: number) => void;
  updateTrafficEta: (trafficEta: number, freeFlowEta: number, matchRatio: number) => void;
  setTrafficReferenceScale: (scale: number | null) => void;
  replaceRoute: (route: ValhallaRoute) => void;
  /** Surface a traffic-aware faster-route suggestion during navigation. */
  suggestFasterRoute: (route: ValhallaRoute, savingSeconds: number) => void;
  /** Adopt the suggested route and clear the suggestion. */
  acceptFasterRoute: () => void;
  /** Dismiss the suggestion without changing the route. */
  dismissFasterRoute: () => void;
  /** Switch to a precomputed alternative route mid-navigation. */
  switchToAlternate: (route: ValhallaRoute) => void;
  addWaypointAndReplaceRoute: (route: ValhallaRoute, waypoints: Waypoint[]) => void;
}

export const useNavigationStore = create<NavigationState>()((set, get) => ({
  activeRoute: null,
  alternateRoutes: [],
  currentStepIndex: 0,
  currentManeuver: null,
  etaSeconds: null,
  remainingDistanceMeters: null,
  isNavigating: false,
  isRerouting: false,
  hasDeviated: false,
  muted: false,
  hasArrived: false,
  costing: 'auto',
  destination: null,
  waypoints: [],
  currentLegIndex: 0,

  trafficEtaSeconds: null,
  freeFlowEtaSeconds: null,
  trafficMatchRatio: null,
  trafficReferenceScale: null,

  fasterRouteSuggestion: null,

  routePreview: null,
  routePreviewAlternates: [],
  routePreviewDestination: null,
  routePreviewWaypoints: [],
  routePreviewCosting: 'auto',
  routePreviewTrafficEta: null,
  routePreviewTrafficMatchRatio: null,

  setRoutePreview: (route, alternates, destination, costing, waypoints) =>
    set({
      routePreview: route,
      routePreviewAlternates: alternates,
      routePreviewDestination: destination,
      routePreviewWaypoints: waypoints ?? [],
      routePreviewCosting: costing,
      routePreviewTrafficEta: null,
      routePreviewTrafficMatchRatio: null,
    }),

  setRoutePreviewWaypoints: (waypoints) => set({ routePreviewWaypoints: waypoints }),

  setRoutePreviewTrafficEta: (seconds, matchRatio = null) =>
    set({ routePreviewTrafficEta: seconds, routePreviewTrafficMatchRatio: matchRatio }),

  clearRoutePreview: () =>
    set({
      routePreview: null,
      routePreviewAlternates: [],
      routePreviewDestination: null,
      routePreviewWaypoints: [],
      routePreviewCosting: 'auto',
      routePreviewTrafficEta: null,
      routePreviewTrafficMatchRatio: null,
    }),

  startNavigation: (route, alternates, destination, costing, waypoints) => {
    const firstManeuver = route.legs[0]?.maneuvers[0] ?? null;
    const previewTrafficEta = get().routePreviewTrafficEta;
    const previewMatchRatio = get().routePreviewTrafficMatchRatio;
    set({
      activeRoute: route,
      alternateRoutes: alternates,
      currentStepIndex: 0,
      currentManeuver: firstManeuver,
      etaSeconds: route.summary.durationSeconds,
      remainingDistanceMeters: route.summary.distanceMeters,
      isNavigating: true,
      isRerouting: false,
      hasDeviated: false,
      muted: false,
      hasArrived: false,
      costing,
      destination,
      waypoints: waypoints ?? [],
      currentLegIndex: 0,
      // Carry over traffic ETA from preview so it's immediately available
      trafficEtaSeconds: previewTrafficEta,
      freeFlowEtaSeconds: previewTrafficEta != null ? route.summary.durationSeconds : null,
      // The preview's *measured* match ratio, not an assumed full match: with a
      // CarPlay-only trip the in-navigation refresh never runs, so this is the
      // only answer the HUD will ever get.
      trafficMatchRatio: previewMatchRatio,
      fasterRouteSuggestion: null,
      // Clear preview when starting real navigation
      routePreview: null,
      routePreviewAlternates: [],
      routePreviewDestination: null,
      routePreviewWaypoints: [],
      routePreviewTrafficEta: null,
      routePreviewTrafficMatchRatio: null,
    });

    // Background-session coordination happens in
    // backgroundSessionCoordinator (subscribes to this store), keeping the
    // store free of native-module imports.
  },

  advanceLeg: () => {
    const { currentLegIndex, activeRoute } = get();
    const totalLegs = activeRoute?.legs.length ?? 0;
    if (currentLegIndex + 1 < totalLegs) {
      // Move to next leg; compute the maneuver offset
      const nextLeg = currentLegIndex + 1;
      const maneuverOffset = activeRoute!.legs
        .slice(0, nextLeg)
        .reduce((sum, l) => sum + l.maneuvers.length, 0);
      set({
        currentLegIndex: nextLeg,
        currentStepIndex: maneuverOffset,
        currentManeuver: activeRoute!.legs[nextLeg]?.maneuvers[0] ?? null,
      });
    }
  },

  stopNavigation: () =>
    set({
      activeRoute: null,
      alternateRoutes: [],
      currentStepIndex: 0,
      currentManeuver: null,
      etaSeconds: null,
      remainingDistanceMeters: null,
      isNavigating: false,
      isRerouting: false,
      hasDeviated: false,
      muted: false,
      hasArrived: false,
      destination: null,
      waypoints: [],
      currentLegIndex: 0,
      trafficEtaSeconds: null,
      freeFlowEtaSeconds: null,
      trafficMatchRatio: null,
      trafficReferenceScale: null,
      fasterRouteSuggestion: null,
    }),

  advanceStep: () => {
    const { activeRoute, currentStepIndex } = get();
    if (!activeRoute) return;
    const allManeuvers = activeRoute.legs.flatMap((l) => l.maneuvers);
    const nextIndex = currentStepIndex + 1;
    if (nextIndex < allManeuvers.length) {
      set({
        currentStepIndex: nextIndex,
        currentManeuver: allManeuvers[nextIndex],
      });
    }
  },

  setCurrentStep: (index) => {
    const { activeRoute } = get();
    if (!activeRoute) return;
    const allManeuvers = activeRoute.legs.flatMap((l) => l.maneuvers);
    if (index >= 0 && index < allManeuvers.length) {
      set({ currentStepIndex: index, currentManeuver: allManeuvers[index] });
    }
  },

  setDeviated: (hasDeviated) => set({ hasDeviated }),
  setRerouting: (isRerouting) => set({ isRerouting }),
  setMuted: (muted) => set({ muted }),
  setArrived: (hasArrived) => set({ hasArrived }),
  updateEta: (etaSeconds, remainingMeters) =>
    set({ etaSeconds, remainingDistanceMeters: remainingMeters }),
  updateTrafficEta: (trafficEta, freeFlowEta, matchRatio) =>
    set({
      trafficEtaSeconds: trafficEta,
      freeFlowEtaSeconds: freeFlowEta,
      trafficMatchRatio: matchRatio,
    }),
  setTrafficReferenceScale: (scale) => set({ trafficReferenceScale: scale }),
  replaceRoute: (route) => {
    const firstManeuver = route.legs[0]?.maneuvers[0] ?? null;
    set({
      activeRoute: route,
      // A recompute/reroute invalidates the previous alternatives.
      alternateRoutes: [],
      currentStepIndex: 0,
      currentManeuver: firstManeuver,
      etaSeconds: route.summary.durationSeconds,
      remainingDistanceMeters: route.summary.distanceMeters,
      isRerouting: false,
      hasDeviated: false,
      hasArrived: false,
      fasterRouteSuggestion: null,
    });
  },

  suggestFasterRoute: (route, savingSeconds) =>
    set({ fasterRouteSuggestion: { route, savingSeconds } }),

  acceptFasterRoute: () => {
    const { fasterRouteSuggestion, waypoints, currentLegIndex } = get();
    if (!fasterRouteSuggestion) return;
    // The suggestion was computed from the current position through the stops
    // still ahead, so the leg index must restart at 0 against that waypoint
    // list. `replaceRoute` keeps the old index, which then pairs the next stop
    // with the wrong leg and misreports its ETA.
    get().addWaypointAndReplaceRoute(fasterRouteSuggestion.route, waypoints.slice(currentLegIndex));
  },

  dismissFasterRoute: () => set({ fasterRouteSuggestion: null }),

  switchToAlternate: (route) => {
    const { activeRoute, alternateRoutes } = get();
    if (!activeRoute || route === activeRoute) return;
    set({
      activeRoute: route,
      // Keep the replaced route selectable again.
      alternateRoutes: [activeRoute, ...alternateRoutes.filter((r) => r !== route)],
      currentStepIndex: 0,
      currentManeuver: route.legs[0]?.maneuvers[0] ?? null,
      etaSeconds: route.summary.durationSeconds,
      remainingDistanceMeters: route.summary.distanceMeters,
      currentLegIndex: 0,
      isRerouting: false,
      hasDeviated: false,
      hasArrived: false,
      fasterRouteSuggestion: null,
    });
  },

  addWaypointAndReplaceRoute: (route, waypoints) => {
    const firstManeuver = route.legs[0]?.maneuvers[0] ?? null;
    set({
      activeRoute: route,
      // Every caller computes the new route from the current position through
      // the pending stops, so the previous alternatives no longer apply.
      alternateRoutes: [],
      currentStepIndex: 0,
      currentManeuver: firstManeuver,
      currentLegIndex: 0,
      etaSeconds: route.summary.durationSeconds,
      remainingDistanceMeters: route.summary.distanceMeters,
      isRerouting: false,
      hasDeviated: false,
      hasArrived: false,
      fasterRouteSuggestion: null,
      waypoints,
    });
  },
}));
