# Tasks — Place Match Score

## 1. Model and catalog

- [x] 1.1 `src/models/match.ts`: domain, vibe, facet, attribute, result types
- [x] 1.2 `src/services/match/cuisines.ts`: cuisine vocabulary, aliases, families
- [x] 1.3 `src/services/match/matchCatalog.ts`: 7 domains, facets, weights, 4 restaurant vibes
- [x] 1.4 Unit tests for catalog invariants (unique ids, weights > 0, onboarding refs exist)

## 2. Attribute extraction

- [x] 2.1 `src/services/match/placeMatchAttributes.ts`: tags → attributes, tri-state flags, diets, price clamp
- [x] 2.2 `opensLate` / `cardPayment` readers (measured against real Overpass data)
- [x] 2.3 Invert exported `CATEGORY_TO_OSM` for OSM → category inference
- [x] 2.4 Unit tests: happy path, malformed values, absent tags → `null`

## 3. Scoring

- [x] 3.1 `src/services/match/matchScore.ts`: per-facet compatibility, vibe weights, coverage, confidence, bands
- [x] 3.2 Evidence gate: `MIN_KNOWN_FACETS = 3`; counter-service `must` is a veto
- [x] 3.3 Unit tests: 48 cases across cuisines, price, diet, flags, thresholds, vibe re-weighting, gate

## 4. Preferences

- [x] 4.1 `src/services/match/preferenceDocument.ts`: sanitise, immutable writes, copy/clear scope
- [x] 4.2 `src/stores/matchPreferenceStore.ts`: MMKV `match_preferences_v1`, validated writes, per-domain vibe
- [x] 4.3 `src/hooks/usePlaceMatch.ts`
- [x] 4.4 Unit tests: store persistence/reload/corrupt payload; document helpers

## 5. UI

- [x] 5.1 `MatchScoreBadge` (pill, band tone, low-data state, a11y label)
- [x] 5.2 `MatchBreakdown` (per-facet rows, unknown excluded, edit link)
- [x] 5.3 `VibeSelector` (radio chips, TalkBack/VoiceOver roles)
- [x] 5.4 `PreferenceEditor` (facet chips, scope tabs, copy-everyday action)
- [x] 5.5 `MatchPreferencesStep` + onboarding step 5 of 5
- [x] 5.6 `app/settings/match-preferences.tsx` + Settings entry under Places → Place matching
- [x] 5.7 Wire `POIInfoCard`, `app/poi/[id].tsx`, `SearchResultRow`
- [x] 5.8 Integration test: onboarding step writes prefs, occasion switching, settings editor

## 6. Data

- [x] 6.1 Add the 10 tags the score reads to `scripts/poi-tags.json` allowlist
- [x] 6.2 `poiTagAllowlist` guard test passes

## 7. Verification

- [x] 7.1 `pnpm typecheck`, `pnpm lint`, `pnpm format:check` clean
- [x] 7.2 151 tests passing across 8 suites
- [x] 7.3 Simulator run: real OSM tags → score; same place re-scored per vibe; low-data state
- [x] 7.4 Simulator run of the breakdown sheet and the place-detail badge
      (breakdown: "73% good match, 4 of 8 checkable, Counter service ✕";
      detail: "12% match · Quick bite" via the session-cache handoff; and with no
      cached attributes the detail screen renders no match element at all)
- [x] 7.5 Region-pack build from a real Geofabrik extract: `takeaway`, `delivery`,
      `reservation`, `wifi`, `dog`, `playground`, `organic`, `bulk_purchase`,
      `smoking`, `indoor_seating` are retained (0 occurrences before the allowlist
      change, 47 across 9 keys after)
