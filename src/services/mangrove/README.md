# Mangrove Reviews

Place reviews live on [Mangrove Reviews](https://docs.mangrove.reviews/), a
public, community-run review service built on the
[Open Reviews standard](https://open-reviews.net/standard/). This service is the
only place where a review becomes visible to other people: there is no Polaris
server, no account, and no API key in the loop.

## Contract

| Concern        | Decision                                                                                                                                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity       | A P-256 keypair generated once per install and stored in SecureStore (`polaris_mangrove_p256_privkey`). `did:key:z…` is the reviewer id.                                                                    |
| Authentication | A review is a self-signed ES256 JWT. The public key travels inside the JWT header (`kid` + `jwk`), so nothing is registered up front.                                                                       |
| Place          | `geo:<lat>,<lng>?q=<name>&u=100` — Mangrove matches geo subjects by name and overlapping radius, so both must be stable. A place without coordinates has no subject and the review stays on the device.     |
| Rating         | Mangrove rates 0–100; the standard maps `n` stars to `25 * (n - 1)`. An opinion-only review has no rating and is shown without stars.                                                                       |
| Editing        | Submitting an `edit` claim against the original signature (`urn:maresi:<signature>`). One reviewer has one canonical review per place.                                                                      |
| Deleting       | A `delete` claim. If it cannot be delivered the local row is kept, so the UI never claims a review is gone while it is still public.                                                                        |
| Abuse reports  | A signed `report_abuse` claim against `urn:maresi:<signature>` with a `MangroveAbuseReason` and optional note (`buildMangroveAbuseReportPayload` / `reportMangroveReview`, used by `moderationService.ts`). |
| Photos         | Not published to Mangrove (`images` needs a hosted URL). Photos stay on the device and travel over the existing content-addressed Gun transport.                                                            |
| Offline        | A review accepted locally but not by the network carries `pendingPublish` and is retried on the next read of that place.                                                                                    |
| Imports        | A Google Takeout review keeps its original date (`iat`) and Google Maps URL (`metadata.original_url`), so the network can attribute it and see it is not freshly written.                                   |
| Aggregates     | `/subject/<geo uri>` feeds the place card's shared "Reviews" row as a third source next to TripAdvisor and Yelp (0–100 → `1 + score / 25` stars, fractional). It is a fetch, never a hidden WebView.        |

Reviews written by other people are **not** copied into SQLite. They are fetched
over HTTP and merged in memory with this device's own rows, so there is no cache
to prune and no staleness to reason about.

A retried outbox entry can be rejected as a `Duplicate entry` when the original
submit reached the service but its response was lost. That is not a failure: the
review is already public, so `findOwnClaimSignature` looks it up by key and
rating/opinion and the local row adopts the recovered signature.

## Files

| File                       | Description                                                                                                                              |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `base64url.ts`             | Pure-JS base64url + UTF-8 codec (no `Buffer`/`atob`/`TextEncoder`, which are not guaranteed on Hermes). JWTs are byte-exact or rejected. |
| `p256Jwt.ts`               | P-256 keypairs, SPKI PEM, JWK string, `did:key`, and ES256 JWT signing/verification.                                                     |
| `mangroveIdentity.ts`      | The persisted reviewer identity (`getMangroveIdentity()`), with the reviewer id used as `Review.authorPubkey`.                           |
| `mangroveSubject.ts`       | Place → subject URI, `u` radius, and OSM ref normalisation (`node/123`, not a bare id).                                                  |
| `mangroveReviewService.ts` | Claim payloads (new/edit/delete/report_abuse), publishing, place queries, and mapping Mangrove claims back onto `Review`.                |
| `mangroveClient.ts`        | HTTP client for `api.mangrove.reviews` (`EXPO_PUBLIC_MANGROVE_API_URL` overrides the origin), including `/subject` aggregates.           |
| `mangroveRatings.ts`       | `fetchMangrovePlaceRating()` → an `ExternalRatingSummary` for the place card's aggregate row, and the score → stars mapping it uses.     |

## Rules

- **No dependency on the reference client.** It is a useful reference for the
  wire format, but it is browser-oriented; the JWT is built here with
  `@noble/curves` (already a dependency) and verified against the live service.
- **Never fabricate a successful publish.** A failed submit leaves
  `pendingPublish` set and the screen says "saved on this device".
- **Never delete only locally.** Retract the public claim first; throw if that
  fails.
- **Do not change the subject format casually.** It is the place's identity on
  the network; a changed format orphans existing reviews.
- **An aggregate is a source, not an error.** A place with no coordinates, no
  reviews yet, or an unreachable service contributes nothing to the shared
  "Reviews" row; it must never turn that row into a failure state.
