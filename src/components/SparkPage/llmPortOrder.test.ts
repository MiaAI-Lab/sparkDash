import { describe, expect, it } from "vitest";
import type { LlmMetrics } from "../../api/types";
import { makeSpark } from "../../testing/fixtures";
import { findLlmMetricsForPort, isLlmPortActive, partitionLlmPorts } from "./llmPortOrder";

function makeLlm(overrides: Partial<LlmMetrics> = {}): LlmMetrics {
  const base = makeSpark("s1").metrics.llm[0];
  return { ...base, ...overrides };
}

describe("isLlmPortActive", () => {
  it("treats null/undefined and unavailable ports as inactive", () => {
    expect(isLlmPortActive(null)).toBe(false);
    expect(isLlmPortActive(undefined)).toBe(false);
    expect(isLlmPortActive(makeLlm({ available: false, modelId: "qwen3" }))).toBe(false);
    expect(
      isLlmPortActive(
        makeLlm({
          available: false,
          modelId: null,
          models: [],
          posture: { auth: "protected", scope: "lan", level: "ok", label: "Protected", detail: "401" },
        })
      )
    ).toBe(false);
  });

  it("treats reachable servers with no loaded model (e.g. idle Ollama or empty llama-swap) as inactive", () => {
    expect(
      isLlmPortActive(
        makeLlm({
          available: true,
          backend: "ollama",
          modelId: null,
          models: [],
          generationTps: 0,
          prefillTps: 0,
        })
      )
    ).toBe(false);
    expect(
      isLlmPortActive(
        makeLlm({
          available: true,
          backend: "llama-swap",
          modelId: "   ",
          models: ["", "  "],
          generationTps: 0,
          prefillTps: 0,
        })
      )
    ).toBe(false);
  });

  it("treats reachable servers with a loaded model across engines as active even at 0 tok/s", () => {
    for (const backend of [
      "ollama",
      "vllm",
      "sglang",
      "tensorfold",
      "lmstudio",
      "infernix",
      "llama.cpp",
      "llama-swap",
    ] as const) {
      expect(
        isLlmPortActive(
          makeLlm({
            available: true,
            backend,
            modelId: "Qwen/Qwen3-32B-FP8",
            models: ["Qwen/Qwen3-32B-FP8"],
            generationTps: 0,
            prefillTps: 0,
          })
        )
      ).toBe(true);
    }
  });

  it("treats reachable servers with models[] populated or active traffic as active", () => {
    expect(
      isLlmPortActive(
        makeLlm({
          available: true,
          modelId: null,
          models: ["llama-3.3-70b"],
          generationTps: 0,
          prefillTps: 0,
        })
      )
    ).toBe(true);
    expect(
      isLlmPortActive(
        makeLlm({
          available: true,
          modelId: null,
          models: [],
          prefillActive: true,
          generationTps: 0,
          prefillTps: 0,
        })
      )
    ).toBe(true);
    expect(
      isLlmPortActive(
        makeLlm({
          available: true,
          modelId: null,
          models: [],
          generationTps: 42.5,
          prefillTps: 0,
        })
      )
    ).toBe(true);
  });
});

describe("findLlmMetricsForPort", () => {
  it("matches by explicit port before falling back to index", () => {
    const a = makeLlm({ port: 18889, backend: "vllm", modelId: "qwen" });
    const b = makeLlm({ port: 11434, backend: "ollama", modelId: null, models: [] });
    expect(findLlmMetricsForPort([a, b], 11434, 0)).toBe(b);
    expect(findLlmMetricsForPort([a, b], 18889, 1)).toBe(a);
    // Missing port does not borrow another port's tagged snapshot
    expect(findLlmMetricsForPort([a, b], 8888, 0)).toBeNull();
  });

  it("falls back to array index only when the snapshot omits port", () => {
    const legacy = makeLlm({ port: undefined, backend: "vllm", modelId: "legacy-model" });
    expect(findLlmMetricsForPort([legacy], 8888, 0)).toBe(legacy);
  });
});

describe("partitionLlmPorts", () => {
  it("promotes active ports ahead of idle/offline ports and collapses inactive ones", () => {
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
    const offlinePort = makeLlm({
      port: 8888,
      available: false,
      backend: null,
      modelId: null,
      models: [],
    });

    const result = partitionLlmPorts([11434, 18889, 8888], [idleOllama, activeVllm, offlinePort]);
    expect(result.visible.map((e) => e.port)).toEqual([18889]);
    expect(result.collapsed.map((e) => e.port)).toEqual([11434, 8888]);
  });

  it("keeps all ports visible when all are active", () => {
    const a = makeLlm({ port: 11434, available: true, backend: "ollama", modelId: "llama3" });
    const b = makeLlm({ port: 18889, available: true, backend: "vllm", modelId: "qwen3" });
    const result = partitionLlmPorts([11434, 18889], [a, b]);
    expect(result.visible.map((e) => e.port)).toEqual([11434, 18889]);
    expect(result.collapsed).toEqual([]);
  });

  it("keeps the first port visible and collapses extras when no port is active", () => {
    const a = makeLlm({ port: 11434, available: true, backend: "ollama", modelId: null, models: [], generationTps: 0, prefillTps: 0 });
    const b = makeLlm({ port: 18889, available: false, backend: null, modelId: null, models: [], generationTps: 0, prefillTps: 0 });
    const result = partitionLlmPorts([11434, 18889], [a, b]);
    expect(result.visible.map((e) => e.port)).toEqual([11434]);
    expect(result.collapsed.map((e) => e.port)).toEqual([18889]);
  });

  it("keeps a single inactive port visible with nothing collapsed", () => {
    const a = makeLlm({ port: 11434, available: false, backend: null, modelId: null, models: [], generationTps: 0, prefillTps: 0 });
    const result = partitionLlmPorts([11434], [a]);
    expect(result.visible.map((e) => e.port)).toEqual([11434]);
    expect(result.collapsed).toEqual([]);
  });
});
