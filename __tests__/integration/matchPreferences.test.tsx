/**
 * Integration: the match preference questions are answered through the real
 * components and land in the real store, with the vibe scopes kept separate.
 * Only the theme is mocked — the catalog, editor, vibe chips and MMKV-backed
 * store all run for real.
 */

import React from 'react';
import { fireEvent, render } from '@testing-library/react-native';

jest.mock('../../src/services/storage/mmkv', () => {
  const store = new Map<string, string>();
  return {
    storage: {
      getString: (key: string) => store.get(key),
      set: (key: string, value: string) => store.set(key, value),
      delete: (key: string) => store.delete(key),
    },
    _testClear: () => store.clear(),
    _testGet: (key: string) => store.get(key),
  };
});

import { MatchScoreBadge } from '../../src/components/match/MatchScoreBadge';
import { getMatchDomain } from '../../src/services/match/matchCatalog';
import { scorePlaceMatch } from '../../src/services/match/matchScore';
import {
  attributesFromOsmTags,
  emptyMatchAttributes,
} from '../../src/services/match/placeMatchAttributes';

jest.mock('../../src/contexts/ThemeContext', () => ({
  useTheme: () => ({
    isDark: false,
    colors: {
      background: '#FFFFFF',
      backgroundDark: '#10101C',
      surface: '#F2F2F7',
      border: '#D8D8DE',
      text: '#10101C',
      textSecondary: '#6C6C70',
      primary: '#007AFF',
      error: '#FF3B30',
      warning: '#FF9500',
      success: '#34C759',
    },
  }),
}));

import { MatchPreferencesStep } from '../../src/components/match/MatchPreferencesStep';
import { PreferenceEditor } from '../../src/components/match/PreferenceEditor';
import { useMatchPreferenceStore } from '../../src/stores/matchPreferenceStore';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { _testClear, _testGet } = require('../../src/services/storage/mmkv') as {
  _testClear: () => void;
  _testGet: (key: string) => string | undefined;
};

const prefs = () => useMatchPreferenceStore.getState().preferences;

describe('match preferences — onboarding step', () => {
  beforeEach(() => {
    _testClear();
    useMatchPreferenceStore.setState({ preferences: {}, vibeByDomain: {}, onboarded: false });
  });

  it('starts with restaurants selected and records a cuisine answer', () => {
    const screen = render(<MatchPreferencesStep />);

    expect(screen.getByText('What do you usually like?')).toBeTruthy();
    // Restaurant is pre-selected, so its questions are already on screen.
    expect(screen.getByText('Which cuisines do you enjoy?')).toBeTruthy();

    fireEvent.press(screen.getByLabelText('Italian'));

    expect(prefs()).toEqual({ restaurant: { everyday: { cuisine: ['italian'] } } });
    // The answer is persisted immediately so an interrupted onboarding keeps it.
    expect(JSON.parse(_testGet('match_preferences_v1') ?? '{}').preferences).toEqual({
      restaurant: { everyday: { cuisine: ['italian'] } },
    });
  });

  it('adds a second category and asks its own questions', () => {
    const screen = render(<MatchPreferencesStep />);

    expect(screen.queryByText('What do you look for in a café?')).toBeNull();
    fireEvent.press(screen.getByLabelText('Cafés'));
    expect(screen.getByText('What do you look for in a café?')).toBeTruthy();

    fireEvent.press(screen.getByLabelText('Coffee'));

    expect(prefs().cafe?.everyday.cuisine).toEqual(['coffee_shop']);
  });

  it('toggles a category back off without touching other answers', () => {
    const screen = render(<MatchPreferencesStep />);
    fireEvent.press(screen.getByLabelText('Italian'));

    fireEvent.press(screen.getByLabelText('Restaurants'));
    expect(screen.queryByText('Which cuisines do you enjoy?')).toBeNull();
    // Unselecting a category hides its questions but keeps the answers.
    expect(prefs().restaurant?.everyday.cuisine).toEqual(['italian']);
  });

  it('switches which occasion questions are asked for restaurants', () => {
    const screen = render(<MatchPreferencesStep />);

    // Quick bite is the default occasion: counter-service style facets.
    expect(screen.queryByText('Do you want to be able to book a table?')).toBeNull();
    fireEvent.press(screen.getByLabelText('Special occasion'));
    expect(screen.getByText('Do you want to be able to book a table?')).toBeTruthy();

    fireEvent.press(screen.getByLabelText('Fun with a group'));
    expect(screen.getByText('How many people are usually in your group?')).toBeTruthy();
  });
});

