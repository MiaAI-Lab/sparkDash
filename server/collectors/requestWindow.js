/**
 * Finished-request rate and 24 h ok/failed counts from an engine's cumulative /metrics
 * counters. Deltas go into 5-minute buckets kept in memory, so the 24 h counts cover only
 * what this server process has watched (at most 24 h).
 */

const BUCKET_MS = 5 * 60_000;
const WINDOW_MS = 24 * 3600_000;
/** Counters older than this are a gap, not one interval. */
const MAX_GAP_MS = 60_000;

const counter = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * Finished requests from a vLLM scrape: the `request_success_total` counter, one series per
 * `finished_reason`. Requests that finished as "abort" or "error" are failures, every other
 * reason is ok. Returns null when the series is absent (llama.cpp publishes no request counter).
 * Names are passed without the engine prefix: the readers are LlmProbe's `_getVllmMetric` and
 * `_getVllmMetricLabeled`, which add the prefix and return null for an absent series.
 * @param {string} body
 * @param {(body: string, name: string) => number|null} metric sums every series of a name
 * @param {(body: string, name: string, key: string, value: string) => number|null} metricLabeled
 */
export function vllmRequestCounters(body, metric, metricLabeled) {
  const name = "request_success_total";
  const finished = metric(body, name);
  if (finished == null) return null;
  const failed = ["abort", "error"].reduce(
    (n, reason) => n + (metricLabeled(body, name, "finished_reason", reason) ?? 0),
    0
  );
  return { ok: Math.max(0, finished - failed), failed };
}

export function createRequestWindow() {
  let prev = null;
  /** @type {Array<{ t: number, ok: number, failed: number }>} oldest first */
  const buckets = [];

  return {
    /**
     * One poll's cumulative counters (null when this scrape had none).
     * @returns {{ perSec: number|null, ok24h: number, failed24h: number } | null}
     */
    record(okTotal, failedTotal, atMs) {
      if (!counter(okTotal) || !counter(failedTotal)) {
        prev = null;
        return null;
      }
      let perSec = null;
      const dtMs = prev ? atMs - prev.at : 0;
      // First sample, a gap, or a restart (counters went down) seeds instead of counting.
      if (prev && dtMs > 0 && dtMs <= MAX_GAP_MS && okTotal >= prev.ok && failedTotal >= prev.failed) {
        const dOk = okTotal - prev.ok;
        const dFailed = failedTotal - prev.failed;
        perSec = Math.round(((dOk + dFailed) / (dtMs / 1000)) * 100) / 100;
        const t = Math.floor(atMs / BUCKET_MS) * BUCKET_MS;
        const last = buckets[buckets.length - 1];
        if (last && last.t === t) {
          last.ok += dOk;
          last.failed += dFailed;
        } else {
          buckets.push({ t, ok: dOk, failed: dFailed });
        }
      }
      prev = { ok: okTotal, failed: failedTotal, at: atMs };
      while (buckets.length && buckets[0].t <= atMs - WINDOW_MS) buckets.shift();
      let ok24h = 0;
      let failed24h = 0;
      for (const b of buckets) {
        ok24h += b.ok;
        failed24h += b.failed;
      }
      return { perSec, ok24h, failed24h };
    },
  };
}
