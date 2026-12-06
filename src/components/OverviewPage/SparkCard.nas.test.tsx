import { describe, expect, it } from "vitest";
import { SparkCard } from "./SparkCard";
import { makeSpark } from "../../testing/fixtures";
import { render } from "../../testing/render";
import fixture from "../../testing/nasDs423.fixture.json";
import type { NasMetrics } from "../../api/types";

const nasFixture = fixture as unknown as NasMetrics;

function nasSpark(id = "nas-1", nas: NasMetrics | null = null) {
  const spark = makeSpark(id, true);
  spark.kind = "nas";
  spark.metrics.gpu = null;
  spark.metrics.nas = nas;
  spark.metrics.unifiedMemory = {
    total: 8192,
    gpuUsed: 0,
    cpuUsed: 2048,
    used: 2048,
    available: 6144,
    percentage: 25,
    oomRisk: "low",
    bandwidth: { current: 0, peak: 400 },
  };
  return spark;
}

describe("SparkCard for a NAS unit", () => {
  it("shows RAM instead of the GPU rows", () => {
    const { container } = render(<SparkCard spark={nasSpark()} temperatureUnit="celsius" />);
    const stats = container.querySelector<HTMLElement>(".ov-sc__stats")!;
    expect(stats.textContent).toContain("RAM");
    expect(stats.textContent).not.toContain("GPU");
  });

  it("does not get stuck on the waiting-for-metrics box while online", () => {
    const spark = nasSpark("nas-2");
    spark.metrics.unifiedMemory = null;
    const { container } = render(<SparkCard spark={spark} temperatureUnit="celsius" />);
    expect(container.querySelector(".ov-sc__off")).toBeNull();
  });

  it("renders compact NAS summary chips (healthy array, drives + hottest temp, UPS on mains)", () => {
    const spark = nasSpark("nas-3", nasFixture);
    const { container } = render(<SparkCard spark={spark} temperatureUnit="celsius" />);
    const chips = container.querySelector(".ov-chips")!;
    expect(chips.textContent).toContain("Healthy");
    expect(chips.textContent).toContain("5 drives · hottest 50°C");
    expect(chips.textContent).toContain("On mains · 100%");
  });

  it("respects Fahrenheit temperatureUnit and reflects rebuilding/degraded and on-battery UPS", () => {
    const modified: NasMetrics = {
      ...nasFixture,
      arrays: [
        {
          ...nasFixture.arrays[0],
          degraded: true,
          sync: {
            action: "recovery",
            progressPct: 37,
            etaMinutes: 90,
            speedKBps: 80000,
            pending: false,
          },
        },
      ],
      ups: {
        ...nasFixture.ups!,
        onBattery: true,
        chargePct: 65,
      },
    };
    const spark = nasSpark("nas-4", modified);
    const { container } = render(<SparkCard spark={spark} temperatureUnit="fahrenheit" />);
    const chips = container.querySelector(".ov-chips")!;
    expect(chips.textContent).toContain("Rebuilding 37%");
    expect(chips.textContent).toContain("5 drives · hottest 122°F");
    expect(chips.textContent).toContain("On battery · 65%");
  });

  it("shows pending resync without 0% and respects UPS OFF / BYPASS / OL LB states", () => {
    const pendingAndOff: NasMetrics = {
      ...nasFixture,
      arrays: [
        {
          ...nasFixture.arrays[0],
          degraded: false,
          sync: {
            action: "resync",
            progressPct: null,
            etaMinutes: null,
            speedKBps: null,
            pending: true,
          },
        },
      ],
      ups: {
        ...nasFixture.ups!,
        status: "OFF",
        offline: true,
        bypass: false,
        onBattery: false,
        lowBattery: false,
      },
    };
    const view1 = render(<SparkCard spark={nasSpark("nas-5", pendingAndOff)} temperatureUnit="celsius" />);
    const chips1 = view1.container.querySelector(".ov-chips")!;
    expect(chips1.textContent).toContain("Resyncing · Pending");
    expect(chips1.textContent).not.toContain("0%");
    expect(chips1.textContent).toContain("UPS output off");
    expect(chips1.textContent).not.toContain("On mains");

    const bypassAndOlLb: NasMetrics = {
      ...nasFixture,
      ups: {
        ...nasFixture.ups!,
        status: "OL BYPASS",
        offline: false,
        bypass: true,
        onBattery: false,
        lowBattery: false,
      },
    };
    const view2 = render(<SparkCard spark={nasSpark("nas-6", bypassAndOlLb)} temperatureUnit="celsius" />);
    const chips2 = view2.container.querySelector(".ov-chips")!;
    expect(chips2.textContent).toContain("On bypass — no battery protection");
    expect(chips2.textContent).not.toContain("On mains");

    const olLb: NasMetrics = {
      ...nasFixture,
      ups: {
        ...nasFixture.ups!,
        status: "OL LB",
        offline: false,
        bypass: false,
        onBattery: false,
        lowBattery: true,
        chargePct: 12,
      },
    };
    const view3 = render(<SparkCard spark={nasSpark("nas-7", olLb)} temperatureUnit="celsius" />);
    const chips3 = view3.container.querySelector(".ov-chips")!;
    expect(chips3.textContent).toContain("Low battery · 12%");
    expect(chips3.textContent).not.toContain("On battery");
    expect(chips3.textContent).not.toContain("On mains");
  });

  it("summarises the data volume, not DSM's small system partition", () => {
    const spark = nasSpark("nas-4", nasFixture);
    spark.metrics.storage = [
      { device: "md0", label: "/", used: 1400, total: 7800, available: 6400, percentage: 19, readSpeed: 0, writeSpeed: 0, disabled: false },
      { device: "cachedev_0", label: "/volume1", used: 4_563_000, total: 7_134_000, available: 2_571_000, percentage: 64, readSpeed: 0, writeSpeed: 0, disabled: false },
    ];
    const { container } = render(<SparkCard spark={spark} temperatureUnit="celsius" />);
    expect(container.textContent).not.toContain("1 GB / 8 GB");
    expect(container.textContent).toMatch(/TB/);
  });

  it("hides the CPU power row when the NAS reports none", () => {
    const spark = nasSpark("nas-5", nasFixture);
    spark.metrics.cpu = { usage: 12, temperature: 45, draw: 0, tdp: 0 };
    const { container } = render(<SparkCard spark={spark} temperatureUnit="celsius" />);
    expect(container.textContent).not.toContain("CPU power");
  });
});
