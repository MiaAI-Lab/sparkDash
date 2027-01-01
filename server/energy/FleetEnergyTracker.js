import fs from "node:fs";
import path from "node:path";
import { writeStateAtomically } from "./atomicWrite.js";
import { MonthlyEnergyArchive } from "./FleetEnergyMonthly.js";
import { learnWallRatios, wallHour, wallMinute } from "./wallMinute.js";

const FILE_VERSION = 1;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const RETENTION_MS = 31 * DAY_MS;
const MAX_COMPLETED_BUCKETS = 44_640;
const MAX_GAP_MS = 10_000;
const CURRENT_WINDOW_MS = 30_000;
const DEFAULT_FLUSH_INTERVAL_MS = 30_000;
const MAX_RECENT_SAMPLES = 10_000;
const MAX_NODE_WH_PER_MINUTE = 4;
const MIN_NODE_WATTS = 28.2;
const PERSISTENCE_RELATIVE_TOLERANCE = 1e-9;
// Optional per-node series beside the estimate (pure additions to a bucket):
//   parts  { [nodeId]: [gpuWh, cpuWh, coverageMs] }   GPU draw as measured, CPU as modelled,
//                                                      from the same samples as the estimate
//   wall   { [nodeId]: [wh, coverageMs, meteredMs] }   wall power from an external meter;
//                                                      meteredMs is the part the meter's own
//                                                      record confirmed (live readings fill the rest)
const MAX_PART_WATTS = 5_000;
const MAX_WALL_WATTS = 20_000;
const WALL_PERIODS_MS = new Set([5 * MINUTE_MS, HOUR_MS]);
/**
 * How far back wall minutes begin when wall power is first configured. Meter history before
 * that boundary goes into the monthly archive as hourly totals, never into minutes; the last
 * day is written as minutes so the 24 h views are measured from the start (1,440 minutes,
 * small enough for the periodic recent write).
 */
export const WALL_BACKFILL_MS = DAY_MS;
// Persistence. The full file is rewritten at most hourly (and by flush()/close()); in
// between, the periodic flush writes only the minutes changed since then to a small
// "recent" file beside it, which loading merges back in. A large change set (a backfill)
// goes straight to a full write.
const FULL_WRITE_INTERVAL_MS = HOUR_MS;
const MAX_RECENT_BUCKETS = 2_000;

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}

// Minute buckets intentionally include the bucket crossing a rolling window's
// exact leading edge, limiting approximation error to less than one minute.
function alignedWindowCutoff(atMs, windowMs) {
  return Math.floor((atMs - windowMs) / MINUTE_MS) * MINUTE_MS;
}

/** fleet-energy.json → fleet-energy.recent.json */
function recentPathFor(filePath) {
  const parsed = path.parse(filePath);
  return path.join(parsed.dir, `${parsed.name}.recent${parsed.ext}`);
}

function normalizeNodeIds(nodeIds) {
  if (!Array.isArray(nodeIds)) return [];
  return [...new Set(nodeIds.filter((id) => typeof id === "string" && id.trim() !== ""))];
}

function nodeValues(nodeIds, value, fallback = 0) {
  return Object.fromEntries(nodeIds.map((id) => [id, value?.[id] ?? fallback]));
}

/** Running wall sums for the last 24 h and 31 days, and the 24 hourly slots. */
function emptyWallSums(nodeIds) {
  return {
    windows: [0, 1].map(() => ({
      energyWh: 0,
      filledWh: 0,
      nodeCoverageMs: nodeValues(nodeIds),
      fleetCoverageMs: 0,
      coveredTokens: 0,
      tokenFleetWh: 0,
    })),
    hours: Array.from({ length: 24 }, () => ({ wh: 0, coverageMs: 0 })),
  };
}

const roundValues = (map) => Object.fromEntries(Object.entries(map).map(([id, v]) => [id, Math.round(v)]));

function emptyBucket(minuteStartMs, nodeIds) {
  return {
    minuteStartMs,
    nodeWh: nodeValues(nodeIds),
    nodeCoverageMs: nodeValues(nodeIds),
    fleetWattMs: 0,
    fleetCoverageMs: 0,
    outputTokens: 0,
    coveredOutputTokens: 0,
  };
}

function validNonnegative(value) {
  return Number.isFinite(value) && value >= 0;
}

function validNonnegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validAccountingHighWater(value) {
  return validNonnegative(value) && value <= Number.MAX_SAFE_INTEGER;
}

function exceedsWithFloatingTolerance(value, maximum) {
  const tolerance = PERSISTENCE_RELATIVE_TOLERANCE * Math.max(1, Math.abs(maximum));
  return value > maximum + tolerance;
}

function fallsBelowWithFloatingTolerance(value, minimum) {
  const tolerance = PERSISTENCE_RELATIVE_TOLERANCE * Math.max(1, Math.abs(minimum));
  return value < minimum - tolerance;
}

function unaccountedInterval(previous, current, highWaterMs) {
  if (highWaterMs === null) return { previous, current };
  if (current.atMs <= highWaterMs) return null;
  if (previous.atMs >= highWaterMs) return { previous, current };

  const fraction = (highWaterMs - previous.atMs) / (current.atMs - previous.atMs);
  const trimmed = { atMs: highWaterMs };
  for (const key of ["watts", "gpuWatts", "cpuWatts"]) {
    if (Number.isFinite(previous[key]) && Number.isFinite(current[key])) {
      trimmed[key] = previous[key] + (current[key] - previous[key]) * fraction;
    }
  }
  return { previous: trimmed, current };
}

function hasExactNodeKeys(value, nodeIds, nodeIdSet) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return (
    keys.length === nodeIds.length &&
    keys.every((key) => nodeIdSet.has(key))
  );
}

/**
 * Plausibility gate for a bucket read back from disk, shared by the live load and the
 * roll-up of an out-of-scope file: per-node Wh within 4 Wh/min, 28.2-240 W bounds,
 * coverage within a minute, token counts as safe integers. Returns a clean bucket for
 * `nodeIds`, or null when anything is implausible.
 */
function restoreBucket(candidate, minuteStartMs, nodeIds) {
  // A bucket that only carries optional series is stored without the estimate's zeros.
  if (candidate && !("nodeWh" in candidate) && !("nodeCoverageMs" in candidate) && (candidate.parts || candidate.wall)) {
    candidate = {
      ...emptyBucket(minuteStartMs, nodeIds),
      ...candidate,
    };
  }
  const nodeIdSet = new Set(nodeIds);
  if (
    !hasExactNodeKeys(candidate?.nodeWh, nodeIds, nodeIdSet) ||
    !hasExactNodeKeys(candidate?.nodeCoverageMs, nodeIds, nodeIdSet)
  ) {
    return null;
  }
  const maximumFleetWatts = 240 * nodeIds.length;
  const minimumFleetWatts = MIN_NODE_WATTS * nodeIds.length;
  const bucket = emptyBucket(minuteStartMs, nodeIds);
  for (const id of nodeIds) {
    const nodeWh = candidate.nodeWh[id];
    const nodeCoverageMs = candidate.nodeCoverageMs[id];
    if (
      !validNonnegative(nodeWh) ||
      nodeWh > MAX_NODE_WH_PER_MINUTE ||
      !validNonnegative(nodeCoverageMs) ||
      nodeCoverageMs > MINUTE_MS ||
      exceedsWithFloatingTolerance(nodeWh, (240 * nodeCoverageMs) / 3_600_000) ||
      fallsBelowWithFloatingTolerance(nodeWh, (MIN_NODE_WATTS * nodeCoverageMs) / 3_600_000)
    ) {
      return null;
    }
    bucket.nodeWh[id] = nodeWh;
    bucket.nodeCoverageMs[id] = nodeCoverageMs;
  }
  if (
    !validNonnegative(candidate.fleetWattMs) ||
    candidate.fleetWattMs > maximumFleetWatts * MINUTE_MS ||
    !validNonnegative(candidate.fleetCoverageMs) ||
    candidate.fleetCoverageMs > MINUTE_MS ||
    exceedsWithFloatingTolerance(candidate.fleetWattMs, maximumFleetWatts * candidate.fleetCoverageMs) ||
    fallsBelowWithFloatingTolerance(candidate.fleetWattMs, minimumFleetWatts * candidate.fleetCoverageMs) ||
    exceedsWithFloatingTolerance(
      candidate.fleetWattMs,
      Object.values(bucket.nodeWh).reduce((sum, nodeWh) => sum + nodeWh, 0) * 3_600_000
    ) ||
    nodeIds.some((id) => exceedsWithFloatingTolerance(candidate.fleetCoverageMs, bucket.nodeCoverageMs[id])) ||
    !validNonnegativeSafeInteger(candidate.outputTokens) ||
    (candidate.coveredOutputTokens != null && !validNonnegativeSafeInteger(candidate.coveredOutputTokens))
  ) {
    return null;
  }
  bucket.fleetWattMs = candidate.fleetWattMs;
  bucket.fleetCoverageMs = candidate.fleetCoverageMs;
  bucket.outputTokens = candidate.outputTokens;
  bucket.coveredOutputTokens = candidate.coveredOutputTokens ?? 0;
  // Optional series never decide whether a bucket is kept: a bad entry is dropped on its own.
  const parts = restoreSeries(candidate.parts, nodeIds, ([gpuWh, cpuWh, coverageMs]) =>
    validCoverage(coverageMs) && withinWatts(gpuWh, coverageMs, MAX_PART_WATTS) && withinWatts(cpuWh, coverageMs, MAX_PART_WATTS)
  );
  if (parts) bucket.parts = parts;
  const wall = restoreSeries(candidate.wall, nodeIds, ([wh, coverageMs, meteredMs]) =>
    validCoverage(coverageMs) && withinWatts(wh, coverageMs, MAX_WALL_WATTS) && validNonnegative(meteredMs) && meteredMs <= coverageMs
  );
  if (wall) bucket.wall = wall;
  const reporting = restoreReporting(candidate.reporting, nodeIds.length);
  if (reporting) bucket.reporting = reporting;
  return bucket;
}

const roundMicro = (value) => Math.round(value * 1e6) / 1e6;

function roundSeries(series) {
  return Object.fromEntries(Object.entries(series).map(([id, entry]) => [id, entry.map(roundMicro)]));
}

/**
 * A bucket as written to disk. The estimate's fields keep their exact shape and values;
 * a bucket that only carries optional series (wall power backfilled from a meter, say) is
 * written without them, and the optional series are rounded to a microwatt-hour.
 */
