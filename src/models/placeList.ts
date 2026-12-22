export interface SavedPlace {
  id: string;
  name: string;
  note?: string;
  lat: number;
  lng: number;
  address?: string;
  category?: string;
  phone?: string;
  website?: string;
  googleMapsUrl?: string;
  poiUuid?: string;
  /** Star rating imported from a Google Maps review (1–5). */
  rating?: number;
  /** Review body imported from a Google Maps review export. */
  reviewText?: string;
  /** Original review timestamp, seconds since epoch. */
  reviewCreatedAt?: number;
  /** Import batch that added or last updated this place (supports undo). */
  importBatchId?: string;
  addedAt: number;
  /** Last-write timestamp used when merging shared lists (falls back to addedAt). */
  updatedAt?: number;
  /** Tombstone: when true, the place is deleted and must not be resurrected. */
  deleted?: boolean;
}

export interface PlaceList {
  id: string;
  name: string;
  emoji?: string;
  isPrivate: boolean;
  places: SavedPlace[];
  createdAt: number;
  updatedAt: number;
}
