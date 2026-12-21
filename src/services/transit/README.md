# Public Transit

Multi-modal transit layer with route line rendering, stop departures, trip planning via OpenTripPlanner, and dedicated Amtrak/MBTA integrations.

## Overview

The transit service provides a comprehensive public transportation layer:

1. **Route line rendering** — transit route geometries fetched from OTP endpoints, dedicated city REST/GTFS static fetchers, and Overpass API fallback, with a 7-day-expiring 0.05° spatial tile cache
2. **Stop display** — transit stops from OTP or Overpass with mode-aware icons (subway, rail, bus, tram, ferry); destination stop search falls back to Overture base infrastructure (bus stops/platforms) when local/OTP/Overpass yields nothing
3. **Departure times** — MBTA real-time predictions where available, then OTP and Transitous real-time departures, falling back to estimated headway-based departures
4. **Trip planning** — multi-modal itineraries via on-device timetable/pack planners, OTP2 GTFS GraphQL (auto-selected by region), and Transitous MOTIS 2 tiers
5. **Amtrak routes** — national rail route geometries from BTS ArcGIS FeatureServer with viewport-based spatial queries
6. **MBTA integration** — Boston-area real-time route lines and stop departure predictions (subway, light rail, commuter rail, bus)

## Architecture

```
Transit layer toggle ON
    ↓
useTransitStops.ts (viewport-based incremental fetch)
    ↓
transitLineFetcher.ts → OTP / Overpass (spatial tile cache 0.05°)
    ↓
transitStore (Zustand)
    ↓
TransitLayer.tsx (always-mounted GeoJSON layers, visibility toggled)
    ↓ (stop tap)
transitDepartureFetcher.ts → MBTA real-time / headway estimate
    ↓
TransitStopCard (departures display)

Trip planning:
    transitRoutingService.ts → OTP2 GTFS GraphQL
        ↓
    otpEndpointRegistry.ts → auto-select endpoint by lat/lng
        ↓
    OTP itinerary → transitStore
```

## Files

| File                         | Description                                                                                                                                                                                                                             |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `transitLineFetcher.ts`      | Fetches transit route line geometries from OTP endpoints, dedicated city REST/GTFS fetchers, or Overpass API fallback. Spatial tile cache at 0.05° (~5 km) granularity, persisted in MMKV and expiring after 7 days (`TILE_CACHE_TTL`). |
| `transitDepartureFetcher.ts` | Provides upcoming departure times for a stop. Uses MBTA real-time predictions where available, then OTP/Transitous departures, falling back to estimated headway-based departures.                                                      |
| `transitRoutingService.ts`   | Plans multi-modal transit trips across timetable/OTP/Transitous tiers; auto-selects the appropriate endpoint from the registry based on origin coordinates.                                                                             |
| `otpEndpointRegistry.ts`     | Static registry mapping geographic bounding boxes to public OTP/GTFS/agency endpoints across multiple API styles (OTP REST/GTFS GraphQL/Transmodel, WMATA/BART/TfL, per-city GTFS, Transitous).                                         |
| `amtrakFetcher.ts`           | Fetches Amtrak national rail route geometries from BTS ArcGIS FeatureServer with viewport-based spatial intersection queries and geometry simplification.                                                                               |
| `mbtaFetcher.ts`             | MBTA V3 JSON:API integration — route line geometries + real-time stop departure predictions for Boston-area transit (subway, light rail, commuter rail, bus).                                                                           |
| `gtfsStaticFetcher.ts`       | Downloads and parses size-capped GTFS static ZIP feeds for route lines/stops; used by `transitLineFetcher.ts` and `wmataFetcher.ts`.                                                                                                    |
| `transitFeedService.ts`      | GTFS feed discovery/management (`discoverFeeds`); used by `gtfsStaticFetcher.ts`.                                                                                                                                                       |
| `bartFetcher.ts`             | BART Bay Area Rapid Transit API fetcher — route lines and stops.                                                                                                                                                                        |
| `tflFetcher.ts`              | Transport for London Unified API fetcher — route lines and stops.                                                                                                                                                                       |
| `wmataFetcher.ts`            | WMATA (Washington DC Metro) route lines and stops.                                                                                                                                                                                      |
| `dotGtfsFetcher.ts`          | Downloads, unzips, and parses DOT-listed GTFS static feeds.                                                                                                                                                                             |
| `dotGtfsIndex.ts`            | Runtime spatial lookup over the bundled `dot-gtfs-index.json`.                                                                                                                                                                          |
| `dotGtfsOffline.ts`          | Pre-fetches DOT GTFS feeds when a region is downloaded for offline use.                                                                                                                                                                 |
| `gtfsParser.ts`              | Shared GTFS ZIP/CSV parsing utilities.                                                                                                                                                                                                  |
| `localTransitIndex.ts`       | On-device OSM transit index (Tier 0 stop/route lookups).                                                                                                                                                                                |
| `localTransitLines.ts`       | Answers transit route line geometry from a downloaded region pack.                                                                                                                                                                      |
| `transitTimetable.ts`        | On-device transit timetable (`transit-timetable.sqlite`) from a region pack.                                                                                                                                                            |
| `transitTimetablePlanner.ts` | Local timetable planning (Tier 0), gluing the pack timetable to the CSA connection-scan planner.                                                                                                                                        |
| `csaPlanner.ts`              | Connection Scan Algorithm planner over an on-device timetable.                                                                                                                                                                          |
| `transitPlanTiers.ts`        | Tier selection for transit journey planning (local timetable, OTP, Transitous).                                                                                                                                                         |
| `transitRealtimeOverlay.ts`  | Applies realtime corrections to locally planned itineraries.                                                                                                                                                                            |
| `transitSteps.ts`            | Converts an itinerary into ordered steps for the transit step-through view.                                                                                                                                                             |
| `transitousClient.ts`        | Transitous MOTIS 2 API fetch wrapper.                                                                                                                                                                                                   |
| `transitousDepartures.ts`    | Transitous MOTIS 2 departure adapter (real-time + scheduled).                                                                                                                                                                           |
| `transitousRouting.ts`       | Transitous `/api/v5/plan` routing adapter → itineraries.                                                                                                                                                                                |
| `transitousPlanBudget.ts`    | Per-device daily request budget for the Transitous `/plan` tier.                                                                                                                                                                        |
| `transitousPlanPolicy.ts`    | Gate/eligibility policy for the Transitous `/plan` tier.                                                                                                                                                                                |

Data files: `DOT_GTFS_Feeds_List.csv` (DOT feed list) and `dot-gtfs-index.json`
(build-time spatial index, generated by `scripts/build-dot-gtfs-index.mjs`).

## Key Constants

| Constant                                                | Value  | Description                               |
| ------------------------------------------------------- | ------ | ----------------------------------------- |
| `TILE_SIZE` (private, `transitLineFetcher.ts`)          | 0.05   | Spatial cache tile granularity (~5 km)    |
| `TILE_CACHE_TTL` (`transitLineFetcher.ts`)              | 7 days | Persisted tile cache expiry               |
| `PROXIMITY_DEG` (`src/components/map/TransitLayer.tsx`) | 0.001  | Stop-to-route geometry matching threshold |

## Related Files

- [`src/stores/transitStore.ts`](../../stores/transitStore.ts) — Transit visibility, route lines, stops, selected stop, OTP itineraries
- [`src/hooks/useTransitStops.ts`](../../hooks/useTransitStops.ts) — Viewport-based incremental line fetching with spatial cache restore
- [`src/components/map/`](../../components/map/) — TransitLayer component for GeoJSON rendering
