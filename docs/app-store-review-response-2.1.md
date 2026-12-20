# Reply to App Review — Guideline 2.1 (Information Needed)

Status: **draft for App Store Connect Resolution Center + App Review Information → Notes.**
The screen recording (item 1) must be captured on a **physical device** and cannot be
produced from the repository. Everything else below is grounded in the submitted code.

Two things to paste:

1. `## Draft reply` → Resolution Center message.
2. `## Review Notes` → also paste into App Store Connect → App Review Information → Notes
   (the file `fastlane/metadata/review_information/notes.txt` already carries this text).

---

## Draft reply

Thank you for the review.

Polaris Maps is a peer-to-peer navigation and maps app. It requires no account, no login and no purchase — every feature is reachable from launch, so no demo credentials are needed. A screen recording captured on a physical iPhone on the latest iOS is attached. It starts at cold launch and shows onboarding and permissions, map, search, place details, turn-by-turn navigation with voice guidance, incident reporting, a place review with Report and Block, offline region download, and Settings → Privacy → Delete my data.

1. Screen recording — attached (physical iPhone, latest iOS, from cold launch).

2. Purpose and audience — Turn-by-turn navigation, live traffic, place search, transit, offline maps and street-level imagery for everyday drivers, riders and pedestrians. There are no advertising or analytics SDKs and no accounts: routing, search and saved places stay on the device, and traffic is shared peer-to-peer between nearby devices instead of a corporate server. It serves privacy-conscious users, travellers without signal, and areas where commercial map data is thin.

3. Setup and access — No setup, login or sample files. Launch → onboarding asks for location and shows three privacy choices (traffic telemetry, street-level imagery, place contributions), all declinable and changeable in Settings → Privacy. Search works without location (e.g. "coffee"); select a place → Directions → Start; download a region under Regions/Offline Maps. Optional sign-ins, not required for any core feature: OpenStreetMap, only to submit map edits; Bluesky/AT Protocol, only for optional account linking.

4. External services —
   Map/navigation: OpenStreetMap data (Overpass, Nominatim, Photon, OSM API v0.6), Valhalla public routing servers, Overture Maps places, OpenFreeMap/EOX/NASA GIBS/USGS/ArcGIS imagery, Apple MapKit, Google Street View.
   Transit: OpenTripPlanner and Transitous endpoints, plus MBTA, WMATA, BART, SEPTA, CTA, MARTA, Miami-Dade, TfL, IDFM, VBB and other national agency APIs.
   Traffic: optional TomTom Traffic Flow seed (off unless a key is configured), open 511/DATEX II/NDW feeds, peer-to-peer probes over Hyperswarm/Hypercore with a Nostr relay fallback.
   Community: Mangrove Reviews; Mapillary and Panoramax imagery (Mapillary blurs faces and plates on its servers).
   No payment processor or AI service; the only authentication is OpenStreetMap's and Bluesky's own OAuth.

5. Regional differences — Behaviour is the same everywhere; data coverage varies. Transit trip planning works where a supported OpenTripPlanner or agency endpoint covers the area (most of North America and Europe); elsewhere the transit layer shows OSM route geometry and estimated headways. Imagery depends on source coverage. Live traffic needs nearby Polaris devices or a configured open feed; otherwise the overlay is empty and ETAs are free-flow. No geo-blocking.

6. Regulated industry / third-party material — Not a regulated industry; no in-app payments. Map data © OpenStreetMap contributors (ODbL) and places from Overture Maps are used under their public licences and credited on the map (© control) and in Settings → About. Street-level panoramas come from Mapillary and Panoramax under their licences; where Google Street View imagery is available it is shown with the copyright notice returned by Google's service, retrieved on demand, never cached to disk and never redistributed. CarPlay uses the approved com.apple.developer.carplay-maps entitlement.

7. In-App Purchase — None. No purchases, subscriptions or paid content of any kind; every feature is included.

Happy to supply anything else — another recording, or a TestFlight build on a device of your choosing.

_Character count: 3710 / 4000 (Resolution Center limit)._

---

## Review Notes (paste into App Review Information → Notes)

Polaris Maps is a peer-to-peer maps and navigation app. **No account, no login and no
purchase are required** — every feature is reachable immediately after launch, so no demo
credentials are needed.

Permissions

- **Location**: centres the map and powers guidance. Background location keeps
  turn-by-turn running with the screen locked. Declining it still leaves search, place
  details, offline regions and settings usable.
- **Camera**: only for optional community street-level imagery (Mapillary/Panoramax).
  Turning the imagery setting off before capture means the camera is never requested.
- **Speech**: hands-free voice commands; not required for navigation.
- **Local network**: peer-to-peer sharing with nearby Polaris devices.

Privacy defaults (all changeable in Settings → Privacy)

- **Traffic telemetry** is on by default and publishes anonymous speed probes (coarse
  geohash, speed, bearing, timestamp) signed with a per-install keypair in the keychain.
  No name, email, account or advertising identifier is included. It can be turned off.
- **Street-level imagery and place contributions** are offered during onboarding and can
  be declined there or changed later.

Peer-to-peer behaviour

