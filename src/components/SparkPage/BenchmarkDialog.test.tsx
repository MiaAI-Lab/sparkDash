import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "../../i18n";
import { render, flush } from "../../testing/render";
import { BenchmarkDialog } from "./BenchmarkDialog";
import { listDecodeBench, startDecodeBench } from "../../api/client";
import type { DecodeBenchJob } from "../../api/types";
import { buildDecodeShareCard } from "./benchShareCard";

vi.mock("../../api/client", () => ({
  listDecodeBench: vi.fn(), startDecodeBench: vi.fn(), getDecodeBench: vi.fn(),
  cancelDecodeBench: vi.fn(), clearDecodeBenchHistory: vi.fn(),
}));
vi.mock("./BenchCopyButton", () => ({
  BenchCopyButton: ({ text, buildCard }: { text: string; buildCard: () => unknown }) =>
    <button onClick={buildCard} data-share-text={text}>Copy results</button>,
}));
vi.mock("./benchShareCard", () => ({ buildDecodeShareCard: vi.fn(), shareCardFileName: vi.fn() }));

const props = { open: true, onClose: vi.fn(), sparkId: "spark-a", llmPort: 8888, modelId: "alpha", models: ["alpha", "beta", "gamma"] };
const picker = () => document.querySelector("select") as HTMLSelectElement | null;
const button = (text: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === text)!;
const choose = (id: string) => act(() => {
  picker()!.value = id;
  picker()!.dispatchEvent(new Event("change", { bubbles: true }));
});
const click = async (text: string) => act(async () => button(text).click());
const job = (modelId: string | null, model = modelId): DecodeBenchJob => ({
  benchId: "saved", sparkId: "spark-a", status: "completed", startedAt: 1, completedAt: 2,
  config: { port: 8888, concurrencies: [1], maxTokens: 400, modelId, promptType: "prose" },
  progress: { currentConcurrency: null, completedLevels: 1, totalLevels: 1, message: "Done" },
  results: [{ concurrency: 1, model, totalDecodeTokens: 10, totalCompletionTokens: 11, aggregateDecodeTps: 10, meanDecodeTps: 10, meanTtftMs: 100 } as DecodeBenchJob["results"][number]],
  error: null, durationMs: 1000,
});

const defaults: Awaited<ReturnType<typeof listDecodeBench>>["defaults"] = {
  allowedConcurrencies: [1, 2], defaultMaxTokens: 400, minMaxTokens: 64, maxMaxTokens: 2048,
  promptTypes: ["prose", "json"], defaultPromptType: "prose",
};

beforeEach(() => {
  vi.mocked(listDecodeBench).mockResolvedValue({ active: null, last: null, history: [], defaults });
  vi.mocked(startDecodeBench).mockResolvedValue({ ...job("beta"), status: "running", results: [] });
});

