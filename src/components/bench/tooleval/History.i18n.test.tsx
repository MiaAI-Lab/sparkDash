import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { fetchToolEvalResult, fetchToolEvalRuns } from "../../../api/client";
import type { ToolEvalRun } from "../../../api/types";
import { setLocale } from "../../../i18n";
import { makeSpark } from "../../../testing/fixtures";
import { render } from "../../../testing/render";
import { BenchSparksContext } from "../SparkChips";
import { History } from "./History";

vi.mock("../../../api/client", () => ({
  fetchToolEvalRuns: vi.fn(),
  fetchToolEvalResult: vi.fn(),
}));

afterEach(async () => { await act(() => setLocale("en")); });

it("keeps both runs selected and uses complete localized comparison sentences on one or two Sparks", async () => {
  const here = { ...makeSpark("a"), name: "East & West" };
  const there = { ...makeSpark("b"), name: "Node <B>" };
  const run: ToolEvalRun = {
    id: "first", sparkId: here.id, type: "tool-eval", typeLabel: "Tool Eval", status: "completed",
    startedAt: 1000, finishedAt: 1500, exitCode: 0, label: "", port: 8000, model: "raw/model",
    baseUrl: "http://localhost:8000", command: "tool-eval-bench", options: {}, summary: null, resultCached: false,
  };
  const second = { ...run, id: "second", startedAt: 2000, finishedAt: 2500 };
  const other = { ...run, id: "other", sparkId: there.id };
  vi.mocked(fetchToolEvalRuns).mockResolvedValue({ runs: [other], active: null });
  vi.mocked(fetchToolEvalResult).mockImplementation(async (sparkId) => ({
    run: null, result: { score: sparkId === here.id ? 80 : 93, vendor_metric: sparkId === here.id ? 3 : 8 },
  }));
  const { container } = render(
    <BenchSparksContext.Provider value={{ sparks: [here, there], onSelect: vi.fn() }}>
      <History sparkId={here.id} sparkName={here.name} type={run.type} runs={[run, second]}
        error={null} followedId={null} viewedId={null} onReload={vi.fn()} onOpen={vi.fn()}
        onRerun={vi.fn()} onDelete={vi.fn()} onRefresh={vi.fn()} onAttach={vi.fn()} />
    </BenchSparksContext.Provider>,
  );
  const sentences = [
    ["en", "Same model, endpoint and options: a fair comparison.",
      "Same model, endpoint and options: a fair comparison of East & West and Node <B>."],
    ["zh-CN", "模型、端点和选项一致，具有可比性。",
      "East & West 和 Node <B> 的模型、端点和选项一致，可以直接比较两次运行的结果。"],
    ["zh-TW", "模型、端點與選項相同，可以直接比較兩次執行的結果。",
      "East & West 與 Node <B> 使用相同的模型、端點與選項，可以直接比較兩次執行的結果。"],
    ["ko", "모델, 엔드포인트, 옵션이 동일하므로 두 결과를 공정하게 비교할 수 있습니다.",
      "East & West 및 Node <B>의 모델, 엔드포인트, 옵션이 동일하므로 두 결과를 공정하게 비교할 수 있습니다."],
  ] as const;

  for (const checkbox of container.querySelectorAll<HTMLInputElement>(".te-run__pick input")) {
    await act(async () => checkbox.click());
  }
  for (const [locale, same] of sentences) {
    await act(() => setLocale(locale));
    expect(container.querySelector(".te-compare .te-ok")?.textContent).toBe(same);
  }

  await act(async () => container.querySelector<HTMLButtonElement>(".te-xspark__toggle button")!.click());
  await act(async () => container.querySelector<HTMLButtonElement>(".te-xspark .bench-runon__chip")!.click());
  await act(async () => container.querySelector<HTMLInputElement>(".te-xspark__run input")!.click());
  for (const [locale, , cross] of sentences) {
    await act(() => setLocale(locale));
    expect(container.querySelector(".te-compare .te-ok")?.textContent).toBe(cross);
    const scores = { en: "Score", "zh-CN": "得分", "zh-TW": "分數", ko: "점수" };
    expect(container.querySelector('.te-compare th[title="score"]')?.textContent).toBe(scores[locale]);
    expect(container.querySelector('.te-compare th[title="vendor_metric"]')?.textContent).toBe("vendor_metric");
  }
  expect(fetchToolEvalRuns).toHaveBeenCalledTimes(1);
  expect(fetchToolEvalResult).toHaveBeenCalledTimes(4);
  expect(fetchToolEvalResult).toHaveBeenLastCalledWith(there.id, other.id);
});
