import { useCallback, useState } from 'react';
import type { LayoutChangeEvent } from 'react-native';

export interface MeasurableLayout {
  /** Attach to the container whose real size gates an expensive child. */
  onLayout: (event: LayoutChangeEvent) => void;
  /** True once the container has been laid out with a non-empty frame. */
  isMeasurable: boolean;
}

/**
 * Tracks whether a container has a real (non-zero) layout.
 *
 * Native map views must not be created at 0×0: MapLibre applies its initial
 * camera against the view frame, which throws from `mbgl::EdgeInsets` (NaN
 * padding math) when the frame is empty, and a map created while empty never
 * paints tiles once it grows. Screens that are mounted while hidden — a tab
 * screen that stays mounted off-screen, a route that is rendered behind a
 * sheet — report 0×0 on their first layout pass, so this hook lets the map be
 * mounted only after the container has a usable size.
 */
export function useMeasurableLayout(): MeasurableLayout {
  const [size, setSize] = useState({ width: 0, height: 0 });

  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setSize((previous) =>
      previous.width === width && previous.height === height ? previous : { width, height },
    );
  }, []);

  return { onLayout, isMeasurable: size.width > 0 && size.height > 0 };
}
