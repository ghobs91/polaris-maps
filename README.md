<div align="center">

<img src="assets/icon.png" width="96" alt="Polaris Maps app icon" />

# Polaris Maps

**Maps owned by the people who use them.**

Turn-by-turn navigation, live traffic, place search, transit, and offline maps —
shared directly between devices instead of a corporate cloud.

[<img src="netlify-deploy/assets/badges/download-on-the-app-store-white.svg" width="180" alt="Download on the App Store" />](https://apps.apple.com/app/id6760763483)

[![iOS](https://img.shields.io/badge/iOS-16.4%2B-black?logo=apple&logoColor=white)](#-getting-started)
[![Expo SDK 57](https://img.shields.io/badge/Expo_SDK-57-4630EB?logo=expo&logoColor=white)](#tech-stack)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](#tech-stack)
[![License: MIT](https://img.shields.io/badge/license-MIT-6C5CE7.svg)](LICENSE)

[Features](#-features) · [How it works](#-how-the-p2p-layer-works) · [Architecture](#-architecture) · [Getting started](#-getting-started)

</div>

<table align="center">
  <tr>
    <td align="center"><img src="docs/screenshots/app-store/01-live-traffic.jpg" width="200" alt="Crowd-sourced live traffic" /></td>
    <td align="center"><img src="docs/screenshots/app-store/02-transit.jpg" width="200" alt="Transit directions and live schedules" /></td>
    <td align="center"><img src="docs/screenshots/app-store/03-satellite.jpg" width="200" alt="Satellite imagery" /></td>
    <td align="center"><img src="docs/screenshots/app-store/04-street-level.jpg" width="200" alt="Walk the street before you go" /></td>
  </tr>
  <tr>
    <td align="center"><img src="docs/screenshots/app-store/05-best-route.jpg" width="200" alt="The best route, right now" /></td>
    <td align="center"><img src="docs/screenshots/app-store/06-place-details.jpg" width="200" alt="Rich details, without the clutter" /></td>
    <td align="center"><img src="docs/screenshots/app-store/07-offline-maps.jpg" width="200" alt="Download offline maps" /></td>
    <td></td>
  </tr>
  <tr>
    <td colspan="4" align="center"><img src="docs/screenshots/app-store/08-carplay.jpg" width="800" alt="CarPlay navigation guidance" /></td>
  </tr>
</table>

---

## 💡 Why Polaris?

Google Maps and Apple Maps are remarkable products — but they work by funneling the world's location data through a single company's servers. Polaris Maps inverts that model. Your device doesn't just _consume_ map data; it _contributes_ it. Traffic speeds, place information, map tiles, street imagery — all shared directly between devices over an encrypted peer-to-peer mesh.

The result is a mapping app that gets better the more people use it, where no company owns the data, and where the whole thing keeps working even when the internet doesn't.

---

## ✨ Features

Every feature heading links to the technical README for that service — architecture diagrams, file maps, data flows, and design notes.

### 🧭 [Navigation & Routing →](src/services/routing/README.md)

Turn-by-turn directions from an on-device [Valhalla](https://github.com/valhalla/valhalla) engine (cascading to OSRM, Apple MapKit, or FOSSGIS Valhalla when a graph or route is unavailable) with GPS snap-to-route, off-route detection, automatic rerouting, and park-and-ride suggestions that combine driving + transit. Route ETAs adjust in real time based on live traffic from both commercial feeds and peer-reported congestion.

### 🚗 [Live Traffic & Incidents →](src/services/traffic/README.md)

Color-coded congestion overlays fused from TomTom traffic flow, open feeds, and crowd-sourced speed probes broadcast by nearby peers. Once onboarding is complete and traffic telemetry is on, your phone contributes anonymous speed data on geohash topic channels. Reports are Schnorr-signed, shared over the peer mesh (with a Nostr relay fallback), verified and de-duplicated by receivers, and surfaced as map markers plus a non-blocking warning ahead when you're navigating. When significant congestion builds up ahead on your route, Polaris suggests a faster route instead of rerouting silently.

### 📍 [Places & POI →](src/services/poi/README.md)

A 3-phase search that returns results in milliseconds: local Overture Maps SQLite first, then parallel Overpass + Overture network queries, then Nominatim fallback. Apple MapKit enriches selected POIs with phone, hours, and photos on iOS. Zoom-adaptive spatial filtering keeps the map readable at every zoom level.

### 🔎 [Search & Geocoding →](src/services/search/README.md)

Search is staged and local-first: natural-language queries ("coffee shops open now near me") are parsed for brand, cuisine, intent, and modifier hints, then local FTS5 indexes, offline city data, and place tables answer in milliseconds before network stages (Photon, Overpass, Overture, MapKit) fill gaps. Results stream in by stage, are deduplicated, and are ranked 0–100 using text similarity, distance, category, popularity, and intent.

### 🚇 [Public Transit →](src/services/transit/README.md)

Multi-modal trip planning via OpenTripPlanner and Transitous (MOTIS 2) with route line rendering, stop departures, and dedicated integrations for Amtrak and MBTA. An endpoint registry maps geographic regions to the correct OTP deployment automatically.

### 📥 [Offline Regions →](src/services/regions/README.md)

Download region packs (vector tiles, Overture places, routing graphs, geocoding indexes) and use them without connectivity. When a pack is downloaded, a seeding policy decides whether to seed it back to the P2P network (relay-aware and disk-headroom-gated rather than always seeding from cellular devices). Background auto-download can fetch the pack for the settled viewport under disk, consent, and metered-network rules. Canonical pack keys come from signed manifests, with peer-discovered manifests verified before merge.

### 📷 [Street-Level Imagery →](src/services/imagery/README.md)

Capture geotagged street photos with automatic interval shooting and Schnorr-signed metadata. The P2P upload pipeline is currently disabled until on-device face/plate blur exists (captures are not published). An online street-view layer merges Google Street View, Panoramax, and Mapillary panoramas.

### ⭐ [Place Lists & Favorites →](src/services/places/README.md)

Curate place lists with full CRUD, import from Google Maps Takeout (CSV, JSON, GeoJSON, KML, GPX), sync across iOS devices via iCloud, and set Home/Work favorites. Shared lists replicate over Gun.js with per-list keys and revoke-by-rotation.

**One-time Google Maps migration:** import saved-place lists, places, ratings and reviews from **Settings → Import from Google Maps**. In countries where Google's Data Portability feature is available, the screen also offers a **Connect Google** route that imports reviews and saved lists directly (requesting the Data Portability scopes, including restricted saved-list scopes only when the build opts in). Everywhere, the primary fallback is **Google Drive delivery** with only the non-restricted `drive.file` scope: a persisted 4-step wizard walks through selecting Maps data in Takeout, saving the ZIP to Google Drive, waiting for Google's email, then picking that ZIP in Google's system-browser Picker (with a return-to-app reminder and Picker search tip); the worker exchanges the one-time code and streams the file, and parsing/deduplication happen on-device. The local Takeout / CSV / GeoJSON fallback always works offline, preserves Google Maps saved-list grouping, and can be picked in one tap. See [`portability-worker/README.md`](portability-worker/README.md) and [`src/services/googleImport/README.md`](src/services/googleImport/README.md) for Google Cloud setup (Drive API + Picker API + `drive.file` consent, plus optional Data Portability API/scopes), deployment, regional eligibility, conflict/undo behavior and scope guards.

### ✏️ [OSM Editing →](src/services/osm/README.md)

Edit OpenStreetMap directly — OAuth 2.0 + PKCE login, fetch live node state, edit tags (name, hours, wheelchair access, Wi-Fi, cuisine, etc.), and submit changesets via OSM API v0.6.

### 🚘 [CarPlay →](src/services/carplay/README.md)

Navigation state, maneuvers, lane guidance, traffic, incidents, and search forwarded to CarPlay templates in real time — including the Dashboard and instrument-cluster scenes, a phone-style route preview, and an add-stop search flow.

---

## 🌐 How the P2P Layer Works

Polaris treats every running instance as a **node** in a decentralized physical infrastructure network (DePIN). There are three interlocking P2P systems, each chosen for what it does best:

### Hyperswarm — Real-Time Peer Discovery

```
Your phone                           Nearby phones
    │                                     │
    ├─ SHA-256(geohash4) ──► topic ◄── SHA-256(geohash4) ─┤
    │      "u4pr"                "u4pr"                    │
    │                                                     │
    └──── encrypted connection ◄──────────────────────────┘
              (traffic probes, POI updates)
```

[Hyperswarm](https://docs.holepunch.to/building-blocks/hyperswarm) runs inside a [Bare](https://bare.pears.com/) worklet via `react-native-bare-kit`, giving us a full DHT-based peer discovery layer on a phone. Devices join **geohash4 topic channels** (~39 km cells) — if you're in the same metro area, you'll find each other.

Once connected, peers exchange **traffic probes** (anonymous GPS-derived speed packets), POI edits, and attestations over encrypted streams. Communication is bidirectional and direct — no relay server in the loop.

When Hyperswarm peer count drops below 3, Polaris seamlessly falls back to **Nostr relays** (event kind `20100`) to maintain data flow with full Schnorr signature verification. The network degrades gracefully rather than failing.

### Hyperdrive — File Replication

When you download a region pack (tiles, routing graphs, place data), a seeding policy decides whether your device starts **seeding it via Hyperdrive** — the same way a BitTorrent client seeds after downloading — based on headroom, relay coverage, and user preference. Other nearby peers can then download the region directly from you rather than hitting a CDN.

This creates an organic content delivery network where popular regions (say, the SF Bay Area) are served by dozens of local devices, while the CDN only handles cold starts for rarely-requested areas.

A Bare worklet ([`backend/hyperdrive.mjs`](backend/hyperdrive.mjs), bundled to `backend/hyperdrive.bundle.mjs` and loaded via `react-native-bare-kit`) manages Hyperdrive feeds, tar extraction, and RPC IPC with the React Native layer. The legacy `nodejs-assets/` nodejs-mobile sidecar remains only for attestation publish/subscribe.

### Gun.js — Conflict-Free Data Sync

[Gun.js](https://gun.eco/) handles structured data that needs eventual consistency across the network: POI edits, place lists, attestations, region-manifest gossip, and reputation scores. Reviews are published as signed Mangrove Reviews claims (ES256 JWTs) rather than Gun records. Gun's CRDT (Conflict-free Replicated Data Type) model means two users can edit data simultaneously without conflicts — both edits merge deterministically.

Gun runs with an MMKV storage adapter for fast local persistence and discovers relay peers automatically for data propagation beyond the local swarm.

### Identity Without Accounts

There are no usernames, passwords, or account servers. On first launch, Polaris generates a **secp256k1 keypair** using a cryptographic random number generator and stores it in the OS secure enclave (iOS Keychain / Android Keystore). Your public key _is_ your identity.

POI edits and attestations are **Schnorr-signed** with your secp256k1 private key. Reviews are signed as ES256 Mangrove JWT claims with a derived P-256 identity. Traffic probes are anonymous rotating-ID payloads; the Nostr fallback signs the wrapping event with Schnorr. Other peers can verify authorship without trusting any central authority. Reputation scores are computed from your contribution history (edits, confirmations, traffic probe accuracy) and stored with signature verification.

**Proof-of-presence attestation** lets you cryptographically prove you were within 100 meters of a POI — confirming a business exists at its claimed location without revealing your exact position.

### Offline Resilience

All outbound actions (probes, edits, reviews) are queued in MMKV (capped at 500 entries) when offline and replayed automatically when connectivity returns. Combined with offline region packs and local FTS5 search, Polaris is fully functional without an internet connection — and catches back up when you're online.

---

## 🏗 Architecture

```
┌─────────────────────────────────────────────────────────┐
│  Expo Router (app/)             React Native UI          │
│  ┌──────────┐  ┌──────────┐  ┌──────────┐  ┌────────┐  │
│  │  (tabs)  │  │   poi/   │  │ regions/ │  │imagery/│  │
│  └──────────┘  └──────────┘  └──────────┘  └────────┘  │
├─────────────────────────────────────────────────────────┤
│  Components    src/components/                           │
│  common · dashboard · imagery · map · match                │
│  navigation · onboarding · places · poi · regions          │
│  relay · reviews · search · settings                      │
├─────────────────────────────────────────────────────────┤
│  State         Zustand stores                            │
│  map · traffic · osmPoi · navigation · transit · poi     │
│  placeList · peer · searchView · regionDownload          │
│  carPlay · dashCam · settings                           │
├─────────────────────────────────────────────────────────┤
│  Services      src/services/                             │
│  traffic · routing · geocoding · poi · search           │
│  transit · imagery · regions · sync · identity          │
│  osm · carplay · places · favorites · relay · config    │
├─────────────────────────────────────────────────────────┤
│  P2P Bridge                                              │
│  backend/hyperdrive.mjs → Hyperdrive (Bare worklet)       │
│  backend/traffic-swarm.mjs → Hyperswarm (Bare worklet)    │
│  Gun.js          → CRDT sync   (edits, lists, manifests)  │
├─────────────────────────────────────────────────────────┤
│  External APIs (fallback / enrichment)                   │
│  P2P peers · open feeds · TomTom (cold-start)            │
│  on-device Valhalla/OSRM/MapKit/FOSSGIS · Overpass        │
│  Nominatim · Photon · Transitous · Nostr                   │
└─────────────────────────────────────────────────────────┘
```

### Tech Stack

| Layer      | Technology                                                                           |
| ---------- | ------------------------------------------------------------------------------------ |
| Framework  | React Native 0.86.3 + Expo SDK 57 (bare workflow)                                    |
| Language   | TypeScript ~6.0.3 (strict)                                                           |
| Navigation | Expo Router (SDK 57) + React Navigation 7                                            |
| Maps       | MapLibre React Native 10 + OpenFreeMap tiles                                         |
| Imagery    | USGS NAIP · Sentinel-2 cloudless (EOX) · regional orthophotos                        |
| State      | Zustand 5                                                                            |
| Storage    | expo-sqlite (FTS5) · react-native-mmkv · expo-secure-store                           |
| Identity   | @noble/curves secp256k1 · @noble/hashes SHA-256                                      |
| P2P        | Hyperswarm · Hyperdrive · Hypercore · Gun.js                                         |
| Traffic    | P2P probes · free open feeds · TomTom (optional cold-start)                          |
| Routing    | On-device Valhalla → OSRM → Apple MapKit / FOSSGIS Valhalla                          |
| Geocoding  | FTS5 local · GeoNames cities (bundled coarse fallback) · Photon · Nominatim (opt-in) |
| Transit    | OpenTripPlanner · Transitous MOTIS 2 · MBTA V3 · Amtrak BTS                          |
| Testing    | Jest 29 · @testing-library/react-native 13                                           |

---

## 🚀 Getting Started

### Prerequisites

- Node.js ≥ 20
- pnpm ≥ 9
- Xcode 16 (iOS) or Android Studio (Android)
- CocoaPods (iOS: `sudo gem install cocoapods`)

### Install

```bash
git clone https://github.com/nicepolarismaps/polaris-maps.git
cd polaris-maps
pnpm install
# iOS only
pnpm ios:pods     # bare:link + bundle exec pod install (iOS)
```

### Run

```bash
pnpm ios          # iOS Simulator
pnpm android      # Android Emulator
pnpm start        # Metro bundler only
```

### Environment Variables

Create a `.env` file in the project root (never commit). Every variable is optional — `.env.example` documents the full annotated list:

```env
# Optional — TomTom is a bounded cold-start traffic bridge only.
EXPO_PUBLIC_TOMTOM_API_KEY=
# Optional — free open traffic feeds (comma-separated URLs).
# EXPO_PUBLIC_OPEN_TRAFFIC_FEEDS=https://example.gov/traffic.json
# Optional — self-hosted OSRM (defaults to the public demo server, rate-limited).
# EXPO_PUBLIC_OSRM_BASE_URL=https://router.project-osrm.org
# Release builds should set the region catalog origin explicitly.
# EXPO_PUBLIC_REGION_CATALOG_URL=
```

### Testing

```bash
pnpm test                 # Unit tests
pnpm test:integration     # Integration tests
pnpm test:contract        # Contract tests
pnpm test:benchmark       # Performance benchmarks
pnpm search:bench         # Synthetic search index/FTS benchmark
pnpm typecheck            # TypeScript
pnpm lint                 # ESLint
pnpm format:check         # Prettier
pnpm check                # Lint + format check + typecheck + unit tests
```

---

## 🔒 Security

Full OWASP Top 10:2025 audit with 50 regression tests. See the [Security Review](SECURITY.md) for findings, fixes, and reproduction steps.

---

## 📄 License

[MIT](LICENSE)
