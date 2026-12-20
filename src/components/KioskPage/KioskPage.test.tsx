import { act } from "react";
import { setLocale } from "../../i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AlertInstance, SparkSnapshot, StaleCollectorDomain } from "../../api/types";
import kioskStyles from "../../styles/kiosk.css?raw";
import { makeSpark } from "../../testing/fixtures";
import { cleanupRenders, flush, render } from "../../testing/render";
import { KioskPage } from "./KioskPage";

let sparks: SparkSnapshot[] = [];
let lastValidSnapshotAt: number | null = Date.now();
let serverAlerts: AlertInstance[] | null = null;
let staleCollectors: Record<string, StaleCollectorDomain[]> = {};
let alertsEnabled = false;
let hour12 = false;

vi.mock("../../hooks/useSnapshot", () => ({
  useSnapshot: () => ({ sparks, connected: true, lastValidSnapshotAt, refreshInterval: 2_000, serverAlerts, staleCollectors }),
}));

vi.mock("../../api/client", () => ({
  fetchSettings: () => Promise.resolve({ temperatureUnit: "celsius", alertsEnabled, hideWorkers: false, timeZone: null, hour12 }),
  fetchFleetEnergy: () => Promise.resolve({ estimated: true, energy24hKwh: 7.86, outputTokens24h: 951_451 }),
  getUnitHistory: () => Promise.resolve({ enabled: false }),
}));

