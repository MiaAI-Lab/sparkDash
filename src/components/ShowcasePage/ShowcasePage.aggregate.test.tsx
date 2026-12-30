import { act } from "react";
import { expect, it, vi } from "vitest";
import { fetchSparkMetrics, fetchSparks, getShowcase, listShowcase } from "../../api/client";
import type { SparkConfig } from "../../api/types";
import { makeSpark } from "../../testing/fixtures";
import { flush, render } from "../../testing/render";
import { ShowcasePage } from "./ShowcasePage";

vi.mock("../../api/client", () => ({
  cancelShowcase: vi.fn(),
  cancelShowcaseBeacon: vi.fn(),
  clearShowcaseHistory: vi.fn(),
  fetchSettings: vi.fn().mockResolvedValue({ timeZone: "", hour12: false }),
  fetchSparkMetrics: vi.fn(),
  fetchSparks: vi.fn(),
  getShowcase: vi.fn(),
  listShowcase: vi.fn(),
  startShowcase: vi.fn(),
}));

it("shows the measured aggregate instead of adding up finished streams", async () => {
  vi.mocked(fetchSparks).mockResolvedValue({ sparks: [makeSpark() as unknown as SparkConfig] });
  vi.mocked(fetchSparkMetrics).mockResolvedValue({ metrics: { llm: [] } } as never);
  vi.mocked(listShowcase).mockResolvedValue({
    active: null,
    history: [{
      sessionId: "session-1", sparkId: "spark-1", status: "completed", port: 8000,
      streamCount: 4, totalTokens: 404, meanDecodeTps: 100, peakStreamTps: 100,
    }],
  });
  vi.mocked(getShowcase).mockResolvedValue({
    sessionId: "session-1", sparkId: "spark-1", status: "completed", rev: 1, port: 8000,
    aggregateDecodeTps: 200, aggregateDecodeTpsPeak: 210, error: null, fromHistory: true,
    streams: Array.from({ length: 4 }, (_, i) => ({
      streamId: String(i), label: "p", prompt: "prompt", status: "completed" as const,
      content: "x", contentLength: 1, tokenCount: 101, ttftMs: 1,
      decodeTps: 100, liveTokPerSec: 100, peakTokPerSec: 100, model: "m", error: null,
    })),
  });
  const { container } = render(<ShowcasePage sparkId="spark-1" embedded />);
  await flush();
  await flush();
  const button = (text: string) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(text) || b.title === text);
  if (!button("View this run")) await act(async () => button("History")!.click());
  await flush();
  await act(async () => button("View this run")!.click());
  await flush();
  const hero = container.querySelector(".showcase-metrics__hero")!;
  expect(hero.querySelector(".showcase-metrics__hero-value")!.textContent).toBe("200tok/s");
  expect(hero.querySelector(".showcase-metrics__sub")!.textContent).toBe("peak 210");
});
