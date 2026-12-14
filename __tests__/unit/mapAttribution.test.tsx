/**
 * The map has to show the ODbL credit for the basemap, not only for imagery.
 *
 * MapLibre's own attribution control is disabled app-wide (`MapView.tsx`
 * `attributionEnabled={false}`), so this component is the only place a reviewer
 * or a mapper can see where the map data came from. The regression this guards
 * is the one that shipped: the pill rendered only in satellite mode, which left
 * the default vector basemap unattributed.
 */
import React from 'react';
import { fireEvent, render } from '@testing-library/react-native';

import { MapAttribution } from '../../src/components/map/MapAttribution';
import { BASEMAP_ATTRIBUTIONS } from '../../src/services/map/basemapSource';

describe('MapAttribution', () => {
  it('declares the ODbL credit for the vector basemap', () => {
    expect(BASEMAP_ATTRIBUTIONS.join(' ')).toMatch(/OpenStreetMap contributors/);
    expect(BASEMAP_ATTRIBUTIONS.join(' ')).toMatch(/ODbL/);
  });

  it('renders nothing when there is nothing to credit', () => {
    const { queryByLabelText } = render(<MapAttribution attributions={[]} />);
    expect(queryByLabelText('Map attribution')).toBeNull();
  });

  it('shows the basemap credit when the pill is opened', () => {
    const { getByLabelText, getByText } = render(
      <MapAttribution attributions={[...BASEMAP_ATTRIBUTIONS]} />,
    );

    fireEvent.press(getByLabelText('Map attribution'));

    expect(getByText('Map attribution')).toBeTruthy();
    expect(getByText(/© OpenStreetMap contributors \(ODbL\)/)).toBeTruthy();
    expect(getByText(/© OpenMapTiles/)).toBeTruthy();
  });

  it('lists imagery sources alongside the basemap credit', () => {
    const { getByLabelText, getByText } = render(
      <MapAttribution
        attributions={[...BASEMAP_ATTRIBUTIONS, '© EOX / Sentinel-2 cloudless']}
        latestScene={{ datetime: '2026-11-04T10:20:30Z', cloudCover: 3.5 } as never}
      />,
    );

    fireEvent.press(getByLabelText('Map attribution'));

    expect(getByText(/© EOX \/ Sentinel-2 cloudless/)).toBeTruthy();
    expect(getByText(/Latest Sentinel-2: 2026-11-04 · 3\.5% cloud/)).toBeTruthy();
  });
});
