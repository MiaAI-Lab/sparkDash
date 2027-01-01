import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchSettings } from "../api/client";
import { fetchPlugins } from "../api/pluginsClient";
import type { Settings } from "../api/types";
import { setLocale } from "../i18n";
import { cleanupRenders, flush, render } from "../testing/render";
import { SettingsDialog } from "./SettingsDialog";

vi.mock("../api/client", () => ({ fetchSettings: vi.fn(), updateSettings: vi.fn(), fetchSparks: vi.fn(async () => ({ sparks: [] })) }));
vi.mock("../api/pluginsClient", () => ({ fetchPlugins: vi.fn() }));

async function open(pluginsEnabled: boolean) {
  vi.mocked(fetchSettings).mockResolvedValue({ pollIntervalMs: 2000, defaultLlmPort: 8888, pluginsEnabled } as Settings);
  const { container } = render(<SettingsDialog open onClose={vi.fn()} onSaved={vi.fn()} />);
  await flush();
  await flush();
  return container;
}

beforeEach(() => setLocale("en"));
afterEach(async () => {
  cleanupRenders();
  await act(async () => setLocale("en"));
});

it("lists running and broken plugins without any control, in both languages", async () => {
  vi.mocked(fetchPlugins).mockResolvedValue([
    { name: "hello", title: "Hello", icon: null, order: 0, page: true, error: null },
    { name: "bad", title: "bad", icon: null, order: 0, page: false, error: "plugin.json is missing" },
  ]);
  const container = await open(true);
  const rows = () => [...container.querySelectorAll(".set-plugins li")].map((row) => row.textContent);
  expect(rows()).toEqual(["HelloRunninghello", "badErrorbadplugin.json is missing"]);
  expect(container.querySelector(".set-plugins")!.querySelector("button, input, a")).toBeNull();
  await act(async () => setLocale("zh-CN"));
  expect(rows()).toEqual(["Hello运行中hello", "bad错误badplugin.json is missing"]);
  expect(fetchPlugins).toHaveBeenCalledOnce();
});

it("says so when there are no plugins or the list cannot be loaded", async () => {
  vi.mocked(fetchPlugins).mockResolvedValue([]);
  expect((await open(true)).textContent).toContain("No plugins found in config/plugins.");
  cleanupRenders();
  vi.mocked(fetchPlugins).mockRejectedValue(new Error("HTTP 500"));
  expect((await open(true)).textContent).toContain("Could not load the list of plugins.");
});

it("shows nothing about plugins while they are off", async () => {
  expect((await open(false)).textContent).not.toContain("Plugins");
  expect(fetchPlugins).not.toHaveBeenCalled();
});
