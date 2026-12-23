import { expect, it, vi } from "vitest";
import { render } from "../../testing/render";
import { makeSpark } from "../../testing/fixtures";
import { LlmPanel } from "./LlmPanel";

vi.mock("./LlmTokenTotals", () => ({ LlmTokenTotals: () => null }));
vi.mock("./LlmDailyChart", () => ({ LlmDailyChart: () => null }));
vi.mock("./LlmTrendChart", () => ({ LlmTrendChart: () => null }));

// Live reading captured from dgpp-serve 0.4.12 on GB10 serving Muse-Glimmer-1.5-30B-NVFP4.
const dgpp = {
  ...makeSpark().metrics.llm[0],
  backend: "dgpp" as const,
  modelId: "muse-glimmer-1.5-30b",
  engineVersion: "0.4.12+g1d6f36369c65",
  kvCacheUsage: 0.627,
  kvCacheTokens: 524288,
  kvCacheTokensAvailable: 195515,
  kvCacheUsageBasis: "pool" as const,
  mtpDraftedTotal: 365918,
  mtpAcceptedTotal: 143668,
};

it("DGPP renders the engine badge, KV usage tile, and MTP accept tile when spec counters exist", () => {
  const llm = { ...dgpp, mtpAcceptanceRate: 0.3926 };
  const { container } = render(<LlmPanel llm={llm} sparkId="fixture" llmPort={8003} />);
  expect(container.textContent).toContain("DGPP");
  const mtpTile = container.querySelector('[aria-label="MTP accept info"]')!.closest(".sp-tile")!;
  expect(mtpTile.querySelector("b")!.textContent).toBe("0.39");
});

it("DGPP without spec counters omits the MTP tile rather than fabricating 0", () => {
  const llm = { ...dgpp, mtpAcceptanceRate: null, mtpDraftedTotal: null, mtpAcceptedTotal: null };
  const { container } = render(<LlmPanel llm={llm} sparkId="fixture" llmPort={8003} />);
  expect(container.querySelector('[aria-label="MTP accept info"]')).toBeNull();
});
