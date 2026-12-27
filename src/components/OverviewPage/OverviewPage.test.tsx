import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { OverviewPage } from "./OverviewPage";
import { render } from "../../testing/render";
import type { SparkSnapshot } from "../../api/types";

/** The RTX PRO 6000 host as the live instance reported it. */
function host(overrides: { cpuTemp?: number; kind?: "spark" | "host" } = {}): SparkSnapshot {
  return {
    id: "rtx-pro-6000",
    name: "RTX PRO 6000",
    kind: overrides.kind ?? "host",
    online: true,
    uptime: 1000,
    disabledDevices: [],
    disabledInterfaces: [],
    llmPort: 30000,
    llmPorts: [30000],
    metrics: {
      gpu: {
        usage: 37,
        temperature: 44,
        vram: { used: 90_000, total: 97_887, available: 7_887, percentage: 92 },
        power: { draw: 80, limit: 600 },
      },
      cpu: { temperature: overrides.cpuTemp ?? 0 },
      ram: { used: 40_000, total: 128_000 },
      storage: [
        { label: "/", device: "nvme1n1p2", used: 836_010, total: 1_875_626, percentage: 44.6 },
      ],
      llm: [{ available: true, backend: "sglang", modelId: "qwen38-exl3-ple8", generationTps: 0, prefillTps: 0 }],
    },
  } as unknown as SparkSnapshot;
}

/** Bar labels in render order. */
function barLabels(container: HTMLElement): string[] {
  return [
    ...container.querySelectorAll(
      ".ov-lbl > span:first-child, .space-y-1 > div:first-child > span:first-child"
    ),
  ].map(
    (el) => el.textContent ?? ""
  );
}

describe("Overview card", () => {
  it("names each bar for what it measures", () => {
    const { container } = render(<OverviewPage sparks={[host({ cpuTemp: 51 })]} />);
    expect(barLabels(container)).toEqual(["VRAM", "GPU", "RAM", "GPU temp", "GPU power", "CPU temp"]);
  });

  it("calls the temperature bar GPU temp even without a CPU sensor", () => {
    // A GB10 has no CPU package sensor; this used to read "Temperature".
    const { container } = render(<OverviewPage sparks={[host({ kind: "spark" })]} />);
    expect(barLabels(container)).toEqual(["VRAM", "GPU", "GPU temp", "GPU power"]);
  });

  it("fits a 1.8 TB root disk in the Storage mini-stat", () => {
    const { container } = render(<OverviewPage sparks={[host()]} />);
    const label = [...container.querySelectorAll("span")].find((el) => el.textContent === "Storage");
    const value = label?.nextElementSibling as HTMLElement | null;
    expect(value?.textContent).toBe("816 GB / 1.8 TB");
    expect(value?.title).toBe("816.4 GB of 1831.7 GB used (45%)");
  });

  it("calls SGLang by its name", () => {
    const { container } = render(<OverviewPage sparks={[host()]} />);
    // The engine name rides in the model row's tooltip.
    expect(container.querySelector('[title*="SGLang"]')).not.toBeNull();
    expect(container.innerHTML).not.toContain("sgLang");
  });
});

describe("Overview polling", () => {
  it("allows only one outstanding request per feed during a stall and resumes after recovery", async () => {
    vi.useFakeTimers();
    let resume!: () => void;
    let stalled = new Promise<void>((resolve) => { resume = resolve; });
    const request = vi.fn(async (path: string, options?: RequestInit) => {
      await stalled;
      if (options?.signal?.aborted) throw options.signal.reason;
      if (path === "/api/fleet-energy") return Response.json({ currentWatts30s: 257, freshNodeCount: 1 });
      return Response.json({ series: [], events: [] });
    });
    vi.stubGlobal("fetch", request);
    try {
      const { container, root } = render(<OverviewPage sparks={[host()]} />);
      const feeds = [
        "/api/fleet-energy",
        "/api/events?limit=50",
        "/api/llm-token-totals",
        "/api/llm-token-totals?range=today",
      ];
      // The token tile and the totals table request different time ranges.
      // A replacement request is safe if the browser has aborted the previous one.
      const initial = request.mock.calls.map(([, options]) => options?.signal);
      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(request).toHaveBeenCalledTimes(feeds.length);
      await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000 - 15_000); });
      expect(initial.every((signal) => signal?.aborted)).toBe(true);
      const pending = Object.fromEntries(feeds.map((feed) => [
        feed, request.mock.calls.filter(([path, options]) => path === feed && !options?.signal?.aborted).length,
      ]));

      await act(async () => resume());
      expect(container.textContent).toContain("257 W");
      request.mockClear();
      stalled = new Promise<void>((resolve) => { resume = resolve; });
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(request.mock.calls.map(([path]) => path)).toEqual(expect.arrayContaining(feeds));
      act(() => root.unmount());
      expect(request.mock.calls.every(([, options]) => options?.signal?.aborted)).toBe(true);
      request.mockClear();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(request).not.toHaveBeenCalled();
      expect(pending).toEqual(Object.fromEntries(feeds.map((feed) => [feed, 1])));
    } finally {
      resume();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe("Overview panels can be hidden", () => {
  const tileLabels = (c: HTMLElement) => [...c.querySelectorAll(".ov-kpi .eyebrow")].map((e) => e.textContent);

  it("shows the five tiles, the cards and Recent activity by default", () => {
    const { container } = render(<OverviewPage sparks={[host()]} />);
    expect(tileLabels(container)).toEqual(["Fleet decode", "Fleet power", "Memory in use", "Fleet temp", "Online"]);
    expect(container.querySelector(".ov-kpis")?.getAttribute("data-count")).toBe("5");
    expect(container.querySelector('[aria-label="Recent activity"]')).not.toBeNull();
    expect(container.textContent).not.toContain("Inference activity");
  });

  it("counts hidden cluster workers in Fleet power", () => {
    const head = { ...host({ kind: "spark" }), id: "head", role: "head" } as SparkSnapshot;
    const worker = { ...host({ kind: "spark" }), id: "worker", role: "worker" } as SparkSnapshot;
    const { container } = render(<OverviewPage sparks={[head, worker]} hideWorkers />);
    const power = [...container.querySelectorAll(".ov-kpi")].find((k) => k.textContent?.includes("Fleet power"));
    expect(power?.querySelector(".big-num")?.textContent).toContain("160");
  });

  it("hides single tiles and sizes the row to the rest", () => {
    const { container } = render(<OverviewPage sparks={[host()]} kpis={{ decode: false, memory: false }} />);
    expect(tileLabels(container)).toEqual(["Fleet power", "Fleet temp", "Online"]);
    expect(container.querySelector(".ov-kpis")?.getAttribute("data-count")).toBe("3");
  });

  it("drops the whole tile row when every tile is hidden", () => {
    const { container } = render(
      <OverviewPage sparks={[host()]} kpis={{ decode: false, power: false, memory: false, tokens: false, temp: false }} />
    );
    expect(container.querySelector(".ov-kpis")).toBeNull();
  });

  it("hides Recent activity, and the side column when nothing is left in it", () => {
    const { container } = render(
      <OverviewPage sparks={[host()]} showActivityFeed={false} showFleetEnergy={false} showLlmTokenTotals={false} />
    );
    expect(container.querySelector('[aria-label="Recent activity"]')).toBeNull();
    expect(container.querySelector(".ov-side")).toBeNull();
  });
});
