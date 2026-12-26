import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ActivityEvent } from "../../api/types";
import { setLocale } from "../../i18n";
import { flush, render } from "../../testing/render";
import { ActivityPage } from "./ActivityPage";
import { exportText } from "./activityStats";
import { useActivityFeed } from "./useActivityFeed";

vi.mock("./useActivityFeed", () => ({ useActivityFeed: vi.fn() }));
const now = Date.UTC(2026, 9, 31, 12);
const events: ActivityEvent[] = [
  { id: 2, ts: now - 120_000, type: "spark.offline", severity: "error", sparkId: "raw-id", sparkName: "Raw <host>", message: "Raw <host> offline: E_CONN", data: { diagnostic: "Raw error", count: 0 } },
  { id: 1, ts: now - 240_000, type: "spark.online", severity: "info", sparkId: "other-id", sparkName: "Other", message: "Other online" },
];
const clear = vi.fn();
const refresh = vi.fn();
const writeText = vi.fn().mockResolvedValue(undefined);
const button = (container: HTMLElement, text: string) => [...container.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent?.trim() === text)!;
const chart = (container: HTMLElement) => [...container.querySelectorAll(".chart svg rect")].map(n => ["x", "y", "width", "height"].map(a => n.getAttribute(a)));

function mockFeed(events: ActivityEvent[]) {
  vi.mocked(useActivityFeed).mockReturnValue({
    events, status: "ready", error: null, reload: vi.fn(), refresh, clear, refreshing: false,
    paused: false, pollError: false, lastUpdated: now, fresh: new Set(), loadOlder: vi.fn(),
    loadingMore: false, moreError: null, reachedOldest: true,
  });
}

beforeEach(async () => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  clear.mockReset().mockResolvedValue(2);
  refresh.mockReset();
  writeText.mockClear();
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  mockFeed(events);
  await act(() => setLocale("en"));
});
afterEach(async () => { await act(() => setLocale("en")); vi.restoreAllMocks(); });

it("retains filters, expanded raw event data and chart geometry across a language round-trip", async () => {
  const { container } = render(<ActivityPage sparks={[]} />);
  act(() => (container.querySelector('[title="Error events"]') as HTMLButtonElement).click());
  act(() => (container.querySelector('.ac-row__toggle') as HTMLButtonElement).click());
  expect(container.querySelectorAll('.ac-row')).toHaveLength(1);
  const geometry = chart(container);
  const original = container.textContent;
  await act(() => setLocale("zh-CN"));
  expect(container.querySelector("h1")?.textContent).toBe("活动");
  expect(container.querySelector('[title="错误事件"]')?.getAttribute("aria-pressed")).toBe("true");
  expect(container.querySelector('.ac-row__toggle')?.getAttribute("aria-expanded")).toBe("true");
  expect(container.querySelector('.ac-detail__data')?.textContent).toContain('"count": 0');
  expect(container.textContent).toContain("Raw <host> offline: E_CONN");
  expect(chart(container)).toEqual(geometry);
  await act(async () => button(container, "复制为文本").click());
  expect(writeText).toHaveBeenCalledWith(exportText(events.slice(0, 1)));
  expect(container.textContent).toContain("已复制 1 条事件");
  expect(refresh).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
  await act(() => setLocale("en"));
  expect(container.querySelector('.ac-row__toggle')?.getAttribute("aria-expanded")).toBe("true");
  expect(container.textContent?.replace("Copied 1 event", "")).toBe(original);
});

