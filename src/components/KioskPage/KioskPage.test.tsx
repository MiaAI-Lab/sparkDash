import { act } from "react";
import { setLocale } from "../../i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AlertInstance, SparkSnapshot } from "../../api/types";
import { makeSpark } from "../../testing/fixtures";
import { cleanupRenders, flush, render } from "../../testing/render";
import { KioskPage } from "./KioskPage";

let sparks: SparkSnapshot[] = [];
let lastValidSnapshotAt: number | null = Date.now();
let serverAlerts: AlertInstance[] | null = null;
let alertsEnabled = false;

vi.mock("../../hooks/useSnapshot", () => ({
  useSnapshot: () => ({ sparks, connected: true, lastValidSnapshotAt, refreshInterval: 2_000, serverAlerts }),
}));

vi.mock("../../api/client", () => ({
  fetchSettings: () => Promise.resolve({ temperatureUnit: "celsius", alertsEnabled, hideWorkers: false, timeZone: null }),
  fetchFleetEnergy: () => Promise.resolve({ estimated: true, energy24hKwh: 7.86, outputTokens24h: 951_451 }),
  getUnitHistory: () => Promise.resolve({ enabled: false }),
}));

describe("KioskPage", () => {
  beforeEach(() => {
    window.history.replaceState(null, "", "/kiosk");
    vi.stubGlobal("innerWidth", 1920);
    vi.stubGlobal("innerHeight", 1080);
    lastValidSnapshotAt = Date.now();
    serverAlerts = null;
    alertsEnabled = false;
  });
  afterEach(() => {
    cleanupRenders();
    vi.unstubAllGlobals();
    document.documentElement.setAttribute("data-theme", "dark");
  });

  it("switches memory legends and role badges while preserving raw names", async () => {
    const a = makeSpark("legend"); a.role = "head";
    a.metrics.llm[0].modelId = "raw/<tag>-model";
    sparks = [a];
    await setLocale("en");
    const { container } = render(<KioskPage />); await flush();
    expect(container.querySelector(".kiosk-mem__legend")?.textContent).toContain("Model");
    expect(container.querySelector(".kiosk-card__role")?.textContent).toBe("head");
    await act(async () => setLocale("zh-CN"));
    expect(container.querySelector(".kiosk-mem__legend")?.textContent).toContain("模型");
    expect(container.querySelector(".kiosk-card__role")?.textContent).toBe("主节点");
    expect(container.textContent).toContain("raw/<tag>-model");
    await act(async () => setLocale("en"));
    expect(container.querySelector(".kiosk-mem__legend")?.textContent).toContain("Model");
  });

  it("shows a card per unit, the fleet totals and the 24-hour energy", async () => {
    const a = makeSpark("a");
    const b = makeSpark("b");
    sparks = [a, b];
    const { container } = render(<KioskPage />);
    await flush();
    const cards = [...container.querySelectorAll(".kiosk-card")];
    expect(cards).toHaveLength(2);
    expect(cards[0].textContent).toContain("Spark a");
    expect(cards[1].textContent).toContain("Spark b");
    const head = container.querySelector(".kiosk-head")!.textContent!;
    expect(head).toContain("40.0"); // 20 tok/s on each unit
    expect(head).toContain("7.9kWh");
    expect(head).toContain("24 h · est.");
    expect(head).toContain("2/2");
  });

  it("shows the fleet's GPU power, and a dash rather than 0 W when no unit reports power", async () => {
    sparks = [makeSpark("a"), makeSpark("b")];
    const { container } = render(<KioskPage />);
    await flush();
    const power = () => [...container.querySelectorAll(".kiosk-kpi")].find((k) => k.textContent!.includes("GPU power"))!;
    expect(power().querySelector(".kiosk-kpi__value")!.textContent).toBe("100W");
    cleanupRenders();

    const unmeasured = [makeSpark("a"), makeSpark("b")];
    for (const s of unmeasured) s.metrics.gpu!.metricAvailability = { powerDraw: false } as never;
    sparks = unmeasured;
    const second = render(<KioskPage />);
    await flush();
    const value = [...second.container.querySelectorAll(".kiosk-kpi")].find((k) => k.textContent!.includes("GPU power"))!.querySelector(".kiosk-kpi__value")!;
    expect(value.textContent).toBe("—");
  });

  it("shows an offline unit with its reason and lists the alert for it", async () => {
    const off = makeSpark("down", false);
    off.offlineReason = "SSH timed out";
    sparks = [makeSpark("a"), off];
    const { container } = render(<KioskPage />);
    await flush();
    const card = container.querySelector(".kiosk-card.is-offline")!;
    expect(card.textContent).toContain("offline");
    expect(card.textContent).toContain("SSH timed out");
    expect(card.querySelector(".kiosk-card__trace")).toBeNull();
    expect(container.querySelector(".kiosk-alerts")?.textContent).toContain("Spark down");
  });

  it("localizes known live server alerts while preserving raw unknown server labels", async () => {
    const a = makeSpark("a");
    a.metrics.llm[0].available = false;
    sparks = [a];
    alertsEnabled = true;
    serverAlerts = [
      { key: "a:llm", ruleId: "llm", ruleName: "LLM", unitId: "a", unitName: "Spark a", severity: "warning", state: "firing", label: "LLM is unavailable", summary: "LLM is unavailable", startsAt: Date.now(), firingAt: Date.now() },
      { key: "a:server-only", ruleId: "server-only", ruleName: "Server only", unitId: "a", unitName: "Spark a", severity: "warning", state: "firing", label: "Raw server finding <keep>", summary: "Raw server finding <keep>", startsAt: Date.now(), firingAt: Date.now() },
    ];
    await setLocale("zh-CN");
    const { container } = render(<KioskPage />);
    await flush();
    const text = container.querySelector(".kiosk-alerts")!.textContent!;
    expect(text).toContain("Spark a");
    expect(text).toContain("LLM 不可用");
    expect(text).toContain("Raw server finding <keep>");
    await act(async () => setLocale("en"));
  });

  it("shows the served model in the wall header and its rate on the unit", async () => {
    sparks = [makeSpark("a")];
    const { container } = render(<KioskPage />);
    await flush();
    expect(container.querySelector(".kiosk-header .kiosk-model")!.textContent).toContain("fixture-model");
    expect(container.querySelector(".kiosk-card .kiosk-model")).toBeNull();
    expect(container.querySelector(".kiosk-stat__value.is-live")!.textContent).toBe("20.0tok/s");
  });

  it("shows shared models, slot usage and total memory once above the compact cards", async () => {
    vi.stubGlobal("innerWidth", 1024);
    vi.stubGlobal("innerHeight", 600);
    const head = makeSpark("head");
    head.role = "head";
    head.metrics.llm[0].requestsRunning = 3;
    head.metrics.llm[0].slotsTotal = 8;
    const worker = makeSpark("worker");
    worker.role = "worker";
    worker.workerHeadId = head.id;
    worker.metrics.llm = [];
    const memory = { total: 4096, used: 1024, gpuUsed: 1024, cpuUsed: 0, available: 3072, percentage: 25, oomRisk: null, bandwidth: { current: null, peak: 0 } };
    head.metrics.unifiedMemory = memory;
    worker.metrics.unifiedMemory = memory;
    sparks = [head, worker];
    const { container } = render(<KioskPage />);
    await flush();

    const header = container.querySelector(".kiosk-header")!;
    expect(header.querySelector(".kiosk-fleet__slots")?.textContent).toContain("3 / 8");
    expect(header.querySelector(".kiosk-fleet__memory")?.textContent).toContain("2.0 GB / 8.0 GB used");
    expect(header.querySelectorAll(".kiosk-model")).toHaveLength(1);
    expect(container.querySelector(".kiosk-card .kiosk-model")).toBeNull();

    const card = container.querySelector(".kiosk-card:last-child")!;
    const summary = card.querySelector("summary")!;
    expect(summary.querySelector(".kiosk-card__role")?.textContent).toBe("worker");
    expect(summary.querySelector(".kiosk-mem")).toBeNull();
    act(() => summary.click());
    expect(card.querySelector("details")?.open).toBe(true);
    expect(card.querySelector(".kiosk-card__in .kiosk-mem")?.textContent).toContain("3.0 GB free");
  });

  it("fits up to six units on one screen and scrolls by rows beyond that", async () => {
    sparks = Array.from({ length: 6 }, (_, i) => makeSpark(`u${i}`));
    const six = render(<KioskPage />);
    await flush();
    expect(six.container.querySelector(".kiosk-frame")!.className).toBe("kiosk-frame is-fit");
    sparks = Array.from({ length: 7 }, (_, i) => makeSpark(`u${i}`));
    const seven = render(<KioskPage />);
    await flush();
    expect(seven.container.querySelector(".kiosk-frame")!.className).toBe("kiosk-frame is-fit is-scrolling");
    expect(seven.container.querySelectorAll(".kiosk-card")).toHaveLength(7);
  });

  it("shows four summaries on a 1024 × 600 touchscreen and keeps an open card open through updates", async () => {
    vi.stubGlobal("innerWidth", 1024);
    vi.stubGlobal("innerHeight", 600);
    const offline = makeSpark("down", false);
    offline.offlineReason = "SSH timed out";
    sparks = [makeSpark("a"), makeSpark("b"), makeSpark("c"), offline];
    const { container, root } = render(<KioskPage />);
    await flush();

    const frame = container.querySelector(".kiosk-frame")!;
    expect(frame.className).toBe("kiosk-frame");
    expect(frame.querySelector<HTMLElement>(".kiosk-grid")!.style.getPropertyValue("--kiosk-cols")).toBe("2");
    expect(frame.querySelectorAll(".kiosk-card")).toHaveLength(4);
    expect(frame.previousElementSibling?.className).toBe("kiosk-alerts");
    expect(frame.querySelector(".is-offline")?.textContent).toContain("SSH timed out");

    const details = frame.querySelector("details")!;
    const summary = details.querySelector("summary")!;
    expect(summary.textContent).toContain("42%");
    expect(summary.textContent).toContain("20.0tok/s");
    expect(summary.textContent).not.toContain("Disk free");
    expect(details.open).toBe(false);
    act(() => summary.click());
    expect(details.open).toBe(true);
    expect(details.querySelector(".kiosk-card__in")?.textContent).toContain("Disk free");
    expect(details.querySelector(".kiosk-card__trace")).not.toBeNull();

    const updated = makeSpark("a");
    updated.metrics.gpu!.usage = 73;
    sparks = [updated, ...sparks.slice(1)];
    act(() => root.render(<KioskPage />));
    await flush();
    expect(frame.querySelector("details")).toBe(details);
    expect(details.open).toBe(true);
    expect(summary.textContent).toContain("73%");
  });

  it("stacks cards on narrow screens and restores the wall layout on resize", async () => {
    vi.stubGlobal("innerWidth", 390);
    vi.stubGlobal("innerHeight", 844);
    window.history.replaceState(null, "", "/kiosk?cols=2");
    sparks = [makeSpark("a"), makeSpark("b")];
    const { container } = render(<KioskPage />);
    await flush();

    const grid = container.querySelector<HTMLElement>(".kiosk-grid")!;
    expect(grid.style.getPropertyValue("--kiosk-cols")).toBe("1");
    expect(grid.querySelectorAll("summary")).toHaveLength(2);

    vi.stubGlobal("innerWidth", 1920);
    vi.stubGlobal("innerHeight", 1080);
    act(() => window.dispatchEvent(new Event("resize")));
    expect(container.querySelector(".kiosk-frame.is-fit")).not.toBeNull();
    expect(grid.style.getPropertyValue("--kiosk-cols")).toBe("2");
    expect(grid.querySelectorAll("summary")).toHaveLength(0);
  });

  it("holds the last frame when telemetry stops, and says how old it is", async () => {
    sparks = [makeSpark("a")];
    lastValidSnapshotAt = Date.now() - 60_000;
    const { container } = render(<KioskPage />);
    await flush();
    expect(container.querySelector(".kiosk-card__name")!.textContent).toBe("Spark a");
    expect(container.querySelector(".kiosk-clock__stale")!.textContent).toMatch(/^stale · /);
  });

  it("applies ?theme= for this screen only", async () => {
    window.history.replaceState(null, "", "/kiosk?theme=oled");
    sparks = [makeSpark("a")];
    render(<KioskPage />);
    await flush();
    expect(document.documentElement.getAttribute("data-theme")).toBe("oled");
    expect(localStorage.getItem("sparkdash-theme")).not.toBe("oled");
  });
});
