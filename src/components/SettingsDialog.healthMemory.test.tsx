import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { flush, render } from "../testing/render";
import { SettingsDialog } from "./SettingsDialog";
import { fetchSettings, updateSettings } from "../api/client";
import type { Settings } from "../api/types";

vi.mock("../api/client", () => ({
  fetchSettings: vi.fn(),
  updateSettings: vi.fn(),
}));

const settings = {
  pollIntervalMs: 2000,
  defaultLlmPort: 8888,
  autoHideOffline: false,
  hideWorkers: false,
  temperatureUnit: "celsius",
  benchDebugTraces: false,
  density: "compact",
  showFleetEnergy: true,
  showFleetExceptions: false,
  showOverviewSearch: false,
  showLlmTokenTotals: true,
  showKpiDecode: true,
  showKpiPower: true,
  showKpiMemory: true,
  showKpiTokens: true,
  showActivityFeed: true,
  benchShareImage: true,
  timeZone: "",
  energyPricePerKwh: null,
  energyCurrency: "$",
  showVramBreakdown: true,
  prometheusExport: false,
  intelVramSudo: false,
  occupancyMaxAgeMs: 12 * 60 * 60 * 1000,
  healthTempWarnC: 85,
  healthTempCriticalC: 90,
  healthMemWarnGb: 3,
  mqttEnabled: false,
  mqttUrl: "",
  mqttUsername: "",
  mqttTopicPrefix: "sparkdash",
  mqttDiscovery: false,
  mqttDiscoveryPrefix: "homeassistant",
} satisfies Settings;

/** Type into a React-controlled number input. */
function type(id: string, value: string) {
  const input = document.getElementById(id) as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const saveButton = () => [...document.querySelectorAll("button")].find((b) => b.textContent === "Save");
const memInput = () => document.getElementById("settings-health-mem-warn") as HTMLInputElement;
const memReset = () => document.querySelector('[aria-label="Reset unified memory alert to default"]') as HTMLButtonElement;

describe("SettingsDialog unified memory alert", () => {
  beforeEach(() => {
    vi.mocked(updateSettings).mockReset();
    vi.mocked(fetchSettings).mockResolvedValue(settings);
    vi.mocked(updateSettings).mockImplementation(async (next) => ({ ...settings, ...next }) as Settings);
  });

  it("shows the current threshold and saves an edited 2.5 GB value", async () => {
    render(<SettingsDialog open onClose={vi.fn()} onSaved={vi.fn()} />);
    await flush();
    expect(memInput().value).toBe("3");
    type("settings-health-mem-warn", "2.5");
    await act(async () => saveButton()?.click());
    expect(updateSettings).toHaveBeenCalledWith(expect.objectContaining({ healthMemWarnGb: 2.5 }));
  });

  it("refuses to save an empty or out-of-range threshold", async () => {
    render(<SettingsDialog open onClose={vi.fn()} onSaved={vi.fn()} />);
    await flush();
    type("settings-health-mem-warn", "");
    await act(async () => saveButton()?.click());
    expect(updateSettings).not.toHaveBeenCalled();
    type("settings-health-mem-warn", "65");
    await act(async () => saveButton()?.click());
    expect(updateSettings).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("between 1.5 and 64");
  });

  it("refuses a threshold that is not above the 1.5 GB critical floor", async () => {
    render(<SettingsDialog open onClose={vi.fn()} onSaved={vi.fn()} />);
    await flush();
    type("settings-health-mem-warn", "1.5");
    await act(async () => saveButton()?.click());
    expect(updateSettings).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("higher than the 1.5 GB critical threshold");
  });

  it("resets to 3.0 GB, and the reset button is off while already at the default", async () => {
    vi.mocked(fetchSettings).mockResolvedValue({ ...settings, healthMemWarnGb: 2.5 });
    render(<SettingsDialog open onClose={vi.fn()} onSaved={vi.fn()} />);
    await flush();
    expect(memReset().disabled).toBe(false);
    act(() => memReset().click());
    expect(memInput().value).toBe("3");
    expect(memReset().disabled).toBe(true);
    await act(async () => saveButton()?.click());
    expect(updateSettings).toHaveBeenCalledWith(expect.objectContaining({ healthMemWarnGb: 3 }));
  });
});
