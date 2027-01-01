import { act } from "react";
import { pluginId, TRAINING_ID } from "./constants";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "./i18n";
import { makeSpark } from "./testing/fixtures";
import { render, flush } from "./testing/render";
import App from "./App";

const mocks = vi.hoisted(() => ({
  snapshot: {} as Record<string, unknown>,
  navigate: vi.fn(), replace: vi.fn(), fetchSettings: vi.fn(), fetchHealth: vi.fn(),
  fetchUpdateStatus: vi.fn(),
  fetchSparks: vi.fn(), reorderSparks: vi.fn(), fetchPlugins: vi.fn(),
}));
vi.mock("./hooks/useSnapshot", () => ({ useSnapshot: () => mocks.snapshot }));
vi.mock("./hooks/useRoute", () => ({ useAppRoute: () => ({ mode: "dashboard" }), useRoute: () => ({ navigate: mocks.navigate, replace: mocks.replace }) }));
vi.mock("./hooks/useFleetAlerts", () => ({ useFleetAlerts: () => ({ rows: [], ready: false }) }));
vi.mock("./hooks/useBrowserAlerts", () => ({ useBrowserAlerts: () => {} }));
vi.mock("./hooks/useSmoothWheel", () => ({ useSmoothWheel: () => {} }));
vi.mock("./api/client", () => ({
  fetchSettings: mocks.fetchSettings,
  fetchHealth: mocks.fetchHealth,
  fetchUpdateStatus: mocks.fetchUpdateStatus,
  fetchSparks: mocks.fetchSparks,
  reorderSparks: mocks.reorderSparks,
}));
vi.mock("./api/pluginsClient", () => ({ fetchPlugins: mocks.fetchPlugins }));
vi.mock("./components/TrainingPage/TrainingPage", () => ({ TrainingPage: () => <div data-training-page /> }));
vi.mock("./components/OverviewPage/OverviewPage", () => ({ OverviewPage: () => null }));
vi.mock("./components/SparkPage/SparkPage", () => ({ SparkPage: () => null }));
vi.mock("./components/TokensPage/TokensPage", () => ({ TokensPage: () => null }));
vi.mock("./components/CostPage/CostPage", () => ({ CostPage: () => null }));
vi.mock("./components/EnergyPage/EnergyPage", () => ({ EnergyPage: () => null }));
vi.mock("./components/TempsPage/TempsPage", () => ({ TempsPage: () => null }));
vi.mock("./components/ActivityPage/ActivityPage", () => ({ ActivityPage: () => null }));
vi.mock("./components/ShowcasePage/ShowcaseView", () => ({ ShowcaseView: () => null }));
vi.mock("./components/ShowcasePage/ShowcasePage", () => ({ ShowcasePage: () => null }));
vi.mock("./components/KioskPage/KioskPage", () => ({ KioskPage: () => null }));
vi.mock("./components/bench/BenchPage", () => ({ BenchPage: () => null }));
vi.mock("./components/SparkPage/HermesUpdateDialog", () => ({ HermesUpdateDialog: () => null }));
vi.mock("./components/AddSparkDialog", () => ({ AddSparkDialog: () => null }));
vi.mock("./components/EditSparkDialog", () => ({ EditSparkDialog: () => null }));
vi.mock("./components/SettingsDialog", () => ({ SettingsDialog: () => null }));
vi.mock("./components/HarnessWizard", () => ({ HarnessWizard: () => null }));
vi.mock("./components/AccessTokenDialog", () => ({ AccessTokenPrompt: () => null }));

function search(value: string) {
  const input = document.querySelector<HTMLInputElement>('[role="combobox"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return input;
}

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  await setLocale("en");
  mocks.snapshot = { sparks: [makeSpark("alpha")], activeId: "__overview__", activeSpark: null, connected: true, lastValidSnapshotAt: Date.now(), snapshotError: null, refreshInterval: 2000, setActiveId: vi.fn(), serverAlerts: [] };
  mocks.fetchSettings.mockResolvedValue({});
  mocks.fetchHealth.mockResolvedValue({ authMode: "token", version: "test" });
  mocks.fetchUpdateStatus.mockResolvedValue({
    enabled: true,
    currentVersion: "test",
    latestVersion: null,
    updateAvailable: null,
    notes: null,
    checkedAt: null,
  });
});

afterEach(async () => {
  await act(async () => setLocale("en"));
  localStorage.clear();
});

