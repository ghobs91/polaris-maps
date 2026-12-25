# Google Maps import — ephemeral portability worker

Stateless/short-lived Node bridge for the Polaris Maps Google import. The
shipped import UI uses **Google Drive delivery**: the user exports Takeout to
Google Drive and picks the ZIP in Google Picker in the system browser. The
app requests only the non-restricted `drive.file` scope (no CASA / Restricted
scope assessment), sends the one-time authorization code to this worker, and
the worker exchanges it and streams the selected file back. Parsing,
normalization, deduplication and undo happen on-device; the token is revoked
immediately and never logged or persisted.

The same worker also provides the **Data Portability bridge** used by the
in-app **Connect Google** route (shown only in countries where Google's Data
Portability feature is available). It supports reviews and, with an explicit
restricted-scope opt-in, saved-list scopes. It keeps OAuth access tokens and
signed archive URLs in a short-lived job store (15-minute TTL, no logging):
process memory for the standalone server, or Netlify Blobs for the included
Functions adapter.

## Scope policy

- **Google Drive route (primary):** only
  `https://www.googleapis.com/auth/drive.file` is allowed. Broader Drive scopes
  (`drive`, `drive.readonly`) are rejected by the scope guard and by the
  worker. Deployment config can narrow the allowlist via
  `GOOGLE_DRIVE_SCOPE_ALLOWLIST` but can never widen it.
- **Data Portability route (Connect Google, eligible countries):** each OAuth
  scope maps 1:1 to a Data Portability resource:

| OAuth scope                                                           | Resource              | Status                                         |
| --------------------------------------------------------------------- | --------------------- | ---------------------------------------------- |
| `https://www.googleapis.com/auth/dataportability.maps.reviews`        | `maps.reviews`        | Enabled by default (sensitive, non-restricted) |
| `https://www.googleapis.com/auth/dataportability.maps.starred_places` | `maps.starred_places` | Restricted — explicit opt-in only              |
| `https://www.googleapis.com/auth/dataportability.maps.aliased_places` | `maps.aliased_places` | Restricted — explicit opt-in only              |

Restricted scopes are rejected unless **all** of these are true:

- `GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES=1` on the worker;
- `GOOGLE_IMPORT_SCOPE_ALLOWLIST` (if set) includes the scope — it can only
  narrow the compiled list, never add scopes;
- the request's `resources` match the requested `scopes` (a caller cannot ask
  for `maps.starred_places` under the reviews scope).

The iOS app mirrors this guard in `src/services/googleImport/scopeGuard.ts`.
Reviews-only builds need no worker opt-in; saved-list builds need the matching
app opt-in (`EXPO_PUBLIC_GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES=1`) so the
consent screen requests the scopes the worker will accept.

`dataportability.maps.starred_places` and `dataportability.maps.aliased_places`
are Google **restricted** scopes. Before you ship saved-list OAuth import to
the public (or leave Testing with external testers), Google requires OAuth app
verification and a **CASA security assessment** for the app and any server that
touches the data. Google Data Portability may also be unavailable in some
regions/accounts. The on-device Takeout / CSV / GeoJSON importer in the app is
the fallback and needs none of this.

## HTTP API

### Google Drive delivery (primary)

- `POST /api/import/google/drive/download` — body:
  `{ code, codeVerifier, redirectUri, fileId, scopes? }`. The worker exchanges
  the one-time Picker code (PKCE; no client secret for the iOS client), fetches
  the selected file with `GET https://www.googleapis.com/drive/v3/files/{fileId}?alt=media`,
  streams the bytes back with `cache-control: no-store`, and revokes the access
  token (`POST https://oauth2.googleapis.com/revoke`) when the stream finishes,
  is cancelled, or fails. File ids are validated; tokens are never logged or
  included in responses.

### Data Portability bridge (Connect Google in eligible countries)

