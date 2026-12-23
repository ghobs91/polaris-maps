/**
 * Shared types for the one-time Google Maps migration.
 *
 * Everything here is local-first: candidates are parser output, plans are
 * previews the user can edit, and batch records are what let us undo an import.
 */

export type GoogleImportSource =
  | 'google_portability'
  | 'google_drive'
  | 'takeout_zip'
  | 'csv'
  | 'geojson';

export type ImportMergeStrategy = 'skipDuplicates' | 'mergeNotesAndReviews' | 'overwrite';

export interface ImportCandidate {
  /** Stable within one parse run; used for preview selection and manual pins. */
  id: string;
  name: string;
  address?: string;
  /** Undefined when the source had no usable coordinates or was [0, 0]. */
  lat?: number;
  lng?: number;
  googleMapsUrl?: string;
  /** 1–5 stars, from reviews or a review-shaped GeoJSON export. */
  rating?: number;
  /** Review body, when the source carries one. */
  reviewText?: string;
  /** Saved-place note / comment from a CSV or legacy JSON export. */
  note?: string;
  /** Original review timestamp, seconds since epoch. */
  createdAt?: number;
  /** Google Maps saved-list name (e.g. Takeout `Saved/Favorites.csv`). */
  sourceListName?: string;
  source: GoogleImportSource;
  /** True while the candidate still needs a coordinate (manual pin or geocode). */
  needsReview?: boolean;
}

export interface ImportBatchCounts {
  imported: number;
  merged: number;
  unresolved: number;
  skipped: number;
}

export interface ImportBatchModification {
  listId: string;
  placeId: string;
  /** Snapshot before the import touched the place; absent for newly added places. */
  previous?: Record<string, unknown>;
}

export interface ImportBatchRecord {
  importBatchId: string;
  source: GoogleImportSource;
  importedAt: number;
  counts: ImportBatchCounts;
  /** First list created exclusively for this import, removed on undo. */
  createdListId?: string;
  /** All lists created exclusively for this import, removed on undo. */
  createdListIds?: string[];
  /** Names of the lists created by this batch (for summary display). */
  createdListNames?: string[];
  modifications: ImportBatchModification[];
  /** Whether all applicable grants were reset (portability imports only). */
  authorizationReset?: boolean;
}

export type ImportPlanDecision = 'add' | 'merge' | 'overwrite' | 'skip' | 'unresolved';

export interface ImportPlanItem {
  candidate: ImportCandidate;
  decision: ImportPlanDecision;
  /** Existing saved place matched during planning. */
  existingPlaceId?: string;
  existingListId?: string;
  /** Destination list for an `add` item when preserving source lists. */
  targetListName?: string;
}

export interface ImportPlan {
  planId: string;
  source: GoogleImportSource;
  strategy: ImportMergeStrategy;
  targetListId?: string;
  targetListName: string;
  /** When true, items with `sourceListName` go to lists with matching names. */
  preserveSourceLists: boolean;
  items: ImportPlanItem[];
  counts: ImportBatchCounts;
  /** Candidates with no coordinates, in the form the preview renders. */
  unresolved: ImportCandidate[];
  createdAt: number;
}

export interface ImportProgress {
  phase: 'parsing' | 'resolving' | 'ready';
  done: number;
  total: number;
  message?: string;
}
