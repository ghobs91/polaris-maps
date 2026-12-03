import { act, renderHook } from '@testing-library/react-native';
import type { LayoutChangeEvent } from 'react-native';

import { useMeasurableLayout } from '../../src/hooks/useMeasurableLayout';

function layout(width: number, height: number): LayoutChangeEvent {
  return {
    nativeEvent: {
      layout: { x: 0, y: 0, width, height },
    },
  } as LayoutChangeEvent;
}

describe('useMeasurableLayout', () => {
  it('starts unmeasured so a native map is not created at 0x0', () => {
    const { result } = renderHook(() => useMeasurableLayout());

    expect(result.current.isMeasurable).toBe(false);
  });

  it('stays unmeasured while the container is laid out empty', () => {
    const { result } = renderHook(() => useMeasurableLayout());

    act(() => result.current.onLayout(layout(0, 0)));
    expect(result.current.isMeasurable).toBe(false);

    // A collapsed one-axis frame (e.g. a hidden tab screen) is still unusable.
    act(() => result.current.onLayout(layout(390, 0)));
    expect(result.current.isMeasurable).toBe(false);
  });

  it('becomes measurable once the container has a real frame', () => {
    const { result } = renderHook(() => useMeasurableLayout());

    act(() => result.current.onLayout(layout(0, 0)));
    expect(result.current.isMeasurable).toBe(false);

    act(() => result.current.onLayout(layout(390, 700)));
    expect(result.current.isMeasurable).toBe(true);
  });

  it('keeps a stable onLayout identity across re-layouts', () => {
    const { result } = renderHook(() => useMeasurableLayout());
    const first = result.current.onLayout;

    act(() => result.current.onLayout(layout(390, 700)));

    expect(result.current.onLayout).toBe(first);
  });
});