function serializeBucket(bucket) {
  if (!bucket.parts && !bucket.wall && !bucket.reporting) return bucket;
  const { parts, wall, reporting, ...estimate } = bucket;
  const out = estimateEmpty(bucket) ? { minuteStartMs: bucket.minuteStartMs } : { ...estimate };
  if (parts) out.parts = roundSeries(parts);
  if (wall) out.wall = roundSeries(wall);
  if (reporting) out.reporting = reporting.map(roundMicro);
  return out;
}

/** True when a bucket holds nothing of the estimate's own (no energy, coverage or tokens). */
function estimateEmpty(bucket) {
  return (
    !bucket.fleetWattMs &&
    !bucket.fleetCoverageMs &&
    !bucket.reporting &&
    !bucket.outputTokens &&
    !bucket.coveredOutputTokens &&
    Object.values(bucket.nodeWh).every((v) => !v) &&
    Object.values(bucket.nodeCoverageMs).every((v) => !v)
  );
}

function sameEntry(a, b) {
  return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
}

function validCoverage(coverageMs) {
  return Number.isFinite(coverageMs) && coverageMs > 0 && coverageMs <= MINUTE_MS;
}

function withinWatts(wh, coverageMs, maxWatts) {
  return validNonnegative(wh) && !exceedsWithFloatingTolerance(wh, (maxWatts * coverageMs) / 3_600_000);
}

function restoreSeries(raw, nodeIds, valid) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out = {};
  for (const id of nodeIds) {
    const entry = raw[id];
    if (Array.isArray(entry) && entry.length === 3 && entry.every(Number.isFinite) && valid(entry)) out[id] = [...entry];
  }
  return Object.keys(out).length ? out : null;
}

/**
 * The reporting series is one triple, not a per-node map: [wattMs, coverageMs, nodeCount].
 * The bounds use the whole fleet, because which machines were in the set is not recorded;
 * a loose upper bound beats rejecting a minute where a node joined part-way through.
 */
function restoreReporting(raw, nodeCount) {
  if (!Array.isArray(raw) || raw.length !== 3 || !raw.every(Number.isFinite)) return null;
  const [wattMs, coverageMs, count] = raw;
  if (!validNonnegative(wattMs) || !validCoverage(coverageMs)) return null;
  if (!Number.isSafeInteger(count) || count < 1 || count > nodeCount) return null;
  if (exceedsWithFloatingTolerance(wattMs, 240 * nodeCount * coverageMs)) return null;
  if (fallsBelowWithFloatingTolerance(wattMs, MIN_NODE_WATTS * coverageMs)) return null;
  return [wattMs, coverageMs, count];
}

/**
 * One observation per available LLM endpoint on a tracked head or standalone
 * node, keyed `nodeId:port`. A fleet can run several clusters and standalone
 * engines at once, so every endpoint is its own counter. Workers are skipped:
 * a worker fronts its head's engine, and counting it would double the pair.
 */
function tokenObservations(snapshots, atMs, nodeIdSet) {
  const observations = new Map();
  for (const snapshot of snapshots) {
    if (!nodeIdSet.has(snapshot?.id)) continue;
    if (snapshot.role !== "head" && snapshot.role !== "standalone") continue;
    const entries = snapshot.metrics?.llm;
    const ports = snapshot.llmPorts;
    if (!Array.isArray(entries) || !Array.isArray(ports) || entries.length !== ports.length) {
      continue;
    }
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      const port = ports[index];
      if (
        entry?.available !== true ||
        entry.counterMeasurementValid === false ||
        (entry.measurementValid === false && entry.counterMeasurementValid !== true) ||
        !validNonnegativeSafeInteger(port) ||
        !validNonnegativeSafeInteger(entry.totalOutputTokens)
      ) {
        continue;
      }
      observations.set(`${snapshot.id}:${port}`, {
        totalOutputTokens: entry.totalOutputTokens,
        engineInstanceId: typeof entry.engineInstanceId === "string" ? entry.engineInstanceId : null,
        observedAtMs: atMs,
      });
    }
  }
  return observations;
}

/**
 * Estimate a node's whole-system draw from raw GPU and CPU telemetry.
 *
 * Callers must explicitly mark combined GPU/CPU telemetry fresh. Liveness alone
 * is insufficient because SparkMonitor can retain stale domain values.
 */
export function estimateNodeWatts(snapshot) {
  return estimateNodeParts(snapshot)?.watts ?? null;
}

/**
 * The estimate and the two readings it is made of: the GPU board draw as measured, and
 * the CPU draw modelled from utilization (5.2–65 W). `watts` adds 23 W of memory,
 * network and base load and is clamped to the DGX Spark envelope; the parts are not.
 */
export function estimateNodeParts(snapshot) {
  const gpuDraw = snapshot?.metrics?.gpu?.power?.draw;
  const cpuUsage = snapshot?.metrics?.cpu?.usage;
  if (
    snapshot?.telemetryFresh !== true ||
    !validNonnegative(gpuDraw) ||
    !Number.isFinite(cpuUsage)
  ) {
    return null;
  }

  const boundedCpuUsage = clamp(cpuUsage, 0, 100);
  const cpuWatts = 5.2 + ((65 - 5.2) * boundedCpuUsage) / 100;
  return { watts: clamp(gpuDraw + cpuWatts + 23, 0, 240), gpuWatts: gpuDraw, cpuWatts };
}

export class FleetEnergyTracker {
  constructor({
    nodeIds = [],
    filePath = null,
    now = () => Date.now(),
    load = true,
    flushIntervalMs = DEFAULT_FLUSH_INTERVAL_MS,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    fileSystem = fs,
    writeState = writeStateAtomically,
    monthlyFilePath = null,
    monthly = null,
  } = {}) {
    this.nodeIds = Object.freeze(normalizeNodeIds(nodeIds));
    this._nodeIdSet = new Set(this.nodeIds);
    this.filePath = filePath;
    this._now = typeof now === "function" ? now : () => Date.now();
    this._setInterval = setIntervalFn;
    this._clearInterval = clearIntervalFn;
    this._fs = fileSystem;
    this._writeState = writeState;
    this._buckets = new Map();
    this._bucketsOrdered = true;
    this._latestBucketStart = null;
    this._nodeBaselines = new Map();
    this._fleetBaseline = null;
    this._integrationHighWaterMs = null;
    // nodeId:port → last output-token counter. Never persisted: after a
    // restart every counter rebases, so a stored one could never be used.
    this._tokenCounters = new Map();
    // Minute in which any token source was first seen. Efficiency divides only
    // energy from here on: earlier energy has no token counts to divide by.
    this._tokensTrackedSinceMs = null;
    this._recentFullFleetSamples = [];
    this._latestFreshNodeCount = 0;
    this._latestFreshNodeIds = [];
    this._latestRecordAt = null;
    this._membershipChanged = false;
    this._currentNodeIds = [...this.nodeIds];
    this._dirty = false;
    this._lastFoldBoundary = null;
    this._flushTimer = null;
    // Wall power (optional, see configureWall). Baselines and samples are in memory only.
    this._wallNodeIds = [];
    this._wallNodeIdSet = new Set();
    this._wallSettledBefore = () => -Infinity;
    this._wallBaselines = new Map();
    this._wallHighWaterMs = null;
    this._recentWallSamples = [];
    this._latestWallFreshIds = [];
    this._latestWallFilledIds = [];
    this._ratioCache = null;
    // Opaque bookkeeping of the meter integration (watermarks, backfill keys), persisted here.
    this._wallState = {};
    this._wallFoldKey = null;
    // The meter's hourly figures for the window's hours before the wall boundary: node →
    // Map(hourStartMs → Wh). Only the views read them; Monthly imported the same hours.
    this._wallHours = new Map();
    // Minutes changed since the last full write, for the small periodic write.
    this._changedMinutes = new Set();
    this._lastFullWriteAt = null;
    this._baseSavedAt = null;
    this._fullWriteNeeded = false;
    this.recentFilePath = this.filePath ? recentPathFor(this.filePath) : null;

    // Permanent monthly roll-up; in memory only unless monthlyFilePath is set.
    this.monthly =
      monthly ?? new MonthlyEnergyArchive({ filePath: monthlyFilePath, now: this._now, fileSystem });

    if (load) {
      this._load();
      // Before the first fold: months from before hourly records get the hours still kept here.
      this.monthly.backfillHours(this._buckets.values());
      this._foldClosedMinutes(this._now());
    }

    const requestedFlushMs = Number.isFinite(flushIntervalMs) && flushIntervalMs > 0
      ? flushIntervalMs
      : DEFAULT_FLUSH_INTERVAL_MS;
    this.flushIntervalMs = Math.min(requestedFlushMs, DEFAULT_FLUSH_INTERVAL_MS);
    if (this.filePath && typeof this._setInterval === "function") {
      this._flushTimer = this._setInterval(() => {
        try {
          this.flushRecent();
        } catch (error) {
          console.error(`[FleetEnergyTracker] persist error: ${error.message}`);
        }
      }, this.flushIntervalMs);
      this._flushTimer?.unref?.();
    }
  }

  _time(atMs) {
    return atMs === undefined ? this._now() : atMs;
  }

  /** Invalidate aggregates when the visible registry no longer matches this tracker's scope. */
  invalidateMembership(currentNodeIds) {
    const normalized = normalizeNodeIds(currentNodeIds);
    const unchanged =
      normalized.length === this.nodeIds.length &&
      normalized.every((id) => this._nodeIdSet.has(id));
    this._currentNodeIds = normalized;
    this._membershipChanged = !unchanged;
    if (this._membershipChanged) {
      this._recentFullFleetSamples = [];
      this._latestFreshNodeCount = 0;
      this._latestFreshNodeIds = [];
    }
    return this._membershipChanged;
  }

  _bucket(minuteStartMs, { markChanged = true } = {}) {
    if (markChanged) this._changedMinutes.add(minuteStartMs);
    if (minuteStartMs < (this._ratioCache?.settled?.beforeMs ?? -Infinity)) this._ratioCache.settled = null;
    let bucket = this._buckets.get(minuteStartMs);
    if (!bucket) {
      bucket = emptyBucket(minuteStartMs, this.nodeIds);
      this._buckets.set(minuteStartMs, bucket);
      if (this._latestBucketStart !== null && minuteStartMs < this._latestBucketStart) {
        this._bucketsOrdered = false;
      }
      this._latestBucketStart = Math.max(this._latestBucketStart ?? minuteStartMs, minuteStartMs);
    }
    return bucket;
  }

