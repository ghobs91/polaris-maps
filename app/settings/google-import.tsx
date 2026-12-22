import React from 'react';
import { Stack } from 'expo-router';

import { ErrorBoundary } from '../../src/components/common';
import { GoogleMapsImportFlow } from '../../src/components/settings/GoogleMapsImportFlow';

/**
 * One-time Google Maps migration: OAuth Data Portability (non-restricted
 * reviews scope) or local Takeout / CSV / GeoJSON fallback.
 */
export default function GoogleMapsImportScreen() {
  return (
    <ErrorBoundary>
      <Stack.Screen options={{ title: 'Import from Google Maps' }} />
      <GoogleMapsImportFlow />
    </ErrorBoundary>
  );
}
