import { describe, expect, it, vi } from "vitest";
import { render } from "../../testing/render";
import { makeSpark } from "../../testing/fixtures";
import { LlmPanel } from "./LlmPanel";

vi.mock("./LlmTokenTotals", () => ({ LlmTokenTotals: () => null }));
vi.mock("./LlmDailyChart", () => ({ LlmDailyChart: () => null }));
vi.mock("./LlmTrendChart", () => ({ LlmTrendChart: () => null }));

const tiles = (c: HTMLElement) =>
  Object.fromEntries(
    [...c.querySelectorAll(".sp-tile")].map((el) => [el.querySelector("span")?.textContent, el.querySelector("b")] as const)
  );

describe("request tiles", () => {
  const base = { ...makeSpark().metrics.llm[0], backend: "vllm" as const, available: true };

  it("shows req/s and 24 h counts, warning when more than 5% failed", () => {
    const llm = { ...base, requestsPerSec: 1.5, requestsOk24h: 90, requestsFailed24h: 10 };
    const t = tiles(render(<LlmPanel llm={llm} sparkId="fixture" llmPort={8888} />).container);
    expect(t["Req/s"]?.textContent).toBe("1.50");
    expect(t["24h OK"]?.textContent).toBe("90");
    expect(t["24h fail"]?.textContent).toBe("10");
    expect(t["24h fail"]?.className).toBe("text-warning");
    expect(t["24h fail"]?.parentElement?.querySelector("small")?.textContent).toBe("10.0%");
  });

  it("does not warn at or below 5%", () => {
    const llm = { ...base, requestsPerSec: 0, requestsOk24h: 95, requestsFailed24h: 5 };
    const t = tiles(render(<LlmPanel llm={llm} sparkId="fixture" llmPort={8888} />).container);
    expect(t["24h fail"]?.className).toBe("");
  });

  it("hides the tiles when the engine publishes no request counter", () => {
    const llm = { ...base, backend: "llama.cpp" as const, requestsPerSec: null, requestsOk24h: null, requestsFailed24h: null };
    const t = tiles(render(<LlmPanel llm={llm} sparkId="fixture" llmPort={8888} />).container);
    expect(t["Req/s"]).toBeUndefined();
    expect(t["24h fail"]).toBeUndefined();
  });
});
