/**
 * The downsampled tiers of UnitHistory: fixed-size rings of 1-minute and
 * 15-minute buckets, the way Netdata (and RRDtool before it) trades resolution
 * for reach. Both tiers are fed straight from the samples (not rolled up from
 * one another), so every bucket's avg / max / min is exact.
 *
 *   1m    1-minute buckets    last 48 h
 *   15m   15-minute buckets   last 30 days
 *
 * A bucket keeps avg, max, the sample count and the min per series — the min
 * used to be kept only where the low point hurts (memory headroom), but every
 * chart now draws its band from the bucket's lowest-to-highest range, so every
 * series keeps one. A value the unit did not report is never stored, so the
 * charts show a gap.
 *
 * A bucket also keeps its median (`p50`) when it can: UnitHistory accumulates
 * the raw samples of the open bucket in memory, folds the exact median into the
 * bucket's stat when the bucket closes (and answers it for the still-open
 * bucket), and coarsening merges child medians weighted by the samples each
 * was computed over. For `genTps` and `prefillTps` the median AND the minimum
 * run over the active samples only (> 0, the same population as
 * `activeSum`/`activeCount`), so a bucket that mixed idle polls with real work
 * keeps its line and band floor at actual serving rates instead of being
 * dragged to zero by the idle polls; an all-idle bucket carries no active min
 * or median and the chart falls back to the bucket's average (0).
 *
 * Slot = bucket index modulo the ring length, so memory is fixed per series
 * once it exists: 2 tiers × 2,880 slots × (4 + 4 + 2 bytes) ≈ 58 KB, plus 46 KB
 * of bucket times per unit. Every series now also carries a min (4 bytes) and a
 * median with its sample weight (4 + 4 bytes): 2 tiers × 2,880 × 12 bytes ≈
 * 69 KB per series per unit. genTps and prefillTps also keep an Int32
 * active-sample count: 2 tiers × 2,880 × 4 bytes ≈ 23 KB each per LLM endpoint.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** The bucket tiers, finest first. `name` is the key in the persisted file. */
export const BUCKET_TIERS = Object.freeze([
  Object.freeze({ name: "1m", stepMs: MINUTE_MS, retentionMs: 48 * HOUR_MS }),
  Object.freeze({ name: "15m", stepMs: 15 * MINUTE_MS, retentionMs: 30 * DAY_MS }),
]);

/**
 * Query ranges: which tier answers, and the step of the points returned. The
 * step coarsens a tier's buckets (weighted merge, same math as the buckets) so
 * a response stays at or under ~500 points per series. Steps are fixed per
 * range, so the grid does not shift between polls. There is no raw tier for
 * these series (see UnitHistory), so 1h is sixty 1-minute buckets.
 */
export const HISTORY_RANGES = Object.freeze({
  "1h": Object.freeze({ spanMs: HOUR_MS, tier: 0, stepMs: MINUTE_MS }),
  "6h": Object.freeze({ spanMs: 6 * HOUR_MS, tier: 0, stepMs: MINUTE_MS }),
  "24h": Object.freeze({ spanMs: DAY_MS, tier: 0, stepMs: 3 * MINUTE_MS }),
  "7d": Object.freeze({ spanMs: 7 * DAY_MS, tier: 1, stepMs: 30 * MINUTE_MS }),
  "30d": Object.freeze({ spanMs: 30 * DAY_MS, tier: 1, stepMs: 90 * MINUTE_MS }),
});

/** Unit-level series. Memory is in MB, network in bytes/s, GPU power in W. */
export const UNIT_SERIES = Object.freeze([
  "gpuUtil",
  "gpuTemp",
  "gpuPower",
  "memUsedMB",
  "memFreeMB",
  "memAvailableMB",
  "memGpuMB",
  "memSysMB",
  "cpuUtil",
  "cpuTemp",
  "ramUsedMB",
  "netRx",
  "netTx",
]);

