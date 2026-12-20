import { describe, expect, it, vi } from "vitest";
import { SparkCard } from "./SparkCard";
import { makeSpark } from "../../testing/fixtures";
import { render } from "../../testing/render";

vi.mock("../../api/client", () => ({
  fetchLaunchers: () => new Promise(() => {}),
  runLauncher: vi.fn(),
  wakeSpark: vi.fn(),
}));

function withLlm(overrides: Record<string, unknown>) {
  const spark = makeSpark();
  Object.assign(spark.metrics.llm[0], { available: true, ...overrides });
  return spark;
}

describe("SparkCard when the engine's stats could not be read", () => {
  it("shows no rate instead of 0.0 tok/s, and says why on hover", () => {
    const { container } = render(
      <SparkCard
        spark={withLlm({ measurementValid: false, measurementError: "stats endpoint answered 500", generationTps: 0, prefillTps: 0 })}
        temperatureUnit="celsius"
      />,
    );
    expect(container.textContent).toMatch(/Decode—/);
    expect(container.textContent).toMatch(/Prefill—/);
    expect(container.textContent).not.toMatch(/Decode0\.0tok\/s/);
    expect(container.querySelector('[title*="answered 500"]')).not.toBeNull();
  });

  it("still shows a readable idle engine as 0.0 tok/s", () => {
    const { container } = render(
      <SparkCard spark={withLlm({ measurementValid: true, generationTps: 0, prefillTps: 0 })} temperatureUnit="celsius" />,
    );
    expect(container.textContent).toMatch(/Decode0\.0tok\/s/);
  });
});

describe("SparkCard with several LLM ports", () => {
  function twoPorts(first: number, second: number) {
    const spark = makeSpark();
    const base = spark.metrics.llm[0];
    spark.metrics.llm = [
      { ...base, available: true, measurementValid: true, modelId: "idle-model", generationTps: first },
      { ...base, available: true, measurementValid: true, modelId: "busy-model", generationTps: second },
    ] as typeof spark.metrics.llm;
    return spark;
  }

  it("shows the decoding port when the first port is idle", () => {
    const { container } = render(<SparkCard spark={twoPorts(0, 98.4)} temperatureUnit="celsius" />);
    expect(container.textContent).toMatch(/Decode98\.4tok\/s/);
    expect(container.textContent).toMatch(/busy-model/);
  });

  it("keeps the first port when every port is idle", () => {
    const { container } = render(<SparkCard spark={twoPorts(0, 0)} temperatureUnit="celsius" />);
    expect(container.textContent).toMatch(/Decode0\.0tok\/s/);
    expect(container.textContent).toMatch(/idle-model/);
  });
});
