import { describe, expect, it, vi } from "vitest";
import { render } from "../../testing/render";
import { makeSpark } from "../../testing/fixtures";
import { LlmPanel } from "./LlmPanel";

vi.mock("./LlmTokenTotals", () => ({ LlmTokenTotals: () => null }));
vi.mock("./LlmDailyChart", () => ({ LlmDailyChart: () => null }));
vi.mock("./LlmTrendChart", () => ({ LlmTrendChart: () => null }));

describe("engine version chip", () => {
  it("shows the version vLLM reported on /version", () => {
    const llm = {
      ...makeSpark().metrics.llm[0],
      backend: "vllm" as const,
      available: true,
      engineVersion: "0.11.0",
    };
    const { container } = render(<LlmPanel llm={llm} sparkId="fixture" llmPort={8888} />);
    expect(container.textContent).toContain("vLLM · :8888 · v0.11.0");
  });

  it("leaves the chip unchanged when no version was read", () => {
    const llm = {
      ...makeSpark().metrics.llm[0],
      backend: "vllm" as const,
      available: true,
      engineVersion: null,
    };
    const { container } = render(<LlmPanel llm={llm} sparkId="fixture" llmPort={8888} />);
    expect(container.textContent).toContain("vLLM · :8888");
    expect(container.textContent).not.toContain("vLLM · :8888 ·");
  });

  it("shows Tessera's version without calling it vLLM", () => {
    const llm = {
      ...makeSpark().metrics.llm[0],
      backend: "tessera" as const,
      available: true,
      engineVersion: "0.8.10",
    };
    const { container } = render(<LlmPanel llm={llm} sparkId="fixture" llmPort={8888} />);
    expect(container.textContent).toContain("Tessera · :8888 · v0.8.10");
    expect(container.textContent).not.toContain("vLLM · :8888");
  });

  it("leaves Tessera prefill unknown instead of showing zero", () => {
    const llm = {
      ...makeSpark().metrics.llm[0],
      backend: "tessera" as const,
      available: true,
      measurementValid: true,
      generationTps: 75.29,
      prefillTps: null,
      prefillActive: false,
    };
    const { container } = render(<LlmPanel llm={llm} sparkId="fixture" llmPort={8888} />);
    expect(container.textContent).toContain("75.3tok/s");
    expect(container.textContent).toContain("Not measured live");
    expect(container.textContent).not.toContain("0.0tok/s");
  });

  it("shows the version TensorFold's /health names", () => {
    const llm = {
      ...makeSpark().metrics.llm[0],
      backend: "tensorfold" as const,
      available: true,
      engineVersion: "0.6.0",
    };
    const { container } = render(<LlmPanel llm={llm} sparkId="fixture" llmPort={8888} />);
    expect(container.textContent).toContain("TensorFold · :8888 · v0.6.0");
  });
});
