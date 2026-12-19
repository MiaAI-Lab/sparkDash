import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LlmMetrics } from "../../api/types";
import { setLocale } from "../../i18n";
import { makeSpark } from "../../testing/fixtures";
import { flush, render } from "../../testing/render";

vi.mock("./GpuPanel", () => ({ GpuPanel: () => null }));
vi.mock("./CpuPanel", () => ({ CpuPanel: () => null }));
vi.mock("./RamPanel", () => ({ RamPanel: () => null }));
vi.mock("./StoragePanel", () => ({ StoragePanel: () => null }));
vi.mock("./NetworkPanel", () => ({ NetworkPanel: () => null }));
vi.mock("./TailscalePanel", () => ({ TailscalePanel: () => null }));
vi.mock("./ComfyPanel", () => ({ ComfyPanel: () => null }));
vi.mock("./LlmModelsPanel", () => ({ LlmModelsPanel: () => null }));
vi.mock("./RocePanel", () => ({ RocePanel: () => null }));
vi.mock("./UnifiedMemoryPanel", () => ({ UnifiedMemoryPanel: () => null }));
vi.mock("./SparkHeader", () => ({ SparkHeader: () => null }));
vi.mock("./SparkActions", () => ({ SparkActions: () => null }));
vi.mock("./LlmPanel", () => ({
  LlmPanel: ({
    llm,
    llmPort,
    onRemovePort,
  }: {
    llm: LlmMetrics | null;
    llmPort: number;
    onRemovePort?: (port: number) => void;
  }) => (
    <section data-testid={`llm-panel-${llmPort}`} data-llm-port={String(llmPort)}>
      <span>{llm?.modelId ?? "—"}</span>
      <button type="button" data-testid={`settings-${llmPort}`}>
        Settings
      </button>
      {onRemovePort && (
        <button
          type="button"
          data-testid={`remove-${llmPort}`}
          onClick={() => onRemovePort(llmPort)}
        >
          Remove :{llmPort}
        </button>
      )}
    </section>
  ),
}));
vi.mock("../../api/client", () => ({
  getUnitHistory: vi.fn(() => Promise.resolve({ enabled: false })),
  updateSpark: vi.fn(),
  refreshSparkMetric: vi.fn(),
  addLlmPort: vi.fn(),
  removeLlmPort: vi.fn(),
}));

import { removeLlmPort } from "../../api/client";
import { SparkPage } from "./SparkPage";

function makeLlm(overrides: Partial<LlmMetrics> = {}): LlmMetrics {
  const base = makeSpark("spark-1").metrics.llm[0];
  return { ...base, ...overrides };
}

function makeSparkWithPorts(llmPorts: number[], llmMetrics: LlmMetrics[]) {
  const spark = makeSpark("spark-1");
  spark.llmMonitoring = true;
  spark.llmPort = llmPorts[0];
  spark.llmPorts = llmPorts;
  spark.metrics.llm = llmMetrics;
  return spark;
}

beforeEach(async () => {
  vi.mocked(removeLlmPort).mockReset();
  await act(async () => {
    await setLocale("en");
  });
});

afterEach(async () => {
  await act(async () => {
    await setLocale("en");
  });
});

