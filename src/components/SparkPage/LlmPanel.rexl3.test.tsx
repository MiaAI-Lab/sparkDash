import { expect, it, vi } from "vitest";
import { render } from "../../testing/render";
import { makeSpark } from "../../testing/fixtures";
import { LlmPanel } from "./LlmPanel";

vi.mock("./LlmTokenTotals", () => ({ LlmTokenTotals: () => null }));
vi.mock("./LlmDailyChart", () => ({ LlmDailyChart: () => null }));
vi.mock("./LlmTrendChart", () => ({ LlmTrendChart: () => null }));

// A live reading from the REXL3 runtime on /metrics: rexl3_spec_accepted_total /
// rexl3_spec_drafted_total over the engine lifetime.
const rexl3 = {
  ...makeSpark().metrics.llm[0],
  backend: "rexl3" as const,
  mtpDraftedTotal: 315117,
  mtpAcceptedTotal: 225581,
};

it("rexl3 shows the MTP accept tile from the engine's spec-decode counters", () => {
  const llm = { ...rexl3, mtpAcceptanceRate: 0.7161 };
  const { container } = render(<LlmPanel llm={llm} sparkId="fixture" llmPort={8000} />);
  const tile = container.querySelector('[aria-label="MTP accept info"]')!.closest(".sp-tile")!;
  expect(tile.querySelector("b")!.textContent).toBe("0.72");
});

it("rexl3 without spec counters shows no MTP tile rather than a fabricated one", () => {
  const { container } = render(<LlmPanel llm={rexl3} sparkId="fixture" llmPort={8000} />);
  expect(container.querySelector('[aria-label="MTP accept info"]')).toBeNull();
});