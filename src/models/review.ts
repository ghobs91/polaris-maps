export interface ReviewMedia {
  /** Content hash — the stable identity shared across peers. */
  hash: string;
  width: number;
  height: number;
  mime: string;
  status: 'local' | 'published' | 'reported' | 'hidden';
  createdAt: number;
}

export interface Review {
  /** `urn:maresi:<signature>` for Mangrove reviews; `{poi_uuid}:{id}` for legacy rows. */
  id: string;
  poiUuid: string;
  /** Reviewer identity: `did:key:z…` (Mangrove), hex pubkey (legacy anonymous) or DID (legacy ATProto). */
  authorPubkey: string;
  /** 1-5 stars, or 0 for a Mangrove review that only carries an opinion. */
  rating: number;
  text?: string;
  /** Mangrove review signature; '' while a review is still only on this device. */
  signature: string;
  createdAt: number;
  updatedAt: number;
  source: 'mangrove' | 'anonymous' | 'atproto';
  /**
   * True when the review exists locally but its Mangrove claim has not been
   * accepted yet; the sync retries it on the next review read.
   */
  pendingPublish?: boolean;
  /** Legacy ATProto record URI. Read-only here; no longer written. */
  atprotoUri?: string;
  /** Public handle (`did:plc…` for Mangrove reviews without a bound identity). */
  authorHandle?: string;
  /** Attached photos (metadata only; blobs resolved separately). */
  media?: ReviewMedia[];
  /** Aggregated helpful votes (one per identity). */
  helpfulCount?: number;
}

export interface PlaceReviewContext {
  poiUuid: string;
  source: 'osm' | 'overture' | 'polaris';
  osmId?: string;
  overtureId?: string;
  name?: string;
  lat?: number;
  lng?: number;
}

export function normalizeReview(r: Omit<Review, 'source'> & { source?: Review['source'] }): Review {
  return {
    ...r,
    source: r.source ?? 'mangrove',
  };
}