- `POST /api/import/google/initiate` — body:
  `{ code, codeVerifier, redirectUri, scopes?, resources?, startTime?, endTime? }`
  (or `{ accessToken, expiresIn?, ... }` for a server-side token). Exchanges the
  authorization code (PKCE supported; `GOOGLE_OAUTH_CLIENT_SECRET` is optional
  when `codeVerifier` is supplied) and calls
  `https://dataportability.googleapis.com/v1/portabilityArchive:initiate` with
  `resources` matching the scopes and optional RFC 3339 time bounds. Returns
  `{ jobId, state, scopes, resources }`. `accessType` is an API response field,
  not an initiate request field.
- `GET /api/import/google/status/:jobId` — polls Google's archive-job
  `portabilityArchiveState` and normalizes to `IN_PROGRESS`, `COMPLETE`,
  `FAILED`, or `CANCELLED`, plus `archiveCount` (signed URLs are **not**
  returned to the app).
- `GET /api/import/google/archive/:jobId/download?part=N` — streams one archive
  part (used by the app after `COMPLETE`; supports multi-part `urls` arrays).
- `POST /api/import/google/reset` — body `{ jobId }` or `{ accessToken }`.
  Calls Google's `POST /v1/authorization:reset` to revoke the grant cleanly;
  the app calls this after both successful and failed/cancelled imports.
- `GET /health` — `{ ok: true }` (no secrets).

Errors never echo bearer tokens or signed URLs; the worker logs only a generic
startup line.

## Configuration

| Variable                                 | Required                      | Notes                                                                          |
| ---------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------ |
| `PORT`                                   | no                            | Default `8787`                                                                 |
| `GOOGLE_OAUTH_CLIENT_ID`                 | yes                           | OAuth client that issued the app's authorization code                          |
| `GOOGLE_OAUTH_CLIENT_SECRET`             | only for confidential clients | Omit for an iOS/public client using PKCE                                       |
| `GOOGLE_OAUTH_REDIRECT_URI`              | recommended                   | Fallback if the app does not send `redirectUri`; must match the app's redirect |
| `GOOGLE_DRIVE_SCOPE_ALLOWLIST`           | no                            | Must be empty or `https://www.googleapis.com/auth/drive.file` (narrow only)    |
| `GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES` | no                            | Legacy only: `1` allows `maps.starred_places` + `maps.aliased_places`          |
| `GOOGLE_IMPORT_SCOPE_ALLOWLIST`          | no                            | Legacy only: comma-separated scopes to narrow the compiled allowlist           |
| `ALLOWED_ORIGIN`                         | no                            | CORS origin if a browser client is ever used                                   |
| `JOB_TTL_MS`                             | no                            | In-memory job expiry, default 15 minutes                                       |

## Google Cloud setup (one-time)

### Primary: Google Drive delivery (non-restricted)

1. Create/select a Google Cloud project and enable both the **Google Picker
   API** (`picker.googleapis.com`) and the **Google Drive API**
   (`drive.googleapis.com`). Billing is not required for this flow.
2. On the **OAuth consent screen**, add the scope
   `https://www.googleapis.com/auth/drive.file`. It is non-restricted; do **not**
   add `drive` or `drive.readonly` (those require Restricted-scope review).
   While the app is in Testing, add your own account as a test user.
3. Create an **iOS OAuth client** with bundle ID `com.polarismaps.app`. Use its
   client ID as `EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID` (app) and
   `GOOGLE_OAUTH_CLIENT_ID` (worker). The redirect URI is Google's
   reversed-client-id scheme:
   `com.googleusercontent.apps.<client-id-without-.apps.googleusercontent.com>:/oauth2redirect`.
   The matching scheme is already registered in `app.json`. No client secret is
   needed for the iOS client (the app uses PKCE and the worker exchanges the
   one-time code).
4. Put the worker URL in `EXPO_PUBLIC_GOOGLE_IMPORT_API_URL` and enable the
   route with `EXPO_PUBLIC_ENABLE_GOOGLE_DRIVE_IMPORT=1` in `.env` before
   building the app. Optionally narrow the compiled allowlist with
   `EXPO_PUBLIC_GOOGLE_DRIVE_SCOPE_ALLOWLIST=https://www.googleapis.com/auth/drive.file`.
   Restart Metro / rebuild the native app after changing `EXPO_PUBLIC_*` values.