describe("KioskPage", () => {
  const dialog = () => document.querySelector('[role="dialog"][aria-modal="true"]');
  beforeEach(() => {
    window.history.replaceState(null, "", "/kiosk");
    vi.stubGlobal("innerWidth", 1920);
    vi.stubGlobal("innerHeight", 1080);
    lastValidSnapshotAt = Date.now();
    serverAlerts = null;
    staleCollectors = {};
    alertsEnabled = false;
    hour12 = false;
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

  it("shows fleet totals, the full date, and the daily panel", async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const now = new Date("2030-02-03T12:00:00Z");
    vi.setSystemTime(now);
    hour12 = true;
    lastValidSnapshotAt = Date.now();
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
    expect(head).not.toContain("7.9kWh");
    expect(container.querySelector(".kiosk-head__online")?.textContent).toBe("2/2online");
    expect(container.querySelector(".kiosk-clock__time")?.textContent)
      .toBe(now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hourCycle: "h12" }));
    expect(container.querySelector(".kiosk-clock__date")?.textContent).toContain("2030");
    act(() => container.querySelector<HTMLButtonElement>(".kiosk-daily")!.click());
    expect(dialog()?.textContent).toContain("7.9kWh");
    expect(dialog()?.textContent).toContain("Energy · est.");
    expect(dialog()?.textContent).toContain("951k");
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
    act(() => container.querySelector<HTMLButtonElement>(".kiosk-alert")!.click());
    expect(dialog()?.textContent).toContain("Spark down");
    expect(dialog()?.textContent).toContain("SSH timed out");
    expect(dialog()?.textContent).toMatch(/seen \d+s ago/);
  });

  it("localizes the LLM header status while preserving raw server alerts", async () => {
    vi.stubGlobal("innerWidth", 1024);
    vi.stubGlobal("innerHeight", 600);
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
    const status = container.querySelector(".kiosk-head [role=status]")!;
    expect(status.textContent).toBe("没有 LLM 服务器响应");
    expect(status.previousElementSibling?.classList.contains("kiosk-brand")).toBe(true);
    expect(status.closest("button, a")).toBeNull();
    const text = container.querySelector(".kiosk-alerts")!.textContent!;
    expect(text).toContain("Spark a");
    expect(text).not.toContain("LLM");
    expect(text).toContain("Raw server finding <keep>");
    await act(async () => setLocale("en"));
  });

  it("scopes the header message to the affected node while other LLM servers respond", async () => {
    vi.stubGlobal("innerWidth", 1024);
    vi.stubGlobal("innerHeight", 600);
    const head = makeSpark("head");
    head.metrics.llm[0].available = false;
    const worker = makeSpark("worker");
    worker.llmMonitoring = false;
    worker.metrics.llm = [];
    sparks = [head, worker];
    const { container, root } = render(<KioskPage />);
    await flush();

    const status = () => container.querySelector(".kiosk-head [role=status]")?.textContent;
    expect(status()).toBe("No LLM server is responding");
    expect(container.querySelector(".kiosk-alerts")).toBeNull();

    sparks = [head, worker, makeSpark("healthy")];
    act(() => root.render(<KioskPage />));
    await flush();
    expect(status()).toBe("No LLM server is responding on Spark head");

    sparks = [makeSpark("head"), ...sparks.slice(1)];
    act(() => root.render(<KioskPage />));
    await flush();
    expect(status()).toBe("");
  });

  it("shows the served model in the wall header and its rate on the unit", async () => {
    sparks = [makeSpark("a")];
    const { container } = render(<KioskPage />);
    await flush();
    expect(container.querySelector(".kiosk-header .kiosk-model")!.textContent).toContain("fixture-model");
    expect(container.querySelector(".kiosk-card .kiosk-model")).toBeNull();
    expect(container.querySelector(".kiosk-stat__value.is-live")!.textContent).toBe("20.0tok/s");
  });

  it("groups inference activity and highlights a full queue and low memory on the affected node", async () => {
    vi.stubGlobal("innerWidth", 1024);
    vi.stubGlobal("innerHeight", 600);
    const head = makeSpark("head");
    head.role = "head";
    head.metrics.llm[0].requestsRunning = 8;
    head.metrics.llm[0].requestsWaiting = 2;
    head.metrics.llm[0].slotsTotal = 8;
    const worker = makeSpark("worker");
    worker.role = "worker";
    worker.workerHeadId = head.id;
    worker.metrics.llm = [];
    const memory = { total: 4096, used: 1024, gpuUsed: 1024, cpuUsed: 0, available: 3072, percentage: 25, oomRisk: null, bandwidth: { current: null, peak: 0 } };
    head.metrics.unifiedMemory = memory;
    worker.metrics.unifiedMemory = memory;
    head.metrics.ram = worker.metrics.ram = { total: 4096, used: 1024, percentage: 25 };
    sparks = [head, worker];
    const { container } = render(<KioskPage />);
    await flush();

    const header = container.querySelector(".kiosk-header")!;
    expect(header.querySelector(".kiosk-inference.is-saturated")?.textContent).toContain("8 / 8");
    expect(header.querySelector(".kiosk-inference")?.textContent).toContain("Queued · slots full");
    expect(header.querySelector(".kiosk-fleet__memory")?.textContent).toContain("2.0 GB / 8.0 GB used");
    expect(header.querySelectorAll(".kiosk-model")).toHaveLength(1);
    expect(header.querySelector(".kiosk-fleet__activity")?.textContent).toBe("Decoding");
    expect(container.querySelector(".kiosk-card .kiosk-model")).toBeNull();

    const card = container.querySelector(".kiosk-card:last-child")!;
    const summary = card.querySelector<HTMLButtonElement>(".kiosk-card__summary")!;
    expect(summary.querySelector(".kiosk-card__role")?.textContent).toBe("worker");
    expect(container.querySelectorAll(".kiosk-card .kiosk-mem__bar")).toHaveLength(2);
    expect(summary.querySelector(".kiosk-mem__label")?.textContent).toBe("Unified memory");
    expect(summary.querySelector(".kiosk-mem__free")?.textContent).toBe("3.0 GB free");
    expect(summary.querySelector(".kiosk-mem__legend")?.textContent).toContain("1.0 GB");
    expect(summary.querySelector(".kiosk-mem + .kiosk-card__notices")?.textContent).toBe("Memory running low");
    expect(summary.querySelector(".kiosk-mem__bar span")).not.toBeNull();
    const headStats = container.querySelector(".kiosk-card:first-child .kiosk-card__glance")!;
    expect([...headStats.querySelectorAll(".kiosk-stat__label")].map((label) => label.textContent))
      .toEqual(["GPU", "CPU", "GPU temp", "CPU temp", "Decode"]);
    expect(headStats.textContent).toContain("45°C");
    act(() => summary.click());
    expect(dialog()?.querySelector(".kiosk-mem")).toBeNull();
    expect(dialog()?.textContent).not.toContain("Memory running low");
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

  it("centers the 1024 × 600 node panel and keeps the grid in place as readings update", async ({ onTestFinished }) => {
    vi.stubGlobal("innerWidth", 1024);
    vi.stubGlobal("innerHeight", 600);
    const unmeasured = makeSpark("c");
    unmeasured.metrics.gpu!.metricAvailability = { vramUsed: false } as never;
    const offline = makeSpark("down", false);
    offline.offlineReason = "SSH timed out";
    sparks = [makeSpark("a"), makeSpark("b"), unmeasured, offline];
    const { container, root } = render(<KioskPage />);
    await flush();

    const frame = container.querySelector(".kiosk-frame")!;
    expect(frame.className).toBe("kiosk-frame");
    expect(frame.querySelector<HTMLElement>(".kiosk-grid")!.style.getPropertyValue("--kiosk-cols")).toBe("2");
    expect(frame.querySelectorAll(".kiosk-card")).toHaveLength(4);
    expect(frame.previousElementSibling?.className).toBe("kiosk-alerts");
    expect(frame.querySelector(".is-offline")?.textContent).toContain("SSH timed out");
    expect(frame.querySelectorAll(".kiosk-mem__bar")).toHaveLength(2);
    expect(frame.querySelector(".kiosk-card:nth-child(3) .kiosk-mem__free")?.textContent).toBe("—");

    const summary = frame.querySelector<HTMLButtonElement>(".kiosk-card__summary")!;
    expect(summary.textContent).toContain("42%");
    expect(summary.textContent).toContain("20.0tok/s");
    expect(summary.textContent).not.toContain("Disk free");
    expect(dialog()).toBeNull();
    summary.focus();
    act(() => summary.click());
    expect(dialog()?.textContent).toContain("Disk free");
    expect(dialog()?.querySelector(".kiosk-card__trace")).not.toBeNull();
    expect(frame.contains(dialog())).toBe(false);
    const style = document.createElement("style");
    style.textContent = kioskStyles;
    document.head.append(style);
    onTestFinished(() => style.remove());
    expect(getComputedStyle(summary).alignItems).toBe("stretch");
    expect(getComputedStyle(dialog()!.parentElement!).alignItems).toBe("center");
    const plot = dialog()!.querySelector(".kiosk-trace__plot")!;
    expect(getComputedStyle(plot).overflow).toBe("hidden");
    expect(getComputedStyle(plot.querySelector("svg")!).position).toBe("absolute");

    const updated = makeSpark("a");
    updated.metrics.gpu!.usage = 73;
    sparks = [updated, ...sparks.slice(1)];
    act(() => root.render(<KioskPage />));
    await flush();
    expect(frame.querySelector(".kiosk-card__summary")).toBe(summary);
    expect(dialog()?.textContent).toContain("73%");
    expect(summary.textContent).toContain("73%");
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(summary);
  });

  it("switches the cards and wordmark automatically as the viewport resizes", async () => {
    vi.stubGlobal("innerWidth", 390);
    vi.stubGlobal("innerHeight", 844);
    window.history.replaceState(null, "", "/kiosk?cols=2");
    const head = makeSpark("a");
    head.role = "head";
    sparks = [head, makeSpark("b")];
    const { container } = render(<KioskPage />);
    await flush();

    const grid = container.querySelector<HTMLElement>(".kiosk-grid")!;
    const brand = container.querySelector<HTMLAnchorElement>(".kiosk-brand")!;
    expect(grid.style.getPropertyValue("--kiosk-cols")).toBe("1");
    expect(grid.querySelectorAll(".kiosk-card__summary")).toHaveLength(2);
    expect([...grid.querySelectorAll(".kiosk-card:first-child .kiosk-card__glance .kiosk-stat__label")].map((label) => label.textContent))
      .toEqual(["GPU", "CPU", "GPU temp", "CPU temp"]);
    expect(container.querySelector("button.kiosk-kpi")?.textContent).toContain("tok/s fleet decode");
    expect(brand.textContent).toBe("");
    expect(brand.querySelector("svg")).not.toBeNull();
    expect(brand.getAttribute("aria-label")).toContain("Back to the dashboard");

    vi.stubGlobal("innerWidth", 1280);
    vi.stubGlobal("innerHeight", 720);
    act(() => window.dispatchEvent(new Event("resize")));
    expect(container.querySelector(".kiosk-frame.is-fit")).not.toBeNull();
    expect(grid.style.getPropertyValue("--kiosk-cols")).toBe("2");
    expect(grid.querySelectorAll(".kiosk-card__summary")).toHaveLength(0);
    expect(brand.textContent).toBe("sparkDash");

    vi.stubGlobal("innerHeight", 600);
    act(() => window.dispatchEvent(new Event("resize")));
    expect(grid.querySelectorAll(".kiosk-card__summary")).toHaveLength(2);
    expect(grid.querySelector(".kiosk-card:first-child .kiosk-card__glance")?.textContent).toContain("Decode");
    expect(brand.textContent).toBe("");
  });

  it("holds the last frame when telemetry stops, and says how old it is", async () => {
    sparks = [makeSpark("a")];
    lastValidSnapshotAt = Date.now() - 60_000;
    const { container } = render(<KioskPage />);
    await flush();
    expect(container.querySelector(".kiosk-card__name")!.textContent).toBe("Spark a");
    expect(container.querySelector(".kiosk-head__online .kiosk-kpi__update")!.textContent).toMatch(/^stale · 60s/);
    expect(container.querySelector(".kiosk-card__notice")?.textContent).toBe("Stale readings");
  });

  it("marks only the affected collector readings while recent snapshots are still arriving", async () => {
    sparks = [makeSpark("a"), makeSpark("b")];
    staleCollectors = { b: ["cpu"] };
    const { container } = render(<KioskPage />);
    await flush();
    const [fresh, stale] = container.querySelectorAll(".kiosk-card");
    expect(container.querySelector(".kiosk-kpi__update")).toBeNull();
    expect(fresh.querySelector(".kiosk-stat.is-stale")).toBeNull();
    expect(stale.querySelector(".kiosk-card__notice")?.textContent).toBe("Stale readings");
    expect([...stale.querySelectorAll(".kiosk-stat.is-stale .kiosk-stat__label")].map((label) => label.textContent)).toEqual(["CPU", "CPU temp"]);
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
