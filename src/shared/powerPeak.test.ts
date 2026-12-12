import { afterEach, describe, expect, it } from "vitest";
import { formatPeakWatts, notePowerPeak, powerPeakPercent, powerPeakWatts, resetPowerPeaks } from "./powerPeak";

afterEach(resetPowerPeaks);

describe("power peak-hold scale", () => {
  it("keeps the highest reading and ignores lower ones", () => {
    expect(powerPeakWatts("studio", "gpu")).toBe(0);
    notePowerPeak("studio", "gpu", 96.4);
    expect(notePowerPeak("studio", "gpu", 108));
    notePowerPeak("studio", "gpu", 74.2);
    expect(powerPeakWatts("studio", "gpu")).toBe(108);
    // Meters and units are independent.
    expect(powerPeakWatts("studio", "cpu")).toBe(0);
    expect(powerPeakWatts("other", "gpu")).toBe(0);
  });

  it("ignores readings that are not usable numbers", () => {
    notePowerPeak("studio", "gpu", 50);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -4]) notePowerPeak("studio", "gpu", bad);
    expect(powerPeakWatts("studio", "gpu")).toBe(50);
  });

  it("fills the bar against the peak, stays inside 0–100 and never divides by zero", () => {
    expect(powerPeakPercent(27, 108)).toBe(25);
    expect(powerPeakPercent(108, 108)).toBe(100);
    expect(powerPeakPercent(130, 108)).toBe(100);
    expect(powerPeakPercent(2.4, 9)).toBe(27);
    expect(powerPeakPercent(0, 108)).toBe(0);
    expect(powerPeakPercent(4, 0)).toBe(0);
    expect(powerPeakPercent(Number.NaN, 10)).toBe(0);
  });

  it("labels a peak at the precision of its size", () => {
    expect(formatPeakWatts(108.4)).toBe("108");
    expect(formatPeakWatts(9.5)).toBe("9.5");
    expect(formatPeakWatts(2.4)).toBe("2.4");
    expect(formatPeakWatts(8)).toBe("8");
  });
});