describe("decode translations", () => {
  afterEach(async () => { await act(() => setLocale("en")); });

  it("translates type labels, hints and model notices while preserving request IDs", async () => {
    await act(() => setLocale("zh-CN"));
    const { root } = render(<BenchmarkDialog {...props} />);
    await flush();
    for (const [label, hint] of [
      ["散文", "哈希表"], ["JSON", "GPU 指标"],
    ]) {
      await click(label);
      expect(button(label).title).toContain(hint);
      expect(document.body.textContent).toContain(button(label).title);
    }
    expect(button("结构化文本")).toBeUndefined();
    expect(button("代码")).toBeUndefined();
    await click("JSON");
    choose("beta");
    act(() => root.render(<BenchmarkDialog {...props} models={["gamma", "alpha"]} />));
    expect(document.querySelector('[role="status"]')?.textContent).toContain("已切换到 gamma");
    await click("运行基准测试");
    expect(startDecodeBench).toHaveBeenCalledWith("spark-a", expect.objectContaining({
      promptType: "json", modelId: "gamma", thinking: true, temperature: 1, concurrencies: [1, 2],
    }));
  });

  it("translates current and legacy sampling settings and statuses on locale change", async () => {
    const current = job("alpha");
    Object.assign(current.config, { promptType: "prose", temperature: 0.7, thinking: true, topK: 20, contextTokens: 131072 });
    const old = { ...job("beta"), benchId: "old", status: "cancelled" as const };
    const failed = { ...old, benchId: "failed", status: "failed" as const };
    vi.mocked(listDecodeBench).mockResolvedValue({ active: null, defaults, last: current, history: [current, old, failed] });
    render(<BenchmarkDialog {...props} variant="page" />);
    await flush();
    const summary = () => document.querySelector(".bench-status-row")?.textContent;
    const history = () => document.querySelector(".bp-table")?.textContent;
    expect(summary()).toContain("Completed");
    await act(() => setLocale("zh-CN"));
    expect(summary()).toContain("已完成");
    expect(summary()).toContain("散文 · 400 tok · 温度 0.7 · 推理已开启 · top_k 20 · 128k 上下文 · 并发数 1");
    expect(history()).toContain("温度 0 · 推理已关闭");
    expect(history()).toContain("已取消");
    expect(history()).toContain("失败");
    expect(history()).not.toMatch(/thinking|temp |cancelled|failed/);
    expect(button("Copy results").dataset.shareText).toContain("散文，温度 0.7 · 推理已开启 · top_k 20，起始上下文 128k");
    await act(() => setLocale("en"));
    expect(summary()).toContain("128k ctx · 1 conc");
    expect(history()).toContain("temp 0 · thinking off");
    expect(button("Copy results").dataset.shareText).toContain("Prose, temp 0.7 · thinking on · top_k 20, starting at 128k context");
  });

  it("localizes the modal port and copied decode lines without changing raw IDs, order or measurements", async () => {
    const saved = job("raw/model-A@rev-9");
    saved.config.concurrencies = [4, 2, 1];
    Object.assign(saved.config, { temperature: 0.25, thinking: false, topK: 17 });
    const bad = { ...saved.results[0], totalDecodeTokens: 0, totalCompletionTokens: 0 };
    saved.results.unshift(
      { ...bad, concurrency: 4, error: "HTTP 503: raw (test) & retry" },
      { ...bad, concurrency: 2, error: "All streams failed" },
    );
    vi.mocked(listDecodeBench).mockResolvedValue({ active: null, defaults, last: saved, history: [saved] });
    render(<BenchmarkDialog {...props} />);
    await flush();
    for (const [locale, port, title, metrics, failure, reason] of [
      ["zh-CN", "端口", "解码 tok/s 结果（散文，温度 0.25 · 推理已关闭 · top_k 17）：", "总计 10.0  每路 10.0", "失败", "所有请求流均失败"],
      ["zh-TW", "連接埠", "解碼 tok/s 結果（散文，溫度 0.25 · 已關閉思考 · top_k 17）：", "合計 10.0  每串流 10.0", "失敗", "所有串流皆失敗"],
      ["ko", "포트", "디코딩 tok/s 결과 (산문, 온도 0.25 · 사고 꺼짐 · top_k 17):", "전체 10.0  스트림당 10.0", "실패", "모든 스트림이 실패했습니다"],
      ["en", "Port", "decode tok/s results (Prose, temp 0.25 · thinking off · top_k 17):", "10.0 agg  10.0/str", "failed", "All streams failed"],
    ] as const) {
      await act(() => setLocale(locale));
      expect(document.querySelector(".bench-sheet__subtitle")?.textContent).toBe(`${port} 8888 · raw/model-A@rev-9`);
      expect(button("Copy results").dataset.shareText).toBe([
        `raw/model-A@rev-9 | ${title}`, "",
        `×1  ${metrics}  · TTFT 100ms`,
        `×2  ${failure} — ${reason}`,
        `×4  ${failure} — HTTP 503: raw (test) & retry`,
      ].join("\n"));
    }
    expect(saved.results.map((r) => r.concurrency)).toEqual([4, 2, 1]);
    expect(listDecodeBench).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["Running concurrency 4…", "正在测试并发数 4…"],
    ["Prefilling 128k context 2/3 for ×4…", "正在为 ×4 并发预填充 128k 上下文（第 2/3 路）…"],
    ["Warming up via SSH tunnel…", "正在通过 SSH 隧道预热…"],
    ["remote diagnostic (raw)", "remote diagnostic (raw)"],
  ])("translates only recognized progress messages: %s", async (message, expected) => {
    await act(() => setLocale("zh-CN"));
    const active = job("alpha");
    active.status = "running";
    active.progress.message = message;
    vi.mocked(listDecodeBench).mockResolvedValue({ active, last: null, history: [], defaults });
    render(<BenchmarkDialog {...props} />);
    await flush();
    expect(document.querySelector(".bench-progress")?.textContent).toContain("运行中 · 散文");
    expect(document.querySelector(".bench-progress__track + p")?.textContent).toBe(expected);
  });
});