/**
 * Per LLM endpoint, persisted raw inputs only: live gauges (rates, queue, state
 * flags, cache/KV/device) and per-sample counter deltas. Missing stays absent.
 * Derived request-time series (see LLM_DERIVED_SERIES) are computed at query
 * time, so they never take disk space.
 */
export const LLM_SERIES = Object.freeze([
  "genTps",
  "prefillTps",
  "kvUsage",
  "perStreamTps",
  "requestsRunning",
  "requestsWaiting",
  "slotsTotal",
  "prefillActive",
  "decodeActive",
  "cacheHitRate",
  "mtpAcceptance",
  "prefillProgress",
  "generationProgress",
  "deviceMemory",
  "prefillSeconds",
  "prefillCount",
  "decodeSeconds",
  "decodeCount",
  "ttftTime",
  "ttftCount",
  "latencyTime",
  "latencyCount",
  "tpotTime",
  "tpotCount",
  "preemptions",
  "promptTokens",
  "cachedTokens",
  "genTokens",
  "decodeRounds",
]);

/** Request-time series derived from persisted raw inputs when a range is queried. */
export const LLM_DERIVED_SERIES = Object.freeze([
  "queued",
  "idle",
  "decodeEfficiency",
  "queueWait",
  "prefillShare",
  "overheadSeconds",
]);

/**
 * LLM endpoints get their own coarser tiers, separate from the unit tiers: a
 * 5-minute bucket for 24 h and a 1-hour bucket for 30 d. With 29 raw series per
 * endpoint that is ~0.3 MB on disk, instead of ~1.7 MB in the shared tiers.
 */
export const LLM_BUCKET_TIERS = Object.freeze([
  Object.freeze({ name: "5m", stepMs: 5 * MINUTE_MS, retentionMs: 24 * HOUR_MS }),
  Object.freeze({ name: "1h", stepMs: HOUR_MS, retentionMs: 30 * DAY_MS }),
]);

/** Query ranges for the LLM tiers. The unit tiers keep their own HISTORY_RANGES. */
export const LLM_HISTORY_RANGES = Object.freeze({
  "1h": Object.freeze({ spanMs: HOUR_MS, tier: 0, stepMs: 5 * MINUTE_MS }),
  "6h": Object.freeze({ spanMs: 6 * HOUR_MS, tier: 0, stepMs: 5 * MINUTE_MS }),
  "24h": Object.freeze({ spanMs: DAY_MS, tier: 0, stepMs: 5 * MINUTE_MS }),
  "7d": Object.freeze({ spanMs: 7 * DAY_MS, tier: 1, stepMs: HOUR_MS }),
  "30d": Object.freeze({ spanMs: 30 * DAY_MS, tier: 1, stepMs: 2 * HOUR_MS }),
});

const UNIT_SERIES_SET = new Set(UNIT_SERIES);
const LLM_SERIES_SET = new Set(LLM_SERIES);
const LLM_KEY_RE = /^llm:(\d{1,5}):([A-Za-z]+)$/;
const MAX_COUNT = 65_535;

/** Internal key for one endpoint's series: `llm:<port>:<name>`. */
export function llmKey(port, name) {
  return `llm:${port}:${name}`;
}

/** `{ port, name }` for an LLM key, or null for a unit-level key. */
export function parseLlmKey(key) {
  const m = LLM_KEY_RE.exec(key);
  if (!m || !LLM_SERIES_SET.has(m[2])) return null;
  return { port: Number(m[1]), name: m[2] };
}

export function isKnownKey(key) {
  return UNIT_SERIES_SET.has(key) || parseLlmKey(key) !== null;
}

export function keepsActiveCount(key) {
  const name = parseLlmKey(key)?.name;
  return name === "genTps" || name === "prefillTps";
}

export const finite = (v) => typeof v === "number" && Number.isFinite(v);

/**
 * The median of one bucket's samples, and the number of samples it ran over:
 * `{ p50, w }`, or null with nothing to take a median of. For `genTps` and
 * `prefillTps` the population is the active samples (> 0, matching
 * `activeCount`), so idleness moves the band's floor, not the line; an
 * all-idle bucket has no active median and the chart falls back to the
 * bucket's average (0).
 */
