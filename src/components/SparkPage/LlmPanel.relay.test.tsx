import { describe, expect, it, vi } from "vitest";
import { render } from "../../testing/render";
import { makeSpark } from "../../testing/fixtures";
import { LlmPanel } from "./LlmPanel";

vi.mock("./LlmTokenTotals", () => ({ LlmTokenTotals: () => null }));
vi.mock("./LlmDailyChart", () => ({ LlmDailyChart: () => null }));
vi.mock("./LlmTrendChart", () => ({ LlmTrendChart: () => null }));

describe("Relay telemetry", () => {
  it("labels active decode and prefill values as live, not last completions", () => {
    const llm = {
      ...makeSpark().metrics.llm[0],
      backend: "relay" as const,
      generationTps: 105,
      perStreamTps: null,
      prefillTps: 12000,
      prefillTpsSource: "live" as const,
      prefillActive: true,
      decodeActive: true,
      measurementValid: true,
    };
    const { container } = render(<LlmPanel llm={llm} sparkId="fixture" llmPort={8888} />);
    expect(container.textContent).toContain("Decode · aggregate105.0tok/s");
    expect(container.textContent).not.toContain("last completions");
    expect(container.textContent).not.toContain("Prefill · completed");
  });

  it("shows queue, slots and completed rates without claiming KV occupancy", () => {
    const llm = {
      ...makeSpark().metrics.llm[0],
      backend: "relay" as const,
      contextLength: 1048576,
      slotsActive: 4,
      slotsTotal: 4,
      requestsRunning: 4,
      requestsWaiting: 3,
      perStreamTps: 100,
      lastCompletedDecodeTps: 100,
      counterMeasurementValid: true,
      prefillTpsSource: "completed-split" as const,
      kvCacheUsage: null,
      prefixCacheHitRate: 0.5,
      ttftP95Seconds: null,
      e2eP95Seconds: null,
      itlP95Seconds: null,
      mtpAcceptanceRate: null,
      preemptionsTotal: null,
    };
    const { container } = render(<LlmPanel llm={llm} sparkId="fixture" llmPort={8888} />);
    const labels = [...container.querySelectorAll(".sp-tile")].map(
      (el) => el.querySelector("span")?.textContent,
    );
    expect(labels).toContain("Running / waiting");
    expect(labels).toContain("Prefix hit");
    expect(labels).not.toContain("KV cache");
    expect(container.textContent).toContain("4 / 4");
    expect(container.textContent).toContain("last completions");
  });
});
