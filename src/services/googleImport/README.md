# Google Maps import (`src/services/googleImport`)

On-device normalization, deduplication and batch undo for the one-time Google
Maps migration. The OAuth Data Portability path talks only to the ephemeral
worker in [`portability-worker/`](../../../portability-worker/README.md); the
local Takeout / CSV / GeoJSON path works with no network or account.

## Modules

- `types.ts` — candidates, plans, batch records, counts.
- `scopeGuard.ts` — compiled scope/resource allowlist and deployment allowlist
  guard. Reviews (`maps.reviews`) are enabled by default. Saved lists use
  restricted scopes (`maps.starred_places`, `maps.aliased_places`) and require
  `EXPO_PUBLIC_GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES=1`; the env allowlist can
  only narrow, never widen, the compiled scopes. Each scope maps 1:1 to its
  Data Portability resource.
- `portabilityClient.ts` — `GooglePortabilityClient` protocol + polling, multi
  archive-part download, and post-import `resetAuthorization`.
  Enabled only when `EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT=1`.
- `googleOAuth.ts` — authorization-code consent URL (PKCE), reversed-client-id
  redirect derivation for iOS OAuth clients, and custom-scheme redirect parsing
  (client id is public; token exchange happens in the worker).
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

## Privacy invariants

- OAuth tokens, authorization codes and raw archive ZIPs are never persisted
  after import completes; the worker revokes the grant with
  `authorization:reset` after success, failure or cancellation.
- Restricted saved-list scopes are only requested when the build explicitly
  opts in via `EXPO_PUBLIC_GOOGLE_IMPORT_ENABLE_RESTRICTED_SCOPES=1` and the
  scopes survive the allowlist guard. Builds without the opt-in request only
  `maps.reviews`.
- No telemetry or third-party analytics are added.

## Tests

- `__tests__/unit/googleMapsImport*.test.ts`
- `__tests__/integration/googlePortabilityWorker.test.ts`
- `portability-worker/test/worker.test.mjs`
