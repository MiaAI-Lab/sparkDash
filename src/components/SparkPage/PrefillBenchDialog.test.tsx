import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { listPrefillBench } from "../../api/client";
import type { PrefillBenchJob, PrefillBenchSizeResult } from "../../api/types";
import { flush, render } from "../../testing/render";
import { setLocale } from "../../i18n";
import { PrefillBenchDialog } from "./PrefillBenchDialog";
import * as shareImage from "./shareImage";

vi.mock("../../api/client", () => ({
  cancelPrefillBench: vi.fn(),
  clearPrefillBenchHistory: vi.fn(),
  getPrefillBench: vi.fn(),
  listPrefillBench: vi.fn(),
  startPrefillBench: vi.fn(),
}));

const row = (over: Partial<PrefillBenchSizeResult>): PrefillBenchSizeResult => ({
  targetTokens: 4096,
  promptTokens: 4000,
  promptChars: 16000,
  prefillTps: 4000,
  method: "ttft",
  samples: 3,
  samplesRequested: 3,
  overheadMs: 100,
  ttftMs: 1000,
  ttftContentMs: null,
  completionTokens: 8,
  durationMs: 3300,
  model: "m",
  error: null,
  ...over,
});

function job(results: PrefillBenchSizeResult[], over: Partial<PrefillBenchJob> = {}): PrefillBenchJob {
  return {
    benchId: "p1",
    sparkId: "s1",
    status: "completed",
    startedAt: 1,
    completedAt: 2,
    config: { port: 8888, modelId: "m", contextSizes: results.map((r) => r.targetTokens) },
    progress: { currentContext: null, completedLevels: results.length, totalLevels: results.length, message: "Done" },
    results,
    error: null,
    durationMs: 1000,
    ...over,
  };
}

const defaults = { allowedContextSizes: [1024, 4096, 8192], defaultContextSizes: [4096], minContextSize: 256, maxContextSize: 300000 };

