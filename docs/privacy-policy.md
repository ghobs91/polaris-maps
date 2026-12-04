# Polaris Maps — Privacy Policy

**Status: ready to publish at https://app.polarismaps.app/privacy/ — pending legal review.**

_Last updated: December 4, 2026_
_Canonical URL: https://app.polarismaps.app/privacy/_

Polaris Maps is a peer-to-peer mapping app. It is built so that your device can
contribute map and traffic data directly to other devices, without a corporate
cloud in the middle. This policy explains what leaves your device and why.

## Summary

- We run **no advertising, analytics, or cross-app tracking**.
- Location is used on-device for navigation. If **Traffic Telemetry** is on (the
  default), your device also publishes **speed probes** signed with a key that
  stays on your device.
- Camera photos and reviews are shared only when the relevant feature is on. You
  can switch them off at any time, and you can delete everything the app stored
  on this device.
- Traffic, geocoding, search and street-level imagery use a few third-party
  services (listed below) that receive the coordinates or query needed to answer
  the request.
- Settings → Privacy → **Delete my data** erases local data and revokes the
  Bluesky session. Data already published to public networks cannot be recalled.

## Information we process

### Location

- **On device:** your location is used to show your position, provide
  turn-by-turn guidance, and adjust ETAs. Background location keeps guidance
  running while the screen is locked. Probes are only produced while the app is
  in the foreground.
- **Traffic telemetry (on by default, opt-out):** when the permission is enabled
  we derive a speed probe (coarse geohash cell, speed, bearing, timestamp) and
  publish it so nearby devices and relay readers can use it. Two paths exist:
  - the **peer swarm**, where probes travel over a topic derived from a coarse
    geohash cell, so peers learn cell-level location rather than your device;
  - **Nostr relays**, used as a fallback and for incident reports, where the
    probe is **signed with a keypair generated on this device and kept in the
    iOS keychain**. That key is pseudonymous — it holds no name, email or account
    — but it is stable, so anyone reading the relays can see that the same
    pseudonym reported probes (and incidents) over time. Coordinates in probes
    are rounded, not exact.
- **Incident reports** (accidents, hazards, closures) are published to the same
  relays with the exact coordinates you reported, under the same pseudonym.
- **Third-party traffic (optional):** when configured, a TomTom traffic feed may
  be queried to seed traffic data. Requests include the map coordinates being
  viewed.

### Photos and imagery

- **Street-level imagery** is captured only when **Imagery Sharing** is enabled
  and you start a capture session. Captures are uploaded to **Mapillary**, where
  they are public. Mapillary blurs faces and licence plates **on its servers**
  before publication; the app does not blur on the device. Each published photo
  carries your Mapillary account token, the capture position, heading and time.
- **Review photos** are uploaded only when **Review Photo Sharing** is enabled.
- **Panoramax, Mapillary and Google Street View** imagery is downloaded for
  display. Google Street View requests go to Google's servers with the location
  you are looking at.

### Content you create

- **Place reviews** are published publicly to Mangrove Reviews
  ([mangrove.reviews](https://mangrove.reviews/)), a community-run review
  service, signed with a P-256 key generated on your device. Reviews are public
  and are not tied to a Polaris account (there is none) or to your Bluesky
  account; a person who can see your review can also see that the same `did:key`
  wrote your other reviews. Once published, a review **cannot be un-published**:
  the app can publish a delete claim and Mangrove hides the review, but the
  original signed claim may persist in copies held by others.
- **Map edits** are submitted to OpenStreetMap under your OpenStreetMap account
  when you sign in to edit.
- **Saved places, lists, favourites and review drafts** are stored on this
  device. If iCloud is available, lists and favourites are also stored in
  **iCloud key-value storage** so they follow your Apple account across your
  devices; this contains place names, coordinates and your notes, and it is
  switched on automatically when iCloud is available.

### Search and voice

- **Search queries** are sent to Apple MapKit, Photon and Nominatim to answer
  them, and up to the last few queries are kept on this device so you can repeat
  them. Search history is never uploaded by us; **Delete my data** clears it.
- **Voice search** uses the platform speech recogniser (Apple Speech on iOS).
  Microphone audio is processed by that system service; the app stores the
  transcribed text of a search only as search history.

### Third-party services

Depending on how you use the app, requests may be sent to:

| Service                  | Purpose                             | Data involved                           |
| ------------------------ | ----------------------------------- | --------------------------------------- |
| TomTom                   | Traffic flow / ETA seed (optional)  | Map coordinates                         |
| OpenStreetMap / Overpass | Place + address data                | Bounding box / coordinates              |
| Nominatim / Photon       | Geocoding / search                  | Search query / coordinates              |
| Apple MapKit             | Search and geocoding on iOS         | Search query / coordinates              |
| Mangrove Reviews         | Public place reviews                | Review content, device-held `did:key`   |
| Nostr relays             | Traffic probe / incident fallback   | Signed probes and incidents, pseudonym  |
| Gun.js relay             | Peer discovery and shared lists     | List content, peer identifiers          |
| Mapillary                | Street-level photo upload / display | Photo, position, heading, account token |
| Google Street View       | Street-level imagery display        | Viewed location                         |
| Apple iCloud (key-value) | List / favourite sync               | Place names, coordinates, notes         |
| Transit agencies         | Schedules / departures              | Stop and route identifiers              |

## What we do not do

- No advertising identifiers, no third-party ad or analytics SDKs.
- No selling of personal data.
- No cross-app tracking, and no tracking permission is requested because the app
  does not track you across other companies' apps or websites.

## Your controls

- Settings → Privacy lets you turn off **Location Access**, **Traffic
  Telemetry**, **POI Contributions**, **Imagery Sharing**, and **Review Photo
  Sharing** at any time. Turning telemetry off stops probe publication
  immediately.
- **Blocked reviewers** (Settings → Privacy) hides every review written by a
  pseudonym you blocked. Blocks are stored on this device.
- **Delete my data** (Settings → Privacy) removes stored settings, saved places
  and lists, local reviews and their photos, search history, recorded incidents,
  dashcam clips and street-level captures, and revokes the Bluesky session. It
  cannot recall what was already published: Mangrove claims, OpenStreetMap
  edits, Mapillary photos, shared lists and probes already read by others stay
  where they are.

## Moderation and reporting

Reviews, photos, incidents and shared lists are user-generated. Every review
shows **Report** and **Block reviewer** actions; reports are published to
Mangrove Reviews as abuse claims so the community and Mangrove's moderators can
act on them. Text that trips the app's content filter is hidden behind a tap, and
new reviews that trip it are refused. To report content or an account directly,
email **support@polarismaps.app** — see the support page for what to include.

## Data retention

- Traffic probes expire within minutes on the relays that honour expiry; peers
  may keep copies for as long as their device caches them.
- Incidents are removed from your device after their TTL expires.
- Local data stays until you delete it or uninstall the app.
- Reviews, map edits and Mapillary photos live on their public networks under
  their own terms.

## Children

Polaris Maps is not directed at children under 13.

## Contact

Questions, data requests or content reports: **support@polarismaps.app**.

## Changes

We may update this policy; material changes will be reflected in the app and on
this page.
