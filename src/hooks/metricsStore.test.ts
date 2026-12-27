import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  _resetStore,
  backfillHistory,
  getMetricHistorySamples,
  HISTORY_MAX,
  ingestSnapshots,
  SPARKLINE_TAIL,
} from "./metricsStore";
import { TimedRingBuffer } from "./ringBuffer";
import { makeSpark } from "../testing/fixtures";

describe("metric history while Overview is open", () => {
  beforeEach(_resetStore);

  it("keeps chart data available without copying the entire series when no chart is open", () => {
    const spark = makeSpark();
    const count = Math.min(3_600, HISTORY_MAX - 1);
    const older = Array.from({ length: count }, (_, i) => ({ at: i * 1_000, value: i % 100 }));
    backfillHistory(spark.id, "gpu.usage", older);

    // Overview draws its own short trends. Count copies during one live update only.
    // Opening a detail chart afterward is allowed to read the entire series.
    const copies = vi.spyOn(TimedRingBuffer.prototype, "toArray");
    ingestSnapshots([spark], count * 1_000);
    const largestCopy = Math.max(0, ...copies.mock.results.map((r) => r.type === "return" ? r.value.length : 0));
    copies.mockRestore();

    const readings = getMetricHistorySamples(spark.id, "gpu.usage");
    expect(readings).toHaveLength(count + 1);
    expect(readings[0]).toEqual(older[0]);
    expect(readings.at(-1)).toEqual({ at: count * 1_000, value: spark.metrics.gpu!.usage });
    expect(largestCopy).toBeLessThanOrEqual(SPARKLINE_TAIL);
  });

  it("keeps old chart snapshots stable across backfill, new readings and removal", () => {
    const spark = makeSpark();
    const read = () => getMetricHistorySamples(spark.id, "gpu.usage");
    ingestSnapshots([spark], 2_000);
    const original = read();
    expect(read()).toBe(original);
    backfillHistory(spark.id, "gpu.temp", [{ at: 1_000, value: 57 }]);
    expect(read()).toBe(original);
    backfillHistory(spark.id, "gpu.usage", [{ at: 1_000, value: 11 }]);
    const filled = read();
    expect(filled.map((s) => s.value)).toEqual([11, 42]);
    spark.metrics.gpu!.usage = 73;
    ingestSnapshots([spark], 3_000);
    expect(read().map((s) => s.value)).toEqual([11, 42, 73]);
    ingestSnapshots([], 4_000);
    expect(read()).toHaveLength(0);
    expect(filled).toHaveLength(2);
    expect(original).toHaveLength(1);
  });
});

describe("metricsStore timestamp contract", () => {
  beforeEach(_resetStore);

  it.each([1_000, 2_000, 5_000])("preserves a %sms source cadence", (interval) => {
    const spark = makeSpark();
    ingestSnapshots([spark], 10_000);
    spark.metrics.gpu!.usage = 50;
    ingestSnapshots([spark], 10_000 + interval);
    expect(getMetricHistorySamples(spark.id, "gpu.usage")).toEqual([
      { at: 10_000, value: 42 },
      { at: 10_000 + interval, value: 50 },
    ]);
  });

  it("replaces duplicate frames and retains real disconnect gaps", () => {
    const spark = makeSpark();
    ingestSnapshots([spark], 1_000);
    spark.metrics.gpu!.usage = 55;
    ingestSnapshots([spark], 1_000);
    spark.metrics.gpu!.usage = 60;
    ingestSnapshots([spark], 61_000);
    expect(getMetricHistorySamples(spark.id, "gpu.usage")).toEqual([
      { at: 1_000, value: 55 },
      { at: 61_000, value: 60 },
    ]);
  });

  it("ignores out-of-order frames instead of rewinding chart time", () => {
    const spark = makeSpark();
    ingestSnapshots([spark], 5_000);
    spark.metrics.gpu!.usage = 99;
    ingestSnapshots([spark], 4_000);
    expect(getMetricHistorySamples(spark.id, "gpu.usage")).toEqual([
      { at: 5_000, value: 42 },
    ]);
  });

  it("does not record unavailable GPU fields as fabricated zero readings", () => {
    const spark = makeSpark();
    spark.metrics.gpu!.metricAvailability = {
      temperature: false, usage: false, powerDraw: false, powerLimit: false, vramUsed: false, vramTotal: false,
    };
    spark.metrics.gpu!.usage = 0;
    spark.metrics.gpu!.temperature = 0;
    spark.metrics.gpu!.power = { draw: 0, limit: 0 };
    ingestSnapshots([spark], 10_000);
    expect(getMetricHistorySamples(spark.id, "gpu.usage")).toEqual([]);
    expect(getMetricHistorySamples(spark.id, "gpu.temp")).toEqual([]);
    expect(getMetricHistorySamples(spark.id, "gpu.powerPct")).toEqual([]);
  });

  it("includes recovered prompt work in the prefill trend", () => {
    const spark = makeSpark();
    spark.llmPorts = [8888];
    Object.assign(spark.metrics.llm[0], { generationTps: 0, completedDecodeTps: 400, prefillTps: 0, completedPrefillTps: 40000 });
    ingestSnapshots([spark], 1_000);
    expect(getMetricHistorySamples(spark.id, "llm:8888.prefill")).toEqual([{ at: 1_000, value: 40000 }]);
    expect(getMetricHistorySamples(spark.id, "llm:8888.tps")).toEqual([{ at: 1_000, value: 400 }]);
  });

  it("leaves a gap, not a zero, for an LLM poll whose stats could not be read", () => {
    const spark = makeSpark();
    spark.llmPorts = [8888];
    Object.assign(spark.metrics.llm[0], { available: true, generationTps: 40, prefillTps: 900, measurementValid: true });
    ingestSnapshots([spark], 1_000);
    Object.assign(spark.metrics.llm[0], { generationTps: 0, prefillTps: 0, measurementValid: false });
    ingestSnapshots([spark], 3_000);
    Object.assign(spark.metrics.llm[0], { generationTps: 42, prefillTps: 0, measurementValid: true });
    ingestSnapshots([spark], 5_000);
    expect(getMetricHistorySamples(spark.id, "llm:8888.tps")).toEqual([
      { at: 1_000, value: 40 },
      { at: 5_000, value: 42 },
    ]);
    expect(getMetricHistorySamples(spark.id, "llm:8888.prefill")).toEqual([
      { at: 1_000, value: 900 },
      { at: 5_000, value: 0 },
    ]);
  });
});