describe('match preferences — settings editor with vibe tabs', () => {
  beforeEach(() => {
    _testClear();
    useMatchPreferenceStore.setState({ preferences: {}, vibeByDomain: {}, onboarded: false });
  });

  it('writes group answers into the group scope, not everyday', () => {
    const screen = render(<PreferenceEditor domainId="restaurant" showScopeTabs />);

    // Everyday scope first: capacity is not an everyday question.
    expect(screen.queryByText('How many people are usually in your group?')).toBeNull();

    fireEvent.press(screen.getByLabelText('Fun with a group'));
    fireEvent.press(screen.getByLabelText('6+'));

    expect(prefs()).toEqual({ restaurant: { group_fun: { capacity: ['6'] } } });
    expect(useMatchPreferenceStore.getState().vibeByDomain).toEqual({ restaurant: 'group_fun' });

    // Switching back to everyday keeps the group answer and shows the everyday
    // questions again.
    fireEvent.press(screen.getByLabelText('Everyday'));
    expect(screen.getByText('Which cuisines do you enjoy?')).toBeTruthy();
    expect(screen.queryByText('How many people are usually in your group?')).toBeNull();
    expect(prefs().restaurant?.group_fun.capacity).toEqual(['6']);

    fireEvent.press(screen.getByLabelText('Italian'));
    expect(prefs().restaurant).toEqual({
      group_fun: { capacity: ['6'] },
      everyday: { cuisine: ['italian'] },
    });
  });

  it('offers to reuse the everyday answers for an empty occasion', () => {
    useMatchPreferenceStore
      .getState()
      .setFacetValues('restaurant', 'everyday', 'price', ['budget']);
    const screen = render(<PreferenceEditor domainId="restaurant" showScopeTabs />);

    fireEvent.press(screen.getByLabelText('Special occasion'));
    const copy = screen.getByText('Use my everyday restaurants preferences');
    expect(prefs().restaurant?.special_occasion).toBeUndefined();

    fireEvent.press(copy);
    expect(prefs().restaurant?.special_occasion).toEqual({ price: ['budget'] });
  });
});

describe('match score badge', () => {
  const domain = getMatchDomain('restaurant');

  it('renders nothing at all when the place cannot be scored', () => {
    const result = scorePlaceMatch(
      emptyMatchAttributes('restaurant'),
      { restaurant: { everyday: { cuisine: ['italian'], price: ['budget'], dietary: ['vegan'] } } },
      'restaurant',
      'everyday',
    );
    // Only the cuisine tag is readable, so the evidence gate withholds a score.
    expect(result?.score).toBeNull();

    const screen = render(
      <MatchScoreBadge domain={domain} vibeId="everyday" result={result ?? null} showVibe />,
    );
    expect(screen.toJSON()).toBeNull();
    expect(screen.queryByText(/match/i)).toBeNull();
    expect(screen.queryByText(/no score/i)).toBeNull();
  });

  it('renders the percentage once three preferences can be judged', () => {
    const result = scorePlaceMatch(
      attributesFromOsmTags({
        amenity: 'restaurant',
        cuisine: 'italian',
        price_level: '2',
        'diet:vegan': 'yes',
      }),
      {
        restaurant: {
          everyday: { cuisine: ['italian'], price: ['moderate'], dietary: ['vegan'] },
        },
      },
      'restaurant',
      'everyday',
    );
    expect(result?.score).toBe(100);

    const screen = render(
      <MatchScoreBadge domain={domain} vibeId="everyday" result={result ?? null} showVibe />,
    );
    // The pill's number is hidden from the accessibility tree (the label carries
    // it), so assert the spoken label plus the visible unit.
    expect(screen.getByLabelText('Match score 100 percent, great match')).toBeTruthy();
    expect(screen.getByText('match')).toBeTruthy();
  });
});
