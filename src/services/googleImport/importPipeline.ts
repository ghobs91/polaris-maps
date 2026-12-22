import type { PlaceList, SavedPlace } from '../../models/placeList';
import { usePlaceListStore } from '../../stores/placeListStore';
import { normalizeSourceUrl } from './coords';
import { cleanSourceListName } from './parsers';
import {
  getImportBatch,
  getLastImportBatch,
  recordImportBatch,
  removeImportBatch,
} from './batchStore';
import type {
  ImportBatchCounts,
  ImportBatchModification,
  ImportBatchRecord,
  ImportCandidate,
  ImportMergeStrategy,
  ImportPlan,
  ImportPlanDecision,
  ImportPlanItem,
  GoogleImportSource,
} from './types';

function generateId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeListName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function normalizePlaceName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\u00c0-\uffff]+/g, ' ')
    .trim();
}

/** Rounded-coordinate key (~11 m precision) combined with normalized name. */
export function placeMatchKey(name: string, lat: number, lng: number): string {
  return `${normalizePlaceName(name)}|${lat.toFixed(4)},${lng.toFixed(4)}`;
}

interface ExistingEntry {
  listId: string;
  placeId: string;
}

interface ExistingIndex {
  byKey: Map<string, ExistingEntry>;
  byUrl: Map<string, ExistingEntry>;
}

function buildExistingIndex(lists: readonly PlaceList[]): ExistingIndex {
  const index: ExistingIndex = { byKey: new Map(), byUrl: new Map() };
  for (const list of lists) {
    for (const place of list.places) {
      if (place.deleted) continue;
      const entry = { listId: list.id, placeId: place.id };
      const key = placeMatchKey(place.name, place.lat, place.lng);
      if (!index.byKey.has(key)) index.byKey.set(key, entry);
      const url = place.googleMapsUrl ? normalizeSourceUrl(place.googleMapsUrl) : null;
      if (url && !index.byUrl.has(url)) index.byUrl.set(url, entry);
    }
  }
  return index;
}

function findMatch(index: ExistingIndex, candidate: ImportCandidate): ExistingEntry | null {
  const url = candidate.googleMapsUrl
    ? (normalizeSourceUrl(candidate.googleMapsUrl) ?? null)
    : null;
  if (url) {
    const match = index.byUrl.get(url);
    if (match) return match;
  }
  if (candidate.lat !== undefined && candidate.lng !== undefined) {
    const key = placeMatchKey(candidate.name, candidate.lat, candidate.lng);
    return index.byKey.get(key) ?? null;
  }
  return null;
}

export interface PlanImportOptions {
  candidates: readonly ImportCandidate[];
  lists: readonly PlaceList[];
  source: GoogleImportSource;
  strategy?: ImportMergeStrategy;
  targetListId?: string;
  targetListName?: string;
  /** Preserve Google Maps saved-list grouping (e.g. Takeout Saved/*.csv). */
  preserveSourceLists?: boolean;
}

/**
 * Build a preview plan: match duplicates by normalized (name, rounded coords)
 * or source URL, apply the chosen conflict strategy, and bucket items without
 * usable coordinates into `unresolved` instead of dropping them.
 */
export function planImport(options: PlanImportOptions): ImportPlan {
  const strategy = options.strategy ?? 'skipDuplicates';
  const existing = buildExistingIndex(options.lists);
  const targetListName = options.targetListName?.trim() || 'Google Maps Import';
  const targetListId = options.targetListId;
  const preserveSourceLists = options.preserveSourceLists === true;

  const items: ImportPlanItem[] = [];
  const unresolved: ImportCandidate[] = [];
  const counts: ImportBatchCounts = { imported: 0, merged: 0, unresolved: 0, skipped: 0 };
  const seenCoords = new Set<string>();
  const seenUrls = new Set<string>();

  for (const raw of options.candidates) {
    const candidate: ImportCandidate = { ...raw };
    const hasCoords = candidate.lat !== undefined && candidate.lng !== undefined;
    const coordKey = hasCoords
      ? placeMatchKey(candidate.name, candidate.lat!, candidate.lng!)
      : null;
    const url = candidate.googleMapsUrl
      ? (normalizeSourceUrl(candidate.googleMapsUrl) ?? null)
      : null;

    // Duplicate row within the same import batch.
    const duplicateInBatch =
      (url !== null && seenUrls.has(url)) || (coordKey !== null && seenCoords.has(coordKey));
    if (duplicateInBatch) {
      counts.skipped += 1;
      items.push({ candidate, decision: 'skip' });
      continue;
    }
    if (url) seenUrls.add(url);
    if (coordKey) seenCoords.add(coordKey);

    if (!hasCoords) {
      candidate.needsReview = true;
      counts.unresolved += 1;
      unresolved.push(candidate);
      items.push({ candidate, decision: 'unresolved' });
      continue;
    }

    const match = findMatch(existing, candidate);
    if (match) {
      let decision: ImportPlanDecision;
      if (strategy === 'skipDuplicates') {
        decision = 'skip';
        counts.skipped += 1;
      } else if (strategy === 'overwrite') {
        decision = 'overwrite';
        counts.merged += 1;
      } else {
        decision = 'merge';
        counts.merged += 1;
      }
      items.push({
        candidate,
        decision,
        existingPlaceId: match.placeId,
        existingListId: match.listId,
      });
    } else {
      counts.imported += 1;
      const sourceListName = preserveSourceLists
        ? cleanSourceListName(candidate.sourceListName)
        : undefined;
      items.push({
        candidate,
        decision: 'add',
        ...(sourceListName ? { targetListName: sourceListName } : {}),
      });
    }
  }

  return {
    planId: generateId('plan'),
    source: options.source,
    strategy,
    targetListId,
    targetListName,
    preserveSourceLists,
    items,
    counts,
    unresolved,
    createdAt: Date.now(),
  };
}