5. Users export Takeout to Google Drive (Maps → Saved and Reviews), then pick
   the ZIP in the in-app flow. The local Takeout / CSV / GeoJSON fallback needs
   no Google account or network access and remains available below the Drive
   card.

### Data Portability bridge (Connect Google in eligible countries)

1. Enable the **Data Portability API** (`dataportability.googleapis.com`) and
   billing (required for Data Portability). Confirm Data Portability is
   available for your region/account; otherwise use the Drive or Takeout
   fallback.
2. Configure the OAuth consent screen and add the desired Data Portability
   scopes. Saved-list scopes (`maps.starred_places` + `maps.aliased_places`)
   are Restricted and require Google verification + a CASA security assessment
   before broad release; test users only while in Testing.
3. Deploy the worker with the same client ID and redirect URI as the app. On
   Netlify, set `GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES=1` and
   `GOOGLE_IMPORT_SCOPE_ALLOWLIST` including the reviews, starred_places and
   aliased_places scopes, then redeploy so the function picks up the change.
4. Build the app with `EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT=1`, the
   matching `EXPO_PUBLIC_GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES=1`, and the
   scope allowlist. The Connect Google card is shown only when the device
   resolves to one of Google's 29 supported countries (time zone first, locale
   fallback when UTC-like) and `EXPO_PUBLIC_GOOGLE_IMPORT_API_URL` or
   `EXPO_PUBLIC_GOOGLE_PORTABILITY_API_URL` is set.

## Deploying the worker

The worker is a plain Node 22 HTTP server (`node src/server.mjs`) with no
dependencies, no persistent storage, and no database. Deploy `portability-worker/`
as a small container or Node service (for example Cloud Run, Fly.io, Render,
Railway, or a Node sidecar), set the environment variables above, expose HTTPS,
and point `EXPO_PUBLIC_GOOGLE_PORTABILITY_API_URL` at it. Keep the service URL
stable in the app's `.env`; the standalone server keeps short-lived in-memory
jobs, so scale-to-zero is fine as long as a job's status/download calls hit a
running instance (or use one instance / session affinity during an import).

### Netlify Functions adapter

`polaris-maps` also includes a serverless adapter in
`netlify-deploy/netlify/functions/google-import.mjs`, mounted on the existing
`app.polarismaps.app` site at `/api/import/google/*`. It uses the same scope
guard and worker logic, but stores short-lived jobs in Netlify Blobs (strong
consistency) instead of process memory so initiate → status → download → reset
survives cold starts and different function instances. The function needs
`@netlify/blobs` (`netlify-deploy/package.json`) and the same environment
variables as the standalone worker (set them in the Netlify project's
production context). Deploy with the Netlify CLI from `netlify-deploy/`, keeping
`node_modules/` out of the static publish directory. Point
`EXPO_PUBLIC_GOOGLE_IMPORT_API_URL` (and the legacy
`EXPO_PUBLIC_GOOGLE_PORTABILITY_API_URL`) at `https://app.polarismaps.app` and do
not commit `.env`. The production Netlify env sets `GOOGLE_OAUTH_CLIENT_ID`,
`GOOGLE_OAUTH_REDIRECT_URI`, `GOOGLE_DRIVE_SCOPE_ALLOWLIST` and a reviews-only
legacy `GOOGLE_IMPORT_SCOPE_ALLOWLIST` with no restricted-scope opt-in.

Local run:

```bash
cd portability-worker
GOOGLE_OAUTH_CLIENT_ID=... node src/server.mjs
# or: pnpm --dir portability-worker start
```

## Tests

```bash
cd portability-worker && node --test test/*.test.mjs
```

App-side mocked HTTP tests live in
`__tests__/integration/googlePortabilityWorker.test.ts`; Drive OAuth,
scope-guard, parser and pipeline tests live in
`__tests__/unit/googleDriveImport.test.ts` and
`__tests__/unit/googleMapsImport*.test.ts`.
