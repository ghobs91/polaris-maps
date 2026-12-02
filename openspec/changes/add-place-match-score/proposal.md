# Place Match Score — preference fit per category, per occasion

## Why

Polaris shows a star rating, which says what other people thought of a place. It
says nothing about whether the place suits _you_: a vegan who wants a cheap
counter-service lunch and a diner planning an anniversary will look at the same
restaurant and want different answers. Ratings cannot express that, and no
corporate cloud is needed to — the answers are personal, the evidence is already
in the OSM tags we already ship in region packs, and the scoring can run on
device.

Measured on 89 San Francisco restaurants from live Overpass data: `cuisine` is
tagged on 80%, `opening_hours` on 55%, `wheelchair` on 34%, `payment:*` on 27%,
`diet:*` on 27%, `outdoor_seating` on 13.5%, and `price_level`, `reservation`,
`capacity` and `stars` on 0%. Any design has to be built around that shape: a few
well-populated attributes, and a long tail of rarely-tagged ones.

## What Changes

- **A match score beside the rating**: `NN% match` for the categories where "does
  this suit me?" is a real question — restaurants, cafés, bars, hotels, gyms,
  parks, groceries. Errand categories (pharmacy, ATM, parking, fuel) get no score.
- **Preferences per category**, asked at first run (a fifth onboarding step) and
  editable in Settings → Places → Match preferences: cuisine, price range,
  dietary needs, card payment, step-free access, outdoor seating, takeaway,
  delivery, Wi-Fi, dog-friendly, playground, organic, bulk bins, 24h, open late,
  star class, group capacity, counter service.
- **Occasions re-weight the same answers instead of asking new questions**:
  restaurants get `everyday` (default), `quick bite`, `special occasion` and
  `fun with a group`. A vibe is a different facet weighting over the same stored
  profile — quick bite leans on takeaway/price/counter service, special occasion
  on reservations/cuisine/price, group fun on capacity/outdoor seating. Vibe
  answers override eyes-on-the-day values; unset vibe facets inherit `everyday`.
- **A visible, honest gate**: a score is shown only when at least **3** facets
  can actually be judged from the place's data. Below that **no badge and no
  match row are rendered at all** — no empty pill, no "no score" placeholder, so
  there is never a label without a number behind it. Unknown attributes are
  excluded from both numerator and denominator — a place with no price tag is
  never marked down for it.
- **The same score everywhere a place appears**: map sheet, place detail, and
  search result rows, with a breakdown sheet listing which preferences were
  checked, which could not be, and which the place misses.

## Capabilities

### New Capabilities

- `place-match-score`: preference storage, facet/domain/vibe catalog, attribute
  extraction from OSM tags, scoring rules and evidence gate, and the surfaces
  that render a score.
- `match-preferences-onboarding`: the first-run questions and the Settings editor,
  including per-occasion answers.

### Modified Capabilities

None. `openspec/specs/` is empty at the time of writing.

## Impact

- **Models**: `src/models/match.ts` (new).
- **Services**: new `src/services/match/` — `cuisines.ts` (vocabulary, aliases,
  cuisine families), `matchCatalog.ts` (domains, facets, weights, vibes),
  `placeMatchAttributes.ts` (OSM tags → attributes), `matchScore.ts` (scoring +
  evidence gate), `preferenceDocument.ts` (sanitising + immutability helpers),
  `placeMatchSessionCache.ts` (tag handoff to the detail screen).
- **Store**: new `src/stores/matchPreferenceStore.ts` (MMKV `match_preferences_v1`).
- **Hooks**: new `src/hooks/usePlaceMatch.ts`.
- **UI**: new `src/components/match/{MatchScoreBadge,MatchBreakdown,VibeSelector,PreferenceEditor,MatchPreferencesStep}.tsx`;
  new `app/settings/match-preferences.tsx`.
- **Integration**: `src/components/map/POIInfoCard.tsx`, `app/poi/[id].tsx`,
  `src/components/search/SearchResultRow.tsx`,
  `src/components/onboarding/OnboardingFlow.tsx` (step 4 of 5),
  `src/components/settings/{categoryCatalog,SettingsContent}.ts`,
  `src/utils/placeToOsmPoi.ts` (`CATEGORY_TO_OSM` exported for the inverse map).
- **Data**: `scripts/poi-tags.json` gains `indoor_seating, wifi, takeaway,
delivery, reservation, dog, playground, organic, bulk_purchase, smoking` —
  without them offline region packs drop the tags the score reads.
- **Not changed**: no new dependencies, no schema migration, no network calls.
  Scoring is local, from data already on device.
