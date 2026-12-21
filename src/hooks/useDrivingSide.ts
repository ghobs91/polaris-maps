import { useEffect, useRef, useState } from 'react';
import { useNavigationTrackingStore } from '../stores/navigationTrackingStore';
import { drivingSideForPosition } from '../services/divisions/overtureDivisions';
import type { DrivingSide } from '../models/drivingSide';

/**
 * Side of the road for the active trip, from the Overture divisions country
 * polygons + `norms.driving_side` shipped in the region pack.
 *
 * Resolved once per trip from the current position. Returns null until known
 * or when no pack covers the car; callers keep the right-hand default in that
 * case. The lookup is offline and cheap, but resolving per fix would re-query
 * SQLite on every GPS update for a value that cannot change mid-trip.
 */
export function useDrivingSide(enabled: boolean): DrivingSide | null {
  const [side, setSide] = useState<DrivingSide | null>(null);
  const navPosition = useNavigationTrackingStore((s) => s.navPosition);
  const resolvedRef = useRef(false);

  useEffect(() => {
    if (!enabled) {
      resolvedRef.current = false;
      setSide(null);
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !navPosition || resolvedRef.current) return;
    resolvedRef.current = true;
    const [lng, lat] = navPosition;
    let cancelled = false;
    void drivingSideForPosition(lat, lng)
      .then((result) => {
        if (!cancelled) setSide(result);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [enabled, navPosition]);

  return side;
}