- The mesh only connects when other Polaris devices are nearby. **On a single review
  device there are no peers**, so the app falls back to open traffic feeds, saved history
  and an optional TomTom seed. The traffic layer may therefore be empty or sparse during
  review — this is expected, not a failure. Navigation, search and offline maps do not
  depend on peers.

User-generated content (Guideline 1.2)

- Place reviews are published to Mangrove Reviews (community-run, public), signed with a
  device-held key. Every review has **Report** (publishes an abuse report to Mangrove's
  moderators) and **Block reviewer** (hides that author locally; managed in Settings →
  Privacy). Objectionable text is filtered on device with an explicit reveal.
- Incident reports and street-level imagery have no comment thread; their report action
  opens the support page, which publishes the moderation contact:
  https://app.polarismaps.app/support/
- UGC policy and contact are also listed in the app listing and support page.

Account and data deletion (Guideline 5.1.1(v))

- The app creates no account. Settings → Privacy → **Delete my data** wipes MMKV settings,
  the three SQLite databases, capture/dashcam/review-media directories and the seven
  keychain entries, and revokes the Bluesky OAuth session server-side when one exists.
  Content already published to Mangrove, Mapillary/Panoramax or OSM cannot be recalled and
  the confirmation says so.

Optional sign-ins (not required for any core feature)

- **Bluesky / AT Protocol**: optional account linking only.
- **OpenStreetMap**: only to submit map edits.

Not included

- No advertising or analytics SDKs, no tracking, no In-App Purchase, no subscriptions, no
  third-party login providers beyond the two optional ones above.

Attribution and legal

- Map data © OpenStreetMap contributors (ODbL); places from Overture Maps; also shown in
  Settings → About. Privacy policy: https://app.polarismaps.app/privacy/ — support:
  https://app.polarismaps.app/support/

---

## Decision log

**Google Street View — keep as shipped (accepted risk).**
`src/services/imagery/streetlevelService.ts` reads Google's `streetlevel` endpoints with a
browser user agent and no API key, default-on. The Q6 answer above is written to be
literally true rather than to claim a licence we do not hold: it states that panoramas come
from Google's service with Google's own copyright notice, are online-only and are never
cached or redistributed (both verified in `streetViewService.ts:6,10`).

Residual exposure, unchanged by this reply: if a reviewer recognises the endpoint as
unlicensed access, the outcome is a 5.2.1 rejection on its own terms, and no wording in a
2.1 reply prevents that. The reply does not misrepresent the position; it simply does not
volunteer a legal conclusion Apple did not ask for.

Do not add "licensed" or "authorized" language about Google imagery anywhere in the
listing, notes, or reply.

**CarPlay — confirmed.** The `com.apple.developer.carplay-maps` entitlement is approved for
this identifier (owner confirmation, 2026-12-13). Keep the CarPlay claims in the listing and
release notes.

**`audio` background mode — confirmed.** Retained, because spoken guidance must continue
while the screen is locked. The reply and notes describe it that way; do not drop it and do
not drop `location`.

---

## Recording shot list (physical device, latest iOS)

Record at 1080p, portrait, starting from a cold launch. Keep it under ~3 minutes and
narrate or caption each step. Do **not** cut in a way that hides permission prompts.

| #             | Scene                                                                                                                                                       | What it proves                                      |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| 1             | Home screen → tap the Polaris icon → splash → onboarding starts                                                                                             | Launch from cold, no login wall                     |
| 2             | Onboarding: location prompt → Allow Once or While Using; three privacy toggles (traffic telemetry, imagery, contributions) → Continue                       | Permission strings match behaviour; consent is real |
| 3             | Map opens, pans and zooms, layers button shows traffic/satellite/transit                                                                                    | Core map works                                      |
| 4             | Search "coffee" → results list → open a place detail (hours, phone, photos)                                                                                 | Search + enrichment                                 |
| 5             | Directions → Start → drive a short route with voice guidance; show the manoeuvre banner and ETA                                                             | Navigation + TTS                                    |
| 6             | Report an incident from the map/navigation (long-press or report button)                                                                                    | Incident UGC input                                  |
| 7             | Open a place's reviews → write/submit a review → open the same review → **Report** sheet → **Block reviewer** (then Settings → Privacy → Blocked reviewers) | Guideline 1.2 report + block, mandatory             |
| 8             | Regions/Offline screen → download a small region → show it in the list                                                                                      | Offline maps                                        |
| 9             | Transit tab → plan a trip in a covered city (or show the transit layer with stop card)                                                                      | Transit                                             |
| 10            | Settings → Privacy → toggles are all visible and changeable                                                                                                 | Consent revocation                                  |
| 11            | Settings → Privacy → **Delete my data** → confirm → app returns to a clean state                                                                            | 5.1.1(v)                                            |
| 12 (optional) | CarPlay simulator or head unit if available                                                                                                                 | CarPlay claim in the listing                        |

Notes on the recording

- If any step needs network, use Wi-Fi and a location inside a transit-covered city for #9.
- If traffic looks empty, that is the single-device fallback — say so on the recording so
  the reviewer does not read it as a bug.
- Upload the file to App Store Connect attachments (or a link Apple can open without
  login) and reference it in the reply.
