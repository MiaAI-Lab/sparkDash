/**
 * Desktop Mac system power floor from Apple's published idle measurements.
 *
 * Apple Silicon `powermetrics` reports only the CPU, GPU and ANE power rails.
 * It does not count memory, storage, networking, fans or the power supply's
 * own losses, so an idle Mac Studio reads about 0 W on those rails while the
 * machine still pulls real power at the wall. Apple publishes a wall-measured idle figure
 * for each desktop model, so this module adds that floor under the measured
 * package when the firmware identifier (`hw.model`) is a listed desktop.
 *
 * Apple's measurement conditions (same on all three pages below): "Idle"
 * reflects the power used with only Finder open under the default power
 * management settings, with no external peripherals attached; the figure is
 * measured at the wall and therefore includes power-supply losses. Ambient
 * temperature was 20.2 °C for the Mac Studio and Mac mini rows and 22.2 °C
 * for the Mac Pro rows.
 *
 * Sources:
 *   Mac mini  — https://support.apple.com/en-us/103253 (published Sep 21, 2026)
 *   Mac Studio — https://support.apple.com/en-us/102027 (published Sep 21, 2026)
 *   Mac Pro   — https://support.apple.com/en-us/102839 (published Nov 30, 2023)
 *
 * Laptops, iMacs and unlisted desktops get no floor: their reading stays the
 * measured rails alone. A wall meter replaces this estimate.
 */

/**
 * Apple's published idle wall draw in watts, keyed by firmware identifier
 * (`hw.model`). The same chip can idle very differently in two enclosures
 * (a Mac Pro 2023 with M2 Ultra idles at 49 W, a Mac Studio with M2 Ultra at
 * 10 W), so the key is the model, never the chip.
 */
const APPLE_DESKTOP_IDLE_W = {
  // Mac mini — https://support.apple.com/en-us/103253
  "Macmini9,1": 6.8, // Mac mini (M1, 2020)
  "Mac14,3": 7, // Mac mini (M2, 2023)
  "Mac14,12": 7, // Mac mini (M2 Pro, 2023)
  "Mac16,10": 4, // Mac mini (M4, 2024)
  "Mac16,11": 5, // Mac mini (M4 Pro, 2024)
  "Mac17,16": 6, // Mac mini (M5 Pro, 2026)
  "Mac18,5": 4, // Mac mini (M6, 2026)
  // Mac Studio — https://support.apple.com/en-us/102027
  "Mac13,1": 11, // Mac Studio (M1 Max, 2022)
  "Mac13,2": 13, // Mac Studio (M1 Ultra, 2022)
  "Mac14,13": 9, // Mac Studio (M2 Max, 2023)
  "Mac14,14": 10, // Mac Studio (M2 Ultra, 2023)
  "Mac15,14": 9, // Mac Studio (M3 Ultra, 2025)
  "Mac16,9": 6, // Mac Studio (M4 Max, 2025)
  "Mac17,14": 7, // Mac Studio (M5 Max, 2026)
  "Mac17,15": 9, // Mac Studio (M5 Ultra, 2026)
  // Mac Pro — https://support.apple.com/en-us/102839
  // M2 Ultra, 192 GB / 8 TB configuration; Apple's 64 GB / 1 TB row lists 47 W.
  "Mac14,8": 49, // Mac Pro (2023)
};

/**
 * Share of Apple's idle wall figure already spent by the SoC's own idle draw.
 * powermetrics measures the package, so adding the idle figure on top of the
 * measured rails counts the SoC twice by roughly this much; the measured
 * package is added net of it.
 */
const SOC_IDLE_SHARE_W = 2.5;

function round1(n) {
  return Math.round(n * 10) / 10;
}

/**
 * Estimate a desktop Mac's wall draw from its measured package power.
 * Returns `{ watts, source: "apple-idle" }` for a listed desktop model with a
 * usable package reading, else null (the caller keeps the rails alone).
 *
 * @param {{ model?: string, packageW?: number }} [input] `model` is `hw.model`;
 *   `packageW` is powermetrics' combined CPU + GPU + ANE power in watts.
 */
export function estimateSystemPowerW({ model, packageW } = {}) {
  if (typeof packageW !== "number" || !Number.isFinite(packageW) || packageW < 0) return null;
  const key = typeof model === "string" ? model.trim() : "";
  if (!Object.hasOwn(APPLE_DESKTOP_IDLE_W, key)) return null;
  return {
    watts: round1(APPLE_DESKTOP_IDLE_W[key] + Math.max(0, packageW - SOC_IDLE_SHARE_W)),
    source: "apple-idle",
  };
}
