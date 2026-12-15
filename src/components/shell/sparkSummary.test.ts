import { describe, expect, it } from "vitest";
import { primaryDecodeTps, railSubLabel } from "./sparkSummary";
import { makeSpark } from "../../testing/fixtures";

function withLlm(overrides: Record<string, unknown>) {
  const spark = makeSpark();
  Object.assign(spark.metrics.llm[0], { available: true, ...overrides });
  return spark;
}

describe("sparkSummary with an engine whose stats could not be read", () => {
  it("shows no decode rate on the rail instead of 0.0", () => {
    const spark = withLlm({ generationTps: 0, measurementValid: false });
    expect(primaryDecodeTps(spark)).toBeNull();
    expect(railSubLabel(spark)).toBe("—");
  });

  it("still shows a readable idle engine as 0.0", () => {
    const spark = withLlm({ generationTps: 0, measurementValid: true });
    expect(primaryDecodeTps(spark)).toBe(0);
    expect(railSubLabel(spark)).toBe("0.0");
  });
});

describe("primaryDecodeTps across several LLM ports", () => {
  function withEngines(engines: Array<Record<string, unknown>>) {
    const spark = makeSpark();
    spark.metrics.llm = engines.map((e) => ({ ...spark.metrics.llm[0], available: true, measurementValid: true, ...e })) as typeof spark.metrics.llm;
    return spark;
  }

  it("shows the decoding port when the first llama.cpp port is idle", () => {
    const spark = withEngines([{ backend: "llamacpp", generationTps: 0 }, { backend: "llamacpp", generationTps: 98.4 }]);
    expect(primaryDecodeTps(spark)).toBe(98.4);
    expect(railSubLabel(spark)).toBe("98.4");
  });

  it("sums concurrent ports", () => {
    expect(primaryDecodeTps(withEngines([{ generationTps: 60 }, { generationTps: 40 }]))).toBe(100);
  });

  it("ignores a port whose measurement is invalid", () => {
    expect(primaryDecodeTps(withEngines([{ generationTps: 0, measurementValid: false }, { generationTps: 50 }]))).toBe(50);
  });

  it("ignores unavailable ports and returns null when nothing is measurable", () => {
    expect(primaryDecodeTps(withEngines([{ generationTps: 30, available: false }, { generationTps: 5 }]))).toBe(5);
    expect(primaryDecodeTps(withEngines([{ generationTps: 0, measurementValid: false }]))).toBeNull();
    expect(primaryDecodeTps(withEngines([{ generationTps: 30, available: false }]))).toBeNull();
  });
});
