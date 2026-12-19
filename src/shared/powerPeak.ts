/**
 * Peak-hold scale for power bars on hosts that publish no power limit.
 *
 * Apple Silicon reports CPU and GPU power (powermetrics) but no limit, so a
 * Mac's power bar cannot be drawn as draw / limit: the denominator is 0 and
 * the bar stays empty. Scaling against the highest draw this dashboard has
 * seen for that meter keeps the bar meaningful and animating without
 * inventing a hardware ceiling. It is a peak hold, not a limit, and the UI
 * says so wherever it is used.
 *
 * The store is module state, so every view of a unit (Overview card, unit
 * page) shares one scale for as long as the page is open.
 */

/** Which meter a peak belongs to. One per unit. */
export type PowerMeter = "gpu" | "cpu";

const peaks = new Map<string, number>();

function peakKey(sparkId: string, meter: PowerMeter): string {
  return `${sparkId}:${meter}`;
}

/** Record one reading and return the highest seen for that meter (W). */
export function notePowerPeak(sparkId: string, meter: PowerMeter, watts: number): number {
  const key = peakKey(sparkId, meter);
  const previous = peaks.get(key) ?? 0;
  const next = Number.isFinite(watts) && watts > previous ? watts : previous;
  if (next > previous) peaks.set(key, next);
  return next;
}

/** Highest reading recorded for that meter (W); 0 before the first sample. */
export function powerPeakWatts(sparkId: string, meter: PowerMeter): number {
  return peaks.get(peakKey(sparkId, meter)) ?? 0;
}

/** Bar fill (0–100) of a reading against a peak-hold scale. */
export function powerPeakPercent(watts: number, peak: number): number {
  if (!Number.isFinite(watts) || watts <= 0) return 0;
  if (!Number.isFinite(peak) || peak <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((watts / peak) * 100)));
}

/** A peak for a label: whole watts at 10 W and above, one decimal below. */
export function formatPeakWatts(watts: number): string {
  return watts >= 10 ? String(Math.round(watts)) : watts.toFixed(1).replace(/\.0$/, "");
}

/** Forget every peak (the dashboard's own lifetime is the scale's real scope). */
export function resetPowerPeaks(): void {
  peaks.clear();
}
