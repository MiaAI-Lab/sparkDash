/**
 * Pure helpers for the Temps page: range definitions and turning the server's
 * `gpu-history` arrays into drawable per-card temperature series (no React, no I/O).
 */
import type { GpuHistoryResponse } from "../../api/client";
import type { Pt } from "../SparkPage/chartMath";

export type TempsRange = "24h" | "7d";

export interface TempsRangeDef {
  id: TempsRange;
  ms: number;
}

export const TEMPS_RANGES: TempsRangeDef[] = [
  { id: "24h", ms: 24 * 3600_000 },
  { id: "7d", ms: 7 * 24 * 3600_000 },
];

/** The selected range id, or the default when the stored preference is unknown. */
export function parseTempsRange(raw: string | null): TempsRange {
  return TEMPS_RANGES.some((r) => r.id === raw) ? (raw as TempsRange) : "24h";
}

export interface TempSeries {
  key: string;
  label: string;
  /** Celsius readings parallel to the response's `t` array; null where the card had no reading. */
  c: Array<number | null>;
}

/**
 * One temperature series per card on a multi-GPU host, or a single aggregate series
 * otherwise (a single card IS the aggregate, so "GPU 0" would say nothing new).
 */
export function tempSeriesOf(resp: GpuHistoryResponse): TempSeries[] {
  if (resp.gpus && resp.gpus.length > 1) {
    return resp.gpus.map((g) => ({ key: `gpu${g.index}`, label: g.name || `GPU ${g.index}`, c: g.c }));
  }
  return [{ key: "agg", label: "GPU temperature", c: resp.c }];
}

/**
 * Fleet-average temperature from several units' histories. Each unit samples on its own clock,
 * so readings are aligned to `stepMs` buckets (a unit's last valid reading in a bucket wins) and each
 * bucket averages the units that had a reading there; a bucket where none did stays null.
 */
export function fleetAverageTemps(
  resps: readonly GpuHistoryResponse[],
  stepMs = 60_000
): { t: number[]; c: Array<number | null> } {
  const buckets = new Map<number, Array<number | null>>();
  resps.forEach((r, unit) => {
    r.t.forEach((at, i) => {
      const key = Math.floor(at / stepMs) * stepMs;
      let row = buckets.get(key);
      if (!row) buckets.set(key, (row = resps.map(() => null)));
      const v = r.c[i];
      if (v != null && Number.isFinite(v)) row[unit] = v;
    });
  });
  const t = [...buckets.keys()].sort((a, b) => a - b);
  const c = t.map((key) => {
    const vals = buckets.get(key)!.filter((v): v is number => v != null);
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  });
  return { t, c };
}

/** Pair timestamps with temperatures, dropping nulls so gaps become segment breaks. */
export function toPoints(t: readonly number[], c: ReadonlyArray<number | null>): Pt[] {
  const out: Pt[] = [];
  for (let i = 0; i < t.length; i++) {
    const v = c[i];
    if (v == null || !Number.isFinite(v)) continue;
    out.push({ at: t[i], value: v });
  }
  return out;
}

/** "−24 h" / "−7 d" style relative axis labels: [start, mid]; the page appends "now". */
export function tempsAxisLabels(windowMs: number): [string, string] {
  const fmt = (ms: number) => {
    const hours = ms / 3_600_000;
    if (hours >= 48) return `−${Math.round((hours / 24) * 10) / 10} d`;
    return `−${Math.round(hours)} h`;
  };
  return [fmt(windowMs), fmt(windowMs / 2)];
}
