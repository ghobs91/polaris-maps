import { Image } from 'expo-image';
import { getConnectivity } from '../regions/connectivityService';
import { fetchWebsitePhotosResult, normalizeWebsiteUrl } from '../poi/websitePhotosService';
import { getCachedPlacePhotos, setCachedPlacePhotos, MAX_PLACE_PHOTOS } from './placePhotoCache';

/**
 * Resolve website photos for saved places, shared by the list rows and the
 * background prefetcher.
 *
 * A scrape is expensive (network + sliced HTML parse on the JS thread), so the
 * cache is checked first, concurrent requests for the same page share one
 * in-flight promise, and only a few scrapes run at a time. The visible row and
 * the background prefetcher therefore never duplicate work for the same place.
 */

/** Cap concurrent website scrapes across visible rows and background prefetch. */
const MAX_CONCURRENT_FETCHES = 3;
/**
 * Background prefetch workers. Two leaves one scrape slot free for a row the
 * user actually scrolls to, so prefetching a long list can't delay the UI.
 */
const PREFETCH_CONCURRENCY = 2;
/** Let the list screen paint and settle before starting network work. */
const PREFETCH_START_DELAY_MS = 250;

let activeFetches = 0;
const fetchWaiters: Array<() => void> = [];

function acquireFetchSlot(): Promise<void> {
  if (activeFetches < MAX_CONCURRENT_FETCHES) {
    activeFetches++;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    fetchWaiters.push(() => {
      activeFetches++;
      resolve();
    });
  });
}

function releaseFetchSlot(): void {
  activeFetches = Math.max(0, activeFetches - 1);
  const next = fetchWaiters.shift();
  if (next) next();
}

/** In-flight resolutions keyed by normalized page URL. */
const inFlight = new Map<string, Promise<string[]>>();

/**
 * Pages queued for background image prefetch whose image bytes are not yet
 * warmed. Kept across a cancelled prefetch run so a restart (e.g. when OSM
 * enrichment supplies more websites) still prefetches the bytes for URLs that
 * finished resolving just as the previous run was cancelled.
 */
const imagePrefetchPending = new Set<string>();
const imagePrefetchInFlight = new Set<string>();

/**
 * Resolve the photo URLs for a normalized page URL.
 *
 * Returns cached URLs (including a cached empty list) without touching the
 * network. On success the capped result is persisted to the disk-backed cache
 * (see `placePhotoCache`); a failed fetch is never cached. Never rejects.
 */
export function resolvePlacePhotos(pageUrl: string): Promise<string[]> {
  if (!pageUrl) return Promise.resolve([]);

  const cached = getCachedPlacePhotos(pageUrl);
  if (cached) return Promise.resolve(cached);

  const pending = inFlight.get(pageUrl);
  if (pending) return pending;

  if (!getConnectivity().isConnected) return Promise.resolve([]);

  const promise = (async () => {
    await acquireFetchSlot();
    try {
      const { urls: found, ok } = await fetchWebsitePhotosResult(pageUrl);
      const capped = found.slice(0, MAX_PLACE_PHOTOS);
      // Cache a real result even when empty (negative cache) so a site with no
      // discoverable photos isn't re-scraped on every list open — but never
      // cache a total fetch failure, which would hide the photos for the
      // whole TTL.
      if (ok) setCachedPlacePhotos(pageUrl, capped);
      return capped;
    } catch {
      return [];
    } finally {
      releaseFetchSlot();
    }
  })().finally(() => {
    inFlight.delete(pageUrl);
  });

  inFlight.set(pageUrl, promise);
  return promise;
}

async function prefetchImageBytes(urls: string[]): Promise<void> {
  if (urls.length === 0) return;
  try {
    if (typeof Image.prefetch === 'function') {
      await Image.prefetch(urls, 'memory-disk');
    }
  } catch {
    // Image prefetching is best-effort — the row will load the image on mount.
  }
}

async function prefetchImagesForPage(pageUrl: string, urls: string[]): Promise<void> {
  if (imagePrefetchInFlight.has(pageUrl)) return;
  if (urls.length === 0) {
    imagePrefetchPending.delete(pageUrl);
    return;
  }
  imagePrefetchInFlight.add(pageUrl);
  try {
    await prefetchImageBytes(urls);
    imagePrefetchPending.delete(pageUrl);
  } finally {
    imagePrefetchInFlight.delete(pageUrl);
  }
}

export interface PlacePhotoSource {
  websiteUrl?: string | null;
}

/**
 * Warm the photo cache for every saved place in a list, in the background.
 *
 * Entries whose photo URLs are already cached (loaded before, and therefore in
 * memory) are skipped; uncached entries are resolved with bounded concurrency
 * and their image bytes preloaded into expo-image's memory+disk cache so the
 * photo strip renders immediately when the row scrolls into view.
 *
 * Only photos are prefetched — never reviews or other place metadata.
 * Returns a cancel function; cancelling stops pending entries, while an
 * already-started fetch still populates the URL cache.
 */
export function prefetchPlacePhotos(entries: ReadonlyArray<PlacePhotoSource>): () => void {
  const queue: string[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    const pageUrl = entry.websiteUrl ? normalizeWebsiteUrl(entry.websiteUrl) : null;
    if (!pageUrl || seen.has(pageUrl)) continue;
    seen.add(pageUrl);
    // Already resolved and cached (in memory / on disk) — nothing to do, unless
    // a previous prefetch run was cancelled after resolving its URLs but before
    // warming the image bytes.
    if (getCachedPlacePhotos(pageUrl) !== null) {
      if (!imagePrefetchPending.has(pageUrl)) continue;
    } else {
      imagePrefetchPending.add(pageUrl);
    }
    queue.push(pageUrl);
  }

  if (queue.length === 0) return () => undefined;

  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let wakeStart: (() => void) | null = null;

  void (async () => {
    await new Promise<void>((resolve) => {
      wakeStart = resolve;
      timer = setTimeout(resolve, PREFETCH_START_DELAY_MS);
    });
    if (cancelled || !getConnectivity().isConnected) return;

    let next = 0;
    const workers = Array.from(
      { length: Math.min(PREFETCH_CONCURRENCY, queue.length) },
      async () => {
        while (!cancelled) {
          const index = next++;
          const pageUrl = queue[index];
          if (!pageUrl) return;
          const urls = await resolvePlacePhotos(pageUrl);
          if (cancelled) return;
          await prefetchImagesForPage(pageUrl, urls);
        }
      },
    );
    await Promise.all(workers);
  })().catch(() => undefined);

  return () => {
    cancelled = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    wakeStart?.();
  };
}

/** Clear in-flight bookkeeping (tests / teardown). */
export function resetPlacePhotoServiceForTests(): void {
  inFlight.clear();
  imagePrefetchPending.clear();
  imagePrefetchInFlight.clear();
  activeFetches = 0;
  fetchWaiters.length = 0;
}
