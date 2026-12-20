/**
 * placePhotoService tests — shared photo resolution + background prefetch.
 * Uses an in-memory MMKV stub and a mocked expo-image prefetch.
 */

jest.mock('../../src/services/storage/mmkv', () => {
  const store = new Map<string, string>();
  return {
    storage: {
      getString: (key: string) => store.get(key),
      set: (key: string, value: string) => store.set(key, value),
      delete: (key: string) => store.delete(key),
    },
  };
});

const mockPrefetch = jest.fn();
jest.mock('expo-image', () => ({
  Image: {
    prefetch: (...args: unknown[]) => mockPrefetch(...args),
  },
}));

const mockGetConnectivity = jest.fn();
jest.mock('../../src/services/regions/connectivityService', () => ({
  getConnectivity: () => mockGetConnectivity(),
}));

const mockFetchWebsitePhotosResult = jest.fn();
jest.mock('../../src/services/poi/websitePhotosService', () => ({
  fetchWebsitePhotosResult: (...args: unknown[]) => mockFetchWebsitePhotosResult(...args),
  normalizeWebsiteUrl: (url: string | null | undefined) => {
    if (!url) return null;
    const trimmed = url.trim();
    if (!trimmed) return null;
    const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ? trimmed : `https://${trimmed}`;
    try {
      const parsed = new URL(withScheme);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
    } catch {
      return null;
    }
  },
}));

import {
  clearPlacePhotoCache,
  getCachedPlacePhotos,
  setCachedPlacePhotos,
} from '../../src/services/places/placePhotoCache';
import {
  prefetchPlacePhotos,
  resetPlacePhotoServiceForTests,
  resolvePlacePhotos,
} from '../../src/services/places/placePhotoService';

const PAGE_A = 'https://a.example/';
const PAGE_B = 'https://b.example/';

describe('placePhotoService', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    clearPlacePhotoCache();
    resetPlacePhotoServiceForTests();
    jest.clearAllMocks();
    mockGetConnectivity.mockReturnValue({ isConnected: true, quality: 'good', type: 'wifi' });
    mockPrefetch.mockResolvedValue(true);
    mockFetchWebsitePhotosResult.mockImplementation(async (page: string) => ({
      urls: [`${page}photo.jpg`],
      ok: true,
    }));
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('resolves uncached photos, caches them, and dedupes concurrent requests', async () => {
    const [first, second] = await Promise.all([
      resolvePlacePhotos(PAGE_A),
      resolvePlacePhotos(PAGE_A),
    ]);

    expect(first).toEqual([`${PAGE_A}photo.jpg`]);
    expect(second).toEqual(first);
    expect(mockFetchWebsitePhotosResult).toHaveBeenCalledTimes(1);
    expect(getCachedPlacePhotos(PAGE_A)).toEqual(first);
  });

  it('does not cache a failed fetch', async () => {
    mockFetchWebsitePhotosResult.mockResolvedValue({ urls: [], ok: false });

    await expect(resolvePlacePhotos(PAGE_A)).resolves.toEqual([]);
    expect(getCachedPlacePhotos(PAGE_A)).toBeNull();
  });

  it('prefetches uncached place photos and image bytes in the background', async () => {
    const cancel = prefetchPlacePhotos([{ websiteUrl: PAGE_A }, { websiteUrl: PAGE_B }]);

    await jest.advanceTimersByTimeAsync(300);
    cancel();

    expect(mockFetchWebsitePhotosResult).toHaveBeenCalledWith(PAGE_A);
    expect(mockFetchWebsitePhotosResult).toHaveBeenCalledWith(PAGE_B);
    expect(mockPrefetch).toHaveBeenCalledWith([`${PAGE_A}photo.jpg`], 'memory-disk');
    expect(mockPrefetch).toHaveBeenCalledWith([`${PAGE_B}photo.jpg`], 'memory-disk');
    expect(getCachedPlacePhotos(PAGE_A)).toEqual([`${PAGE_A}photo.jpg`]);
    expect(getCachedPlacePhotos(PAGE_B)).toEqual([`${PAGE_B}photo.jpg`]);
  });

  it('skips entries already cached (including negative cache)', async () => {
    setCachedPlacePhotos(PAGE_A, [`${PAGE_A}existing.jpg`]);
    setCachedPlacePhotos(PAGE_B, []);

    const cancel = prefetchPlacePhotos([{ websiteUrl: PAGE_A }, { websiteUrl: PAGE_B }]);
    await jest.advanceTimersByTimeAsync(300);
    cancel();

    expect(mockFetchWebsitePhotosResult).not.toHaveBeenCalled();
    expect(mockPrefetch).not.toHaveBeenCalled();
  });

  it('dedupes the same website across places and ignores missing websites', async () => {
    const cancel = prefetchPlacePhotos([
      { websiteUrl: PAGE_A },
      { websiteUrl: PAGE_A },
      { websiteUrl: null },
      { websiteUrl: '' },
    ]);
    await jest.advanceTimersByTimeAsync(300);
    cancel();

    expect(mockFetchWebsitePhotosResult).toHaveBeenCalledTimes(1);
    expect(mockPrefetch).toHaveBeenCalledTimes(1);
  });

  it('does nothing when offline', async () => {
    mockGetConnectivity.mockReturnValue({ isConnected: false, quality: 'none', type: null });

    const cancel = prefetchPlacePhotos([{ websiteUrl: PAGE_A }]);
    await jest.advanceTimersByTimeAsync(300);
    cancel();

    expect(mockFetchWebsitePhotosResult).not.toHaveBeenCalled();
    expect(mockPrefetch).not.toHaveBeenCalled();
  });

  it('cancelling before the start delay prevents any work', async () => {
    const cancel = prefetchPlacePhotos([{ websiteUrl: PAGE_A }]);
    cancel();
    await jest.advanceTimersByTimeAsync(300);

    expect(mockFetchWebsitePhotosResult).not.toHaveBeenCalled();
  });

  it('finishes warming image bytes on the next run when a fetch resolved during cancel', async () => {
    let resolveFetch: (value: { urls: string[]; ok: boolean }) => void = () => undefined;
    mockFetchWebsitePhotosResult.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const cancel = prefetchPlacePhotos([{ websiteUrl: PAGE_A }]);
    await jest.advanceTimersByTimeAsync(300);
    cancel();
    resolveFetch({ urls: [`${PAGE_A}photo.jpg`], ok: true });
    await jest.advanceTimersByTimeAsync(0);

    expect(getCachedPlacePhotos(PAGE_A)).toEqual([`${PAGE_A}photo.jpg`]);
    expect(mockPrefetch).not.toHaveBeenCalled();

    const cancelNext = prefetchPlacePhotos([{ websiteUrl: PAGE_A }]);
    await jest.advanceTimersByTimeAsync(300);
    cancelNext();

    expect(mockFetchWebsitePhotosResult).toHaveBeenCalledTimes(1);
    expect(mockPrefetch).toHaveBeenCalledWith([`${PAGE_A}photo.jpg`], 'memory-disk');
  });
});
