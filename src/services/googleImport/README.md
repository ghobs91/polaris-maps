# Google Maps import (`src/services/googleImport`)

On-device normalization, deduplication and batch undo for the one-time Google
Maps migration. The OAuth Data Portability path talks only to the ephemeral
worker in [`portability-worker/`](../../../portability-worker/README.md); the
local Takeout / CSV / GeoJSON path works with no network or account.

## Modules

- `types.ts` — candidates, plans, batch records, counts.
- `scopeGuard.ts` — non-restricted scope allowlist (`maps.reviews` only).
  Rejects restricted/unknown scopes at compile/runtime; env can only narrow.
- `portabilityClient.ts` — `GooglePortabilityClient` protocol + polling.
  Enabled only when `EXPO_PUBLIC_ENABLE_GOOGLE_PORTABILITY_IMPORT=1`.
- `googleOAuth.ts` — authorization-code consent URL / redirect parsing (client
  id is public; token exchange happens in the worker).
- `parsers.ts` — `Reviews.json` GeoJSON, Takeout `Saved/*.csv` (RFC 4180,
  multiline notes, short/long URLs), legacy JSON; captures `sourceListName` from
  `Saved/<List>.csv`, standalone CSV filenames and GeoJSON `list_name`/`listName`.
- `zipReader.ts` — minimal ZIP reader (stored + deflate via `pako`).
- `fileImport.ts` — Takeout ZIP / CSV / GeoJSON file dispatch.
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

- Only `https://www.googleapis.com/auth/dataportability.maps.reviews` is ever
  requested. Starred places and Home/Work labels are restricted scopes and are
  imported only through a user-provided Takeout file.
- No OAuth tokens, authorization codes or raw archive ZIPs are persisted after
  import completes; the worker revokes the grant with `resetAuthorization`.
- No telemetry or third-party analytics are added.

## Tests

- `__tests__/unit/googleMapsImport*.test.ts`
- `__tests__/integration/googlePortabilityWorker.test.ts`
- `portability-worker/test/worker.test.mjs`