describe("decode served-model selection", () => {
  it("sends the picked second ID with the existing request fields and start lock", async () => {
    render(<BenchmarkDialog {...props} />);
    await flush();
    expect(picker()!.value).toBe("alpha");
    choose("beta");
    await act(async () => { button("Run benchmark").click(); button("Run benchmark").click(); });
    expect(startDecodeBench).toHaveBeenCalledTimes(1);
    expect(startDecodeBench).toHaveBeenCalledWith("spark-a", { port: 8888, modelId: "beta", maxTokens: 400, concurrencies: [1, 2], promptType: "prose", temperature: 1, thinking: true });
    expect(picker()!.disabled).toBe(true);
  });

  it("preserves user choice across reorders and a changed display identity", async () => {
    const { root } = render(<BenchmarkDialog {...props} />);
    await flush(); choose("beta");
    act(() => root.render(<BenchmarkDialog {...props} modelId="gamma" models={["gamma", "alpha", "beta"]} />));
    expect(picker()!.value).toBe("beta");
    expect(listDecodeBench).toHaveBeenCalledTimes(1);
  });

  it("selects the first remaining ID and announces removal", async () => {
    const { root } = render(<BenchmarkDialog {...props} />);
    await flush(); choose("beta");
    act(() => root.render(<BenchmarkDialog {...props} models={["gamma", "alpha"]} />));
    expect(picker()!.value).toBe("gamma");
    expect(document.querySelector('[role="status"]')!.textContent).toContain("Switched to gamma");
    await click("Run benchmark");
    expect(startDecodeBench).toHaveBeenCalledWith("spark-a", expect.objectContaining({ modelId: "gamma" }));
  });

  it.each([{ sparkId: "spark-b" }, { llmPort: 9000 }, { open: false }])("resets selection on target change or reopen: %j", async (change) => {
    const { root } = render(<BenchmarkDialog {...props} />);
    await flush(); choose("beta");
    act(() => root.render(<BenchmarkDialog {...props} {...change} />));
    if (change.open === false) act(() => root.render(<BenchmarkDialog {...props} />));
    await flush();
    expect(picker()!.value).toBe("alpha");
  });

  it("uses the raw single request ID when the display model is normalized", async () => {
    const raw = "/root/models--org--name/snapshots/abc";
    render(<BenchmarkDialog {...props} modelId="org/name" models={[raw]} />);
    await flush();
    expect(picker()).toBeNull();
    await click("Run benchmark");
    expect(startDecodeBench).toHaveBeenCalledWith("spark-a", expect.objectContaining({ modelId: raw }));
  });

  it("disables an empty/unavailable discovered list rather than using the old display model", async () => {
    const { root } = render(<BenchmarkDialog {...props} />);
    await flush(); choose("beta");
    act(() => root.render(<BenchmarkDialog {...props} models={[]} />));
    expect(button("Run benchmark").disabled).toBe(true);
    expect(picker()).toBeNull();
    expect(document.querySelectorAll('[role="status"]')).toHaveLength(1);
    await click("Run benchmark");
    expect(startDecodeBench).not.toHaveBeenCalled();
    act(() => root.render(<BenchmarkDialog {...props} />));
    expect(picker()!.value).toBe("alpha");
    expect(button("Run benchmark").disabled).toBe(false);
    expect(document.querySelector('[role="status"]')).toBeNull();
  });

  it("keeps native targets without discovery working", async () => {
    render(<BenchmarkDialog {...props} models={undefined} />);
    await flush();
    await click("Run benchmark");
    expect(startDecodeBench).toHaveBeenCalledWith("spark-a", expect.objectContaining({ modelId: "alpha" }));
  });

  it("isolates on-demand remote targets from local IDs and resets on remote change", async () => {
    const { root } = render(<BenchmarkDialog {...props} />);
    await flush(); choose("beta");
    act(() => root.render(<BenchmarkDialog {...props} remoteTarget={{ host: "remote-a.example", port: 443, tls: true }} />));
    await flush();
    expect(picker()).toBeNull();
    await click("Run benchmark");
    expect(startDecodeBench).toHaveBeenCalledWith("spark-a", expect.objectContaining({ host: "remote-a.example", tls: true, port: 443, modelId: undefined }));
    act(() => root.render(<BenchmarkDialog {...props} remoteTarget={{ host: "remote-b.example", port: 9000, tls: false }} />));
    await flush();
    expect(button("Run benchmark")).toBeTruthy();
    await click("Run benchmark");
    expect(startDecodeBench).toHaveBeenLastCalledWith("spark-a", expect.objectContaining({ host: "remote-b.example", tls: false, port: 9000, modelId: undefined }));
  });

  it.each([["saved-model", "actual-model", "saved-model"], [null, "actual-model", "actual-model"]])("labels saved text and image with the job model (%s)", async (configModel, actualModel, expected) => {
    vi.mocked(listDecodeBench).mockResolvedValue({ active: null, last: job(configModel, actualModel), history: [] } as unknown as Awaited<ReturnType<typeof listDecodeBench>>);
    const { root } = render(<BenchmarkDialog {...props} shareImage />);
    await flush();
    act(() => root.render(<BenchmarkDialog {...props} shareImage modelId="next-model" models={["next-model", "another"]} />));
    expect(button("Copy results").dataset.shareText).toContain(`${expected} | decode`);
    await click("Copy results");
    expect(buildDecodeShareCard).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ modelId: expected }));
  });
});