export function p50Of(values, key) {
  const sampled = key && keepsActiveCount(key) ? values.filter((v) => v > 0) : values;
  if (sampled.length === 0) return null;
  const sorted = [...sampled].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const p50 = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return { p50, w: sampled.length };
}

/** A running aggregate of one value: sum (not avg) so merges stay exact. */
export function statOf(value, key) {
  const stat = { sum: value, max: value, min: value, n: 1 };
  // Idle zeroes contribute nothing to the sum, so a count alone tracks active
  // throughput. A negative reading cannot use that identity.
  if (key && value >= 0 && keepsActiveCount(key)) {
    stat.activeCount = value > 0 ? 1 : 0;
    // The low runs over the active samples only: an idle poll has no serving
    // rate, so it must not drag the band's floor to zero. Infinity means "no
    // active sample yet"; Math.min keeps it out of the way, and statOut omits
    // a non-finite min so the chart falls back to its line.
    stat.min = value > 0 ? value : Infinity;
  }
  return stat;
}

/** Fold `add` into `into` (weighted by sample count). A median merges as the
 * sample-weighted mean of the medians that reported one, so a coarsened bucket
 * keeps a representative center; buckets without a median (legacy data) leave
 * whatever the other side carries untouched. */
export function mergeStat(into, add) {
  if (!into) return { ...add };
  into.sum += add.sum;
  into.max = Math.max(into.max, add.max);
  into.min = Math.min(into.min, add.min);
  into.n += add.n;
  if (into.activeCount != null && add.activeCount != null) into.activeCount += add.activeCount;
  else delete into.activeCount;
  if (add.p50 != null && add.p50w > 0) {
    if (into.p50 != null && into.p50w > 0) {
      into.p50 = (into.p50 * into.p50w + add.p50 * add.p50w) / (into.p50w + add.p50w);
      into.p50w += add.p50w;
    } else {
      into.p50 = add.p50;
      into.p50w = add.p50w;
    }
  }
  return into;
}

export function addToStats(stats, key, stat) {
  stats.set(key, mergeStat(stats.get(key), stat));
}

/** Round for transport and storage: whole numbers from 100, else 2 decimals (4 below 1). */
export function round(v) {
  const a = Math.abs(v);
  if (a >= 100) return Math.round(v);
  if (a >= 1) return Math.round(v * 100) / 100;
  return Math.round(v * 10_000) / 10_000;
}

/**
 * Fixed-size ring of closed buckets for one tier. A slot whose stored time is
 * not the bucket being written is reclaimed. Columns are allocated per series
 * on first use.
 */
export class BucketRing {
  constructor(stepMs, retentionMs) {
    this.stepMs = stepMs;
    this.retentionMs = retentionMs;
    this.slots = Math.ceil(retentionMs / stepMs);
    this.times = new Float64Array(this.slots).fill(NaN);
    /** key → { avg, max, min, p50, p50w, n } typed arrays */
    this.cols = new Map();
  }

  _slot(t) {
    const k = Math.floor(t / this.stepMs) % this.slots;
    return k < 0 ? k + this.slots : k;
  }

  _col(key) {
    let col = this.cols.get(key);
    if (!col) {
      col = {
        avg: new Float32Array(this.slots),
        max: new Float32Array(this.slots),
        min: new Float32Array(this.slots),
        p50: new Float32Array(this.slots),
        p50w: new Int32Array(this.slots),
        n: new Uint16Array(this.slots),
        activeCount: keepsActiveCount(key) ? new Int32Array(this.slots) : null,
      };
      this.cols.set(key, col);
    }
    return col;
  }

