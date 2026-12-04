/**
 * "Delete my data" (Guideline 5.1.1(v)) end-to-end in the Settings surface:
 * the destructive confirmation, the deletion call, and the report the user sees.
 */

jest.mock('react-native-reanimated', () => {
  const mockReact = jest.requireActual('react') as typeof React;
  const { View } = jest.requireActual('react-native');
  const AnimatedView = ({ children, ...props }: { children?: React.ReactNode }) =>
    mockReact.createElement(View, props, children);
  return {
    __esModule: true,
    default: { View: AnimatedView, Text: AnimatedView },
    Extrapolation: { CLAMP: 'clamp' },
    interpolate: () => 0,
    runOnJS: (fn: unknown) => fn,
    useAnimatedStyle: () => ({}),
    useSharedValue: (value: unknown) => ({ value }),
    withSpring: (value: unknown) => value,
    withTiming: (value: unknown) => value,
  };
});

jest.mock('react-native-gesture-handler', () => {
  const chainable = (): unknown => new Proxy({}, { get: () => () => chainable() });
  return {
    GestureDetector: ({ children }: { children: React.ReactNode }) => children,
    Gesture: new Proxy({}, { get: () => () => chainable() }),
  };
});

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
  useFocusEffect: (callback: () => void) => {
    const { useEffect } = jest.requireActual('react') as typeof React;
    useEffect(callback, [callback]);
  },
}));

jest.mock('@expo/vector-icons', () => ({
  Ionicons: () => null,
  MaterialCommunityIcons: () => null,
}));

jest.mock('../../src/contexts/ThemeContext', () => {
  const { colors } = jest.requireActual('../../src/constants/theme') as {
    colors: Record<string, unknown>;
  };
  return { useTheme: () => ({ isDark: false, colors }) };
});

jest.mock('../../src/services/regions/regionRepository', () => ({
  getRegionStats: jest.fn().mockResolvedValue({ downloaded: 0, total: 0, sizeBytes: 0 }),
  getDownloadedRegions: jest.fn().mockResolvedValue([]),
}));

jest.mock('../../src/services/places/placeDetailCache', () => ({
  clearPlaceDetailCache: jest.fn().mockResolvedValue(undefined),
  countPlaceDetailCache: jest.fn().mockResolvedValue(12),
}));

jest.mock('../../src/stores/settingsStore', () => ({
  useSettingsStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      permissions: {
        location: 'granted',
        backgroundLocation: 'granted',
        camera: 'denied',
        photoLibrary: 'denied',
        imagerySharingEnabled: false,
        reviewPhotoSharingEnabled: false,
      },
      setPermissions: jest.fn(),
      setRoutePreferences: jest.fn(),
      routePreferences: {
        avoidTolls: false,
        avoidHighways: false,
        avoidFerries: false,
        avoidUnpaved: false,
        preferScenic: false,
      },
      streetView: { enabled: false, layerVisible: false },
      dashCam: { enabled: false, resolution: '1080p' },
      setStreetView: jest.fn(),
      devMode: false,
      setDevMode: jest.fn(),
      setDashCam: jest.fn(),
      setThemeMode: jest.fn(),
      setUseMetric: jest.fn(),
      setVoiceGuidanceEnabled: jest.fn(),
      voiceGuidanceEnabled: true,
      themeMode: 'system',
      useMetric: true,
    }),
}));

jest.mock('../../src/stores/atprotoAuthStore', () => ({
  useAtprotoAuthStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      session: null,
      error: null,
      isLoading: false,
      login: jest.fn(),
      logout: jest.fn(),
      restore: jest.fn(),
    }),
}));

jest.mock('../../src/stores/osmAuthStore', () => ({
  useOsmAuthStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ user: null, logout: jest.fn(), hydrate: jest.fn() }),
}));

jest.mock('../../src/stores/moderationStore', () => ({
  useModerationStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({ blockedAuthors: ['did:key:zAbc'], unblockAuthor: jest.fn() }),
}));

