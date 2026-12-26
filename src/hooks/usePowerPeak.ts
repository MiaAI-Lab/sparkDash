import { useEffect } from "react";
import { notePowerPeak, powerPeakWatts, type PowerMeter } from "../shared/powerPeak";

/**
 * Peak-hold scale for one power meter (see shared/powerPeak.ts).
 *
 * Records the current reading after the commit and returns the highest seen,
 * never below the reading itself: the first sample fills the bar instead of
 * dividing by an unknown peak. Every view of the same unit reads the same
 * store, so the Overview card and the unit page agree.
 */
export function usePowerPeak(sparkId: string, meter: PowerMeter, watts: number): number {
  useEffect(() => {
    notePowerPeak(sparkId, meter, watts);
  }, [sparkId, meter, watts]);
  const reading = Number.isFinite(watts) && watts > 0 ? watts : 0;
  return Math.max(powerPeakWatts(sparkId, meter), reading);
}