  /** Store (or merge into) the bucket starting at `t`. */
  put(t, stats) {
    const i = this._slot(t);
    if (this.times[i] !== t) {
      this.times[i] = t;
      for (const col of this.cols.values()) col.n[i] = 0;
    }
    for (const [key, s] of stats) {
      if (!(s.n > 0)) continue;
      const col = this._col(key);
      const prev = col.n[i] > 0 ? this._stat(col, i) : null;
      const next = prev ? mergeStat(prev, s) : s;
      col.avg[i] = next.sum / next.n;
      col.max[i] = next.max;
      col.min[i] = next.min;
      col.p50[i] = next.p50 ?? 0;
      col.p50w[i] = next.p50w ?? 0;
      col.n[i] = Math.min(MAX_COUNT, next.n);
      if (col.activeCount) col.activeCount[i] = next.activeCount ?? -1;
    }
  }

  _stat(col, i) {
    const n = col.n[i];
    const avg = col.avg[i];
    const stat = { sum: avg * n, max: col.max[i], min: col.min[i], n };
    if (col.p50w[i] > 0) {
      stat.p50 = col.p50[i];
      stat.p50w = col.p50w[i];
    }
    if (col.activeCount && col.activeCount[i] >= 0) stat.activeCount = col.activeCount[i];
    return stat;
  }

  /** Closed buckets with t ≥ fromMs, oldest first: [{ t, stats: Map }]. */
  entries(fromMs) {
    const out = [];
    for (let i = 0; i < this.slots; i++) {
      const t = this.times[i];
      if (!(t >= fromMs)) continue;
      const stats = new Map();
      for (const [key, col] of this.cols) {
        if (col.n[i] > 0) stats.set(key, this._stat(col, i));
      }
      if (stats.size > 0) out.push({ t, stats });
    }
    return out.sort((a, b) => a.t - b.t);
  }

  /**
   * Columnar form of the buckets with t ≥ fromMs, `open` (the bucket still
   * filling) merged in: { t: [...], series: { key: { avg, max, min, p50?, n } } },
   * arrays aligned with t, null / 0 where a series has no samples. Reads the
   * typed arrays directly — no per-bucket objects — because a large fleet
   * serializes a few hundred thousand buckets per save. The p50 column is
   * omitted entirely when the tier has no median for the series (legacy data),
   * so old files stay compact and new readers tolerate their absence.
   */
  columns(fromMs, open) {
    const rows = [];
    for (let i = 0; i < this.slots; i++) {
      if (this.times[i] >= fromMs) rows.push({ t: this.times[i], slot: i });
    }
    const openT = open && open.t >= fromMs && open.stats.size > 0 ? open.t : null;
    if (openT !== null && !rows.some((r) => r.t === openT)) rows.push({ t: openT, slot: -1 });
    rows.sort((a, b) => a.t - b.t);
    const keys = new Set(this.cols.keys());
    if (openT !== null) for (const key of open.stats.keys()) keys.add(key);
    const series = Object.create(null);
    for (const key of [...keys].sort()) {
      const col = this.cols.get(key);
      const extra = openT !== null ? open.stats.get(key) : undefined;
      const out = { avg: [], max: [], min: [], n: [] };
      const p50s = [];
      if (keepsActiveCount(key)) out.activeCount = [];
      let any = false;
      for (const { t, slot } of rows) {
        let s = slot >= 0 && col && col.n[slot] > 0 ? this._stat(col, slot) : null;
        if (extra && t === openT) s = mergeStat(s ?? undefined, extra);
        out.avg.push(s ? round(s.sum / s.n) : null);
        out.max.push(s ? round(s.max) : null);
        out.min.push(s && Number.isFinite(s.min) ? round(s.min) : null);
        out.n.push(s ? Math.min(MAX_COUNT, s.n) : 0);
        if (out.activeCount) out.activeCount.push(s?.activeCount ?? null);
        p50s.push(s?.p50 != null && s.p50w > 0 ? round(s.p50) : null);
        if (s) any = true;
      }
      if (p50s.some((v) => v != null)) out.p50 = p50s;
      if (any) series[key] = out;
    }
    return { t: rows.map((r) => r.t), series };
  }

  dropKeys(predicate) {
    for (const key of [...this.cols.keys()]) if (predicate(key)) this.cols.delete(key);
  }
}

