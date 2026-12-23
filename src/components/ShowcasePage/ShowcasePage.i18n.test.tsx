import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { fetchSparkMetrics, fetchSparks, getShowcase, listShowcase } from "../../api/client";
import type { SparkConfig } from "../../api/types";
import { i18n, setLocale } from "../../i18n";
import { makeSpark } from "../../testing/fixtures";
import { flush, render } from "../../testing/render";
import { ShowcasePage } from "./ShowcasePage";
import { showcaseStatusLabel } from "./showcaseText";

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

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await act(() => setLocale("en"));
});

it("copies one terminal and all terminals in the current locale without translating run data", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const row = {
    sessionId: "history-1", sparkId: "spark-1", status: "completed", port: 8000, modelId: "raw/model:7b",
    streamCount: 2, totalTokens: 12, meanDecodeTps: 18.5, peakStreamTps: 24.3, serverGenerationTps: 38,
  } as const;
  const prompt = "raw prompt <A> & B";
  const content = "raw answer <tag>\n  ";
  const diagnostic = "raw upstream error <500> & {{code}}";
  vi.mocked(fetchSparks).mockResolvedValue({ sparks: [makeSpark() as unknown as SparkConfig] });
  vi.mocked(fetchSparkMetrics).mockResolvedValue({ metrics: { llm: [] } } as never);
  vi.mocked(listShowcase).mockResolvedValue({ active: null, history: [row] });
  vi.mocked(getShowcase).mockResolvedValue({
    ...row, rev: 1, fromHistory: true,
    streams: [
      {
        streamId: "one", label: prompt, prompt, status: "completed", model: row.modelId,
        content, contentLength: content.length, reasoning: "raw thinking", error: null,
        tokenCount: 12, ttftMs: 123, decodeTps: 18.5, liveTokPerSec: 0, peakTokPerSec: 24.3,
      },
      {
        streamId: "two", label: "second prompt", prompt: "second prompt", status: "error", model: row.modelId,
        contentLength: 0, error: diagnostic, tokenCount: 0, ttftMs: null, decodeTps: 0, liveTokPerSec: 0,
      },
    ],
  });
  const { container } = render(<ShowcasePage sparkId="spark-1" embedded />);
  await flush();
  await act(async () => container.querySelector<HTMLButtonElement>('[title="Past showcase runs"]')!.click());
  await act(async () => container.querySelector<HTMLButtonElement>(".showcase-history__main")!.click());
  const copyAll = container.querySelector<HTMLButtonElement>('[title="Copy all terminals as plain text"]')!;
  const [copyOne, copyError] = container.querySelectorAll<HTMLButtonElement>(".showcase-term__copy");

  for (const [locale, title, metrics, done, peak, thinking, answer, failed, error] of [
    ["en", "prompt showcase", "port 8000  ·  raw/model:7b  · avg 19 tok/s/stream  · server 38 tok/s",
      "status: Completed", "peak", "Thinking", "Answer", "status: Error", "error"],
    ["zh-CN", "提示词展示", "端口 8000  ·  raw/model:7b  · 平均 19 tok/s/流  · 服务器 38 tok/s",
      "状态：已完成", "峰值", "思考", "回答", "状态：错误", "错误"],
    ["zh-TW", "提示詞展示", "連接埠 8000  ·  raw/model:7b  · 平均 19 tok/s/串流  · 伺服器 38 tok/s",
      "狀態：已完成", "峰值", "思考", "回覆", "狀態：錯誤", "錯誤"],
    ["ko", "프롬프트 쇼케이스", "포트 8000  ·  raw/model:7b  · 스트림당 평균 19 tok/s  · 서버 38 tok/s",
      "상태: 완료", "최고", "생각 중", "답변", "상태: 오류", "오류"],
  ] as const) {
    await act(() => setLocale(locale));
    const first = `## ${prompt}\n${done}\ntok/s: 18.5  ${peak} 24.3  TTFT 123ms\n\n### ${thinking}\nraw thinking\n\n### ${answer}\n${content}`;
    const second = `## second prompt\n${failed}\n\n[${error}] ${diagnostic}`;
    await act(async () => copyOne.click());
    expect(writeText).toHaveBeenLastCalledWith(first);
    await act(async () => copyError.click());
    expect(writeText).toHaveBeenLastCalledWith(second);
    await act(async () => copyAll.click());
    expect(writeText).toHaveBeenLastCalledWith(`Spark spark-1 | ${title}\n${metrics}\n\n${first}\n${second}`);
    expect(showcaseStatusLabel("vendor/raw", i18n.getFixedT(locale, "showcase"))).toBe("vendor/raw");
  }
  expect(getShowcase).toHaveBeenCalledTimes(1);
});

it("switches the standalone window title with the locale", async () => {
  vi.mocked(fetchSparks).mockResolvedValue({ sparks: [makeSpark() as unknown as SparkConfig] });
  vi.mocked(fetchSparkMetrics).mockResolvedValue({ metrics: { llm: [] } } as never);
  vi.mocked(listShowcase).mockResolvedValue({ active: null, history: [] });
  render(<ShowcasePage sparkId="spark-1" />);
  await flush();
  expect(document.title).toBe("Spark spark-1 | prompt showcase");
  await act(() => setLocale("zh-CN"));
  expect(document.title).toBe("Spark spark-1 | 提示词展示");
  await act(() => setLocale("zh-TW"));
  expect(document.title).toBe("Spark spark-1 | 提示詞展示");
  await act(() => setLocale("ko"));
  expect(document.title).toBe("Spark spark-1 | 프롬프트 쇼케이스");
});

it("localizes the clear-history confirmation after a locale switch", async () => {
  vi.mocked(fetchSparks).mockResolvedValue({
    sparks: [makeSpark() as unknown as SparkConfig],
  });
  vi.mocked(fetchSparkMetrics).mockResolvedValue({ metrics: { llm: [] } } as never);
  vi.mocked(listShowcase).mockResolvedValue({
    active: null,
    history: [{
      sessionId: "session-1", sparkId: "spark-1", status: "completed", port: 8000,
      streamCount: 1, totalTokens: 0, meanDecodeTps: 0, peakStreamTps: 0,
    }],
  });
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  const title = document.title;
  const { container } = render(<ShowcasePage sparkId="spark-1" embedded />);
  await flush();
  await flush();
  await act(() => setLocale("zh-CN"));
  await flush();

  expect(document.title).toBe(title);
  expect(container.textContent).toContain("历史");
  const historyButton = [...container.querySelectorAll("button")]
    .find((button) => button.textContent?.startsWith("历史"))!;
  act(() => historyButton.click());
  await flush();
  const clearButton = [...container.querySelectorAll("button")]
    .find((button) => button.textContent === "清空")!;
  act(() => clearButton.click());

  expect(confirm).toHaveBeenCalledWith("清空此 Spark 的所有展示记录？");
});