  _splitInterval(startMs, endMs, startWatts, endWatts, addSegment) {
    const totalMs = endMs - startMs;
    let segmentStart = startMs;
    while (segmentStart < endMs) {
      const minuteStartMs = Math.floor(segmentStart / MINUTE_MS) * MINUTE_MS;
      const segmentEnd = Math.min(endMs, minuteStartMs + MINUTE_MS);
      const startFraction = (segmentStart - startMs) / totalMs;
      const endFraction = (segmentEnd - startMs) / totalMs;
      const segmentStartWatts = startWatts + (endWatts - startWatts) * startFraction;
      const segmentEndWatts = startWatts + (endWatts - startWatts) * endFraction;
      addSegment(
        this._bucket(minuteStartMs),
        segmentEnd - segmentStart,
        (segmentStartWatts + segmentEndWatts) / 2
      );
      segmentStart = segmentEnd;
    }
  }

  _integrateNode(id, previous, current) {
    this._splitInterval(
      previous.atMs,
      current.atMs,
      previous.watts,
      current.watts,
      (bucket, durationMs, averageWatts) => {
        bucket.nodeWh[id] += (averageWatts * durationMs) / 3_600_000;
        bucket.nodeCoverageMs[id] += durationMs;
      }
    );
    if (![previous.gpuWatts, previous.cpuWatts, current.gpuWatts, current.cpuWatts].every(Number.isFinite)) return;
    for (const [index, key] of [[0, "gpuWatts"], [1, "cpuWatts"]]) {
      this._splitInterval(previous.atMs, current.atMs, previous[key], current[key], (bucket, durationMs, averageWatts) => {
        const entry = ((bucket.parts ??= {})[id] ??= [0, 0, 0]);
        entry[index] += (averageWatts * durationMs) / 3_600_000;
        if (index === 0) entry[2] = Math.min(MINUTE_MS, entry[2] + durationMs);
      });
    }
  }

  _integrateWall(id, previous, current) {
    this._splitInterval(previous.atMs, current.atMs, previous.watts, current.watts, (bucket, durationMs, averageWatts) => {
      const entry = ((bucket.wall ??= {})[id] ??= [0, 0, 0]);
      // The meter's own record for this minute wins over live readings.
      if (entry[2] > 0) return;
      const ms = Math.min(durationMs, MINUTE_MS - entry[1]);
      if (ms <= 0) return;
      entry[0] += (averageWatts * ms) / 3_600_000;
      entry[1] += ms;
    });
  }

  _recordWall(byId, timestamp, estimates) {
    if (this._wallNodeIds.length === 0) return;
    const fresh = [];
    let integrated = false;
    for (const id of this._wallNodeIds) {
      const watts = byId.get(id)?.wallWatts;
      if (!validNonnegative(watts) || watts > MAX_WALL_WATTS) {
        this._wallBaselines.delete(id);
        continue;
      }
      fresh.push(id);
      const previous = this._wallBaselines.get(id);
      const gapMs = previous ? timestamp - previous.atMs : null;
      const fromMs = Math.max(previous?.atMs ?? Infinity, this._wallHighWaterMs ?? -Infinity);
      if (previous && gapMs > 0 && gapMs <= MAX_GAP_MS && fromMs < timestamp) {
        const fraction = (fromMs - previous.atMs) / gapMs;
        const startWatts = previous.watts + (watts - previous.watts) * fraction;
        this._integrateWall(id, { atMs: fromMs, watts: startWatts }, { atMs: timestamp, watts });
        integrated = true;
      }
      this._wallBaselines.set(id, { atMs: timestamp, watts });
    }
    if (integrated) this._wallHighWaterMs = Math.max(this._wallHighWaterMs ?? timestamp, timestamp);
    this._latestWallFreshIds = fresh;
    // Current fleet draw: measured where a meter is fresh, estimate × ratio elsewhere.
    const ratios = this._ratios(timestamp).byNode;
    const filled = [];
    let watts = 0;
    let complete = true;
    for (const id of this.nodeIds) {
      if (fresh.includes(id)) watts += byId.get(id).wallWatts;
      else if (estimates.has(id) && ratios.has(id)) {
        watts += estimates.get(id) * ratios.get(id);
        filled.push(id);
      } else complete = false;
    }
    this._latestWallFilledIds = filled;
    if (complete) this._recentWallSamples.push({ atMs: timestamp, watts, filled: filled.length > 0 });
    const cutoff = timestamp - CURRENT_WINDOW_MS;
    this._recentWallSamples = this._recentWallSamples.filter((x) => x.atMs >= cutoff && x.atMs <= timestamp);
  }

  // ─── Wall power from external meters (optional) ─────────────────────────

  /**
   * Turn on wall-power accounting for `nodeIds`. `settledBefore()` returns the instant
   * before which the meter will not revise wall readings any more; only that part is
   * folded into the monthly archive, so a reconciled minute is counted once, correctly.
   */
  configureWall({ nodeIds = [], settledBefore = () => Infinity } = {}) {
    this._wallNodeIds = normalizeNodeIds(nodeIds).filter((id) => this._nodeIdSet.has(id));
    this._wallNodeIdSet = new Set(this._wallNodeIds);
    this._wallSettledBefore = typeof settledBefore === "function" ? settledBefore : () => Infinity;
    this._ratioCache = null;
    this._startWall();
    // Wall minutes may now fold even within a minute that has already folded.
    this._wallFoldKey = null;
    return this._wallNodeIds;
  }

  /** Fix the wall boundary (once; it is kept in the monthly archive) while meters are configured. */
  _startWall() {
    const now = this._now();
    if (this._wallNodeIds.length === 0 || !Number.isFinite(now)) return;
    this.monthly.startWall(Math.floor((now - WALL_BACKFILL_MS) / HOUR_MS) * HOUR_MS);
  }

  /**
   * Where wall minutes begin, or null before wall power was ever configured. Meter history
   * before it lives in the monthly archive as hourly totals (importWallHistory); minutes
   * before it never hold wall power.
   */
  get wallStartMs() {
    return this.monthly.wallStartMs;
  }

  get wallNodeIds() {
    return [...this._wallNodeIds];
  }

  /**
   * Learned wall/estimate ratios, recomputed once a minute or when the meter's record
   * changes. Ratios only use complete minutes, so live samples never change them. The
   * cache also holds the wall sums of settled minutes, which depend on the ratios.
   */
  _ratios(atMs) {
    const minute = Math.floor(atMs / MINUTE_MS);
    if (this._ratioCache?.minute !== minute) {
      this._ratioCache = {
        minute,
        value: learnWallRatios(this._buckets.values(), this.nodeIds, this._wallNodeIdSet, atMs),
        settled: null,
      };
    }
    return this._ratioCache.value;
  }

  _wallMinute(bucket, ratios) {
    return wallMinute(bucket, this.nodeIds, this._wallNodeIdSet, ratios);
  }

  /** Bookkeeping the meter integration stores with this tracker (survives restarts, not a new scope). */
  wallState(nodeId) {
    return this._wallState[nodeId] ?? null;
  }

  setWallState(nodeId, value) {
    if (!this._nodeIdSet.has(nodeId)) return;
    this._wallState[nodeId] = value;
    this._dirty = true;
  }

  /** Forget a node's wall minutes (its meter now reads a different outlet). Months are kept. */
  clearWall(nodeId) {
    let removed = 0;
    for (const bucket of this._buckets.values()) {
      if (bucket.wall?.[nodeId]) {
        delete bucket.wall[nodeId];
        if (Object.keys(bucket.wall).length === 0) delete bucket.wall;
        removed += 1;
      }
    }
    this._wallBaselines.delete(nodeId);
    if (this._wallHours.delete(nodeId)) removed += 1;
    this._ratioCache = null;
    if (removed > 0) {
      this._dirty = true;
      this._fullWriteNeeded = true;
    }
    return removed;
  }

  /** Oldest minute the tracker keeps; meter history before it belongs to the monthly archive. */
  windowStartMs(atMs = this._now()) {
    return alignedWindowCutoff(atMs, RETENTION_MS);
  }

  /**
   * Overwrite wall minutes with the meter's own record. 5-minute periods replace whatever
   * the minutes held; hourly periods only fill minutes the meter has not confirmed at finer
   * resolution. Periods that are unfinished, unaligned, outside the window, before the wall
   * boundary (wallStartMs) or before `sinceMs` are ignored. Returns how many periods were applied.
   */
  applyWallPeriods(nodeId, periods, { sinceMs = null } = {}) {
    if (!this._wallNodeIds.includes(nodeId) || !Array.isArray(periods)) return 0;
    const now = this._now();
    const cutoff = Math.max(this.windowStartMs(now), this.wallStartMs ?? Infinity);
    let applied = 0;
    let changed = 0;
    for (const period of periods) {
      const { startMs, endMs, meanW } = period ?? {};
      const durationMs = endMs - startMs;
      if (!WALL_PERIODS_MS.has(durationMs) || startMs % durationMs !== 0 || endMs > now || startMs < cutoff) continue;
      if (sinceMs !== null && startMs < sinceMs) continue;
      if (!validNonnegative(meanW) || meanW > MAX_WALL_WATTS) continue;
      // Rounded as on disk, so the same figure fetched again after a restart is no change.
      const whPerMinute = roundMicro((meanW * MINUTE_MS) / 3_600_000);
      for (let minute = startMs; minute < endMs; minute += MINUTE_MS) {
        const bucket = this._bucket(minute, { markChanged: false });
        const wall = (bucket.wall ??= {});
        if (durationMs === HOUR_MS && wall[nodeId]?.[2] > 0) continue;
        const entry = [whPerMinute, MINUTE_MS, MINUTE_MS];
        if (sameEntry(wall[nodeId], entry)) continue;
        wall[nodeId] = entry;
        this._changedMinutes.add(minute);
        changed += 1;
      }
      applied += 1;
    }
    if (changed > 0) {
      this._dirty = true;
      // Settled minutes changed: let the next fold see them, even within the same minute.
      this._wallFoldKey = null;
      this._ratioCache = null;
    }
    return applied;
  }