function combineText(
  existing: string | undefined,
  incoming: string | undefined,
  separator: string,
): string | undefined {
  const a = existing?.trim();
  const b = incoming?.trim();
  if (!a) return b || undefined;
  if (!b) return a;
  if (a === b) return a;
  return `${a}${separator}${b}`;
}

/** Merge or overwrite an incoming candidate onto an existing saved place. */
export function mergeCandidateIntoPlace(
  existing: SavedPlace,
  candidate: ImportCandidate,
  strategy: ImportMergeStrategy,
): SavedPlace {
  if (strategy === 'overwrite') {
    return {
      ...existing,
      name: candidate.name.trim() || existing.name,
      address: candidate.address ?? existing.address,
      lat: candidate.lat ?? existing.lat,
      lng: candidate.lng ?? existing.lng,
      googleMapsUrl: candidate.googleMapsUrl ?? existing.googleMapsUrl,
      note: candidate.note !== undefined ? candidate.note : existing.note,
      rating: candidate.rating ?? existing.rating,
      reviewText: candidate.reviewText ?? existing.reviewText,
      reviewCreatedAt: candidate.createdAt ?? existing.reviewCreatedAt,
      updatedAt: Date.now(),
    };
  }

  return {
    ...existing,
    address: existing.address ?? candidate.address,
    googleMapsUrl: existing.googleMapsUrl ?? candidate.googleMapsUrl,
    note: combineText(existing.note, candidate.note, '\n'),
    rating: candidate.rating ?? existing.rating,
    reviewText: combineText(existing.reviewText, candidate.reviewText, '\n\n'),
    reviewCreatedAt: candidate.createdAt ?? existing.reviewCreatedAt,
    updatedAt: Date.now(),
  };
}

function candidateToSavedPlace(candidate: ImportCandidate, batchId: string): SavedPlace {
  const now = Date.now();
  return {
    id: generateId('place'),
    name: candidate.name.trim() || 'Unknown Place',
    note: candidate.note,
    lat: candidate.lat!,
    lng: candidate.lng!,
    address: candidate.address,
    googleMapsUrl: candidate.googleMapsUrl,
    rating: candidate.rating,
    reviewText: candidate.reviewText,
    reviewCreatedAt: candidate.createdAt,
    importBatchId: batchId,
    addedAt: now,
    updatedAt: now,
  } as SavedPlace;
}

export interface ApplyImportOptions {
  /** Set for portability imports once resetAuthorization succeeded. */
  authorizationReset?: boolean;
}

/**
 * Apply a preview plan to the local saved-places store, persist an idempotent
 * batch record, and return it. Calling this twice with the same plan is not
 * intended for UI flow (the plan id becomes the batch id); repeated persistence
 * of the same batch id is de-duplicated in `recordImportBatch`.
 */