const mockDeleteAllLocalData = jest.fn();
jest.mock('../../src/services/privacy/dataDeletionService', () => ({
  deleteAllLocalData: () => mockDeleteAllLocalData(),
  userDataDirectoryNames: () => ['streetview', 'captures'],
}));

// Keep the real primitives (sections render many of them) and only replace
// SettingsRow, so pressing a row exercises the handler the real row calls.
jest.mock('../../src/components/common', () => {
  const mockReact = jest.requireActual('react') as typeof React;
  const { Pressable, Text } = jest.requireActual('react-native');
  const actual = jest.requireActual('../../src/components/common') as Record<string, unknown>;
  return {
    ...actual,
    SettingsRow: ({ title, onPress }: { title?: string; onPress?: () => void }) =>
      title
        ? mockReact.createElement(
            Pressable,
            { onPress, accessibilityLabel: title },
            mockReact.createElement(Text, null, title),
          )
        : null,
  };
});

import { Alert } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { SettingsContent } from '../../src/components/settings/SettingsContent';

type AlertButton = { text?: string; style?: string; onPress?: () => void };

describe('Settings — delete my data', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('confirms, deletes, and reports what was removed', async () => {
    mockDeleteAllLocalData.mockResolvedValue({
      storageKeysRemoved: 24,
      secureStoreEntriesRemoved: 7,
      databasesRemoved: ['polaris-maps.db'],
      directoriesRemoved: ['streetview', 'captures'],
      failures: [],
    });
    const alerts: { title: string; message?: string; buttons?: AlertButton[] }[] = [];
    jest
      .spyOn(Alert, 'alert')
      .mockImplementation((title, message, buttons) =>
        alerts.push({ title, message: message ?? undefined, buttons }),
      );

    const screen = render(<SettingsContent only={['privacy']} />);
    fireEvent.press(screen.getByLabelText('Delete my data'));

    // The user must see the consequences before anything is deleted.
    expect(alerts[0]?.title).toBe('Delete all local data?');
    expect(alerts[0]?.message).toContain('cannot be undone');
    expect(mockDeleteAllLocalData).not.toHaveBeenCalled();

    const destructive = alerts[0]?.buttons?.find((button) => button.style === 'destructive');
    expect(destructive?.text).toBe('Delete');
    destructive?.onPress?.();

    await waitFor(() => expect(mockDeleteAllLocalData).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(alerts.at(-1)?.title).toBe('Data deleted'));
    expect(alerts.at(-1)?.message).toContain('24 stored settings and history entries');
    expect(alerts.at(-1)?.message).toContain('1 local databases');
    expect(alerts.at(-1)?.message).not.toContain('Could not remove');
  });

  it('surfaces partial failures instead of claiming success', async () => {
    mockDeleteAllLocalData.mockResolvedValue({
      storageKeysRemoved: 3,
      secureStoreEntriesRemoved: 7,
      databasesRemoved: [],
      directoriesRemoved: [],
      failures: ['traffic-history.db: database is locked'],
    });
    const alerts: { title: string; message?: string; buttons?: AlertButton[] }[] = [];
    jest
      .spyOn(Alert, 'alert')
      .mockImplementation((title, message, buttons) =>
        alerts.push({ title, message: message ?? undefined, buttons }),
      );

    const screen = render(<SettingsContent only={['privacy']} />);
    fireEvent.press(screen.getByLabelText('Delete my data'));
    expect(alerts[0]?.title).toBe('Delete all local data?');

    alerts[0]?.buttons?.find((button) => button.style === 'destructive')?.onPress?.();

    await waitFor(() => expect(alerts.at(-1)?.title).toBe('Data deleted'));
    expect(alerts.at(-1)?.message).toContain('Could not remove:');
    expect(alerts.at(-1)?.message).toContain('traffic-history.db: database is locked');
  });
});
