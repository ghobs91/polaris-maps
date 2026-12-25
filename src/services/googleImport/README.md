# Google Maps import (`src/services/googleImport`)

On-device normalization, deduplication and batch undo for the one-time Google
Maps migration. The OAuth Data Portability path talks only to the ephemeral
worker in [`portability-worker/`](../../../portability-worker/README.md); the
local Takeout / CSV / GeoJSON path works with no network or account.

## Modules

- `types.ts` — candidates, plans, batch records, counts.
- `googleDrive.ts` — primary Google Drive delivery route: system-browser
  Google Picker OAuth (PKCE, `drive.file` only), worker download, no token or
  file persistence. Feature flag: `EXPO_PUBLIC_ENABLE_GOOGLE_DRIVE_IMPORT`.
- `scopeGuard.ts` — compiled scope/resource allowlist and deployment allowlist
  guard. Drive import allows only the non-restricted
  `https://www.googleapis.com/auth/drive.file` scope; broader Drive scopes are
  rejected. Data Portability reviews (`maps.reviews`) are enabled by default;
  saved-list restricted scopes require
  `EXPO_PUBLIC_GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES=1`, and the env allowlist
  can only narrow, never widen. Each Data Portability scope maps 1:1 to its
  resource.
- `dataPortabilityAvailability.ts` — approximate device-country check for
  Google's Data Portability feature. The **Connect Google** entry point is shown
  only when the device time zone (or locale when the time zone is UTC-like)
  maps to one of the 29 supported countries. Google remains the authority; the
  Drive / Takeout wizard stays available everywhere.
- `portabilityClient.ts` — `GooglePortabilityClient` protocol + polling,
  multi archive-part download, and post-import `resetAuthorization`. Enabled
  only when `EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT=1`; uses
  `EXPO_PUBLIC_GOOGLE_PORTABILITY_API_URL` or falls back to
  `EXPO_PUBLIC_GOOGLE_IMPORT_API_URL`.
- `googleOAuth.ts` — authorization-code consent URL (PKCE), reversed-client-id
  redirect derivation for iOS OAuth clients, Google Picker auth URL
  (`trigger_onepick=true`, `drive.file` alone), and custom-scheme redirect
  parsing (client id is public; token exchange happens in the worker).
- `parsers.ts` — `Reviews.json` GeoJSON, Data Portability saved-list GeoJSON
  (singular `property` and lat/lng object coordinates), Takeout `Saved/*.csv`
  (RFC 4180, multiline notes, short/long URLs), legacy JSON; captures
  `sourceListName` from `Saved/<List>.csv`, standalone CSV filenames, archive
  paths (`Starred places`, `Home & Work`) and GeoJSON `list_name`/`listName`.
- `zipReader.ts` — minimal ZIP reader (stored + deflate via `pako`).
- `fileImport.ts` — Takeout ZIP / CSV / GeoJSON file dispatch; parses all parts
  of a multi-part Data Portability archive and skips corrupt parts.
- `coords.ts` — coordinate validation (`[0, 0]` rejected) and Maps URL
  `@lat,lng` / `!3d!4d` / query extraction.
- `coordinateResolver.ts` — URL extraction → rate-limited cached geocoder →
  `needsReview`.
- `importPipeline.ts` — dedup by normalized `(name, rounded coords)` or source
  URL; `skipDuplicates` / `mergeNotesAndReviews` / `overwrite`; apply + undo.
  `preserveSourceLists` routes places into lists matching their Google Maps
  list name (reusing an existing same-named list) and falls back to the chosen
  list for unsorted places; undo removes every list the batch created.
- `batchStore.ts` — idempotent MMKV batch history (max 50).
- `guidedImportState.ts` — persisted progress for the 4-step Takeout →
  Google Drive → Picker wizard in `GoogleMapsImportFlow` (non-sensitive step
  flags only; corrupt state falls back to step 1).

## Privacy invariants

- Google Drive import requests only `drive.file` and cannot be combined with
  any other scope. OAuth access tokens, authorization codes, PKCE verifiers,
  and raw archive ZIPs are never persisted after import completes; the worker
  revokes the Drive token immediately after streaming the file. The legacy
  Data Portability worker revokes the grant with `authorization:reset` after
  success, failure or cancellation.
- Restricted saved-list scopes are only requested when the build explicitly
  opts in via `EXPO_PUBLIC_GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES=1` and the
  scopes survive the allowlist guard. Builds without the opt-in request only
  non-restricted scopes. The **Connect Google** card appears only in supported
  countries and only when the Data Portability worker and scope guard are
  configured; the Drive / Takeout route and local fallback remain available
  everywhere.
- No telemetry or third-party analytics are added.

## Tests

- `__tests__/unit/googleDataPortabilityAvailability.test.ts`
- `__tests__/unit/googleDriveImport.test.ts`
- `__tests__/unit/googleImportGuideState.test.ts`
- `__tests__/unit/googleMapsImport*.test.ts`
- `__tests__/integration/googlePortabilityWorker.test.ts`
- `portability-worker/test/worker.test.mjs`