/** Merge entries onto a coarser grid of `stepMs` (bucket starts aligned to the epoch). */
export function coarsen(entries, stepMs) {
  const grid = new Map();
  for (const { t, stats } of entries) {
    const g = Math.floor(t / stepMs) * stepMs;
    let into = grid.get(g);
    if (!into) {
      into = new Map();
      grid.set(g, into);
    }
    for (const [key, s] of stats) addToStats(into, key, { ...s });
  }
  return [...grid.entries()].sort((a, b) => a[0] - b[0]).map(([t, stats]) => ({ t, stats }));
}

/**
 * Request-time series derived from one LLM bucket's raw inputs. The formulas
 * mirror the per-sample ones the sampler used before: a bucket total is
 * `avg × n`, and the derived stat keeps that total in `sum` so `statOut`
 * reports the same avg. `n` is the number of samples that carried the inputs.
 * @param {Map<string, { sum: number, max: number, min: number, n: number }>} raw
 * @returns {Record<string, { sum: number, max: number, min: number, n: number }>}
 */
export function deriveLlmStats(raw) {
  const out = {};
  const avgOf = (name) => {
    const s = raw.get(name);
    return s && s.n > 0 ? s.sum / s.n : null;
  };
  const totalOf = (name) => {
    const s = raw.get(name);
    return s && s.n > 0 ? s.sum : null;
  };
  const nOf = (name) => {
    const s = raw.get(name);
    return s && s.n > 0 ? s.n : 0;
  };
  const put = (name, value, count) => {
    if (value == null || count <= 0) return;
    out[name] = { sum: value * count, max: value, min: value, n: count };
  };

  const running = avgOf("requestsRunning");
  const waiting = avgOf("requestsWaiting");
  const waitingCount = nOf("requestsWaiting");
  const runningCount = nOf("requestsRunning");
  // Bucket-level state indicators: the insights endpoint averages these across buckets.
  if (waiting != null) put("queued", waiting > 0 ? 1 : 0, waitingCount);
  if (running != null && waiting != null) {
    put("idle", running === 0 && waiting === 0 ? 1 : 0, runningCount);
  }

  const gen = avgOf("genTps");
  const perStream = avgOf("perStreamTps");
  if (running != null && running > 0 && gen != null && gen >= 0 && perStream != null && perStream > 0) {
    const count = Math.min(runningCount, nOf("genTps"), nOf("perStreamTps"));
    put("decodeEfficiency", Math.min(1, gen / (running * perStream)), count);
  }

  const ttftTotal = totalOf("ttftTime");
  const prefillTotal = totalOf("prefillSeconds");
  const decodeTotal = totalOf("decodeSeconds");
  if (ttftTotal != null && prefillTotal != null) {
    const queueTotal = Math.max(0, ttftTotal - prefillTotal);
    put("queueWait", queueTotal / nOf("ttftTime"), nOf("ttftTime"));
    const parts = prefillTotal + (decodeTotal ?? 0) + queueTotal;
    if (parts > 0) put("prefillShare", Math.min(1, Math.max(0, prefillTotal / parts)), nOf("ttftTime"));
  }

  const latencyTotal = totalOf("latencyTime");
  if (latencyTotal != null && ttftTotal != null && decodeTotal != null) {
    const overhead = Math.max(0, latencyTotal - ttftTotal - decodeTotal);
    put("overheadSeconds", overhead / nOf("latencyTime"), nOf("latencyTime"));
  }

  return out;
}

/** `{ avg, max, min? }` of one merged stat, rounded for transport. */
export function statOut(key, s, withCounts = false) {
  const out = { avg: round(s.sum / s.n), max: round(s.max) };
  if (Number.isFinite(s.min)) out.min = round(s.min);
  if (s.p50 != null && s.p50w > 0) out.p50 = round(s.p50);
  if (withCounts) out.n = Math.min(MAX_COUNT, s.n);
  if (s.activeCount != null) {
    out.activeSum = round(s.sum);
    out.activeCount = s.activeCount;
  }
  return out;
}