describe("SparkPage LLM port ordering and collapsing", () => {
  it("promotes the active port to the primary slot and collapses idle/offline ports by default", async () => {
    const idleOllama = makeLlm({
      port: 11434,
      available: true,
      backend: "ollama",
      modelId: null,
      models: [],
      generationTps: 0,
      prefillTps: 0,
    });
    const activeVllm = makeLlm({
      port: 18889,
      available: true,
      backend: "vllm",
      modelId: "Qwen/Qwen3-32B-FP8",
      models: ["Qwen/Qwen3-32B-FP8"],
    });
    const spark = makeSparkWithPorts([11434, 18889], [idleOllama, activeVllm]);

    const { container } = render(<SparkPage spark={spark} temperatureUnit="celsius" />);
    await flush();

    // Active port renders as a full panel at primary order=3; idle port is collapsed.
    const panels = [...container.querySelectorAll<HTMLElement>("[data-llm-port]")];
    expect(panels.map((el) => el.getAttribute("data-llm-port"))).toEqual(["18889"]);
    const activeItem = panels[0].closest(".sp-item") as HTMLElement;
    expect(activeItem.style.getPropertyValue("--o")).toBe("3");

    // Compact collapsed bar shows count, backend + port chip, and Expand button.
    const bar = container.querySelector(".sp-idle-ports");
    expect(bar).not.toBeNull();
    expect(bar!.textContent).toContain("1 idle LLM port");
    expect(bar!.textContent).toContain("Ollama :11434");

    const toggle = bar!.querySelector<HTMLButtonElement>(".sp-idle-ports__toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain("Expand");

    // Clicking Expand reveals the idle port's full LlmPanel with Settings & Remove.
    act(() => {
      toggle.click();
    });
    await flush();

    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.textContent).toContain("Collapse");
    const expandedPanels = [...container.querySelectorAll<HTMLElement>("[data-llm-port]")];
    expect(expandedPanels.map((el) => el.getAttribute("data-llm-port"))).toEqual(["18889", "11434"]);
    expect(container.querySelector('[data-testid="settings-11434"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="remove-11434"]')).not.toBeNull();

    // Clicking Collapse hides it again.
    act(() => {
      toggle.click();
    });
    await flush();

    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[data-testid="llm-panel-11434"]')).toBeNull();
  });

  it("allows removing port index 0 when more than one LLM port is configured", async () => {
    vi.mocked(removeLlmPort).mockResolvedValue({ success: true, llmPorts: [18889] });
    const idleOllama = makeLlm({
      port: 11434,
      available: true,
      backend: "ollama",
      modelId: null,
      models: [],
      generationTps: 0,
      prefillTps: 0,
    });
    const activeVllm = makeLlm({
      port: 18889,
      available: true,
      backend: "vllm",
      modelId: "Qwen/Qwen3-32B-FP8",
      models: ["Qwen/Qwen3-32B-FP8"],
    });
    const spark = makeSparkWithPorts([11434, 18889], [idleOllama, activeVllm]);

    const { container } = render(<SparkPage spark={spark} temperatureUnit="celsius" />);
    await flush();

    // Expand the collapsed idle port (which is llmPorts[0]) and remove it.
    act(() => {
      container.querySelector<HTMLButtonElement>(".sp-idle-ports__toggle")!.click();
    });
    await flush();

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="remove-11434"]')!.click();
    });
    await flush();

    expect(removeLlmPort).toHaveBeenCalledWith("spark-1", 11434);
    // After removal leaves a single port, the collapsed bar disappears and remove is disabled.
    expect(container.querySelector(".sp-idle-ports")).toBeNull();
    expect(container.querySelector('[data-testid="remove-18889"]')).toBeNull();
  });

  it("renders all ports expanded with no collapsed bar when all ports are active", async () => {
    const a = makeLlm({
      port: 11434,
      available: true,
      backend: "ollama",
      modelId: "llama3.3:70b",
      models: ["llama3.3:70b"],
    });
    const b = makeLlm({
      port: 18889,
      available: true,
      backend: "vllm",
      modelId: "Qwen/Qwen3-32B-FP8",
      models: ["Qwen/Qwen3-32B-FP8"],
    });
    const spark = makeSparkWithPorts([11434, 18889], [a, b]);

    const { container } = render(<SparkPage spark={spark} temperatureUnit="celsius" />);
    await flush();

    const panels = [...container.querySelectorAll<HTMLElement>("[data-llm-port]")];
    expect(panels.map((el) => el.getAttribute("data-llm-port"))).toEqual(["11434", "18889"]);
    expect(container.querySelector(".sp-idle-ports")).toBeNull();
  });

  it("keeps the first port visible with Settings and + Add port when no port is active", async () => {
    const idleA = makeLlm({
      port: 11434,
      available: true,
      backend: "ollama",
      modelId: null,
      models: [],
      generationTps: 0,
      prefillTps: 0,
    });
    const offlineB = makeLlm({
      port: 18889,
      available: false,
      backend: null,
      modelId: null,
      models: [],
      generationTps: 0,
      prefillTps: 0,
    });
    const spark = makeSparkWithPorts([11434, 18889], [idleA, offlineB]);

    const { container } = render(<SparkPage spark={spark} temperatureUnit="celsius" />);
    await flush();

    // First port stays visible so the user sees status and can reach Settings.
    const panels = [...container.querySelectorAll<HTMLElement>("[data-llm-port]")];
    expect(panels.map((el) => el.getAttribute("data-llm-port"))).toEqual(["11434"]);
    expect(container.querySelector('[data-testid="settings-11434"]')).not.toBeNull();
    expect(container.querySelector(".sp-add-port-btn")).not.toBeNull();

    // Extra offline port is collapsed into the compact bar.
    const bar = container.querySelector(".sp-idle-ports");
    expect(bar).not.toBeNull();
    expect(bar!.textContent).toContain(":18889");
  });

  it("renders localized labels in zh-CN", async () => {
    await act(async () => {
      await setLocale("zh-CN");
    });
    const idleOllama = makeLlm({
      port: 11434,
      available: true,
      backend: "ollama",
      modelId: null,
      models: [],
      generationTps: 0,
      prefillTps: 0,
    });
    const offlineVllm = makeLlm({
      port: 8888,
      available: false,
      backend: null,
      modelId: null,
      models: [],
      generationTps: 0,
      prefillTps: 0,
    });
    const activeVllm = makeLlm({
      port: 18889,
      available: true,
      backend: "vllm",
      modelId: "Qwen/Qwen3-32B-FP8",
      models: ["Qwen/Qwen3-32B-FP8"],
    });
    const spark = makeSparkWithPorts([11434, 8888, 18889], [idleOllama, offlineVllm, activeVllm]);

    const { container } = render(<SparkPage spark={spark} temperatureUnit="celsius" />);
    await flush();

    const bar = container.querySelector(".sp-idle-ports")!;
    expect(bar.textContent).toContain("2 个空闲 LLM 端口");
    expect(bar.textContent).toContain("展开");
  });
});
