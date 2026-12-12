import { act } from "react";
import { afterEach, expect, it } from "vitest";
import type { ToolEvalProgress, ToolEvalRun } from "../../../api/types";
import { i18n, setLocale } from "../../../i18n";
import { render } from "../../../testing/render";
import { LiveRun } from "./LiveRun";
import type { Followed } from "./hooks";
import { type NormToolResult } from "./normalize";
import { ToolResult } from "./ToolResult";
import { scenarioStatusLabel } from "./status";

const run: ToolEvalRun = {
  id: "run-1", sparkId: "spark-1", type: "tool-eval", typeLabel: "Tool Eval", status: "running",
  startedAt: Date.now() - 2_000, finishedAt: null, exitCode: null, label: "", port: 8000,
  model: null, baseUrl: "http://localhost:8000", command: "tool-eval-bench", options: {}, summary: null, resultCached: false,
};

const progress: ToolEvalProgress = {
  phase: "running", server: null, model: null, total: 3, index: 1, done: 1, current: null,
  counts: { pass: 1, partial: 0, fail: 0, other: 0 }, points: 2, finalScore: null, error: null,
  scenarios: [{ id: "A-1", title: "Partial score", category: "A", status: "partial", points: 2, durationSeconds: null }],
};

const followed: Followed = { run, job: null, lines: [], events: [], partial: "", progress, noLive: false };

const result: NormToolResult = {
  score: 85, rating: null, deployability: null, responsiveness: null, total: 3, safety: [], runId: null,
  version: null, model: null, backend: null, config: {}, counts: { pass: 1, partial: 1, fail: 0, other: 0 },
  categories: [
    { id: "A", name: "Selection", percent: 85, points: 8.5, maxPoints: 10, raw: {} },
    { id: "B", name: null, percent: null, points: null, maxPoints: null, raw: {} },
  ],
  scenarios: [
    { id: "A-1", title: "Partial score", category: "A", status: "partial", rawStatus: null, points: 2.5, maxPoints: 3, durationSeconds: null, reasoning: null, raw: {} },
    { id: "A-2", title: "Unknown maximum", category: "A", status: "pass", rawStatus: null, points: 1, maxPoints: null, durationSeconds: null, reasoning: null, raw: {} },
  ],
};

afterEach(async () => { await act(async () => { await setLocale("en"); }); });

it("localizes Tool Eval points, percentage accessibility text, and unknown scores", async () => {
  await setLocale("en");
  const view = render(
    <>
      <LiveRun followed={followed} polling scenarioMode onStop={() => {}} onStopWatching={() => {}} onAttach={() => {}} onRefresh={() => {}} onDismiss={() => {}} onViewResult={() => {}} pollError={null} actionError={null} />
      <ToolResult data={result} raw={{}} />
    </>,
  );

  expect(view.container.querySelector(".te-bar")?.getAttribute("aria-valuetext")).toBe("1 of 3 scenarios");
  expect(view.container.querySelector(".te-scn-list li")?.getAttribute("title")).toBe("Partial score · 2 pts");
  expect(view.container.querySelector(".te-catbars li")?.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("A: 85 percent");
  expect(view.container.querySelectorAll(".te-catbars li")[1]?.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("B: no score");
  expect(view.container.textContent).toContain("2.5/3 pts");
  expect(view.container.textContent).toContain("1 pts");

  await act(async () => { await setLocale("zh-CN"); });
  expect(view.container.querySelector(".te-bar")?.getAttribute("aria-valuetext")).toBe("1 / 3 个场景");
  expect(view.container.querySelector(".te-scn-list li")?.getAttribute("title")).toBe("Partial score · 2 分");
  expect(view.container.querySelector(".te-catbars li")?.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("A：85%");
  expect(view.container.querySelectorAll(".te-catbars li")[1]?.querySelector('[role="img"]')?.getAttribute("aria-label")).toBe("B：无得分");
  expect(view.container.textContent).toContain("2.5/3 分");
  expect(view.container.textContent).toContain("1 分");
  expect(view.container.querySelector(".te-scn-list li")?.textContent).toContain("部分通过");
  expect(view.container.querySelectorAll(".te-scn-row__head")[1].textContent).toContain("通过");
  expect(scenarioStatusLabel("custom/tool-code", i18n.getFixedT("zh-CN", "tooleval"))).toBe("custom/tool-code");
  expect(view.container.textContent).not.toContain("pts");
  expect(view.container.textContent).not.toContain("percent");
});
