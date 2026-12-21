import { describe, expect, it } from "vitest";
import type { SparkSnapshot } from "../../api/types";
import { computeFleetTotals, formatCtx, pushRolling, shutdownWarnings, trendDeltaPct } from "./fleetStats";

function spark(over: Record<string, unknown>): SparkSnapshot {
  return { id: "a", name: "a", online: true, metrics: { storage: [], llm: [] }, ...over } as unknown as SparkSnapshot;
}

describe("fleetStats", () => {
  it("sums decode, power and memory for online units only", () => {
    const t = computeFleetTotals([
      spark({ metrics: { llm: [{ available: true, generationTps: 40 }, { available: false, generationTps: 9 }], gpu: { power: { draw: 100 }, vram: { used: 10, total: 100 } } } }),
      spark({ id: "b", metrics: { llm: [{ available: true, generationTps: 5.5 }], unifiedMemory: { used: 20, total: 100 }, gpu: null } }),
      spark({ id: "c", online: false, metrics: { llm: [], unifiedMemory: { used: 99, total: 100 } } }),
    ]);
    expect(t).toMatchObject({ total: 3, online: 2, decodeTps: 45.5, powerW: 100, memUsedMb: 30, memTotalMb: 300 });
  });

  it("reports no fleet power, not 0 W, when no online unit has power telemetry", () => {
    expect(computeFleetTotals([spark({ metrics: { llm: [], gpu: null } })]).powerW).toBeNull();
    const unavailable = { power: { draw: 0 }, metricAvailability: { powerDraw: false }, vram: { used: 1, total: 2 } };
    expect(computeFleetTotals([spark({ metrics: { llm: [], gpu: unavailable } })]).powerW).toBeNull();
    // A measured 0 W is still 0 W, and units without telemetry do not hide the ones with it.
    expect(computeFleetTotals([spark({ metrics: { llm: [], gpu: { power: { draw: 0 } } } })]).powerW).toBe(0);
    expect(
      computeFleetTotals([spark({ metrics: { llm: [], gpu: unavailable } }), spark({ id: "b", metrics: { llm: [], gpu: { power: { draw: 55 } } } })]).powerW
    ).toBe(55);
  });

  it("averages GPU temperature over online units that report one, null when none does", () => {
    const t = computeFleetTotals([
      spark({ metrics: { llm: [], gpu: { temperature: 60 } } }),
      spark({ id: "b", metrics: { llm: [], gpu: { temperature: 50 } } }),
      spark({ id: "c", metrics: { llm: [], gpu: { temperature: 0, metricAvailability: { temperature: false } } } }),
      spark({ id: "d", online: false, metrics: { llm: [], gpu: { temperature: 90 } } }),
      spark({ id: "e", metrics: { llm: [], gpu: { temperature: null } } }),
    ]);
    expect(t.gpuTempC).toBe(55);
    expect(computeFleetTotals([spark({ metrics: { llm: [], gpu: null } })]).gpuTempC).toBeNull();
  });

  it("leaves out an engine whose stats could not be read", () => {
    const t = computeFleetTotals([
      spark({ metrics: { llm: [{ available: true, generationTps: 40 }, { available: true, measurementValid: false, generationTps: 7 }] } }),
    ]);
    expect(t.decodeTps).toBe(40);
  });

  it("rolls a fixed window", () => {
    let b: number[] = [];
    for (let i = 0; i < 5; i++) b = pushRolling(b, i, 3);
    expect(b).toEqual([2, 3, 4]);
  });

  it("computes trend delta only with enough samples", () => {
    expect(trendDeltaPct([1, 2, 3])).toBeNull();
    expect(trendDeltaPct([10, 10, 10, 10, 20, 20, 20, 20])).toBeCloseTo(100);
    expect(trendDeltaPct([0, 0, 0, 0, 0, 0, 0, 5])).toBeNull();
  });

  it("lists interrupted work for shutdown warnings", () => {
    const w = shutdownWarnings([
      spark({ name: "x", metrics: { llm: [{ slotsActive: 2, requestsRunning: 1 }], comfy: { queueRunning: 1 } } }),
      spark({ name: "off", online: false, metrics: { llm: [{ slotsActive: 3 }] } }),
    ]);
    expect(w).toEqual(["x: 2 in-flight LLM requests", "x: ComfyUI job running"]);
  });
});
