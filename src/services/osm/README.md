# OSM Editing

Direct OpenStreetMap editing with OAuth 2.0 + PKCE authentication and changeset management via OSM API v0.6.

## Overview

The OSM editing service enables users to directly contribute edits to OpenStreetMap from within the app:

1. **OAuth 2.0 + PKCE** — authentication via expo-web-browser requesting `read_prefs write_api` (`SCOPES` in `osmAuthService.ts`, line 28). Tokens are persisted in `expo-secure-store`; write access requires the token to include `allow_write_api` (checked on validation).
2. **Node editing** — fetch the current state of an OSM node, apply field-level edits (name, phone, website, opening hours, cuisine, wheelchair access, Wi-Fi, outdoor seating, etc.), and submit as a changeset.
3. **Changeset lifecycle** — create changeset → update elements → close changeset, using OSM API v0.6 with OAuth 2.0 Bearer token authentication.
4. **Place seeding & redirects** — opt-in seeding of new OSM nodes from Overture places (`placeSeedService.ts`, with a duplicate-prevention ledger in `overtureSeedLedger.ts` and explicit changeset comments; fail-closed for unverified edits), plus post-edit sync of stale OSM `website`/`contact:website` tags after cross-host redirects (`websiteRedirectService.ts`).

## Files

| File                        | Description                                                                                                                                                                                                                                                     |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `osmAuthService.ts`         | OSM OAuth 2.0 authentication using Authorization Code + PKCE flow via expo-web-browser. Requests `read_prefs write_api`; tokens stored in `expo-secure-store`, validated for `allow_write_api`.                                                                 |
| `osmEditService.ts`         | OSM API v0.6 editing client — fetches current node state, creates changesets, updates elements, creates nodes (`createOsmNode`, `submitOsmNodeCreate`), and closes changesets using Bearer token auth.                                                          |
| `overtureSeedLedger.ts`     | Persistent (2000-entry MMKV, key `osm_overture_seed_ledger`) ledger of seeded Overture place ids to prevent duplicates; `getSeededOsmNodeForOverturePlace` returns the OSM node id so `findOsmPlaceMatch` can resolve a seeded place without querying Overpass. |
| `placeSeedService.ts`       | Opt-in Overture→OSM node seeding with duplicate protection, changeset comments, and fail-closed handling for unverified changes; uses `submitOsmNodeCreate`.                                                                                                    |
| `websiteRedirectService.ts` | Syncs stale OSM `website`/`contact:website` tags after cross-host redirects.                                                                                                                                                                                    |

## Edit Flow

```
User taps "Edit on OSM"
    ↓
osmAuthService.ts → OAuth 2.0 + PKCE login (if not authenticated)
    ↓
osmEditService.ts → fetch current node from OSM API
    ↓
Edit form (10+ fields: name, phone, website, hours, cuisine, etc.)
    ↓
osmEditService.ts:
    1. Create changeset
    2. Update node with new tags
    3. Close changeset
    ↓
Changes live on OpenStreetMap
```

## Related Files

- [`app/poi/osm-edit.tsx`](../../../app/poi/osm-edit.tsx) — OSM node editing screen with field form and changeset submission
- [`src/stores/osmAuthStore.ts`](../../stores/osmAuthStore.ts) — OAuth token persistence (SecureStore), user profile, login/logout/validation
