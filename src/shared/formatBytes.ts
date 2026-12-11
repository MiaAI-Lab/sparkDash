const K = 1024;

/** Network and disk throughput. 1024.0 of a unit rolls into the next unit. */
export function formatBytesPerSec(bps: number): string {
  const kb = bps / K;
  const mb = kb / K;
  const gb = mb / K;
  if (bps >= K * K * K || mb.toFixed(1) === "1024.0") return `${gb.toFixed(1)} GB/s`;
  if (bps >= K * K || kb.toFixed(1) === "1024.0") return `${mb.toFixed(1)} MB/s`;
  if (bps >= K) return `${kb.toFixed(1)} KB/s`;
  return `${bps} B/s`;
}

/** RAM and GPU memory. 1024 MB rolls into 1.0 GB. */
export function formatMb(mb: number): string {
  if (mb >= K || Math.round(mb) >= K) return `${(mb / K).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

/** Disk size. Whole gigabytes. 1024 MB rolls into 1 GB. */
export function formatGb(mb: number): string {
  if (mb >= K || Math.round(mb) >= K) return `${(mb / K).toFixed(0)} GB`;
  return `${Math.round(mb)} MB`;
}

/**
 * Disk size in the fewest characters that still carry a unit: whole MB, whole
 * GB below a terabyte, then TB to one decimal. Each side of a "used / total"
 * pair carries its own unit, so a 1.8 TB disk reads `816 GB / 1.8 TB` instead
 * of `816.4 / 1831.7 GB`, which no longer fits an Overview mini-stat.
 * 1024 GB rolls into 1.0 TB, the same way {@link formatMb} rolls MB into GB.
 */
export function formatDiskSize(mb: number): string {
  const gb = mb / K;
  if (Math.round(gb) >= K) return `${(gb / K).toFixed(1)} TB`;
  if (mb >= K || Math.round(mb) >= K) return `${Math.round(gb)} GB`;
  return `${Math.round(mb)} MB`;
}

const BYTE_UNITS = ["KB", "MB", "GB", "TB", "PB"] as const;

/**
 * Compact token counts for KV pool readings: 883552 → 884k, 6291456 → 6.3M.
 * Shared by the LLM panel's KV tile sub-line and the history KV chart corner,
 * so both surfaces print the same number for the same reading.
 */
export function formatKvTokens(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000) {
    const v = Math.round((n / 1_000_000) * 10) / 10;
    return `${Number.isInteger(v) ? v.toFixed(0) : v.toFixed(1)}M`;
  }
  if (abs >= 1000) {
    const v = abs >= 10_000 ? Math.round(n / 1000) : Math.round((n / 1000) * 10) / 10;
    return `${Number.isInteger(v) ? v.toFixed(0) : v.toFixed(1)}k`;
  }
  return Math.round(n).toLocaleString();
}

/**
 * Exact byte counts for file and folder sizes: `18 KB`, `512 MB`, `4.2 GB`, `1.3 TB`.
 * Units are 1024 apart like the rest of the dashboard. Whole numbers from 100 up, one decimal
 * below; 1023.95 of a unit rolls into the next unit instead of printing 1024.0.
 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "\u2014";
  if (bytes < K) return `${Math.round(bytes)} B`;
  let value = bytes / K;
  let unit = 0;
  const digits = (u: number, v: number) => (u === 0 || v >= 100 ? 0 : 1);
  while (unit < BYTE_UNITS.length - 1 && Number(value.toFixed(digits(unit, value))) >= K) {
    value /= K;
    unit += 1;
  }
  return `${value.toFixed(digits(unit, value))} ${BYTE_UNITS[unit]}`;
}

const DECIMAL_K = 1000;

/**
 * Decimal (SI, base-1000) byte counts for physical drive capacities as sold by
 * manufacturers: `4000787030016` → `4.0 TB`, `512110190592` → `512 GB`.
 */
export function formatBytesDecimal(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "\u2014";
  if (bytes < DECIMAL_K) return `${Math.round(bytes)} B`;
  let value = bytes / DECIMAL_K;
  let unit = 0;
  const digits = (u: number, v: number) => (u === 0 || v >= 100 ? 0 : 1);
  while (unit < BYTE_UNITS.length - 1 && Number(value.toFixed(digits(unit, value))) >= DECIMAL_K) {
    value /= DECIMAL_K;
    unit += 1;
  }
  return `${value.toFixed(digits(unit, value))} ${BYTE_UNITS[unit]}`;
}
