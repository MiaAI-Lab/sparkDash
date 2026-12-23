/**
 * The kiosk spark-card trace must be self-describing: each line prints its latest value,
 * and the tok/s lines (which share no scale with the % lines) name their auto peaks (#337).
 */
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SparkSnapshot } from "../../api/types";
import { publishHour12, setHour12 } from "../../shared/timeFormat";
import { activeTimeZone } from "../../shared/timeZone";
import { makeSpark } from "../../testing/fixtures";
import { cleanupRenders, flush, render } from "../../testing/render";
import { KioskPage } from "./KioskPage";
import type { KioskTraces } from "./kioskModel";

let sparks: SparkSnapshot[] = [];
let traces: Record<string, KioskTraces> = {};
const timestamps = [Date.UTC(2026, 0, 10, 12), Date.UTC(2026, 0, 10, 12, 1)];

vi.mock("../../hooks/useSnapshot", () => ({
  useSnapshot: () => ({
    sparks,
    connected: true,
    lastValidSnapshotAt: Date.now(),
    refreshInterval: 2_000,
    serverAlerts: null,
  }),
}));

vi.mock("./useKioskTraces", () => ({
  useKioskTraces: () => traces,
}));

vi.mock("../../api/client", () => ({
  fetchSettings: () =>
    Promise.resolve({ temperatureUnit: "celsius", alertsEnabled: false, hideWorkers: false, timeZone: null }),
  fetchFleetEnergy: () => Promise.resolve({ estimated: true, energy24hKwh: 0, outputTokens24h: 0 }),
  getUnitHistory: () => Promise.resolve({ enabled: false }),
}));