  /**
   * Meter history from before the wall boundary goes straight into the monthly archive as
   * hourly totals. `periodsByNode` maps node id → hourly periods.
   */
  importWallHistory(periodsByNode) {
    const nodeIds = [...periodsByNode.keys()].filter((id) => this._wallNodeIds.includes(id));
    if (nodeIds.length === 0 || this.wallStartMs === null) return 0;
    // The window's share is also kept per hour, for the views only: they show the meter's
    // figure for those hours instead of filling them from the estimate.
    const windowStart = this.windowStartMs();
    let kept = 0;
    for (const id of nodeIds) {
      for (const p of periodsByNode.get(id) ?? []) {
        const { startMs, endMs, meanW } = p ?? {};
        if (endMs - startMs !== HOUR_MS || startMs % HOUR_MS !== 0 || endMs <= windowStart || endMs > this.wallStartMs) continue;
        if (!validNonnegative(meanW) || meanW > MAX_WALL_WATTS) continue;
        const hours = this._wallHours.get(id) ?? new Map();
        const wh = roundMicro(meanW);
        if (hours.get(startMs) !== wh) {
          hours.set(startMs, wh);
          kept += 1;
        }
        this._wallHours.set(id, hours);
      }
    }
    if (kept > 0) {
      this._dirty = true;
      this._fullWriteNeeded = true;
      this._ratioCache = null;
    }
    return this.monthly.importWallHours(periodsByNode, {
      nodeIds,
      fleetNodeIds: this._wallNodeIds,
      beforeMs: this.wallStartMs,
    });
  }

  /**
   * Remove all recorded wall power: every minute's wall entry, the months' wall figures, the
   * wall boundary and the meter bookkeeping. The estimate and its GPU/CPU parts are kept.
   * While meters are configured, recording starts over with a new boundary, and the next
   * history pass loads the meter's record again.
   * @returns {{ minutes: number, months: number }}
   */
  dropWall() {
    let minutes = 0;
    for (const [minuteStartMs, bucket] of this._buckets) {
      if (!bucket.wall) continue;
      delete bucket.wall;
      minutes += 1;
      // A minute that only held wall power is empty now.
      if (!bucket.parts && estimateEmpty(bucket)) this._buckets.delete(minuteStartMs);
    }
    let latest = null;
    for (const minuteStartMs of this._buckets.keys()) latest = Math.max(latest ?? minuteStartMs, minuteStartMs);
    this._latestBucketStart = latest;
    this._wallHours.clear();
    this._wallState = {};
    this._wallBaselines.clear();
    this._wallHighWaterMs = null;
    this._recentWallSamples = [];
    this._latestWallFreshIds = [];
    this._latestWallFilledIds = [];
    this._ratioCache = null;
    const months = this.monthly.dropWall();
    this._startWall();
    this._wallFoldKey = null;
    this._dirty = true;
    this._fullWriteNeeded = true;
    this.flush();
    return { minutes, months };
  }

  /**
   * The fleet series the charts draw: the sum over the nodes that reported in this interval.
   * `nodeCount` rides along, so a bucket can say how many machines that sum covered.
   */
  _integrateReportingFleet(previous, current, nodeCount) {
    this._splitInterval(
      previous.atMs,
      current.atMs,
      previous.watts,
      current.watts,
      (bucket, durationMs, averageWatts) => {
        const entry = (bucket.reporting ??= [0, 0, 0]);
        entry[0] += averageWatts * durationMs;
        entry[1] += durationMs;
        // The fewest reporting nodes any interval in this minute had: the honest label.
        entry[2] = entry[2] > 0 ? Math.min(entry[2], nodeCount) : nodeCount;
      }
    );
  }

  /** The strict series: only while every node was fresh (coverage, tokens, efficiency). */
  _integrateFullFleet(previous, current) {
    this._splitInterval(
      previous.atMs,
      current.atMs,
      previous.watts,
      current.watts,
      (bucket, durationMs, averageWatts) => {
        bucket.fleetWattMs += averageWatts * durationMs;
        bucket.fleetCoverageMs += durationMs;
      }
    );
  }

  _recordTokens(snapshots, atMs, hasFullFleetInterval) {
    const observations = tokenObservations(snapshots, atMs, this._nodeIdSet);

    // A counter that went backwards (engine restart) or was last seen over
    // MAX_GAP_MS ago rebases: the new value is a baseline, never a delta.
    let delta = 0;
    for (const [key, observation] of observations) {
      const previous = this._tokenCounters.get(key);
      const gapMs = previous ? atMs - previous.observedAtMs : null;
      if (
        previous &&
        observation.engineInstanceId === previous.engineInstanceId &&
        gapMs >= 0 &&
        gapMs <= MAX_GAP_MS &&
        observation.totalOutputTokens > previous.totalOutputTokens
      ) {
        delta += observation.totalOutputTokens - previous.totalOutputTokens;
      }
      this._tokenCounters.set(key, observation);
    }
    for (const [key, counter] of this._tokenCounters) {
      if (atMs - counter.observedAtMs > MAX_GAP_MS) this._tokenCounters.delete(key);
    }
    if (observations.size === 0) return;
    if (this._tokensTrackedSinceMs === null) {
      this._tokensTrackedSinceMs = Math.floor(atMs / MINUTE_MS) * MINUTE_MS;
    }

    if (delta > 0) {
      const minuteStartMs = Math.floor(atMs / MINUTE_MS) * MINUTE_MS;
      const bucket = this._bucket(minuteStartMs);
      const nextTotal = bucket.outputTokens + delta;
      if (Number.isSafeInteger(nextTotal)) bucket.outputTokens = nextTotal;
      if (hasFullFleetInterval) {
        const nextCovered = bucket.coveredOutputTokens + delta;
        if (Number.isSafeInteger(nextCovered)) bucket.coveredOutputTokens = nextCovered;
      }
    }
    this._dirty = true;
  }

  _pruneRecentSamples(atMs) {
    const cutoff = atMs - CURRENT_WINDOW_MS;
    this._recentFullFleetSamples = this._recentFullFleetSamples.filter(
      (sample) => sample.atMs >= cutoff && sample.atMs <= atMs
    );
    if (this._recentFullFleetSamples.length > MAX_RECENT_SAMPLES) {
      this._recentFullFleetSamples = this._recentFullFleetSamples.slice(-MAX_RECENT_SAMPLES);
    }
  }

  _pruneBuckets(atMs) {
    if (!this._bucketsOrdered) {
      this._buckets = new Map(
        [...this._buckets.entries()].sort(([left], [right]) => left - right)
      );
      this._bucketsOrdered = true;
      this._latestBucketStart = [...this._buckets.keys()].at(-1) ?? null;
    }
    const cutoff = alignedWindowCutoff(atMs, RETENTION_MS);
    let changed = false;
    for (const minuteStartMs of this._buckets.keys()) {
      if (minuteStartMs >= cutoff) break;
      this._buckets.delete(minuteStartMs);
      changed = true;
    }

    const maximum = MAX_COMPLETED_BUCKETS + 1;
    while (this._buckets.size > maximum) {
      const oldest = this._buckets.keys().next().value;
      this._buckets.delete(oldest);
      changed = true;
    }
    if (this._buckets.size === 0) this._latestBucketStart = null;
    if (changed) {
      this._dirty = true;
      this._ratioCache = null;
    }
  }

  _prune(atMs) {
    this._pruneRecentSamples(atMs);
    this._pruneBuckets(atMs);
    this._pruneWallHours(alignedWindowCutoff(atMs, RETENTION_MS));
  }

  /** Drop hourly wall figures that end before `beforeMs` (all of them for -Infinity → Infinity). */
  _pruneWallHours(beforeMs, { endingBefore = true } = {}) {
    let removed = 0;
    for (const [id, hours] of this._wallHours) {
      for (const start of [...hours.keys()]) {
        if ((endingBefore ? start + HOUR_MS : start) <= beforeMs) {
          hours.delete(start);
          removed += 1;
        }
      }
      if (hours.size === 0) this._wallHours.delete(id);
    }
    return removed;
  }

  record(snapshots, atMs = undefined) {
    const timestamp = this._time(atMs);
    if (!Array.isArray(snapshots) || !Number.isFinite(timestamp)) return false;
    if (this._latestRecordAt !== null && timestamp === this._latestRecordAt) return false;
    if (this._latestRecordAt !== null && timestamp < this._latestRecordAt) {
      this._tokenCounters.clear();
      this._nodeBaselines.clear();
      this._fleetBaseline = null;
      this._recentFullFleetSamples = [];
      this._latestFreshNodeCount = 0;
      this._latestFreshNodeIds = [];
      this._wallBaselines.clear();
      this._wallHighWaterMs = null;
      this._recentWallSamples = [];
    }

    const byId = new Map();
    for (const snapshot of snapshots) {
      if (this._nodeIdSet.has(snapshot?.id)) byId.set(snapshot.id, snapshot);
    }

    const validNodes = new Map();
    const integrationHighWaterAtStart = this._integrationHighWaterMs;
    let integratedAtTimestamp = false;
    for (const id of this.nodeIds) {
      const parts = estimateNodeParts(byId.get(id));
      const watts = parts?.watts ?? null;
      if (watts === null) {
        this._nodeBaselines.delete(id);
        continue;
      }

      validNodes.set(id, watts);
      const previous = this._nodeBaselines.get(id);
      const gapMs = previous ? timestamp - previous.atMs : null;
      const interval =
        previous && gapMs > 0 && gapMs <= MAX_GAP_MS
          ? unaccountedInterval(
              previous,
              { atMs: timestamp, watts, gpuWatts: parts.gpuWatts, cpuWatts: parts.cpuWatts },
              integrationHighWaterAtStart
            )
          : null;
      if (interval) {
        this._integrateNode(id, interval.previous, interval.current);
        integratedAtTimestamp = true;
      }
      this._nodeBaselines.set(id, { atMs: timestamp, watts, gpuWatts: parts.gpuWatts, cpuWatts: parts.cpuWatts });
    }

    let hasFullFleetInterval = false;
    if (this.nodeIds.length > 0 && validNodes.size > 0) {
      const fleetWatts = [...validNodes.values()].reduce((sum, watts) => sum + watts, 0);
      const freshNodeIds = [...validNodes.keys()];
      const fullFleet = freshNodeIds.length === this.nodeIds.length;
      const previous = this._fleetBaseline;
      // Both ends of the interval must be the same set of machines: a node joining or leaving
      // moves the sum by its own draw, which is not energy the fleet spent over that time.
      const sameSet =
        previous !== null &&
        previous.nodeIds.length === freshNodeIds.length &&
        previous.nodeIds.every((id) => validNodes.has(id));
      const gapMs = previous ? timestamp - previous.atMs : null;
      const interval =
        sameSet && gapMs > 0 && gapMs <= MAX_GAP_MS
          ? unaccountedInterval(
              previous,
              { atMs: timestamp, watts: fleetWatts },
              integrationHighWaterAtStart
            )
          : null;
      if (interval) {
        this._integrateReportingFleet(interval.previous, interval.current, freshNodeIds.length);
        integratedAtTimestamp = true;
        // Coverage, tokens and efficiency stay full-fleet only; the chart series does not.
        if (fullFleet) {
          this._integrateFullFleet(interval.previous, interval.current);
          hasFullFleetInterval = true;
        }
      }
      this._fleetBaseline = { atMs: timestamp, watts: fleetWatts, nodeIds: freshNodeIds };
      if (fullFleet) this._recentFullFleetSamples.push({ atMs: timestamp, watts: fleetWatts });
    } else {
      this._fleetBaseline = null;
    }

