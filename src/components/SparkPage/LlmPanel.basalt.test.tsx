import { describe, expect, it, vi } from "vitest";
import { render } from "../../testing/render";
import { makeSpark } from "../../testing/fixtures";
import { LlmPanel } from "./LlmPanel";

vi.mock("./LlmTokenTotals", () => ({ LlmTokenTotals: () => null }));
vi.mock("./LlmDailyChart", () => ({ LlmDailyChart: () => null }));
vi.mock("./LlmTrendChart", () => ({ LlmTrendChart: () => null }));

// Basalt's openmetrics carries the latency histograms, cache-hit and MTP counters
// and the request gauges; KV occupancy and preemptions it does not report stay hidden.
describe("Basalt engine tiles", () => {
  it("shows the measured tiles and hides what Basalt does not report", () => {
    const llm = {
      ...makeSpark().metrics.llm[0],
      backend: "basalt" as const,
      requestsRunning: 1,
      requestsWaiting: 0,
      ttftP95Seconds: 0.475,
      e2eP95Seconds: 3.91,
      itlP95Seconds: 0.007,
      mtpAcceptanceRate: 0.7278,
      prefixCacheHitRate: 0.9141,
      kvCacheUsage: null,
      preemptionsTotal: null,
    };
    const { container } = render(<LlmPanel llm={llm} sparkId="fixture" llmPort={8080} />);
    const labels = [...container.querySelectorAll(".sp-tile")].map((el) => el.querySelector("span")?.textContent);
    expect(labels).toContain("TTFT p95");
    expect(labels).toContain("E2E p95");
    expect(labels).toContain("Inter-token p95");
    expect(labels).toContain("MTP accept");
    expect(labels).toContain("Prefix hit");
    expect(labels).toContain("Running / waiting");
    expect(labels).not.toContain("KV cache");
    expect(labels).not.toContain("Preempts");
  });
});
