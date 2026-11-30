/**
 * The "Reviews" row is where Mangrove must appear, next to TripAdvisor and Yelp.
 *
 * These tests pin the behaviour that matters for that: Mangrove contributes the
 * aggregate even when both scraped providers fail, it gets its own pill, and that
 * pill opens the Mangrove review list.
 */
jest.mock('react-native-mmkv', () => ({
  MMKV: jest.fn().mockImplementation(() => ({
    getString: jest.fn(),
    getNumber: jest.fn(),
    set: jest.fn(),
    delete: jest.fn(),
  })),
}));

jest.mock('../../src/hooks/useMangroveRating', () => ({
  useMangroveRating: jest.fn(),
}));
jest.mock('../../src/hooks/useExternalRatings', () => ({
  useExternalRatings: jest.fn(),
}));
jest.mock('../../src/components/map/HiddenRatingsBrowserHost', () => ({
  hiddenBrowserHandlers: { current: null },
  setHiddenBrowserSpec: jest.fn(),
}));
jest.mock('../../src/utils/inAppBrowser', () => ({ openInAppBrowser: jest.fn() }));

import React from 'react';
import { fireEvent, render } from '@testing-library/react-native';
import { ThemeProvider } from '../../src/contexts/ThemeContext';
import { ExternalRatingsSection } from '../../src/components/map/ExternalRatingsSection';
import { useMangroveRating } from '../../src/hooks/useMangroveRating';
import { useExternalRatings } from '../../src/hooks/useExternalRatings';

const mockMangrove = useMangroveRating as jest.Mock;
const mockExternal = useExternalRatings as jest.Mock;

const POI = {
  id: 42,
  type: 'node',
  name: "Lombardo's Pizza and Pasta",
  lat: 40.44,
  lng: -79.99,
  tags: {},
} as never;

const MANGROVE_SUMMARY = {
  provider: 'mangrove' as const,
  listingUrl: 'https://api.mangrove.reviews/subject/geo%3A40.44',
  listingName: "Lombardo's Pizza and Pasta",
  rating: 4.4,
  reviewCount: 5,
  observedAt: 1,
};

const IDLE = { summary: null, answered: false, loading: false };

function renderSection(props: { onOpenMangrove?: () => void; onWriteReview?: () => void } = {}) {
  return render(
    <ThemeProvider>
      <ExternalRatingsSection poi={POI} {...props} />
    </ThemeProvider>,
  );
}

describe('ExternalRatingsSection with Mangrove', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExternal.mockReturnValue({
      states: [],
      handleMessage: jest.fn(),
      handleError: jest.fn(),
    });
    mockMangrove.mockReturnValue(IDLE);
  });

  it('shows the Mangrove aggregate and its pill', () => {
    mockMangrove.mockReturnValue({ summary: MANGROVE_SUMMARY, answered: true, loading: false });

    const { getByTestId, getByText } = renderSection();

    expect(getByTestId('external-ratings-combined-rating')).toBeTruthy();
    expect(getByText('4.4')).toBeTruthy();
    expect(getByText('5 reviews')).toBeTruthy();
    expect(getByTestId('external-ratings-pill-mangrove')).toBeTruthy();
  });

  it('keeps showing the Mangrove rating when the scraped providers fail', () => {
    mockExternal.mockReturnValue({
      states: [
        { provider: 'tripadvisor', status: 'failed', failedKind: 'retry' },
        { provider: 'yelp', status: 'failed', failedKind: 'retry' },
      ],
      handleMessage: jest.fn(),
      handleError: jest.fn(),
    });
    mockMangrove.mockReturnValue({ summary: MANGROVE_SUMMARY, answered: true, loading: false });

    const { getByTestId, queryByTestId } = renderSection();

    expect(getByTestId('external-ratings-combined')).toBeTruthy();
    expect(queryByTestId('external-ratings-unavailable')).toBeNull();
  });

  it('opens the Mangrove review list from the Mangrove pill', () => {
    const onOpenMangrove = jest.fn();
    mockMangrove.mockReturnValue({ summary: MANGROVE_SUMMARY, answered: true, loading: false });

    const { getByTestId } = renderSection({ onOpenMangrove });

    fireEvent.press(getByTestId('external-ratings-pill-mangrove'));

    expect(onOpenMangrove).toHaveBeenCalledTimes(1);
  });

  it('prefers "no ratings yet" over an error when Mangrove answered and the scrapers failed', () => {
    mockExternal.mockReturnValue({
      states: [
        { provider: 'tripadvisor', status: 'failed', failedKind: 'retry' },
        { provider: 'yelp', status: 'failed', failedKind: 'retry' },
      ],
      handleMessage: jest.fn(),
      handleError: jest.fn(),
    });
    mockMangrove.mockReturnValue({ summary: null, answered: true, loading: false });

    const { getByTestId, queryByTestId, getByText } = renderSection();

    // Mangrove reached the network and knows this place has no reviews yet, so
    // claiming the lookup is broken would be false.
    expect(getByTestId('external-ratings-empty')).toBeTruthy();
    expect(queryByTestId('external-ratings-unavailable')).toBeNull();
    expect(getByText('TripAdvisor and Yelp could not be reached just now.')).toBeTruthy();
  });

  it('stays on the loading row while Mangrove has not answered yet', () => {
    mockExternal.mockReturnValue({
      states: [{ provider: 'yelp', status: 'failed', failedKind: 'retry' }],
      handleMessage: jest.fn(),
      handleError: jest.fn(),
    });
    mockMangrove.mockReturnValue({ summary: null, answered: false, loading: true });

    const { queryByTestId } = renderSection();

    expect(queryByTestId('external-ratings-unavailable')).toBeNull();
  });

  it('falls back to the write-a-review invitation when no source has a rating', () => {
    const onWriteReview = jest.fn();
    mockExternal.mockReturnValue({
      states: [{ provider: 'yelp', status: 'failed', failedKind: 'verdict' }],
      handleMessage: jest.fn(),
      handleError: jest.fn(),
    });

    const { getByTestId } = renderSection({ onWriteReview });

    expect(getByTestId('external-ratings-write-review')).toBeTruthy();
  });
});