    if (integratedAtTimestamp && validAccountingHighWater(timestamp)) {
      this._integrationHighWaterMs = Math.max(
        this._integrationHighWaterMs ?? timestamp,
        timestamp
      );
    }

    this._recordWall(byId, timestamp, validNodes);
    this._recordTokens(snapshots, timestamp, hasFullFleetInterval);
    this._latestFreshNodeCount = validNodes.size;
    this._latestFreshNodeIds = [...validNodes.keys()];
    this._latestRecordAt = timestamp;
    this._dirty = true;
    this._prune(timestamp);
    this._foldClosedMinutes(timestamp);
    return true;
  }

  /** Move finished minutes into the monthly archive (cheap unless a minute just closed). */
  _foldClosedMinutes(atMs) {
    const boundary = MonthlyEnergyArchive.closedBefore(atMs);
    if (boundary !== this._lastFoldBoundary) {
      this._lastFoldBoundary = boundary;
      this.monthly.foldBuckets(this._buckets.values(), {
        nowMs: atMs,
        trackedSinceMs: this._tokensTrackedSinceMs,
      });
    }
    if (this._wallNodeIds.length === 0) return;
    let settledBeforeMs = -Infinity;
    try {
      settledBeforeMs = this._wallSettledBefore();
    } catch {
      // An unanswerable meter folds nothing this time.
    }
    // Wall minutes also wait for the meter to settle them: fold again whenever the minute or
    // the settled point moves, or settled minutes changed (see _wallFoldKey resets).
    const key = `${boundary}|${settledBeforeMs}`;
    if (key === this._wallFoldKey) return;
    this._wallFoldKey = key;
    this.monthly.foldWall(this._buckets.values(), {
      nowMs: atMs,
      settledBeforeMs,
      nodeIds: this.nodeIds,
      wallNodeIds: this._wallNodeIds,
      ratios: this._ratios(atMs).byNode,
      trackedSinceMs: this._tokensTrackedSinceMs,
    });
  }

  /** Permanent per-month totals. A fold here only dirties the archive; the next tracker flush persists it. */
  monthlySnapshot(atMs = undefined) {
    const timestamp = this._time(atMs);
    if (Number.isFinite(timestamp)) this._foldClosedMinutes(timestamp);
    return this.monthly.snapshot(Number.isFinite(timestamp) ? timestamp : 0);
  }

  /** Explicit, separate from clear(): delete archived months (`month` or `all`). */
  clearMonthly(options) {
    return this.monthly.clear(options);
  }

  _window(atMs, windowMs, fromMs = null) {
    const cutoff = Math.max(alignedWindowCutoff(atMs, windowMs), fromMs ?? -Infinity);
    const nodeWh = nodeValues(this.nodeIds);
    const nodeCoverageMs = nodeValues(this.nodeIds);
    let fleetCoverageMs = 0;
    let fleetWattMs = 0;
    let outputTokens = 0;
    let coveredOutputTokens = 0;

    for (const bucket of this._buckets.values()) {
      if (bucket.minuteStartMs < cutoff || bucket.minuteStartMs > atMs) continue;
      for (const id of this.nodeIds) {
        nodeWh[id] += bucket.nodeWh[id];
        nodeCoverageMs[id] += bucket.nodeCoverageMs[id];
      }
      fleetCoverageMs += bucket.fleetCoverageMs;
      fleetWattMs += bucket.fleetWattMs;
      outputTokens += bucket.outputTokens;
      coveredOutputTokens += bucket.coveredOutputTokens;
    }

    const energyWh = Object.values(nodeWh).reduce((sum, value) => sum + value, 0);
    const hasObservedEnergy = Object.values(nodeCoverageMs).some((coverageMs) => coverageMs > 0);
    return {
      energyWh,
      hasObservedEnergy,
      nodeCoverageMs,
      fleetCoverageMs,
      fleetEnergyWh: fleetWattMs / 3_600_000,
      outputTokens,
      coveredOutputTokens,
    };
  }

  /**
   * The 24 hourly slots the Overview bars and the Energy page's fleet line draw: the mean
   * watts of the reporting series, plus how many nodes each slot was summed over. Minutes
   * recorded before that series existed fall back to their full-fleet figures.
   */
  _hourly(atMs) {
    const graphEnd = Math.floor(atMs / MINUTE_MS) * MINUTE_MS;
    const graphStart = graphEnd - DAY_MS;
    const aggregates = Array.from({ length: 24 }, () => ({
      wattMs: 0,
      coverageMs: 0,
      nodeCount: null,
    }));
    for (const bucket of this._buckets.values()) {
      if (bucket.minuteStartMs < graphStart || bucket.minuteStartMs >= graphEnd) continue;
      const index = Math.floor((bucket.minuteStartMs - graphStart) / HOUR_MS);
      const aggregate = aggregates[index];
      if (bucket.reporting) {
        aggregate.wattMs += bucket.reporting[0];
        aggregate.coverageMs += bucket.reporting[1];
        aggregate.nodeCount =
          aggregate.nodeCount === null ? bucket.reporting[2] : Math.min(aggregate.nodeCount, bucket.reporting[2]);
      } else if (bucket.fleetCoverageMs > 0) {
        aggregate.wattMs += bucket.fleetWattMs;
        aggregate.coverageMs += bucket.fleetCoverageMs;
        aggregate.nodeCount =
          aggregate.nodeCount === null ? this.nodeIds.length : Math.min(aggregate.nodeCount, this.nodeIds.length);
      }
    }

    return {
      watts: aggregates.map(({ wattMs, coverageMs }) => (coverageMs > 0 ? wattMs / coverageMs : null)),
      nodeCounts: aggregates.map(({ coverageMs, nodeCount }) => (coverageMs > 0 ? nodeCount : null)),
    };
  }

  /**
   * Wall power over the last 24 h and 31 days, and the 24 hourly averages: minutes from the
   * wall boundary on, whole hours before it (see _preBoundaryHours). What live samples can no
   * longer reach is summed once and kept with the ratios it used, until the minute turns, the
   * ratios change or one of those minutes is written again; only the newest minutes are
   * added up on every call.
   */
  _wallWindows(atMs, ratios) {
    const minute = Math.floor(atMs / MINUTE_MS) * MINUTE_MS;
    const frame = {
      cutoffs: [alignedWindowCutoff(atMs, DAY_MS), alignedWindowCutoff(atMs, RETENTION_MS)],
      graphStart: minute - DAY_MS,
      graphEnd: minute,
      tokensSince: this._tokensTrackedSinceMs,
    };
    // A sample integrates back MAX_GAP_MS at most, so earlier minutes are final; _bucket()
    // drops the cached sums should anything write to one of them all the same.
    const latest = Math.max(this._latestRecordAt ?? atMs, atMs);
    const settledBefore = Math.min(minute, Math.floor((latest - MAX_GAP_MS) / MINUTE_MS) * MINUTE_MS);
    const cache = this._ratioCache?.value.byNode === ratios ? this._ratioCache : null;
    let settled = cache?.settled;
    if (!settled || settled.minute !== minute || settled.beforeMs !== settledBefore || settled.tokensSince !== frame.tokensSince) {
      const sums = emptyWallSums(this.nodeIds);
      for (const bucket of this._buckets.values()) {
        if (bucket.minuteStartMs < settledBefore) this._addWallMinute(sums, bucket, ratios, frame, atMs);
      }
      for (const [hourStart, hour] of this._preBoundaryHours(ratios, frame.cutoffs[1])) {
        this._addWallHour(sums, hourStart, hour, frame, atMs);
      }
      settled = { minute, beforeMs: settledBefore, tokensSince: frame.tokensSince, sums };
      if (cache) cache.settled = settled;
    }
    const sums = structuredClone(settled.sums);
    for (let start = Math.max(settledBefore, frame.cutoffs[1]); start <= atMs; start += MINUTE_MS) {
      const bucket = this._buckets.get(start);
      if (bucket) this._addWallMinute(sums, bucket, ratios, frame, atMs);
    }
    const [last24h, last31d] = sums.windows.map((w) => ({ ...w, observed: Object.values(w.nodeCoverageMs).some((ms) => ms > 0) }));
    const hourly = sums.hours.map(({ wh, coverageMs }) => (coverageMs > 0 ? (wh * 3_600_000) / coverageMs : null));
    return { last24h, last31d, hourly };
  }

  _addWallMinute(sums, bucket, ratios, { cutoffs, graphStart, graphEnd, tokensSince }, atMs) {
    const start = bucket.minuteStartMs;
    if (start < cutoffs[1] || start > atMs || start < (this.wallStartMs ?? -Infinity)) return;
    const minute = this._wallMinute(bucket, ratios);
    if (!minute) return;
    sums.windows.forEach((w, i) => {
      if (start < cutoffs[i]) return;
      for (const id of this.nodeIds) {
        const n = minute.nodes[id];
        w.energyWh += n.wh + n.filledWh;
        w.filledWh += n.filledWh;
        w.nodeCoverageMs[id] += n.coverageMs + n.filledMs;
      }
      if (!minute.fleet) return;
      w.fleetCoverageMs += minute.fleet.coverageMs;
      if (minute.fleet.full && tokensSince !== null && start >= tokensSince) {
        w.coveredTokens += bucket.outputTokens;
        w.tokenFleetWh += minute.fleet.wh;
      }
    });
    if (minute.fleet && start >= graphStart && start < graphEnd) {
      const slot = sums.hours[Math.floor((start - graphStart) / HOUR_MS)];
      slot.wh += minute.fleet.wh;
      slot.coverageMs += minute.fleet.coverageMs;
    }
  }