describe("decode start context", () => {
  it("shows the start context in the results header and on each level", async () => {
    const deep = job("alpha");
    deep.config.contextTokens = 131072;
    deep.results[0].contextTokens = 131072;
    deep.results[0].warning = "1 of 1 streams re-prefilled";
    vi.mocked(listDecodeBench).mockResolvedValue({ active: null, last: deep, history: [] } as unknown as Awaited<ReturnType<typeof listDecodeBench>>);
    render(<BenchmarkDialog {...props} />);
    await flush();
    const text = document.body.textContent ?? "";
    expect(text).toContain("128k ctx");
    expect(document.querySelector(".bench-result-row__facts")?.textContent).toContain("ctx 128k");
    expect(text).toContain("re-prefilled");
  });

  it("starts empty by default", async () => {
    render(<BenchmarkDialog {...props} />);
    await flush();
    await click("Run benchmark");
    expect(vi.mocked(startDecodeBench).mock.calls[0][1]).not.toHaveProperty("contextTokens");
  });

  it("sends contextTokens when a preset is picked", async () => {
    render(<BenchmarkDialog {...props} />);
    await flush();
    await click("128k");
    await click("Run benchmark");
    expect(startDecodeBench).toHaveBeenCalledWith("spark-a", expect.objectContaining({ contextTokens: 131072 }));
  });

  it("refuses a context outside the supported range without starting", async () => {
    render(<BenchmarkDialog {...props} />);
    await flush();
    const input = document.getElementById("bench-start-context") as HTMLInputElement;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      set.call(input, "100");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Run benchmark");
    expect(startDecodeBench).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("Start context must be");
  });
});
