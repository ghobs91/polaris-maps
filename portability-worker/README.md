# Google Maps import — ephemeral portability worker

Stateless/short-lived Node bridge between Polaris Maps and Google's Data
Portability API. It owns the OAuth client secret (if any) and the Data
Portability calls so the iOS binary contains no token-exchange or archive-job
logic. OAuth access tokens and signed archive URLs stay in a short-lived job
store (15-minute TTL, no logging): process memory for the standalone server, or
Netlify Blobs for the included Functions adapter. The app downloads archive
bytes through the worker and the worker calls `authorization:reset` after the
import.

## Scopes and resources

Each OAuth scope maps 1:1 to a Data Portability resource:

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
| `GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES` | no                            | Set `1` to allow `maps.starred_places` + `maps.aliased_places`                 |
| `GOOGLE_IMPORT_SCOPE_ALLOWLIST`          | no                            | Comma-separated scopes to narrow the compiled allowlist (e.g. reviews only)    |
| `ALLOWED_ORIGIN`                         | no                            | CORS origin if a browser client is ever used                                   |
| `JOB_TTL_MS`                             | no                            | In-memory job expiry, default 15 minutes                                       |

## Google Cloud OAuth setup (one-time)

1. Create/select a Google Cloud project and enable the **Data Portability
   API** (`dataportability.googleapis.com`) and billing (required for Data
   Portability). Confirm Data Portability is available for your region/account;
   otherwise use the in-app Takeout fallback.
2. Configure the **OAuth consent screen** (External):
   - Add `https://www.googleapis.com/auth/dataportability.maps.reviews` for
     reviews.
   - For saved lists, also add `...dataportability.maps.starred_places` and
     `...dataportability.maps.aliased_places`. These are restricted scopes and
     require Google's verification + CASA assessment before broad release; add
     test users while the app is in Testing.
3. Create an **iOS OAuth client** with bundle ID `com.polarismaps.app`. Use its
   client ID as both:
   - the app's `EXPO_PUBLIC_GOOGLE_OAUTH_CLIENT_ID`, and
   - the worker's `GOOGLE_OAUTH_CLIENT_ID`.
     Google only accepts a reversed-client-id custom scheme for iOS OAuth clients;
     the redirect URI is
     `com.googleusercontent.apps.<client-id-without-.apps.googleusercontent.com>:/oauth2redirect`.
     The app derives this automatically from its client ID when
     `EXPO_PUBLIC_GOOGLE_OAUTH_REDIRECT_URI` is unset, and the matching reversed
     scheme must be registered in the app's URL schemes (`app.json`). Do **not**
     use `app.polarismaps.app:/oauth/google-import` with an iOS client — Google
     returns `Error 400: redirect_uri_mismatch`.
     If you use a confidential web client instead, register its HTTPS/custom
     redirect in Google Cloud, make sure the client that issues the code is the
     same client the worker exchanges it with, and keep its secret only on the
     worker (`GOOGLE_OAUTH_CLIENT_SECRET`).
4. Put the worker URL in `EXPO_PUBLIC_GOOGLE_PORTABILITY_API_URL`, enable the
   feature with `EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT=1`, and (for saved
   lists) set `EXPO_PUBLIC_GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES=1` in `.env`
   before building the app. Restart Metro / rebuild the native app after
   changing `EXPO_PUBLIC_*` values.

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
`EXPO_PUBLIC_GOOGLE_PORTABILITY_API_URL` at `https://app.polarismaps.app` and do
not commit `.env`.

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
`__tests__/integration/googlePortabilityWorker.test.ts`; scope/parser/pipeline
tests live in `__tests__/unit/googleMapsImport*.test.ts`.
