# Design — Place Match Score

## Decisions

### Facets, domains, vibes

A **facet** is one question the user answers ("Which cuisines do you enjoy?").
It names exactly one `attribute` on the place, so the vocabulary of questions and
the vocabulary of data are the same set. A **domain** groups the categories that
share facets. A **vibe** is a weight overlay over a domain's facets.

Vibes are _not_ extra questions. Asking "what do you want when you're in a hurry?"
separately from "what do you want normally?" would double the onboarding cost for
the same information. The profile is stored once per facet; a vibe supplies
`weightOverrides` and its own optional answers. Scope resolution is
`everyday values` ← `vibe values` (empty arrays fall back rather than clear).

| Decision              | Alternative            | Why not                                                                |
| --------------------- | ---------------------- | ---------------------------------------------------------------------- |
| 7 scored domains      | score every category   | a score for "nearest ATM" is noise dressed as preference               |
| Restaurant vibes only | vibes for every domain | occasions are a restaurant-shaped idea; hotels/gyms are not            |
| Weights per facet     | equal weights          | cuisine and Wi-Fi are not equally decisive                             |
| Flags `must`/`nice`   | binary yes/no          | "must" vs "would be nice" is the difference between a veto and a bonus |

### Evidence gate

A score is a weighted average over _configured_ facets that the place can answer,
and it is withheld entirely below **3** checkable facets.

This came out of a simulator run, not a whiteboard. The first implementation
required only that coverage exceed 25%, and a place tagged `cuisine=italian`
alone scored a full **100% match** for every vibe. A second iteration added a
weight-coverage floor of 0.5, which then blocked almost everything: real places
carry 2–3 of the 7 restaurant facets, so the two floors reinforced each other.
The gate is now the facet count alone — the rule the product wants — while
coverage is still reported per result and drives `confidence`.

Unknown attributes never count against a place: they leave the denominator. A
missing `price_level` is not evidence of a bad price fit.

### Attribute extraction

`Place` rows in SQLite carry no cuisine/price columns, so attributes are read from
OSM tags (`OsmPoi.tags`), which flow from region packs (`osm_pois.tags_json`) and
live Overpass. Three consequences:

- `CATEGORY_TO_OSM` was exported from `src/utils/placeToOsmPoi.ts` and inverted
  once at module load, so category inference reuses one table instead of a second
  hand-written map (with `tourism=viewpoint` force-resolved, since it maps to two
  categories).
- `quickService` is a restatement of the category (`amenity=fast_food`), not a
  guess about service speed — so it is always known, and a `must` miss is a hard
  veto rather than a soft 0.3 (a fine-dining restaurant scored 75% as a "quick
  bite" before this).
- The full-screen detail route runs through `POIInfoCard`, which clears the
  selected POI before navigating, so tag-derived attributes would be lost.
  `placeMatchSessionCache.ts` hands them across (10-minute TTL, 200 entries,
  in-memory) — deliberately a cache and not persisted state, because tags are
  re-derivable and stale attribute sets must not outlive their POI.

### Reading `opening_hours`

`opensLate` and `opens24h` are readings of the tag, not inferences from the
category: a place without hours stays unknown rather than assumed open. Late
means a close at 22:00+, or a range that ends after midnight (`18:00-02:00`).

### Preference storage

`match_preferences_v1` in MMKV, mirroring `settingsStore`: a sanitised read on
load (unknown domains, vibes, facets and option ids are dropped; corrupt JSON is
ignored) and an explicit payload write on every setter. Option ids are validated
against the catalog on **every** write, so a retired facet cannot come back from
storage and silently score.

### Onboarding

A fifth first-run step after consent, regions and the Takeout import. It defaults
to restaurants, offers the other domains as chips, and asks the everyday facets
plus one short block per restaurant vibe. Both "Done" and "Skip for now" mark the
step onboarded, which keeps onboarding unskippable-looking but never blocking.

## Risks

- **Sparse data outside well-mapped cities.** The 3-facet gate means the score
  will be absent in rural or lightly-mapped areas. That is the intended trade:
  an absent score over a misleading one. Region packs shipping the added tags
  (`takeaway`, `delivery`, `reservation`, `wifi`, …) is what closes the gap.
- **Overture-sourced places** carry no attributes at all, so they never score
  until they are matched to OSM tags.
- **Weight tuning is judgement**, not measurement. The bias is conservative —
  the gate hides uncertain results — but the relative weights of cuisine vs price
  are a product opinion that real usage should adjust.