export function applyImportPlan(
  plan: ImportPlan,
  options: ApplyImportOptions = {},
): ImportBatchRecord {
  const store = usePlaceListStore.getState();
  let lists: PlaceList[] = store.lists.map((list) => ({
    ...list,
    places: list.places.map((place) => ({ ...place })),
  }));

  let targetListId = plan.targetListId;
  const createdListIds: string[] = [];
  const createdListNames: string[] = [];

  const createList = (name: string): string => {
    const now = Date.now();
    const created: PlaceList = {
      id: generateId('list'),
      name: name.trim() || 'Google Maps Import',
      emoji: '📍',
      isPrivate: true,
      places: [],
      createdAt: now,
      updatedAt: now,
    };
    lists = [...lists, created];
    createdListIds.push(created.id);
    createdListNames.push(created.name);
    return created.id;
  };

  const resolveFallbackTargetId = (): string => {
    if (targetListId) {
      const existing = lists.find((list) => list.id === targetListId);
      if (existing) return existing.id;
    }
    const fallbackName = plan.targetListName || 'Google Maps Import';
    const existingByName = lists.find(
      (list) => normalizeListName(list.name) === normalizeListName(fallbackName),
    );
    if (existingByName) {
      targetListId = existingByName.id;
      return existingByName.id;
    }
    targetListId = createList(fallbackName);
    return targetListId;
  };

  // Legacy behavior: without source-list preservation the target list is
  // created eagerly (even if every item is skipped/unresolved). When
  // preserving source lists, destination lists are created lazily per add.
  if (!plan.preserveSourceLists) {
    const existingTarget = targetListId
      ? lists.find((list) => list.id === targetListId)
      : undefined;
    if (existingTarget) {
      targetListId = existingTarget.id;
    } else {
      targetListId = createList(plan.targetListName || 'Google Maps Import');
    }
  }

  const batchId = plan.planId;
  const modifications: ImportBatchModification[] = [];
  const counts: ImportBatchCounts = { imported: 0, merged: 0, unresolved: 0, skipped: 0 };

  for (const item of plan.items) {
    const { candidate, decision } = item;
    if (decision === 'skip') {
      counts.skipped += 1;
      continue;
    }
    if (decision === 'unresolved') {
      counts.unresolved += 1;
      continue;
    }
    if (candidate.lat === undefined || candidate.lng === undefined) {
      counts.unresolved += 1;
      continue;
    }

    if (decision === 'add') {
      let destinationListId: string;
      const sourceListName = plan.preserveSourceLists
        ? cleanSourceListName(item.targetListName ?? candidate.sourceListName)
        : undefined;
      if (sourceListName) {
        const existingByName = lists.find(
          (list) => normalizeListName(list.name) === normalizeListName(sourceListName),
        );
        destinationListId = existingByName ? existingByName.id : createList(sourceListName);
      } else {
        destinationListId = plan.preserveSourceLists ? resolveFallbackTargetId() : targetListId!;
      }
      const listIndex = lists.findIndex((list) => list.id === destinationListId);
      if (listIndex < 0) continue;
      const place = candidateToSavedPlace(candidate, batchId);
      const list = lists[listIndex];
      lists[listIndex] = {
        ...list,
        places: [place, ...list.places],
        updatedAt: Date.now(),
      };
      modifications.push({ listId: destinationListId, placeId: place.id });
      counts.imported += 1;
      continue;
    }

    // merge / overwrite an existing place in place.
    const listIndex = lists.findIndex((list) => list.id === item.existingListId);
    if (listIndex < 0) continue;
    const list = lists[listIndex];
    const placeIndex = list.places.findIndex((place) => place.id === item.existingPlaceId);
    if (placeIndex < 0) continue;
    const previous = list.places[placeIndex];
    const merged = {
      ...mergeCandidateIntoPlace(previous, candidate, plan.strategy),
      importBatchId: batchId,
    };
    const places = [...list.places];
    places[placeIndex] = merged;
    lists[listIndex] = { ...list, places, updatedAt: Date.now() };
    modifications.push({
      listId: list.id,
      placeId: previous.id,
      previous: { ...previous } as unknown as Record<string, unknown>,
    });
    counts.merged += 1;
  }

  usePlaceListStore.getState().setLists(lists);

  const record: ImportBatchRecord = {
    importBatchId: batchId,
    source: plan.source,
    importedAt: Date.now(),
    counts,
    ...(createdListIds.length > 0
      ? {
          createdListId: createdListIds[0],
          createdListIds,
          createdListNames,
        }
      : {}),
    modifications,
    authorizationReset: options.authorizationReset,
  };
  recordImportBatch(record);
  return record;
}

/**
 * Undo a batch: remove places it added, restore snapshots of places it merged
 * or overwrote, remove a list it created, and forget the batch record.
 */
export function undoImportBatch(batchId: string): boolean {
  const record = getImportBatch(batchId);
  if (!record) return false;

  const store = usePlaceListStore.getState();
  let lists: PlaceList[] = store.lists.map((list) => ({
    ...list,
    places: list.places.map((place) => ({ ...place })),
  }));

  const createdIds = new Set(record.createdListIds ?? []);
  if (record.createdListId) createdIds.add(record.createdListId);
  if (createdIds.size > 0) {
    lists = lists.filter((list) => !createdIds.has(list.id));
  }

  for (const mod of record.modifications) {
    const listIndex = lists.findIndex((list) => list.id === mod.listId);
    if (listIndex < 0) continue;
    const list = lists[listIndex];
    const placeIndex = list.places.findIndex((place) => place.id === mod.placeId);
    if (mod.previous) {
      if (placeIndex >= 0) {
        const restored = { ...mod.previous, id: mod.placeId } as unknown as SavedPlace;
        const places = [...list.places];
        places[placeIndex] = restored;
        lists[listIndex] = { ...list, places, updatedAt: Date.now() };
      }
    } else if (placeIndex >= 0) {
      const places = list.places.filter((place) => place.id !== mod.placeId);
      lists[listIndex] = { ...list, places, updatedAt: Date.now() };
    }
  }

  usePlaceListStore.getState().setLists(lists);
  removeImportBatch(batchId);
  return true;
}

/** Convenience: undo the most recent import batch, if any. */
export function undoLastImport(): ImportBatchRecord | null {
  const last = getLastImportBatch();
  if (!last) return null;
  return undoImportBatch(last.importBatchId) ? last : null;
}
