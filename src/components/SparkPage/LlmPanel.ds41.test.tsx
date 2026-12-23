import { expect, it, vi } from "vitest";
import { render } from "../../testing/render";
import { makeSpark } from "../../testing/fixtures";
import { LlmPanel } from "./LlmPanel";

vi.mock("./LlmTokenTotals", () => ({ LlmTokenTotals: () => null }));
vi.mock("./LlmDailyChart", () => ({ LlmDailyChart: () => null }));
vi.mock("./LlmTrendChart", () => ({ LlmTrendChart: () => null }));

it("ds41-fast renders its badge, engine tiles and a completed prefill label", () => {
  const llm = {
    ...makeSpark().metrics.llm[0],
    backend: "ds41" as const,
    kvCacheUsage: 0.25,
    kvCacheTokens: 2_097_152,
    kvCacheTokensAvailable: null,
    requestsRunning: 3,
    requestsWaiting: 2,
    mtpAcceptanceRate: 0.6,
    prefillTps: 5000,
    prefillTpsSource: "completed-split" as const,
    uncachedPrefillTps: 5000,
    cachedPrefillTps: 0,
  };
  const { container } = render(<LlmPanel llm={llm} sparkId="fixture" llmPort={8199} />);
  expect(container.textContent).toContain("ds41-fast · :8199");
  expect(container.textContent).toContain("Prefill · last completed");
  const tile = (label: string) =>
    container.querySelector(`[aria-label="${label} info"]`)!.closest(".sp-tile")!.querySelector("b")!.textContent;
  expect(tile("MTP accept")).toBe("0.60");
  expect(tile("KV cache")).toBe("25%");
});