it("localizes canonical persisted thermal-throttle messages without rewriting unrecognized activity", async () => {
  const onSelectSpark = vi.fn();
  const throttleEvents: ActivityEvent[] = [
    { id: 5, ts: now - 60_000, type: "gpu.throttle.thermal", severity: "warn", sparkId: "thermal", sparkName: "Thermal Spark", message: "Thermal Spark started thermal throttling (85°C)" },
    { id: 4, ts: now - 120_000, type: "gpu.throttle.cleared", severity: "success", sparkId: "thermal", sparkName: "Thermal Spark", message: "Thermal Spark stopped thermal throttling" },
    { id: 3, ts: now - 180_000, type: "gpu.throttle.cleared", severity: "success", sparkId: "thermal", sparkName: "Thermal Spark", message: "Thermal Spark stopped thermal throttling (warm°C)" },
  ];
  mockFeed(throttleEvents);

  const { container } = render(<ActivityPage sparks={[]} onSelectSpark={onSelectSpark} />);
  act(() => (container.querySelector(".ac-row__toggle") as HTMLButtonElement).click());
  await act(() => setLocale("zh-CN"));
  expect(container.textContent).toContain("Thermal Spark 开始热降频（85°C）");
  expect(container.textContent).toContain("Thermal Spark 已停止热降频");
  expect(container.textContent).toContain("Thermal Spark stopped thermal throttling (warm°C)");
  expect(container.querySelector(".ac-detail__wide dd")?.textContent).toBe("Thermal Spark 开始热降频（85°C）");
  act(() => (container.querySelector(".ac-spark") as HTMLButtonElement).click());
  expect(onSelectSpark).toHaveBeenCalledExactlyOnceWith("thermal");
  await act(() => setLocale("en"));
  expect(container.textContent).toContain("Thermal Spark started thermal throttling (85°C)");
});

it("searches translated activity and original diagnostics with the same facet counts", async () => {
  const raw = "Other: GPU temperature is back to normal";
  mockFeed([events[0], { ...events[1], type: "health.cleared", message: raw }]);
  await act(() => setLocale("zh-CN"));
  const { container } = render(<ActivityPage sparks={[]} />);
  const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  for (const query of ["恢复正常", "TEMPERATURE"]) {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.querySelectorAll(".ac-row")).toHaveLength(1);
    expect(container.querySelector(".ac-row__msg")?.textContent).toBe("Other：GPU 温度已恢复正常");
    expect(container.querySelector('[title="错误事件"]')?.textContent).toContain("0");
  }
  await act(async () => button(container, "复制为文本").click());
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining(raw));
});

it("updates an open deletion choice and pending result without changing its argument or sending an extra operation", async () => {
  let finish!: (n: number) => void;
  clear.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const { container } = render(<ActivityPage sparks={[]} />);
  act(() => button(container, "Clear history…").click());
  act(() => button(container, "Older than 7 days").click());
  await act(() => setLocale("zh-CN"));
  expect(container.textContent).toContain("删除早于 7 天的事件？");
  expect(clear).not.toHaveBeenCalled();
  act(() => button(container, "删除").click());
  expect(clear).toHaveBeenCalledExactlyOnceWith(7 * 86_400_000);
  await act(() => setLocale("en"));
  expect(button(container, "Deleting…").disabled).toBe(true);
  await act(async () => finish(2));
  await flush();
  expect(container.textContent).toContain("Deleted 2 events");
  await act(() => setLocale("zh-CN"));
  expect(container.textContent).toContain("已删除 2 条事件");
  expect(clear).toHaveBeenCalledTimes(1);
});

it("formats an older activity day in zh-TW instead of en-US", async () => {
  const older: ActivityEvent[] = [
    { id: 9, ts: now - 5 * 86_400_000, type: "spark.online", severity: "info", sparkId: "s", sparkName: "S", message: "S online" },
  ];
  mockFeed(older);
  const { container } = render(<ActivityPage sparks={[]} />);
  const head = () => container.querySelector(".ac-day__head")?.textContent ?? "";
  await act(() => setLocale("zh-TW"));
  expect(head()).toMatch(/月/);
  expect(head()).not.toMatch(/[A-Z][a-z]{2} \d/);
  await act(() => setLocale("zh-CN"));
  expect(head()).toMatch(/月/);
  await act(() => setLocale("en"));
  expect(head()).toMatch(/[A-Z][a-z]{2} \d/);
});