describe("application shell localization", () => {
  it("redirects a disabled training deep link and does not expose its navigation", async () => {
    mocks.snapshot.activeId = TRAINING_ID;
    const { container } = render(<App />);
    await flush();
    expect(mocks.navigate).toHaveBeenCalledWith("__overview__");
    expect(container.querySelector("[data-training-page]")).toBeNull();
    expect(container.querySelector('a[href="/training"]')).toBeNull();
  });

  it("opens the enabled training page, even without any configured devices", async () => {
    mocks.snapshot = { ...mocks.snapshot, sparks: [], activeId: TRAINING_ID };
    mocks.fetchSettings.mockResolvedValue({ trainingProgressEnabled: true });
    const { container } = render(<App />);
    await flush();
    expect(container.querySelector("[data-training-page]")).not.toBeNull();
    expect(container.querySelector('a[href="/training"]')).not.toBeNull();
    expect(mocks.navigate).not.toHaveBeenCalledWith("__overview__");
  });

  describe("plugins", () => {
    const plugin = (name: string, title: string, extra = {}) => ({ name, title, icon: null, order: 0, page: true, error: null, ...extra });
    beforeEach(() => {
      mocks.fetchSettings.mockResolvedValue({ pluginsEnabled: true });
      mocks.fetchPlugins.mockResolvedValue([
        plugin("hello", "Hello page"),
        plugin("quiet", "No page", { page: false }),
        plugin("broken", "Broken one", { page: false, error: "plugin.json is missing" }),
      ]);
    });

    it("opens a plugin page from its address, even without any configured devices", async () => {
      mocks.snapshot = { ...mocks.snapshot, sparks: [], activeId: pluginId("hello") };
      const { container } = render(<App />);
      await flush();
      const frame = container.querySelector<HTMLIFrameElement>("main iframe")!;
      expect(frame.getAttribute("src")).toBe("/plugin-files/hello/");
      expect(frame.title).toBe("Hello page");
      expect(mocks.replace).not.toHaveBeenCalled();
      expect([...container.querySelectorAll('a[href^="/plugins/"]')].map((link) => link.textContent)).toEqual(["Hello page"]);
    });

    it("waits for the plugin list before it judges the address", async () => {
      mocks.snapshot.activeId = pluginId("hello");
      let answer!: (plugins: unknown[]) => void;
      mocks.fetchPlugins.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
      const { container } = render(<App />);
      await flush();
      expect(mocks.replace).not.toHaveBeenCalled();
      await act(async () => answer([plugin("hello", "Hello page")]));
      expect(container.querySelector("main iframe")).not.toBeNull();
      expect(mocks.replace).not.toHaveBeenCalled();
    });

    it.each(["unknown", "broken", "quiet"])("sends the address of a plugin without a page (%s) to the Overview", async (name) => {
      mocks.snapshot.activeId = pluginId(name);
      const { container } = render(<App />);
      await flush();
      expect(mocks.replace).toHaveBeenCalledWith("__overview__");
      expect(container.querySelector("iframe")).toBeNull();
    });

    it("says so when the list cannot be loaded, keeps the address and opens the page once it can", async ({ onTestFinished }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => { vi.useRealTimers(); });
      mocks.snapshot.activeId = pluginId("hello");
      mocks.fetchPlugins.mockRejectedValue(new Error("HTTP 500"));
      const { container } = render(<App />);
      await flush();
      const alert = () => container.querySelector('main [role="alert"]')?.textContent;
      for (let retry = 0; retry < 4; retry++) {
        expect(alert()).toBe("Could not load the list of plugins.");
        await act(async () => vi.advanceTimersByTimeAsync(5000));
      }
      mocks.fetchPlugins.mockResolvedValue([plugin("hello", "Hello page")]);
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      expect(alert()).toBeUndefined();
      expect(container.querySelector("main iframe")).not.toBeNull();
      expect(container.querySelector('a[href="/plugins/hello"]')).not.toBeNull();
      expect(mocks.replace).not.toHaveBeenCalled();
      const calls = mocks.fetchPlugins.mock.calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(20_000));
      expect(mocks.fetchPlugins).toHaveBeenCalledTimes(calls);
    });

    it("shows nothing and asks for nothing while plugins are off", async () => {
      mocks.fetchSettings.mockResolvedValue({ pluginsEnabled: false });
      mocks.snapshot.activeId = pluginId("hello");
      const { container } = render(<App />);
      await flush();
      expect(mocks.fetchPlugins).not.toHaveBeenCalled();
      expect(mocks.replace).toHaveBeenCalledWith("__overview__");
      expect(container.querySelector('iframe, a[href^="/plugins/"]')).toBeNull();
    });

    it("finds a plugin page in the command palette by title and name", async () => {
      render(<App />);
      await flush();
      act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true })));
      for (const query of ["Hello page", "plugin hello"]) {
        search(query);
        expect(document.querySelector('[role="option"]')?.textContent).toContain("Hello page");
      }
      act(() => document.querySelector('[role="combobox"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      expect(mocks.navigate).toHaveBeenCalledWith(pluginId("hello"));
    });
  });

  it("updates generated commands, keeps English aliases and query, and navigates by the original IDs", async () => {
    render(<App />);
    await flush();
    act(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true })));
    const input = search("Decode");
    expect(document.querySelector('[role="option"]')?.textContent).toContain("Decode benchmark");
    await act(async () => setLocale("zh-CN"));
    expect(input.value).toBe("Decode");
    expect(document.querySelector('[role="option"]')?.textContent).toContain("解码基准测试");
    search("Spark alpha");
    expect(document.querySelector('[role="option"]')?.textContent).toContain("Spark alpha");
    search("Activity");
    expect(document.querySelector('[role="option"]')?.textContent).toContain("活动");
    await act(async () => setLocale("en"));
    expect(input.value).toBe("Activity");
    expect(document.querySelector('[role="option"]')?.textContent).toContain("Activity");
    act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(mocks.navigate).toHaveBeenCalledWith("__activity__");
    expect(mocks.fetchSettings).toHaveBeenCalledOnce();
    expect(mocks.fetchHealth).toHaveBeenCalledOnce();
    expect(mocks.reorderSparks).not.toHaveBeenCalled();
  });

  it("relocalizes an existing request error without fetching again or changing its diagnostic", async () => {
    mocks.fetchSettings.mockRejectedValue(new Error("HTTP 503: original <detail>"));
    render(<App />);
    await flush();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Could not load settings: HTTP 503: original <detail>. Reload to retry.");
    await act(async () => setLocale("zh-CN"));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("无法加载设置：HTTP 503: original <detail>。请重新加载以重试。");
    expect(mocks.fetchSettings).toHaveBeenCalledOnce();
    expect(mocks.reorderSparks).not.toHaveBeenCalled();
  });
});
