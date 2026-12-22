# Google Maps import worker

Ephemeral bridge between the Polaris Maps iOS app and Google's **Data Portability
API**. It exists only because OAuth token exchange and the Data Portability calls
(`portabilityArchive:initiate`, `portabilityArchiveState`,
`resetAuthorization`) must not ship inside the iOS binary.

- **Scope:** only `https://www.googleapis.com/auth/dataportability.maps.reviews`.
  Restricted scopes (`dataportability.maps.starred_places`,
  `dataportability.maps.aliased_places`, `dataportability.myactivity.maps`, …)
  require Google's CASA assessment and are rejected before any Google call.
- **Resources:** only `maps.reviews`.
- **State:** jobs live in memory for `JOB_TTL_MS` (default 15 min). OAuth bearer
  tokens and upstream signed archive URLs are never logged and never returned to
  the app; the archive is streamed through the worker's download endpoint.
- **No dependencies:** Node.js ≥ 22, built-in `http`/`fetch`.

## Endpoints

| Method | Path                                         | Purpose                                                                                                                                                                                                                   |
| ------ | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/api/import/google/initiate`                | Body `{ code, redirectUri }` (exchanged for a token) or `{ accessToken }`, plus optional `scopes`, `resources`, `accessType`, `startTime`, `endTime`. Calls `portabilityArchive:initiate` and returns `{ jobId, state }`. |
| `GET`  | `/api/import/google/status/:jobId`           | Polls `portabilityArchiveState` and returns `{ jobId, state }` where `state` is `IN_PROGRESS`, `COMPLETE`, `FAILED` or `CANCELLED`. When complete, returns a worker-relative `downloadUrl`.                               |
| `GET`  | `/api/import/google/archive/:jobId/download` | Streams the completed archive (proxying the upstream signed URL).                                                                                                                                                         |
| `POST` | `/api/import/google/reset`                   | Body `{ jobId }` (or `{ archiveJobId, accessToken }`). Calls `resetAuthorization` and drops the job. Call this after success, failure or cancellation.                                                                    |
| `GET`  | `/health`                                    | Liveness check.                                                                                                                                                                                                           |

## Setup

1. Create a Google Cloud project and enable the **Data Portability API**.
2. Configure the OAuth consent screen. Add only the
   `.../auth/dataportability.maps.reviews` scope — never add Starred places or
   Home/Work (`aliased_places`) scopes to the consent screen, and do not request
   them from the app.
3. Create an **iOS OAuth client ID** with bundle id `com.polarismaps.app` and
   redirect URI `app.polarismaps.app:/oauth/google-import` (registered as a
   custom-scheme redirect). Put the client ID in the app `.env` as
   `EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID`; the client ID is public.
4. Create a **Web OAuth client** (or use the same project) to obtain a client
   id/secret for the worker's authorization-code exchange. The secret stays on
   the worker.
5. Configure the worker environment:

```bash
export GOOGLE_OAUTH_CLIENT_ID=...
export GOOGLE_OAUTH_CLIENT_SECRET=...
export GOOGLE_OAUTH_REDIRECT_URI=app.polarismaps.app:/oauth/google-import
export PORT=8787
# Optional: only narrows the compiled-in non-restricted review scope.
# GOOGLE_IMPORT_SCOPE_ALLOWLIST=https://www.googleapis.com/auth/dataportability.maps.reviews
# Optional: restrict CORS for a web wrapper.
# ALLOWED_ORIGIN=https://app.polarismaps.app
export JOB_TTL_MS=900000
node src/server.mjs
```

The app side is disabled unless all of these are set:

```bash
EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT=1
EXPO_PUBLIC_GOOGLE_PORTABILITY_API_URL=https://your-worker.example.com
EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID=...
```

With `EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT` unset, the iOS bundle compiles
without the OAuth path; the Takeout / CSV / GeoJSON importer remains available.

## Regional and eligibility caveats

The Data Portability API is not available in every country/region and may reject
a request with a regional/eligibility error. The app treats that as a normal
error and offers a one-tap switch to the **local file importer**, which requires
no Google account, no worker and no regional eligibility. Google may also take
minutes to hours to prepare an archive; the app polls with a bounded retry
window and lets the user cancel.

## Local Takeout / CSV / GeoJSON fallback (always available)

Users can export data with [Google Takeout](https://takeout.google.com/) (Maps →
Saved places / Reviews) or export a Saved list CSV, then pick the file in
**Settings → Import from Google Maps → Import Takeout / CSV / GeoJSON File**.
The on-device pipeline supports:

- Takeout ZIP containing `Reviews.json`, `Saved/*.csv`, and `*.geojson`;
- standalone `Saved/*.csv` (quoted fields, commas, multiline notes, short and
  long Maps URLs);
- saved-list grouping from `Saved/<List>.csv` names (or standalone CSV
  filenames), preserved as separate Polaris Maps lists in the preview with
  same-name reuse, and fully removable via **Undo**;
- GeoJSON review exports and legacy JSON exports.

Rows without coordinates or with `[0, 0]` are resolved from `@lat,lng` /
`!3d!4d` / query coordinates in the Maps URL, then via the local geocoder with
rate limiting, caching and cancellation; leftovers go to a `needsReview` bucket
where the user can enter a manual pin or skip them. Duplicate handling supports
`skipDuplicates`, `mergeNotesAndReviews` and `overwrite`, and each import stores
an idempotent batch record with an **Undo** action. OAuth tokens and raw archive
ZIPs are discarded once normalization completes.

## Tests

```bash
node --test test/
```
