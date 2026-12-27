import { useSyncExternalStore } from "react";
import type { SparkSnapshot } from "../api/types";
import { TimedRingBuffer, type TimedSample } from "./ringBuffer";

/**
 * Central metrics history store (idea #8b).
 *
 * Fed once per WebSocket snapshot by useSnapshot. Components read time-series
 * via `useMetricsHistory` / `useMetricsHistoryTail` — a single source of truth that:
 *   - survives Spark tab switches (history is no longer per-panel useState),
 *   - caps each series at HISTORY_MAX samples (8 h at the default 2 s poll),
 *   - lets future time-range charts read from one place,
 *   - keeps sparklines on a short tail (SPARKLINE_TAIL) so 84px charts stay readable.
 *
 * Also keeps the latest snapshot per spark (`getSpark` / `useSpark`) as the
 * selective-subscription seam (#8a).
 *
 * Overview collects samples even when no chart is open. Keep them in the ring
 * and build only the arrays a chart asks for. React's useSyncExternalStore needs
 * the same array on every read until that metric changes. A live update or a
 * backfill drops the cached views for that key before notifying subscribers.
 */

// History depth, configurable at build time. VITE_HISTORY_HOURS = wall-clock
// hours to retain (default 8 h at the 2 s WS poll ≈ 112 KB per series — the
// browser tab is the only thing that pays for it).
const SAMPLES_PER_HOUR = 1800; // 2 s poll
const HISTORY_HOURS = Number(import.meta.env.VITE_HISTORY_HOURS ?? 8) || 8;
export const HISTORY_MAX = Math.round(SAMPLES_PER_HOUR * HISTORY_HOURS);
/** Samples shown in inline sparklines (≈1 min at 2 s poll). Full series stays in HISTORY_MAX. */
export const SPARKLINE_TAIL = 30;

const history = new Map<string, TimedRingBuffer>(); // key: `${sparkId}:${metric}`
const historySamples = new Map<string, readonly TimedSample[]>();
const historyValues = new Map<string, readonly number[]>();
const historyTails = new Map<string, readonly number[]>();
const sparkMap = new Map<string, SparkSnapshot>();
const listeners = new Set<() => void>();

const EMPTY: readonly number[] = Object.freeze([] as number[]);

/**
 * Mean of a metric series over samples where the reading is > 0, or null when
 * there are no busy samples. Skipping zeros keeps idle/off phases from dragging
 * the average toward zero (a prefill that runs at 500 tok/s is "500", not 0.5).
 */
export function avgPositive(values: readonly number[]): number | null {
  let sum = 0;
  let count = 0;
  for (const v of values) {
    if (v > 0) {
      sum += v;
      count += 1;
    }
  }
  return count > 0 ? sum / count : null;
}

function notify() {
  for (const l of listeners) l();
}

