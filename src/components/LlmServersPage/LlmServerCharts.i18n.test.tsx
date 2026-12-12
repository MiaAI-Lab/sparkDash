import { act } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { setLocale } from "../../i18n";
import { render } from "../../testing/render";
import { LlmLineChart, LlmQueueChart, LlmStateChart, LlmTokenFlowChart } from "./LlmServerCharts";

const points = [{
  t: 1_000,
  queueWait: { avg: 1, max: 1, n: 1 },
  prefillSeconds: { avg: 2, max: 2, n: 1 },
  decodeSeconds: { avg: 3, max: 3, n: 1 },
  overheadSeconds: { avg: 4, max: 4, n: 1 },
  promptTokens: { avg: 100, max: 100, n: 1 },
  cachedTokens: { avg: 25, max: 25, n: 1 },
  requestsWaiting: { avg: 2, max: 2, n: 1 },
  requestsRunning: { avg: 1, max: 1, n: 1 },
  perStreamTps: { avg: 12, max: 12, n: 1 },
}];

const charts = () => {
  return <>
    <LlmLineChart points={points} ariaLabel="trend" series={[{ id: "trend", label: "Trend", values: [2], color: "red" }]} />
    <LlmStateChart points={points} labels={{ queue: "Queue", prefill: "Prefill", decode: "Decode", overhead: "Overhead", empty: "Empty" }} />
    <LlmTokenFlowChart points={points} labels={{ cached: "Cached", computed: "Computed", empty: "Empty" }} />
    <LlmQueueChart points={points} labels={{ queue: "Queue", running: "Running", decode: "Decode", empty: "Empty" }} />
  </>;
};

beforeEach(async () => { await act(() => setLocale("en")); });
afterEach(async () => { await act(() => setLocale("en")); });

it("localizes chart peak legends and per-bucket descriptions without changing chart data", async () => {
  const { container } = render(charts());
  const geometry = [...container.querySelectorAll("polyline")].map((line) => line.getAttribute("points"));
  expect(container.textContent).toContain("peak 2.0");
  expect([...container.querySelectorAll('[role="img"]')].map((node) => node.getAttribute("aria-label"))).toContain("Queue, Prefill, Decode, Overhead per bucket");
  expect([...container.querySelectorAll('[role="img"]')].map((node) => node.getAttribute("aria-label"))).toContain("Cached, Computed prompt tokens per bucket");
  expect([...container.querySelectorAll('[role="img"]')].map((node) => node.getAttribute("aria-label"))).toContain("Queue, Running and Decode per bucket");

  await act(() => setLocale("zh-CN"));
  expect(container.textContent).toContain("峰值 2.0");
  expect([...container.querySelectorAll('[role="img"]')].map((node) => node.getAttribute("aria-label"))).toContain("每个时间段的Queue、Prefill、Decode和Overhead");
  expect([...container.querySelectorAll('[role="img"]')].map((node) => node.getAttribute("aria-label"))).toContain("每个时间段的Cached与Computed提示 Token");
  expect([...container.querySelectorAll('[role="img"]')].map((node) => node.getAttribute("aria-label"))).toContain("每个时间段的Queue、Running和Decode");
  expect([...container.querySelectorAll("polyline")].map((line) => line.getAttribute("points"))).toEqual(geometry);
});
