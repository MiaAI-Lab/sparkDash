import type { NasDrive, NasOptions, NasUps } from "../api/types";

/** Server defaults for NAS monitoring options (SparkConfig.nas / SparkSnapshot.nasOptions). */
export const DEFAULT_NAS_OPTIONS: NasOptions = {
  drivePollSeconds: null,
  smartctl: true,
  upsMonitoring: true,
  upsName: null,
  hddWarnC: 50,
  hddCriticalC: 55,
  ssdWarnC: 70,
  ssdCriticalC: 80,
  ssdLifeWarnPct: 10,
};

export const NAS_OPTION_LIMITS = {
  drivePollSeconds: { min: 15, max: 3600 },
  hddTempC: { min: 30, max: 80 },
  ssdTempC: { min: 40, max: 100 },
  ssdLifeWarnPct: { min: 1, max: 50 },
} as const;

export const UPS_NAME_RE = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*(@[A-Za-z0-9_.:-]+)?$/;

export interface NasOptionErrors {
  drivePollSeconds?: "range";
  upsName?: "format";
  hddWarnC?: "range";
  hddCriticalC?: "range";
  hddPair?: "order";
  ssdWarnC?: "range";
  ssdCriticalC?: "range";
  ssdPair?: "order";
  ssdLifeWarnPct?: "range";
}

/** Merge partial or absent NAS options with server defaults. */
export function resolveNasOptions(options?: Partial<NasOptions> | null): NasOptions {
  if (!options) return { ...DEFAULT_NAS_OPTIONS };
  return {
    drivePollSeconds: options.drivePollSeconds === undefined ? DEFAULT_NAS_OPTIONS.drivePollSeconds : options.drivePollSeconds,
    smartctl: options.smartctl ?? DEFAULT_NAS_OPTIONS.smartctl,
    upsMonitoring: options.upsMonitoring ?? DEFAULT_NAS_OPTIONS.upsMonitoring,
    upsName: options.upsName ?? DEFAULT_NAS_OPTIONS.upsName,
    hddWarnC: options.hddWarnC ?? DEFAULT_NAS_OPTIONS.hddWarnC,
    hddCriticalC: options.hddCriticalC ?? DEFAULT_NAS_OPTIONS.hddCriticalC,
    ssdWarnC: options.ssdWarnC ?? DEFAULT_NAS_OPTIONS.ssdWarnC,
    ssdCriticalC: options.ssdCriticalC ?? DEFAULT_NAS_OPTIONS.ssdCriticalC,
    ssdLifeWarnPct: options.ssdLifeWarnPct ?? DEFAULT_NAS_OPTIONS.ssdLifeWarnPct,
  };
}

function isIntInRange(value: unknown, min: number, max: number): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/** Validate NAS options against the server's 400 rejection rules. */
export function validateNasOptions(options?: Partial<NasOptions> | null): NasOptionErrors {
  const opts = resolveNasOptions(options);
  const errors: NasOptionErrors = {};
  if (
    opts.drivePollSeconds !== null &&
    !isIntInRange(opts.drivePollSeconds, NAS_OPTION_LIMITS.drivePollSeconds.min, NAS_OPTION_LIMITS.drivePollSeconds.max)
  ) {
    errors.drivePollSeconds = "range";
  }
  if (opts.upsName != null && opts.upsName !== "" && !UPS_NAME_RE.test(opts.upsName)) {
    errors.upsName = "format";
  }
  const hddWarnValid = isIntInRange(opts.hddWarnC, NAS_OPTION_LIMITS.hddTempC.min, NAS_OPTION_LIMITS.hddTempC.max);
  const hddCritValid = isIntInRange(opts.hddCriticalC, NAS_OPTION_LIMITS.hddTempC.min, NAS_OPTION_LIMITS.hddTempC.max);
  if (!hddWarnValid) errors.hddWarnC = "range";
  if (!hddCritValid) errors.hddCriticalC = "range";
  if (hddWarnValid && hddCritValid && opts.hddWarnC >= opts.hddCriticalC) {
    errors.hddPair = "order";
  }

  const ssdWarnValid = isIntInRange(opts.ssdWarnC, NAS_OPTION_LIMITS.ssdTempC.min, NAS_OPTION_LIMITS.ssdTempC.max);
  const ssdCritValid = isIntInRange(opts.ssdCriticalC, NAS_OPTION_LIMITS.ssdTempC.min, NAS_OPTION_LIMITS.ssdTempC.max);
  if (!ssdWarnValid) errors.ssdWarnC = "range";
  if (!ssdCritValid) errors.ssdCriticalC = "range";
  if (ssdWarnValid && ssdCritValid && opts.ssdWarnC >= opts.ssdCriticalC) {
    errors.ssdPair = "order";
  }

  if (!isIntInRange(opts.ssdLifeWarnPct, NAS_OPTION_LIMITS.ssdLifeWarnPct.min, NAS_OPTION_LIMITS.ssdLifeWarnPct.max)) {
    errors.ssdLifeWarnPct = "range";
  }
  return errors;
}

export function hasNasOptionErrors(options?: Partial<NasOptions> | null): boolean {
  return Object.keys(validateNasOptions(options)).length > 0;
}

export type UpsStatusKind = "offline" | "lowBattery" | "onBattery" | "bypass" | "onMains" | "unknown";

/**
 * Classify NUT UPS flags:
 * - OFF → offline (bad)
 * - LB → lowBattery (bad; even with OL, never "on battery" or "on mains")
 * - OB → onBattery (warn)
 * - BYPASS → bypass (warn)
 * - OL (only when none of offline/lowBattery/onBattery/bypass) → onMains (good)
 * - anything else → unknown (neutral)
 */
export function classifyUpsStatus(ups: Pick<NasUps, "status" | "offline" | "bypass" | "onBattery" | "lowBattery">): {
  kind: UpsStatusKind;
  tone: "good" | "warn" | "bad" | "neutral";
} {
  if (ups.offline) return { kind: "offline", tone: "bad" };
  if (ups.lowBattery) return { kind: "lowBattery", tone: "bad" };
  if (ups.onBattery) return { kind: "onBattery", tone: "warn" };
  if (ups.bypass) return { kind: "bypass", tone: "warn" };
  const tokens = (ups.status ?? "").trim().split(/\s+/).filter(Boolean);
  if (tokens.includes("OL")) return { kind: "onMains", tone: "good" };
  return { kind: "unknown", tone: "neutral" };
}

export function isFlashDrive(kind: NasDrive["kind"]): boolean {
  return kind === "ssd" || kind === "nvme";
}

/** Classify a drive temperature against HDD or flash thresholds. */
export function driveTempTone(
  temperatureC: number | null,
  kind: NasDrive["kind"],
  options?: Partial<NasOptions> | null
): "normal" | "warn" | "bad" {
  if (temperatureC == null) return "normal";
  const opts = resolveNasOptions(options);
  const flash = isFlashDrive(kind);
  const warnC = flash ? opts.ssdWarnC : opts.hddWarnC;
  const criticalC = flash ? opts.ssdCriticalC : opts.hddCriticalC;
  if (temperatureC >= criticalC) return "bad";
  if (temperatureC >= warnC) return "warn";
  return "normal";
}

export function celsiusToFahrenheit(c: number): number {
  return Math.round(((c * 9) / 5 + 32) * 10) / 10;
}

export function formatDriveTemp(c: number, unit: "celsius" | "fahrenheit"): string {
  return unit === "fahrenheit" ? `${celsiusToFahrenheit(c)}°F` : `${c}°C`;
}
