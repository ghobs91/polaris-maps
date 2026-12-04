import React from 'react';
import { fireEvent, render } from '@testing-library/react-native';

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

// `react-native-reanimated/mock` still loads the native module (loadUnpackers),
// so stub the handful of APIs BottomSheet actually calls.
jest.mock('react-native-reanimated', () => {
  const mockReact = jest.requireActual('react') as typeof React;
  const { View } = jest.requireActual('react-native');
  const AnimatedView = ({ children, ...props }: { children?: React.ReactNode }) =>
    mockReact.createElement(View, props, children);
  return {
    __esModule: true,
    default: { View: AnimatedView, Text: AnimatedView },
    Extrapolation: { CLAMP: 'clamp', EXTEND: 'extend', IDENTITY: 'identity' },
    interpolate: () => 0,
    runOnJS: (fn: unknown) => fn,
    useAnimatedStyle: () => ({}),
    useSharedValue: (value: unknown) => ({ value }),
    withSpring: (value: unknown) => value,
    withTiming: (value: unknown) => value,
  };
});

// Settings now mounts the blocked-reviewers sheet, which uses gesture-handler
// and reanimated; neither has a native side under Jest.
jest.mock('react-native-gesture-handler', () => {
  // Every builder method in the gesture API returns the gesture, so a chainable
  // stub is enough for a sheet that is never actually dragged in a test.
  const chainable = (): unknown => new Proxy({}, { get: () => () => chainable() });
  return {
    GestureDetector: ({ children }: { children: React.ReactNode }) => children,
    Gesture: new Proxy({}, { get: () => () => chainable() }),
  };
});

jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
  // Settings sections refresh on focus; in a bare render there is no navigator.
  useFocusEffect: (callback: () => void) => {
    const { useEffect } = jest.requireActual('react') as typeof React;
    useEffect(callback, [callback]);
  },
}));

jest.mock('../../src/services/regions/regionRepository', () => ({
  getDownloadedRegions: jest.fn().mockResolvedValue([]),
}));

jest.mock('@expo/vector-icons', () => ({
  Ionicons: () => null,
  MaterialCommunityIcons: () => null,
}));

// The full palette, not a hand-picked subset: the blocked-reviewers sheet and
// its glass background read tokens the old stub never defined.
jest.mock('../../src/contexts/ThemeContext', () => {
  const { colors } = jest.requireActual('../../src/constants/theme') as {
    colors: Record<string, unknown>;
  };
  return { useTheme: () => ({ isDark: false, colors }) };
});

jest.mock('../../src/services/places/placeDetailCache', () => ({
  clearPlaceDetailCache: jest.fn().mockResolvedValue(undefined),
  countPlaceDetailCache: jest.fn().mockResolvedValue(0),
}));

const mockBskyLogin = jest.fn().mockResolvedValue(undefined);
jest.mock('../../src/stores/atprotoAuthStore', () => ({
  useAtprotoAuthStore: (selector: (s: unknown) => unknown) =>
    selector({
      session: null,
      error: null,
      isLoading: false,
      login: mockBskyLogin,
      logout: jest.fn(),
    }),
}));

jest.mock('../../src/stores/osmAuthStore', () => ({
  useOsmAuthStore: (selector: (s: unknown) => unknown) =>
    selector({
      user: null,
      accessToken: null,
      isLoggingIn: false,
      login: jest.fn(),
      logout: jest.fn(),
    }),
}));

jest.mock('../../src/stores/settingsStore', () => ({
  useSettingsStore: (selector: (s: unknown) => unknown) =>
    selector({
      permissions: {},
      themeMode: 'system',
      useMetric: false,
      voiceGuidanceEnabled: false,
      routePreferences: { avoidTolls: false, avoidHighways: false, avoidFerries: false },
      streetView: {
        enabled: false,
        consentAccepted: false,
        autoStart: false,
        autoStartPromptAnswered: false,
        mode: 'standard',
        wifiOnly: true,
        autoUpload: false,
        maxStorageBytes: 2 * 1024 * 1024 * 1024,
        mapillaryUsername: null,
      },
      dashCam: {
        enabled: true,
        clipSeconds: 60,
        maxMinutes: 60,
        maxBytes: 2 * 1024 * 1024 * 1024,
      },
      setPermissions: jest.fn(),
      setRoutePreferences: jest.fn(),
      setStreetView: jest.fn(),
      devMode: false,
      setDevMode: jest.fn(),
      setDashCam: jest.fn(),
      setThemeMode: jest.fn(),
      setUseMetric: jest.fn(),
      setVoiceGuidanceEnabled: jest.fn(),
    }),
}));

jest.mock('../../src/components/common', () => {
  const mockReact = jest.requireActual('react') as typeof React;
  const { Pressable, Text, View } = jest.requireActual('react-native');
  return {
    Button: ({
      title,
      onPress,
      disabled,
    }: {
      title: string;
      onPress: () => void;
      disabled?: boolean;
    }) =>
      mockReact.createElement(
        Pressable,
        { onPress, disabled, accessibilityLabel: title },
        mockReact.createElement(Text, null, title),
      ),
    SettingsGroup: ({ children }: { children: React.ReactNode }) =>
      mockReact.createElement(View, null, children),
    SettingsRow: () => null,
    SettingsChoiceRow: () => null,
    SFSymbol: () => null,
    SegmentedControl: () => null,
    Modal: ({ children }: { children: React.ReactNode }) =>
      mockReact.createElement(View, null, children),
  };
});

import { SettingsContent } from '../../src/components/settings/SettingsContent';

describe('SettingsContent Bluesky sign-in', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('starts the Bluesky OAuth flow without asking for a handle', () => {
    const screen = render(<SettingsContent />);

    expect(screen.queryByLabelText('Bluesky handle')).toBeNull();

    fireEvent.press(screen.getByLabelText('Sign in with Bluesky'));

    expect(mockBskyLogin).toHaveBeenCalledWith();
  });
});
