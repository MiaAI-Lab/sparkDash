import { describe, expect, it, vi } from "vitest";
import { SparkCard } from "./SparkCard";
import { makeSpark } from "../../testing/fixtures";
import { render } from "../../testing/render";

vi.mock("../../api/client", () => ({
  fetchLaunchers: () => new Promise(() => {}),
  runLauncher: vi.fn(),
  wakeSpark: vi.fn(),
}));

describe("Relay overview rates", () => {
  it("labels the live aggregate and held completed subtitle without a per-stream claim", () => {
    const spark = makeSpark();
    Object.assign(spark.metrics.llm[0], {
      backend: "relay", generationTps: 400, perStreamTps: null,
      lastCompletedDecodeTps: 90, lastCompletedPrefillTps: 1000,
      counterMeasurementValid: true, decodeActive: true,
    });
    const { container } = render(<SparkCard spark={spark} temperatureUnit="celsius" />);
    expect(container.textContent).toContain("Decode · total400.0tok/s");
    expect(container.textContent).toContain("90.0 tok/s · completed");
    expect(container.textContent).not.toContain("tok/s per stream");
  });

  it("keeps an unseeded live rate unknown while labeling valid completed counters", () => {
    const spark = makeSpark();
    Object.assign(spark.metrics.llm[0], {
      backend: "relay", generationTps: 0, measurementValid: false,
      counterMeasurementValid: true, lastCompletedDecodeTps: 90,
    });
    const { container } = render(<SparkCard spark={spark} temperatureUnit="celsius" />);
    expect(container.querySelector(".ov-tps__num")?.textContent).toBe("—");
    expect(container.textContent).toContain("90.0 tok/s · completed");
  });
});
