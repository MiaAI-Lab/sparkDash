import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "../../i18n";
import type { GpuMetrics } from "../../api/types";
import { makeSpark } from "../../testing/fixtures";
import { render } from "../../testing/render";
import { GpuPanel } from "./GpuPanel";

vi.mock("../../api/client", () => ({
  getGpuHistory: vi.fn(() => Promise.resolve({ t: [], u: [], c: [], p: [] })),
}));

beforeEach(async () => {
  localStorage.clear();
  await act(() => setLocale("en"));
  vi.clearAllMocks();
});
afterEach(async () => { await act(() => setLocale("en")); });

function gpuWith(systemDraw: number, systemPowerSource: string | null): GpuMetrics {
  return {
    ...makeSpark("mac").metrics.gpu!,
    power: { draw: 4, limit: 0, systemDraw, systemPowerSource },
    powermetricsAvailable: true,
  };
}

function subSpan(container: HTMLElement, text: string): HTMLElement {
  const span = [...container.querySelectorAll<HTMLElement>(".sp-stat__sub")]
    .find((node) => node.textContent?.includes(text));
  expect(span, `sub span containing ${text}`).toBeTruthy();
  return span!;
}

it("labels an apple-idle total as an estimate and explains what it adds", async () => {
  const { container } = render(<GpuPanel gpu={gpuWith(7.2, "apple-idle")} mac sparkId="mac" temperatureUnit="celsius" />);
  const span = subSpan(container, "System ≈ 7.2 W");
  expect(span.getAttribute("title")).toMatch(/^Adds Apple's published idle draw/);
  await act(() => setLocale("zh-CN"));
  expect(subSpan(container, "系统 ≈ 7.2 W").getAttribute("title")).toContain("待机功耗");
});

it("labels powermetrics rails alone as SoC, with no estimate help", () => {
  const { container } = render(<GpuPanel gpu={gpuWith(81, "powermetrics")} mac sparkId="mac" temperatureUnit="celsius" />);
  const span = subSpan(container, "SoC ≈ 81 W");
  expect(span.getAttribute("title")).toBeNull();
  expect(container.textContent).not.toContain("System ≈ 81 W");
});

it("keeps macmon's own system power estimate labelled System, with no estimate help", () => {
  const { container } = render(<GpuPanel gpu={gpuWith(31.8, "macmon")} mac sparkId="mac" temperatureUnit="celsius" />);
  const span = subSpan(container, "System ≈ 31.8 W");
  expect(span.getAttribute("title")).toBeNull();
});
