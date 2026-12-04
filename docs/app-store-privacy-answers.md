# App Store Connect — App Privacy answers

Reference answers for the App Store Connect **App Privacy** questionnaire. They
must match `ios/PolarisMaps/PrivacyInfo.xcprivacy` and the published policy at
https://app.polarismaps.app/privacy/. The `verify_release_artifact` lane fails
the build if the shipped `PrivacyInfo.xcprivacy` is missing, so the manifest and
the questionnaire can be compared against the same artefact Apple receives.

## Data collection

**Do you or your third-party partners collect data from this app?** Yes.

## Tracking

**Do you use data for tracking?** No.

- `NSPrivacyTracking = false`, no `NSPrivacyTrackingDomains`, no ATT prompt.
- No data is linked with third-party data for targeted advertising, and nothing
  is shared with data brokers.
- No advertising or analytics SDKs are present.

## Data types

| Apple data type                   | Collected | Linked to you | Tracking | Purposes          |
| --------------------------------- | --------- | ------------- | -------- | ----------------- |
| Location → Precise Location       | Yes       | **Yes**       | No       | App Functionality |
| User Content → Photos or Videos   | Yes       | **Yes**       | No       | App Functionality |
| User Content → Other User Content | Yes       | **Yes**       | No       | App Functionality |
| Identifiers → User ID             | Yes       | **Yes**       | No       | App Functionality |
| Search History                    | Yes       | No            | No       | App Functionality |
| Audio Data                        | Yes       | No            | No       | App Functionality |

### Why Precise Location is "linked"

Traffic probes travel over two paths. On the peer swarm the topic is a hash of a
coarse geohash cell, so peers learn a cell and nothing that persists. But the
Nostr fallback — and every incident report — is **signed with a keypair generated
on the install and kept in the keychain** (`src/services/traffic/nostrFallback.ts`).
That key is pseudonymous, yet it is stable, so anyone reading the relays can link
every probe and incident from one install to the others. Declaring location
"not linked" while publishing a stable signature would be a false answer, and
App Review treats an inaccurate privacy answer as a guideline violation, so it is
declared **linked**. If the signing key ever becomes per-session, this row can
move back to "not linked" — change the manifest and this document together.

### Notes per type

- **Photos or Videos — linked.** Street-level imagery is uploaded to Mapillary,
  where it is public and carries the Mapillary account token, capture position,
  heading and time; Mapillary blurs faces and plates server-side (the app does
  not blur on device, and the P2P imagery path refuses to upload unblurred
  photos). Review photos are uploaded only when Review Photo Sharing is enabled.
- **Other User Content — linked.** Mangrove reviews (public), OpenStreetMap
  edits, incident reports and shared lists. Reviews are signed with a device-held
  P-256 `did:key`; that key is stable per install, so one install's reviews are
  linkable to each other.
- **User ID — linked.** Bluesky DID/handle and the OpenStreetMap username, only
  when the user signs in to those services.
- **Search History — not linked.** Queries go to Apple MapKit, Photon and
  Nominatim; the app keeps the last few queries locally so they can be repeated,
  and `Delete my data` clears them.
- **Audio Data — not linked.** Voice search streams microphone audio to the
  platform speech recogniser (Apple Speech on iOS). Audio is not stored by the
  app; only the transcribed query becomes search history.

## Data not collected

Contacts, Health & Fitness, Financial Info, Browsing History, Usage Data,
Diagnostics, Purchases and the remaining categories are **not collected**.

## Manual follow-ups in App Store Connect

- **Privacy Policy URL** → `https://app.polarismaps.app/privacy/` (the page must
  be deployed; `scripts/check-listing-assets.mjs` fails the release when it is
  not reachable).
- **Support URL** → `https://app.polarismaps.app/support/`.
- **Content rights** → the app contains OpenStreetMap (ODbL), Mapillary,
  Panoramax and Google Street View imagery; answer the content-rights question
  for third-party map imagery accordingly rather than claiming all content is
  yours.
- Age rating: the app has user-generated reviews, shared lists and public
  imagery plus unmoderated peer chat surfaces → answer the UGC questions
  honestly and expect at least 12+.