export function subscribeMetrics(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function invalidateHistoryViews(key: string) {
  historySamples.delete(key);
  historyValues.delete(key);
  historyTails.delete(key);
}

function pushHistory(key: string, value: number, at: number) {
  let ring = history.get(key);
  if (!ring) {
    ring = new TimedRingBuffer(HISTORY_MAX);
    history.set(key, ring);
  }
  const last = ring.last();
  if (last && at < last.at) return;
  if (last && at === last.at) ring.replaceLast({ at, value });
  else ring.push({ at, value });
  ring.pruneBefore(at - HISTORY_HOURS * 3_600_000);
  invalidateHistoryViews(key);
}

/**
 * Merge older samples (fetched from the server) in front of what this tab has collected, so a freshly
 * opened page does not start empty. Only samples older than the first local one are added; live
 * ingestion carries on from there.
 */
export function backfillHistory(sparkId: string, metric: string, older: readonly TimedSample[]): void {
  if (older.length === 0) return;
  const key = `${sparkId}:${metric}`;
  const existing = getTimedHistory(key);
  const firstLocal = existing.length ? existing[0].at : Infinity;
  const prefix = older.filter((s) => s.at < firstLocal).sort((a, b) => a.at - b.at);
  if (prefix.length === 0) return;
  const ring = new TimedRingBuffer(HISTORY_MAX);
  let lastAt = -Infinity;
  for (const s of [...prefix, ...existing]) {
    if (s.at <= lastAt) continue;
    ring.push(s);
    lastAt = s.at;
  }
  history.set(key, ring);
  invalidateHistoryViews(key);
  notify();
}

function removeHistoryForSpark(sparkId: string) {
  const prefix = `${sparkId}:`;
  for (const key of history.keys()) {
    if (key.startsWith(prefix)) {
      history.delete(key);
      invalidateHistoryViews(key);
    }
  }
}

/** Ingest a full WS snapshot: update latest-per-spark + append history series. */
export function ingestSnapshots(sparks: SparkSnapshot[], at = Date.now()): void {
  const alive = new Set<string>();

  for (const s of sparks) {
    alive.add(s.id);
    sparkMap.set(s.id, s);
    if (!s.online) continue; // don't record zero-samples for offline hosts
    const m = s.metrics;
    if (m.gpu) {
      if (m.gpu.metricAvailability?.usage !== false) pushHistory(`${s.id}:gpu.usage`, m.gpu.usage, at);
      // Skip a missing or zero reading. A privileged Mac collector can supply a real one.
      if (m.gpu.metricAvailability?.temperature !== false && m.gpu.temperature != null && m.gpu.temperature > 0) {
        pushHistory(`${s.id}:gpu.temp`, m.gpu.temperature, at);
      }
      const draw = m.gpu.power?.draw;
      const limit = m.gpu.power?.limit;
      if (m.gpu.metricAvailability?.powerDraw !== false && m.gpu.metricAvailability?.powerLimit !== false && draw != null && limit != null && limit > 0) {
        pushHistory(`${s.id}:gpu.powerPct`, Math.min(100, (draw / limit) * 100), at);
      }
      // Per-card series for multi-GPU hosts (keyed by nvidia-smi index).
      if (Array.isArray(m.gpu.gpus) && m.gpu.gpus.length > 1) {
        for (const d of m.gpu.gpus) {
          if (d.metricAvailability?.usage !== false) pushHistory(`${s.id}:gpu.${d.index}.usage`, d.usage, at);
          if (d.metricAvailability?.temperature !== false) pushHistory(`${s.id}:gpu.${d.index}.temp`, d.temperature, at);
          if (d.metricAvailability?.powerDraw !== false && d.metricAvailability?.powerLimit !== false && d.power && d.power.limit > 0) {
            pushHistory(`${s.id}:gpu.${d.index}.powerPct`, Math.min(100, (d.power.draw / d.power.limit) * 100), at);
          }
        }
      }
    }
    if (m.cpu) {
      if (m.cpu.usageAvailable !== false) pushHistory(`${s.id}:cpu.usage`, m.cpu.usage, at);
      // Skip 0°C so a missing sensor does not draw a fake floor on the sparkline.
      if (m.cpu.temperature != null && m.cpu.temperature > 0) {
        pushHistory(`${s.id}:cpu.temp`, m.cpu.temperature, at);
      }
    }
    if (m.ram) {
      pushHistory(`${s.id}:ram.percentage`, m.ram.percentage, at);
    }
    if (Array.isArray(m.llm)) {
      // Zip with snapshot.llmPorts so multi-port LLM series key distinctly.
      const ports = s.llmPorts ?? [];
      for (let i = 0; i < m.llm.length; i++) {
        const llm = m.llm[i];
        const port = ports[i];
        const portKey = port != null ? `:${port}` : `:${i}`;
        // An unreadable poll is a gap in the trend, not a dip to zero.
        if (llm.measurementValid !== false) {
          pushHistory(`${s.id}:llm${portKey}.tps`, llm.completedDecodeTps ?? llm.generationTps, at);
          pushHistory(`${s.id}:llm${portKey}.prefill`, llm.completedPrefillTps ?? llm.prefillTps, at);
        }
        // TTFT is sparse: vLLM reports live TTFT only while serving. It is NOT
        // index-aligned with the tick-dense series above — that is fine because
        // the ttft series feeds only the busy-sample average badge, never the
        // overlaid chart (see LlmTrendChart).
        if (llm.ttftSeconds != null) {
          pushHistory(`${s.id}:llm${portKey}.ttft`, llm.ttftSeconds, at);
        }
        if (llm.cachedPrefillTps != null) {
          pushHistory(`${s.id}:llm${portKey}.prefillCached`, llm.cachedPrefillTps, at);
        }
        if (llm.uncachedPrefillTps != null) {
          pushHistory(`${s.id}:llm${portKey}.prefillUncached`, llm.uncachedPrefillTps, at);
        }
      }
    }
    if (m.comfy?.available) {
      pushHistory(`${s.id}:comfy.queue`, (m.comfy.queueRunning ?? 0) + (m.comfy.queuePending ?? 0), at);
    }
  }

  // Drop series for Sparks no longer in the registry (deleted / removed from WS).
  for (const id of [...sparkMap.keys()]) {
    if (!alive.has(id)) {
      sparkMap.delete(id);
      removeHistoryForSpark(id);
    }
  }

  // Always notify: sparkMap refs refresh every frame (online flips included),
  // even when no history sample was appended.
  notify();
}

/** Read the latest cached snapshot for a spark (subscribe via useSpark). */
export function getSpark(id: string): SparkSnapshot | undefined {
  return sparkMap.get(id);
}

/** @internal getSnapshot for useMetricsHistory — stable ref per key. */
function getHistory(key: string): readonly number[] {
  const cached = historyValues.get(key);
  if (cached) return cached;
  const samples = getTimedHistory(key);
  if (!samples.length) return EMPTY;
  const values = samples.map((sample) => sample.value);
  historyValues.set(key, values);
  return values;
}

const EMPTY_TIMED: readonly TimedSample[] = Object.freeze([] as TimedSample[]);

export type MetricSample = TimedSample;

export function getMetricHistorySamples(sparkId: string, metric: string): readonly TimedSample[] {
  return getTimedHistory(`${sparkId}:${metric}`);
}

function getTimedHistory(key: string): readonly TimedSample[] {
  const cached = historySamples.get(key);
  if (cached) return cached;
  const ring = history.get(key);
  if (!ring) return EMPTY_TIMED;
  const samples = ring.toArray();
  historySamples.set(key, samples);
  return samples;
}

function getHistoryTail(key: string): readonly number[] {
  const cached = historyTails.get(key);
  if (cached) return cached;
  const ring = history.get(key);
  if (!ring) return EMPTY;
  const tail = ring.tail(SPARKLINE_TAIL).map((sample) => sample.value);
  historyTails.set(key, tail);
  return tail;
}

/**
 * Subscribe to one metric's full history series for one spark (up to HISTORY_MAX).
 * Re-renders only when that specific (sparkId, metric) array ref changes.
 */
export function useMetricsHistory(sparkId: string, metric: string): readonly number[] {
  const key = `${sparkId}:${metric}`;
  return useSyncExternalStore(
    subscribeMetrics,
    () => getHistory(key),
    () => EMPTY
  );
}

export function useTimedMetricsHistory(sparkId: string, metric: string): readonly TimedSample[] {
  const key = `${sparkId}:${metric}`;
  return useSyncExternalStore(
    subscribeMetrics,
    () => getTimedHistory(key),
    () => EMPTY_TIMED
  );
}

/**
 * Last SPARKLINE_TAIL samples for inline sparklines. Prefer this over slicing
 * the full series in render. Reading a tail never copies the full history.
 */
export function useMetricsHistoryTail(sparkId: string, metric: string): readonly number[] {
  const key = `${sparkId}:${metric}`;
  return useSyncExternalStore(
    subscribeMetrics,
    () => getHistoryTail(key),
    () => EMPTY
  );
}

/**
 * Subscribe to one spark's latest snapshot. Re-renders when that spark's
 * cached object is replaced (every WS frame that includes it).
 */
export function useSpark(id: string): SparkSnapshot | undefined {
  return useSyncExternalStore(
    subscribeMetrics,
    () => sparkMap.get(id),
    () => undefined
  );
}

/** Clear all cached state — used on hard reload paths / tests. */
export function _resetStore(): void {
  history.clear();
  historySamples.clear();
  historyValues.clear();
  historyTails.clear();
  sparkMap.clear();
}