  /** One pre-boundary hour, pro rata where a window edge or a graph slot cuts through it. */
  _addWallHour(sums, hourStart, hour, { cutoffs, graphStart, graphEnd, tokensSince }, atMs) {
    const end = Math.min(hourStart + HOUR_MS, Math.floor(atMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS);
    sums.windows.forEach((w, i) => {
      const share = Math.min(1, (end - Math.max(hourStart, cutoffs[i])) / HOUR_MS);
      if (!(share > 0)) return;
      for (const id of this.nodeIds) {
        const n = hour.nodes[id];
        w.energyWh += (n.wh + n.filledWh) * share;
        w.filledWh += n.filledWh * share;
        w.nodeCoverageMs[id] += (n.coverageMs + n.filledMs) * share;
      }
      if (!hour.fleet) return;
      w.fleetCoverageMs += hour.fleet.coverageMs * share;
      if (share === 1 && hour.fleet.full && tokensSince !== null && hourStart >= tokensSince) {
        w.coveredTokens += hour.outputTokens;
        w.tokenFleetWh += hour.fleet.wh;
      }
    });
    if (!hour.fleet) return;
    sums.hours.forEach((slot, i) => {
      const slotStart = graphStart + i * HOUR_MS;
      const overlap = Math.min(slotStart + HOUR_MS, hourStart + HOUR_MS, graphEnd) - Math.max(slotStart, hourStart);
      if (overlap <= 0) return;
      slot.wh += (hour.fleet.wh * overlap) / HOUR_MS;
      slot.coverageMs += (hour.fleet.coverageMs * overlap) / HOUR_MS;
    });
  }

  /**
   * The window's hours before the wall boundary, each as wallHour sees it: the meter's hourly
   * figure where importWallHistory kept one, the hour's minutes filled from the estimate
   * otherwise. Minutes before the boundary never hold wall power, so this is the only view
   * of that time, and it never reaches Monthly (which imported the same hours).
   * @returns {Map<number, NonNullable<ReturnType<typeof wallHour>>>}
   */
  _preBoundaryHours(ratios, fromMs) {
    const out = new Map();
    const boundary = this.wallStartMs;
    if (boundary === null) return out;
    const from = Math.floor(fromMs / HOUR_MS) * HOUR_MS;
    const minutes = new Map();
    for (const bucket of this._buckets.values()) {
      const start = bucket.minuteStartMs;
      if (start < from || start >= boundary) continue;
      const hourStart = Math.floor(start / HOUR_MS) * HOUR_MS;
      if (!minutes.has(hourStart)) minutes.set(hourStart, []);
      minutes.get(hourStart).push(bucket);
    }
    const hours = new Set(minutes.keys());
    for (const entries of this._wallHours.values()) {
      for (const hourStart of entries.keys()) if (hourStart >= from && hourStart < boundary) hours.add(hourStart);
    }
    for (const hourStart of [...hours].sort((a, b) => a - b)) {
      const measured = new Map();
      for (const id of this._wallNodeIds) {
        const wh = this._wallHours.get(id)?.get(hourStart);
        if (wh !== undefined) measured.set(id, wh);
      }
      const hour = wallHour(minutes.get(hourStart) ?? [], this.nodeIds, this._wallNodeIdSet, ratios, measured);
      if (hour) out.set(hourStart, hour);
    }
    return out;
  }

  /**
   * Wall power in the shape of the estimate's own fields; only present while meters are
   * configured. Energy and coverage include filled time (estimate × learned ratio);
   * `filledEnergy24hKwh` says how much of the 24 h figure that is.
   */
  _wallSnapshot(atMs) {
    const learned = this._ratios(atMs);
    const { last24h, last31d, hourly } = this._wallWindows(atMs, learned.byNode);
    const recent = this._latestRecordAt !== null && atMs - this._latestRecordAt <= MAX_GAP_MS;
    const fresh = recent ? this._latestWallFreshIds : [];
    const filled = recent ? this._latestWallFilledIds : [];
    const samples = recent ? this._recentWallSamples : [];
    const round4 = (v) => Math.round(v * 10_000) / 10_000;
    return {
      nodeIds: [...this._wallNodeIds],
      freshNodeIds: [...fresh],
      filledNodeIds: [...filled],
      staleNodeIds: this.nodeIds.filter((id) => !fresh.includes(id) && !filled.includes(id)),
      ratios: Object.fromEntries(this.nodeIds.map((id) => [id, learned.byNode.get(id) ?? null])),
      ownRatios: learned.own,
      fleetRatio: learned.fleet,
      currentWatts30s: samples.length ? samples.reduce((sum, x) => sum + x.watts, 0) / samples.length : null,
      currentFilled: samples.some((x) => x.filled),
      energy24hKwh: last24h.observed ? last24h.energyWh / 1000 : null,
      filledEnergy24hKwh: last24h.observed ? round4(last24h.filledWh / 1000) : null,
      energy31dKwh: last31d.observed ? last31d.energyWh / 1000 : null,
      whPerOutputToken24h: last24h.tokenFleetWh > 0 && last24h.coveredTokens > 0 ? last24h.tokenFleetWh / last24h.coveredTokens : null,
      coverage24hMs: Math.round(last24h.fleetCoverageMs),
      coverage24hWindowMs: DAY_MS,
      coverage31dMs: Math.round(last31d.fleetCoverageMs),
      coverage31dWindowMs: RETENTION_MS,
      nodeCoverage24hMs: roundValues(last24h.nodeCoverageMs),
      nodeCoverage31dMs: roundValues(last31d.nodeCoverageMs),
      hourlyWatts24h: hourly,
    };
  }

  snapshot(atMs = undefined) {
    const timestamp = this._time(atMs);
    const safeTimestamp = Number.isFinite(timestamp)
      ? timestamp
      : Number.isFinite(this._latestRecordAt)
        ? this._latestRecordAt
        : 0;
    this._prune(safeTimestamp);
    const last24h = this._window(safeTimestamp, DAY_MS);
    const last31d = this._window(safeTimestamp, RETENTION_MS);
    const tracked24h = this._tokensTrackedSinceMs === null
      ? null
      : this._window(safeTimestamp, DAY_MS, this._tokensTrackedSinceMs);
    const sampleCount = this._recentFullFleetSamples.length;
    const currentWatts30s = sampleCount > 0
      ? this._recentFullFleetSamples.reduce((sum, sample) => sum + sample.watts, 0) / sampleCount
      : null;
    const latestRecordAgeMs =
      this._latestRecordAt === null ? null : safeTimestamp - this._latestRecordAt;
    const freshNodeCount =
      latestRecordAgeMs !== null && latestRecordAgeMs >= 0 && latestRecordAgeMs <= MAX_GAP_MS
        ? this._latestFreshNodeCount
        : 0;
    const hourly = this._membershipChanged
      ? { watts: Array(24).fill(null), nodeCounts: Array(24).fill(null) }
      : this._hourly(safeTimestamp);

    return {
      estimated: true,
      membershipChanged: this._membershipChanged,
      restartRequired: this._membershipChanged,
      trackedNodeIds: [...this.nodeIds],
      currentNodeIds: [...this._currentNodeIds],
      freshNodeCount: this._membershipChanged ? 0 : freshNodeCount,
      // Tracked nodes that have no fresh power reading right now (offline or telemetry stale).
      staleNodeIds: this._membershipChanged
        ? []
        : this.nodeIds.filter((id) => !(freshNodeCount > 0 && this._latestFreshNodeIds.includes(id))),
      currentWatts30s: this._membershipChanged ? null : currentWatts30s,
      energy24hKwh:
        !this._membershipChanged && last24h.hasObservedEnergy ? last24h.energyWh / 1000 : null,
      energy31dKwh:
        !this._membershipChanged && last31d.hasObservedEnergy ? last31d.energyWh / 1000 : null,
      whPerOutputToken24h:
        !this._membershipChanged && tracked24h?.fleetEnergyWh > 0 && tracked24h.coveredOutputTokens > 0
          ? tracked24h.fleetEnergyWh / tracked24h.coveredOutputTokens
          : null,
      outputTokens24h: last24h.outputTokens,
      coverage24hMs: last24h.fleetCoverageMs,
      /** Window these coverage figures are measured over — clients must not
       *  assume the window length. Fleet coverage is wall-clock time during
       *  which every node was fresh, so it is capped by this window, not by
       *  window × nodeCount (per-node totals live in nodeCoverage*Ms). */
      coverage24hWindowMs: DAY_MS,
      coverage31dMs: last31d.fleetCoverageMs,
      coverage31dWindowMs: RETENTION_MS,
      nodeCoverage24hMs: last24h.nodeCoverageMs,
      nodeCoverage31dMs: last31d.nodeCoverageMs,
      hourlyWatts24h: hourly.watts,
      /** How many nodes each hourly figure was summed over (null = no data in that slot). */
      hourlyReportingNodeCount24h: hourly.nodeCounts,
      // Present only while external meters are configured: the estimate's fields stay as they are.
      ...(this._wallNodeIds.length > 0 && !this._membershipChanged ? { wall: this._wallSnapshot(safeTimestamp) } : {}),
    };
  }

  /**
   * Hourly rows for the detailed energy page, oldest first (UTC hour starts, all retained
   * minute buckets). The client regroups them into days / its local day boundaries.
   * Per row: per-node Wh and coverage, fleet average watts over the covered time,
   * fleet Wh, and the output tokens seen (for efficiency). Hours with no coverage are omitted.
   */
  history(atMs = undefined) {
    const timestamp = this._time(atMs);
    const now = Number.isFinite(timestamp) ? timestamp : (this._latestRecordAt ?? 0);
    this._prune(now);
    const byHour = new Map();
    const learned = this._wallNodeIds.length > 0 ? this._ratios(now) : null;
    const ratios = learned?.byNode ?? null;
    const rowAt = (hourStart) => {
      let row = byHour.get(hourStart);
      if (!row) {
        row = {
          nodeWh: nodeValues(this.nodeIds),
          nodeCoverageMs: nodeValues(this.nodeIds),
          fleetWattMs: 0,
          fleetCoverageMs: 0,
          reportingWattMs: 0,
          reportingCoverageMs: 0,
          reportingNodeCount: null,
          outputTokens: 0,
          coveredOutputTokens: 0,
          parts: null,
          wall: null,
        };
        byHour.set(hourStart, row);
      }
      return row;
    };
    // Wall power of one minute (from the boundary on) or one whole hour (before it).
    const addWall = (row, { nodes, fleet }, outputTokens) => {
      row.wall ??= {
        wh: nodeValues(this.nodeIds),
        coverageMs: nodeValues(this.nodeIds),
        meteredMs: nodeValues(this.nodeIds),
        filledWh: nodeValues(this.nodeIds),
        filledMs: nodeValues(this.nodeIds),
        fleetWh: 0,
        fleetFilledWh: 0,
        fleetCoverageMs: 0,
        coveredTokens: 0,
      };
      for (const id of this.nodeIds) {
        const n = nodes[id];
        row.wall.wh[id] += n.wh;
        row.wall.coverageMs[id] += n.coverageMs;
        row.wall.meteredMs[id] += n.meteredMs;
        row.wall.filledWh[id] += n.filledWh;
        row.wall.filledMs[id] += n.filledMs;
      }
      if (fleet) {
        row.wall.fleetWh += fleet.wh;
        row.wall.fleetFilledWh += fleet.filledWh;
        row.wall.fleetCoverageMs += fleet.coverageMs;
        if (fleet.full) row.wall.coveredTokens += outputTokens;
      }
    };
    const boundary = this.wallStartMs ?? -Infinity;
    for (const bucket of this._buckets.values()) {
      const row = rowAt(Math.floor(bucket.minuteStartMs / HOUR_MS) * HOUR_MS);
      for (const id of this.nodeIds) {
        row.nodeWh[id] += bucket.nodeWh[id];
        row.nodeCoverageMs[id] += bucket.nodeCoverageMs[id];
      }
      if (bucket.parts) {
        row.parts ??= { gpuWh: nodeValues(this.nodeIds), cpuWh: nodeValues(this.nodeIds), coverageMs: nodeValues(this.nodeIds) };
        for (const [id, [gpuWh, cpuWh, coverageMs]] of Object.entries(bucket.parts)) {
          if (!this._nodeIdSet.has(id)) continue;
          row.parts.gpuWh[id] += gpuWh;
          row.parts.cpuWh[id] += cpuWh;
          row.parts.coverageMs[id] += coverageMs;
        }
      }
      const minute = this._wallNodeIds.length > 0 && bucket.minuteStartMs >= boundary ? this._wallMinute(bucket, ratios) : null;
      if (minute) addWall(row, minute, bucket.outputTokens);
      row.fleetWattMs += bucket.fleetWattMs;
      row.fleetCoverageMs += bucket.fleetCoverageMs;
      if (bucket.reporting) {
        row.reportingWattMs += bucket.reporting[0];
        row.reportingCoverageMs += bucket.reporting[1];
        row.reportingNodeCount =
          row.reportingNodeCount === null
            ? bucket.reporting[2]
            : Math.min(row.reportingNodeCount, bucket.reporting[2]);
      } else if (bucket.fleetCoverageMs > 0) {
        // Minutes recorded before the reporting series existed only hold the full-fleet one.
        row.reportingWattMs += bucket.fleetWattMs;
        row.reportingCoverageMs += bucket.fleetCoverageMs;
        row.reportingNodeCount =
          row.reportingNodeCount === null
            ? this.nodeIds.length
            : Math.min(row.reportingNodeCount, this.nodeIds.length);
      }
      row.outputTokens += bucket.outputTokens;
      row.coveredOutputTokens += bucket.coveredOutputTokens;
    }
    if (this._wallNodeIds.length > 0) {
      for (const [hourStart, hour] of this._preBoundaryHours(ratios, -Infinity)) addWall(rowAt(hourStart), hour, hour.outputTokens);
    }
    const round = (n, d = 3) => Math.round(n * 10 ** d) / 10 ** d;
    const roundAll = (map) => Object.fromEntries(Object.entries(map).map(([id, v]) => [id, round(v)]));
    const hourly = this._membershipChanged
      ? []
      : [...byHour.entries()]
          .sort(([a], [b]) => a - b)
          .filter(([, row]) =>
            Object.values(row.nodeCoverageMs).some((ms) => ms > 0) ||
            Object.values(row.wall?.coverageMs ?? {}).some((ms) => ms > 0) ||
            Object.values(row.wall?.filledMs ?? {}).some((ms) => ms > 0)
          )
          .map(([t, row]) => ({
            t,
            nodeWh: Object.fromEntries(Object.entries(row.nodeWh).map(([id, wh]) => [id, round(wh)])),
            nodeCoverageMs: row.nodeCoverageMs,
            avgWatts: row.fleetCoverageMs > 0 ? round(row.fleetWattMs / row.fleetCoverageMs, 1) : null,
            fleetEnergyWh: round(row.fleetWattMs / 3_600_000),
            fleetCoverageMs: row.fleetCoverageMs,
            // The series the charts draw: the sum over the machines that reported, so an hour
            // with one unit asleep still has a value. Falls back to the full-fleet series on
            // records written before it existed.
            avgReportingWatts:
              row.reportingCoverageMs > 0 ? round(row.reportingWattMs / row.reportingCoverageMs, 1) : null,
            reportingEnergyWh: round(row.reportingWattMs / 3_600_000),
            reportingCoverageMs: row.reportingCoverageMs,
            /** Fewest nodes the reporting series covered in this hour (null = no data). */
            reportingNodeCount: row.reportingNodeCount,
            outputTokens: row.outputTokens,
            coveredOutputTokens: row.coveredOutputTokens,
            // Pure additions: present only in hours that have them.
            ...(row.parts
              ? {
                  nodeGpuWh: roundAll(row.parts.gpuWh),
                  nodeCpuWh: roundAll(row.parts.cpuWh),
                  nodePartsCoverageMs: row.parts.coverageMs,
                }
              : {}),
            ...(row.wall
              ? {
                  nodeWallWh: roundAll(row.wall.wh),
                  nodeWallCoverageMs: row.wall.coverageMs,
                  nodeWallMeteredMs: row.wall.meteredMs,
                  nodeWallFilledWh: roundAll(row.wall.filledWh),
                  nodeWallFilledMs: row.wall.filledMs,
                  avgWallWatts: row.wall.fleetCoverageMs > 0 ? round((row.wall.fleetWh * 3_600_000) / row.wall.fleetCoverageMs, 1) : null,
                  fleetWallWh: round(row.wall.fleetWh),
                  fleetWallFilledWh: round(row.wall.fleetFilledWh),
                  fleetWallCoverageMs: row.wall.fleetCoverageMs,
                  wallCoveredOutputTokens: row.wall.coveredTokens,
                }
              : {}),
          }));
    return {
      estimated: true,
      membershipChanged: this._membershipChanged,
      generatedAt: now,
      retentionMs: RETENTION_MS,
      nodeIds: [...this.nodeIds],
      ...(learned
        ? {
            wallNodeIds: [...this._wallNodeIds],
            wallRatios: Object.fromEntries(this.nodeIds.map((id) => [id, learned.byNode.get(id) ?? null])),
          }
        : {}),
      hourly,
    };
  }

  /**
   * A state file from another fleet scope is not loaded (its aggregates would not be truthful for this fleet),
   * but it is kept: renamed beside the live file so the next flush cannot overwrite that history.
   */
  _archiveOutOfScopeState(raw) {
    const stamp = validNonnegativeSafeInteger(raw?.savedAt) ? raw.savedAt : Math.floor(this._now());
    const parsed = path.parse(this.filePath);
    const archivePath = path.join(parsed.dir, `${parsed.name}.scope-${stamp}${parsed.ext}`);
    try {
      // Same plausibility checks as _load, against the old file's own node set.
      const oldNodeIds = normalizeNodeIds(raw?.nodeIds);
      const seen = new Set();
      const plausible = [];
      for (const candidate of Array.isArray(raw?.buckets) ? raw.buckets : []) {
        const minuteStartMs = candidate?.minuteStartMs;
        if (!validNonnegativeSafeInteger(minuteStartMs) || minuteStartMs % MINUTE_MS !== 0 || seen.has(minuteStartMs)) {
          continue;
        }
        seen.add(minuteStartMs);
        const bucket = oldNodeIds.length > 0 ? restoreBucket(candidate, minuteStartMs, oldNodeIds) : null;
        if (bucket) plausible.push(bucket);
      }
      this.monthly.foldBuckets(plausible, {
        nowMs: this._now(),
        trackedSinceMs: validNonnegativeSafeInteger(raw?.tokensTrackedSinceMs) ? raw.tokensTrackedSinceMs : null,
      });
      // The old scope's metered nodes: its wall minutes are final now, so all of them fold.
      const oldWallIds = Object.keys(raw?.wallMeter ?? {}).filter((id) => oldNodeIds.includes(id));
      if (oldWallIds.length > 0) {
        this.monthly.foldWall(plausible, {
          nowMs: this._now(),
          settledBeforeMs: Infinity,
          nodeIds: oldNodeIds,
          wallNodeIds: oldWallIds,
          trackedSinceMs: validNonnegativeSafeInteger(raw?.tokensTrackedSinceMs) ? raw.tokensTrackedSinceMs : null,
        });
      }
      this.monthly.flush();
    } catch (error) {
      console.warn(`[FleetEnergyTracker] unable to roll up ${this.filePath}: ${error.message}`);
    }
    try {
      if (this._fs.existsSync(archivePath)) return;
      this._fs.renameSync(this.filePath, archivePath);
      this._removeRecent();
      console.warn(
        `[FleetEnergyTracker] fleet membership changed; previous energy history kept at ${archivePath}`
      );
    } catch (error) {
      console.warn(`[FleetEnergyTracker] unable to archive ${this.filePath}: ${error.message}`);
    }
  }

  /** Overlay the recent-changes file onto a freshly read full file, when it belongs to it. */
  _mergeRecent(raw) {
    let recent;
    try {
      recent = JSON.parse(this._fs.readFileSync(this.recentFilePath, "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") console.warn(`[FleetEnergyTracker] ignoring ${this.recentFilePath}: ${error.message}`);
      return raw;
    }
    if (
      recent?.version !== FILE_VERSION ||
      !Number.isFinite(raw?.savedAt) ||
      recent.baseSavedAt !== raw.savedAt ||
      !Array.isArray(recent.buckets) ||
      !Array.isArray(raw.buckets)
    ) {
      return raw;
    }
    const byMinute = new Map(raw.buckets.map((b) => [b?.minuteStartMs, b]));
    for (const b of recent.buckets) byMinute.set(b?.minuteStartMs, b);
    this._fullWriteNeeded = true;
    const merged = { ...raw, buckets: [...byMinute.values()] };
    for (const key of ["integrationHighWaterMs", "tokensTrackedSinceMs", "wallMeter"]) {
      if (Object.prototype.hasOwnProperty.call(recent, key)) merged[key] = recent[key];
    }
    return merged;
  }

  _removeRecent() {
    if (!this.recentFilePath) return;
    try {
      this._fs.unlinkSync(this.recentFilePath);
    } catch (error) {
      if (error?.code !== "ENOENT") console.warn(`[FleetEnergyTracker] unable to remove ${this.recentFilePath}: ${error.message}`);
    }
  }

  _load() {
    if (!this.filePath) return;
    try {
      const raw = this._mergeRecent(JSON.parse(this._fs.readFileSync(this.filePath, "utf8")));
      const legacyNodeIds = !Object.prototype.hasOwnProperty.call(raw || {}, "nodeIds");
      if (raw?.version !== FILE_VERSION || !Array.isArray(raw.buckets)) {
        return;
      }
      if (
        !legacyNodeIds &&
        (!Array.isArray(raw.nodeIds) ||
          raw.nodeIds.length !== this.nodeIds.length ||
          raw.nodeIds.some((id) => !this._nodeIdSet.has(id)))
      ) {
        this._archiveOutOfScopeState(raw);
        return;
      }

      const candidates = [...raw.buckets].sort(
        (left, right) => (left?.minuteStartMs ?? Infinity) - (right?.minuteStartMs ?? Infinity)
      );
      const seenMinuteStarts = new Set();
      let rejectedBucket = false;
      for (const candidate of candidates) {
        const minuteStartMs = candidate?.minuteStartMs;
        if (
          !validNonnegativeSafeInteger(minuteStartMs) ||
          minuteStartMs % MINUTE_MS !== 0 ||
          seenMinuteStarts.has(minuteStartMs)
        ) {
          rejectedBucket = true;
          continue;
        }
        seenMinuteStarts.add(minuteStartMs);
        const bucket = restoreBucket(candidate, minuteStartMs, this.nodeIds);
        if (!bucket) {
          rejectedBucket = true;
          continue;
        }
        this._buckets.set(minuteStartMs, bucket);
      }
      this._bucketsOrdered = true;
      this._latestBucketStart = [...this._buckets.keys()].at(-1) ?? null;

      let latestCoveredBucket = null;
      for (const bucket of this._buckets.values()) {
        const hasCoverage =
          bucket.fleetCoverageMs > 0 ||
          this.nodeIds.some((id) => bucket.nodeCoverageMs[id] > 0);
        if (hasCoverage) latestCoveredBucket = bucket;
      }
      const latestCoveredMinuteStart = latestCoveredBucket?.minuteStartMs ?? null;
      const creditedCoverageMs = latestCoveredBucket
        ? Math.max(
            latestCoveredBucket.fleetCoverageMs,
            ...Object.values(latestCoveredBucket.nodeCoverageMs)
          )
        : null;
      const hasPersistedHighWater = Object.prototype.hasOwnProperty.call(
        raw,
        "integrationHighWaterMs"
      );
      const persistedHighWater = raw.integrationHighWaterMs;
      const validPersistedHighWater =
        latestCoveredMinuteStart !== null &&
        validNonnegativeSafeInteger(persistedHighWater) &&
        persistedHighWater >= latestCoveredMinuteStart + creditedCoverageMs &&
        persistedHighWater <= latestCoveredMinuteStart + MINUTE_MS;
      let repairedHighWater = false;
      if (validPersistedHighWater) {
        this._integrationHighWaterMs = persistedHighWater;
      } else if (latestCoveredMinuteStart !== null) {
        this._integrationHighWaterMs = Math.min(
          latestCoveredMinuteStart + MINUTE_MS,
          Number.MAX_SAFE_INTEGER
        );
        repairedHighWater = true;
      } else {
        this._integrationHighWaterMs = null;
        repairedHighWater = hasPersistedHighWater && persistedHighWater !== null;
      }

      const trackedSince = raw.tokensTrackedSinceMs;
      const now = this._now();
      if (
        validNonnegativeSafeInteger(trackedSince) &&
        trackedSince % MINUTE_MS === 0 &&
        !(trackedSince > now)
      ) {
        this._tokensTrackedSinceMs = trackedSince;
      }
      if (raw.wallMeter && typeof raw.wallMeter === "object" && !Array.isArray(raw.wallMeter)) {
        for (const [id, value] of Object.entries(raw.wallMeter)) {
          if (this._nodeIdSet.has(id) && value && typeof value === "object") this._wallState[id] = value;
        }
      }
      // Hourly figures only exist before the wall boundary; anything else is dropped.
      const boundary = this.monthly.wallStartMs;
      if (boundary !== null && raw.wallHours && typeof raw.wallHours === "object" && !Array.isArray(raw.wallHours)) {
        for (const [id, list] of Object.entries(raw.wallHours)) {
          if (!this._nodeIdSet.has(id) || !Array.isArray(list)) continue;
          const hours = new Map();
          for (const entry of list) {
            const [start, wh] = Array.isArray(entry) ? entry : [];
            if (!validNonnegativeSafeInteger(start) || start % HOUR_MS !== 0 || start + HOUR_MS > boundary) continue;
            if (!validNonnegative(wh) || wh > MAX_WALL_WATTS) continue;
            hours.set(start, wh);
          }
          if (hours.size > 0) this._wallHours.set(id, hours);
        }
      }
      this._dirty = legacyNodeIds || rejectedBucket || repairedHighWater;
      // Recent-only writes build on this file, unless loading had to repair it. A rejected or
      // archived file never becomes the base: the first write after it is a full one.
      if (this._dirty) this._fullWriteNeeded = true;
      else if (Number.isFinite(raw.savedAt)) {
        this._baseSavedAt = raw.savedAt;
        this._lastFullWriteAt = raw.savedAt;
      }
      if (Number.isFinite(now)) this._prune(now);
    } catch (error) {
      if (error?.code === "ENOENT") return;
      console.warn(`[FleetEnergyTracker] unable to load ${this.filePath}: ${error.message}`);
    }
  }

  /**
   * Delete recorded history: everything, or only minutes older than `olderThanMs`.
   * Power baselines are kept, so integration carries on from the next sample.
   * @returns {number} how many minute buckets were removed
   */
  clear({ olderThanMs } = {}) {
    // Archive finished minutes first: a reset only empties the 31-day window.
    this._foldClosedMinutes(this._now());
    this._ratioCache = null;
    const all = !(Number.isFinite(olderThanMs) && olderThanMs > 0);
    const cutoff = all ? Infinity : this._now() - olderThanMs;
    let removed = 0;
    for (const minuteStartMs of [...this._buckets.keys()]) {
      if (minuteStartMs < cutoff) {
        this._buckets.delete(minuteStartMs);
        removed++;
      }
    }
    this._latestBucketStart = this._buckets.size
      ? Math.max(...this._buckets.keys())
      : null;
    this._pruneWallHours(cutoff, { endingBefore: false });
    if (all) this._tokensTrackedSinceMs = null;
    else if (this._tokensTrackedSinceMs !== null && this._tokensTrackedSinceMs < cutoff) {
      this._tokensTrackedSinceMs = this._buckets.size ? Math.min(...this._buckets.keys()) : null;
    }
    if (removed > 0) {
      this._dirty = true;
      try {
        this.flush();
      } catch (error) {
        console.error(`[FleetEnergyTracker] persist error: ${error.message}`);
      }
    }
    return removed;
  }

  flush() {
    try {
      this._foldClosedMinutes(this._now());
      this.monthly.flush();
    } catch (error) {
      console.error(`[FleetEnergyTracker] monthly persist error: ${error.message}`);
    }
    // Also consolidate when only the recent file holds the latest changes.
    if (!this.filePath || (!this._dirty && this._changedMinutes.size === 0 && !this._fullWriteNeeded)) return false;
    const now = this._now();
    if (Number.isFinite(now)) this._prune(now);
    const buckets = [...this._buckets.values()]
      .sort((left, right) => left.minuteStartMs - right.minuteStartMs)
      .map(serializeBucket);
    const state = {
      version: FILE_VERSION,
      nodeIds: this.nodeIds,
      savedAt: now,
      integrationHighWaterMs:
        this._integrationHighWaterMs === null
          ? null
          : Math.ceil(this._integrationHighWaterMs),
      tokensTrackedSinceMs: this._tokensTrackedSinceMs,
      ...(Object.keys(this._wallState).length > 0 ? { wallMeter: this._wallState } : {}),
      ...(this._wallHours.size > 0
        ? { wallHours: Object.fromEntries([...this._wallHours].map(([id, hours]) => [id, [...hours].sort(([a], [b]) => a - b)])) }
        : {}),
      buckets,
    };
    this._writeState(this.filePath, `${JSON.stringify(state)}\n`, this._fs);
    this._dirty = false;
    this._changedMinutes.clear();
    this._fullWriteNeeded = false;
    this._lastFullWriteAt = now;
    this._baseSavedAt = now;
    this._removeRecent();
    return true;
  }

  /**
   * The periodic flush: a full write when one is due (hourly, after a large change or a
   * removal), otherwise only the minutes changed since the last full write, to the small
   * recent file. flush() and close() always write the full file.
   */
  flushRecent() {
    try {
      this._foldClosedMinutes(this._now());
      this.monthly.flush();
    } catch (error) {
      console.error(`[FleetEnergyTracker] monthly persist error: ${error.message}`);
    }
    if (!this.filePath || !this._dirty) return false;
    const now = this._now();
    if (
      this._fullWriteNeeded ||
      this._baseSavedAt === null ||
      this._lastFullWriteAt === null ||
      now - this._lastFullWriteAt >= FULL_WRITE_INTERVAL_MS ||
      this._changedMinutes.size > MAX_RECENT_BUCKETS
    ) {
      return this.flush();
    }
    if (Number.isFinite(now)) this._prune(now);
    const buckets = [...this._changedMinutes]
      .sort((a, b) => a - b)
      .map((minute) => this._buckets.get(minute))
      .filter(Boolean)
      .map(serializeBucket);
    const recent = {
      version: FILE_VERSION,
      baseSavedAt: this._baseSavedAt,
      savedAt: now,
      integrationHighWaterMs: this._integrationHighWaterMs === null ? null : Math.ceil(this._integrationHighWaterMs),
      tokensTrackedSinceMs: this._tokensTrackedSinceMs,
      ...(Object.keys(this._wallState).length > 0 ? { wallMeter: this._wallState } : {}),
      buckets,
    };
    this._writeState(this.recentFilePath, `${JSON.stringify(recent)}\n`, this._fs);
    this._dirty = false;
    return true;
  }

  close() {
    if (this._flushTimer !== null) {
      this._clearInterval?.(this._flushTimer);
      this._flushTimer = null;
    }
    return this.flush();
  }
}

export default FleetEnergyTracker;