describe("PrefillBenchDialog", () => {
  it("retranslates reopened history, tooltips and copied results while keeping diagnostics and measurements", async () => {
    const cached = "The whole prompt was served from the prefix cache, so no prefill was measured";
    const diagnostic = "HTTP 503: timeout (node-A) & retry";
    const partial = `1 of 3 samples succeeded (${diagnostic}); later repeats were skipped`;
    const last = job([row({})]);
    const saved = job([
      row({ targetTokens: 1024, model: "saved/raw-model", prefillTps: 0, error: cached }),
      row({ targetTokens: 2048, samples: 1, notice: partial, lowConfidence: true, cachedTokens: 123 }),
      row({ targetTokens: 4096, prefillTps: 0, error: diagnostic }),
      row({ targetTokens: 8192, prefillTps: 0, method: undefined, samples: undefined }),
      row({ targetTokens: 16384, samples: 2, method: undefined }),
    ], { benchId: "older", status: "cancelled", error: "Cancelled by user" });
    saved.config.modelId = null;
    vi.mocked(listPrefillBench).mockResolvedValue({ active: null, last, history: [last, saved], defaults });
    const copy = vi.spyOn(shareImage, "copyTextOnly").mockResolvedValue(undefined);
    const { container } = render(<PrefillBenchDialog variant="page" sparkId="s1" llmPort={8888} modelId="new-model" contextLength={32768} />);
    try {
      await flush();
      act(() => container.querySelector<HTMLButtonElement>(".bp-row-actions button:enabled")!.click());
      for (const [locale, heading, failure, cache, success, skipped, confidence, samples, noRate, cancelled] of [
        ["zh-CN", "预填充 tok/s 结果：", "失败", "整段提示词均命中前缀缓存", "3 次采样中有 1 次成功", "已跳过后续采样", "低置信度", "样本 1/3", "未测得预填充速率", "用户已取消"],
        ["zh-TW", "預填充 tok/s 結果：", "失敗", "整段提示詞皆命中前綴快取", "3 次取樣中有 1 次成功", "已略過後續取樣", "可信度低", "樣本 1/3", "未測得預填充速率", "使用者已取消"],
        ["ko", "프리필 tok/s 결과:", "실패", "프롬프트 전체가 접두사 캐시에서", "샘플 3개 중 1개 성공", "이후 반복 측정은 건너뛰었습니다", "신뢰도 낮음", "샘플 1/3개", "측정된 프리필 속도 없음", "사용자가 평가를 취소했습니다"],
        ["en", "prefill tok/s results:", "failed", cached, "1 of 3 samples succeeded", "later repeats were skipped", "low confidence", "1/3 samples", "no prefill rate was measured", "Cancelled by user"],
      ] as const) {
        await act(() => setLocale(locale));
        const rows = container.querySelectorAll<HTMLElement>(".bench-result-row");
        expect(container.querySelector(".bench-sheet__error")?.textContent).toContain(cancelled);
        expect(rows[0].title).toContain(cache);
        expect(rows[0].textContent).toContain(rows[0].title);
        for (const text of [success, diagnostic, skipped]) {
          expect(rows[1].title).toContain(text);
          expect(rows[1].textContent).toContain(text);
        }
        expect(rows[1].title).toContain("123");
        expect(rows[2].title).toBe(diagnostic);
        expect(rows[4].textContent).toContain(samples.replace("1/3", "2/3"));
        await act(async () => container.querySelector<HTMLButtonElement>(".bp-card__tools .bench-btn")!.click());
        const text = copy.mock.calls.at(-1)![0];
        expect(text).toBe([
          `saved/raw-model | ${heading}`, "",
          `1k  ${failure} — ${rows[0].title}`,
          `2k  4000.0 tok/s  · TTFT 1.00s  · 4000 tok  · ${confidence}, ${samples}`,
          `4k  ${failure} — ${diagnostic}`,
          `8k  ${failure} — ${noRate}`,
          `16k  4000.0 tok/s  · TTFT 1.00s  · 4000 tok  · ${samples.replace("1/3", "2/3")}`,
        ].join("\n"));
        if (locale !== "en") expect(text).not.toMatch(/samples|low confidence|prefix cache|failed|results/);
      }
      expect(saved.results[0].error).toBe(cached);
      expect(saved.results[1].notice).toBe(partial);
    } finally {
      copy.mockRestore();
      await act(() => setLocale("en"));
    }
  });

  it("keeps the nested failure, timeouts, skipped sizes and cancellation counts in the modal", async () => {
    const j = job([
      row({ targetTokens: 1024, samples: 1, notice: "1 of 3 samples succeeded (No first token); later repeats were skipped" }),
      row({ targetTokens: 2048, samples: 2, notice: "2 of 3 samples completed before the run was cancelled" }),
      row({ targetTokens: 4096, prefillTps: 0, error: "Timed out after 93s waiting for first token at 4k" }),
      row({ targetTokens: 8192, prefillTps: 0, error: "Skipped: 8k plus template and reply does not fit the model context (8,192 tokens)" }),
      row({ targetTokens: 16384, prefillTps: 0, error: "The whole prompt was served from the prefix cache" }),
      row({ targetTokens: 32768, samples: 1, notice: "1 of 3 samples succeeded (raw); later repeats were skipped [remote]" }),
    ], { status: "failed", error: "Interrupted — server restarted while the benchmark was running" });
    vi.mocked(listPrefillBench).mockResolvedValue({ active: null, last: j, history: [j], defaults });
    render(<PrefillBenchDialog sparkId="s1" llmPort={8888} modelId="m" contextLength={32768} />);
    await flush();
    try {
      await act(() => setLocale("zh-CN"));
      const notes = [...document.querySelectorAll('[role="note"]')].map((note) => note.textContent);
      expect(notes).toEqual([
        "3 次采样中有 1 次成功（未收到首个 token），已跳过后续采样",
        "取消运行前已完成 2/3 次采样",
        "上下文为 4k 时，等待首个 token 超时（93 秒）",
        "已跳过 8k，加上模板和回复后超出模型上下文上限（8,192 个 token）",
        "整段提示词均命中前缀缓存",
        j.results[5].notice,
      ]);
      expect(document.querySelector(".bench-sheet__error")?.textContent).toContain("服务器重启");
    } finally {
      await act(() => setLocale("en"));
    }
  });

  it("shows why a size failed, has no bar for it, and flags partial and low-confidence rows", async () => {
    const j = job([
      row({ targetTokens: 1024, prefillTps: 0, error: "The whole prompt was served from the prefix cache", samples: 0 }),
      row({ targetTokens: 4096, samples: 1, notice: "1 of 3 samples succeeded (HTTP 500); later repeats were skipped", lowConfidence: true }),
    ]);
    vi.mocked(listPrefillBench).mockResolvedValue({ active: null, last: j, history: [j], defaults });
    render(<PrefillBenchDialog open onClose={() => {}} sparkId="s1" llmPort={8888} modelId="m" contextLength={32768} />);
    await flush();
    const rows = [...document.querySelectorAll(".bench-result-row")] as HTMLElement[];
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain("failed");
    expect(rows[0].textContent).toContain("The whole prompt was served from the prefix cache");
    expect(rows[0].querySelector(".bench-result-row__bar")).toBeNull();
    expect(rows[0].textContent).not.toContain("0.0tok/s");
    expect(rows[1].textContent).toContain("1 of 3 samples succeeded");
    expect(rows[1].textContent).toContain("Low confidence");
    expect(rows[1].querySelector(".bench-result-row__bar")).not.toBeNull();
  });

  it("describes the real prefill method in the legend", async () => {
    const j = job([row({})]);
    vi.mocked(listPrefillBench).mockResolvedValue({ active: null, last: j, history: [j], defaults });
    render(<PrefillBenchDialog open onClose={() => {}} sparkId="s1" llmPort={8888} modelId="m" contextLength={32768} />);
    await flush();
    const legend = document.querySelector(".bench-legend")!.textContent!;
    expect(legend).toContain("server");
    expect(legend).toContain("TTFT − calibrated request overhead");
    expect(legend).toContain("median-rate sample");
    expect(legend).not.toContain("prompt tokens ÷ time to first token");
  });

  it("marks context chips as toggles and disables sizes that do not fit with the template and reply", async () => {
    vi.mocked(listPrefillBench).mockResolvedValue({ active: null, last: null, history: [], defaults });
    render(<PrefillBenchDialog open onClose={() => {}} sparkId="s1" llmPort={8888} modelId="m" contextLength={4096} />);
    await flush();
    const chips = [...document.querySelectorAll('[aria-label="Context sizes"] button')] as HTMLButtonElement[];
    expect(chips.every((b) => b.hasAttribute("aria-pressed"))).toBe(true);
    const k4 = chips.find((b) => b.textContent === "4k")!;
    expect(k4.disabled).toBe(true); // 4096 + reserve > 4096
    expect(chips.find((b) => b.textContent === "2k")!.disabled).toBe(false);
  });

  it("exposes a running job as a progressbar with a polite live status", async () => {
    const j = job([row({})], {
      status: "running",
      progress: { currentContext: 8192, completedLevels: 1, totalLevels: 4, message: "Prefilling 8k…" },
    });
    vi.mocked(listPrefillBench).mockResolvedValue({ active: j, last: null, history: [], defaults });
    render(<PrefillBenchDialog open onClose={() => {}} sparkId="s1" llmPort={8888} modelId="m" contextLength={32768} />);
    await flush();
    await act(async () => {});
    const bar = document.querySelector('[role="progressbar"]') as HTMLElement;
    expect(bar).not.toBeNull();
    expect(Number(bar.getAttribute("aria-valuenow"))).toBeGreaterThan(0);
    expect(document.querySelector('[role="status"][aria-live="polite"]')).not.toBeNull();
    try {
      await act(() => setLocale("zh-CN"));
      expect(document.querySelector(".bench-progress")?.textContent).toContain("正在预填充 8k…");
      expect(bar.getAttribute("aria-valuetext")).toContain("已完成 1 / 4");
    } finally {
      await act(() => setLocale("en"));
    }
  });

  it("accepts a k-suffixed custom size, with the model context as the ceiling", async () => {
    vi.mocked(listPrefillBench).mockResolvedValue({ active: null, last: null, history: [], defaults });
    render(<PrefillBenchDialog open onClose={() => {}} sparkId="s1" llmPort={8888} modelId="m" contextLength={1_048_576} />);
    await flush();
    const input = document.querySelector<HTMLInputElement>("#prefill-custom-size")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setValue.call(input, "600k");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(input.value).toBe("600k");
    act(() => {
      [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Add")!.click();
    });
    const chips = [...document.querySelectorAll('[aria-label="Context sizes"] button')];
    expect(chips.some((b) => b.textContent === "600k")).toBe(true);
    expect(document.body.textContent).not.toContain("Custom size must be");
  });

  it("follows a context past 1M: the ceiling has no constant of its own", async () => {
    vi.mocked(listPrefillBench).mockResolvedValue({ active: null, last: null, history: [], defaults });
    render(<PrefillBenchDialog open onClose={() => {}} sparkId="s1" llmPort={8888} modelId="m" contextLength={2_097_152} />);
    await flush();
    const input = document.querySelector<HTMLInputElement>("#prefill-custom-size")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setValue.call(input, "1.5m");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Add")!.click();
    });
    const added = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      (b.getAttribute("title") || "").startsWith("1,572,864 tokens"),
    );
    expect(added).toBeTruthy();
    expect(document.body.textContent).not.toContain("Custom size must be");
  });

  it("refuses a custom size above the model context, naming the real ceiling", async () => {
    vi.mocked(listPrefillBench).mockResolvedValue({ active: null, last: null, history: [], defaults });
    render(<PrefillBenchDialog open onClose={() => {}} sparkId="s1" llmPort={8888} modelId="m" contextLength={131_072} />);
    await flush();
    const input = document.querySelector<HTMLInputElement>("#prefill-custom-size")!;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    act(() => {
      setValue.call(input, "600k");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Add")!.click();
    });
    expect(document.body.textContent).toContain("Custom size must be an integer between 256 and 131,072 tokens");
    try {
      await act(() => setLocale("zh-CN"));
      expect(document.querySelector(".bench-sheet__error")?.textContent).toContain("自定义大小必须是 256 到 131,072");
    } finally {
      await act(() => setLocale("en"));
    }
  });

  it("localizes prefill status, confidence guidance, custom-size help, and progress semantics", async () => {
    const j = job([row({ lowConfidence: true })]);
    try {
      await setLocale("zh-CN");
      vi.mocked(listPrefillBench).mockResolvedValue({ active: null, last: j, history: [j], defaults });
      render(<PrefillBenchDialog open variant="page" onClose={() => {}} sparkId="s1" llmPort={8888} modelId="m" contextLength={32768} />);
      await flush();
      expect(document.body.textContent).toContain("已完成");
      expect(document.body.textContent).toContain("低置信度");
      expect(document.querySelector("#prefill-custom-size")?.getAttribute("aria-label")).toBe("自定义上下文 token 数");
    } finally {
      await setLocale("en");
    }
  });
});
