import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n, setLocale } from "../../i18n";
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

const base = { ...makeSpark().metrics.llm[0], backend: "vllm" as const, available: true };

describe("request tiles", () => {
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

describe("request tile catalogs", () => {
  afterEach(async () => {
    await act(() => setLocale("en"));
  });

  it("labels the request tiles from each catalog, never the English fallback", async () => {
    const llm = { ...base, requestsPerSec: 1.5, requestsOk24h: 90, requestsFailed24h: 10 };
    const { container } = render(<LlmPanel llm={llm} sparkId="fixture" llmPort={8888} />);
    for (const locale of ["zh-CN", "zh-TW", "ko"] as const) {
      await act(async () => setLocale(locale));
      const shown = tiles(container);
      for (const key of ["reqPerSec", "ok24h", "fail24h"]) {
        const label = i18n.t(`spark:llm.tiles.${key}`);
        expect(label, `${locale} llm.tiles.${key}`).not.toBe(i18n.t(`spark:llm.tiles.${key}`, { lng: "en" }));
        expect(shown[label], `${locale} llm.tiles.${key}`).toBeDefined();
        expect(i18n.t(`spark:llm.metricHelp.${key}`), `${locale} llm.metricHelp.${key}`).not.toBe(
          i18n.t(`spark:llm.metricHelp.${key}`, { lng: "en" })
        );
      }
    }
  });
});