describe("kiosk trace readouts", () => {
  beforeEach(() => {
    vi.stubGlobal("innerWidth", 1920);
    vi.stubGlobal("innerHeight", 1080);
  });
  afterEach(() => {
    cleanupRenders();
    setHour12(false);
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/kiosk");
  });

  it("prints each line's latest value and names the tok/s auto peaks", async () => {
    sparks = [makeSpark("a")];
    traces = {
      a: { timestamps, gpu: [80, 87], cpu: [40, 41], gen: [100, 139], prefill: [0, 0] },
    };
    window.history.replaceState(null, "", "/kiosk");
    const { container } = render(<KioskPage />);
    await flush();

    const legend = container.querySelector(".kiosk-card .kiosk-trace__legend")!;
    expect(legend.textContent).toContain("GPU87%");
    expect(legend.textContent).toContain("CPU41%");
    expect(legend.textContent).toContain("gen tok/s139");
    expect(legend.textContent).toContain("prefill tok/s0");

    // gen's own peak is 200, prefill's floor is 100 — the caption names both.
    const scale = container.querySelector(".kiosk-card .kiosk-trace__scale")!;
    expect(scale.textContent).toBe("tok/s auto peak · gen ≤200 · prefill ≤100");
  });

  it("omits the rate caption when the card has only % lines", async () => {
    sparks = [makeSpark("a")];
    traces = { a: { timestamps, gpu: [10, 20], cpu: [30, 40], gen: [null, null], prefill: [null, null] } };
    window.history.replaceState(null, "", "/kiosk");
    const { container } = render(<KioskPage />);
    await flush();

    const legend = container.querySelector(".kiosk-card .kiosk-trace__legend")!;
    expect(legend.textContent).toContain("GPU20%");
    expect(container.querySelector(".kiosk-card .kiosk-trace__scale")).toBeNull();
  });

  it("inspects the measured minute at a tap or keyboard selection and preserves gaps", async () => {
    sparks = [makeSpark("a")];
    traces = { a: { timestamps, gpu: [42.75, 61], cpu: [null, 40], gen: [12.125, 20], prefill: [null, null] } };
    const { container } = render(<KioskPage />);
    await flush();

    const chart = container.querySelector(".kiosk-card__trace")!;
    const plot = chart.querySelector('[role="slider"]')!;
    vi.spyOn(plot, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 0, 200, 100));
    const ticks = [...chart.querySelectorAll(".kiosk-trace__axis span")];
    expect(ticks).toHaveLength(2);
    act(() => plot.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 101 })));
    expect(chart.querySelector(".kiosk-trace__sample")?.textContent).toContain(ticks[0].textContent);
    expect(chart.querySelector(".kiosk-trace__legend")?.textContent).toContain("GPU42.75%CPU—gen tok/s12.125");
    expect(plot.getAttribute("aria-valuenow")).toBe("0");

    act(() => plot.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
    expect(chart.querySelector(".kiosk-trace__sample")?.textContent).toContain(ticks[1].textContent);
    expect(plot.getAttribute("aria-valuenow")).toBe("1");

    act(() => publishHour12(true));
    expect(ticks[1].textContent).toBe(new Date(timestamps[1]).toLocaleTimeString("en", {
      hour: "numeric", minute: "2-digit", hourCycle: "h12", timeZone: activeTimeZone(),
    }));
    expect(chart.querySelector(".kiosk-trace__sample")?.textContent).toContain(ticks[1].textContent);
    expect(plot.getAttribute("aria-valuenow")).toBe("1");
  });

  it("labels the node panel's utilization and shared token rate scales", async () => {
    vi.stubGlobal("innerWidth", 1024);
    vi.stubGlobal("innerHeight", 600);
    sparks = [makeSpark("a")];
    traces = { a: { timestamps, gpu: [0, 100], cpu: [30, 40], gen: [100, 139], prefill: [100, 620] } };
    const { container } = render(<KioskPage />);
    await flush();
    act(() => container.querySelector<HTMLButtonElement>(".kiosk-card__summary")!.click());

    const dialog = document.querySelector('[role="dialog"]')!;
    expect([...dialog.querySelectorAll(".kiosk-trace__y-axis--left span")].map((tick) => tick.textContent))
      .toEqual(["100%", "75%", "50%", "25%", "0%"]);
    expect([...dialog.querySelectorAll(".kiosk-trace__y-axis--right span")].map((tick) => tick.textContent))
      .toEqual(["700 tok/s", "525 tok/s", "350 tok/s", "175 tok/s", "0 tok/s"]);
    const start = (key: string) => dialog.querySelector(`path.kiosk-trace__line--${key}`)?.getAttribute("d")?.split("C")[0];
    expect(start("gen")).toBeTruthy();
    expect(start("gen")).toBe(start("prefill"));
  });

  it("labels the fleet decode panel's tok/s scale", async () => {
    sparks = [makeSpark("a")];
    traces = { a: { timestamps, gpu: [0, 100], cpu: [30, 40], gen: [0, 139], prefill: [null, null] } };
    const { container } = render(<KioskPage />);
    await flush();
    act(() => container.querySelector<HTMLButtonElement>("button.kiosk-kpi")!.click());

    const dialog = document.querySelector('[role="dialog"]')!;
    expect([...dialog.querySelectorAll(".kiosk-trace__y-axis--left span")].map((tick) => tick.textContent))
      .toEqual(["200 tok/s", "150 tok/s", "100 tok/s", "50 tok/s", "0 tok/s"]);
    expect(dialog.querySelector(".kiosk-trace__y-axis--right")).toBeNull();
    expect(dialog.querySelectorAll(".kiosk-trace__gridline")).toHaveLength(5);
  });

  it("caps inspected floating-point readouts instead of showing IEEE-754 noise", async () => {
    sparks = [makeSpark("a")];
    traces = { a: { timestamps, gpu: [100 / 3, 61], cpu: [Number.NaN, 40], gen: [0.1 + 0.2, 20], prefill: [null, null] } };
    const { container } = render(<KioskPage />);
    await flush();

    const chart = container.querySelector(".kiosk-card__trace")!;
    const plot = chart.querySelector('[role="slider"]')!;
    vi.spyOn(plot, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 0, 200, 100));
    act(() => plot.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: 101 })));
    expect(chart.querySelector(".kiosk-trace__legend")?.textContent).toContain("GPU33.333%CPU—gen tok/s0.3");
  });
});
