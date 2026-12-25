import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addSpark, fetchGpuClock, fetchGpuPower, fetchSparks, testSparkConfig, updateSpark } from "../api/client";
import type { SparkConfig } from "../api/types";
import { AddSparkDialog } from "./AddSparkDialog";
import { EditSparkDialog } from "./EditSparkDialog";
import { flush, render } from "../testing/render";
import { setLocale } from "../i18n";

vi.mock("../api/client", () => ({
  addSpark: vi.fn(),
  deleteSpark: vi.fn(),
  fetchSparks: vi.fn(),
  installSparkAttic: vi.fn(),
  fetchAtticInstallFlags: vi.fn(() => Promise.resolve({ passwordAllowed: false, plainPasswordAllowed: false })),
  fetchAtticInstallStatus: vi.fn(() => Promise.resolve({ installed: null })),
  installSparkBreeze: vi.fn(),
  fetchSparkBreezeInstallFlags: vi.fn(() => Promise.resolve({ passwordAllowed: false, plainPasswordAllowed: false })),
  fetchSparkBreezeStatus: vi.fn(() => Promise.resolve({ supported: false, installed: null, status: null, passwordAllowed: false, plainPasswordAllowed: false })),
  setSparkPassword: vi.fn(),
  testSpark: vi.fn(),
  testSparkConfig: vi.fn(),
  updateSpark: vi.fn(),
  fetchGpuClock: vi.fn(() => Promise.resolve({ supported: false, reason: "test" })),
  setGpuClock: vi.fn(),
  resetGpuClock: vi.fn(),
  fetchGpuPower: vi.fn(() => Promise.resolve({ supported: false, reason: "test" })),
  setGpuPower: vi.fn(),
}));

const nasConfig: SparkConfig = {
  id: "ds423",
  name: "DS423+",
  kind: "nas",
  lanIp: "192.168.1.90",
  isLocal: false,
  ssh: { host: "192.168.1.90", user: "admin", auth: "key", port: 22 },
  nas: null,
};

function setInput(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(el, value);
  act(() => el.dispatchEvent(new Event("input", { bubbles: true })));
}

function setSelect(el: HTMLSelectElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  setter?.call(el, value);
  act(() => el.dispatchEvent(new Event("change", { bubbles: true })));
}

describe("NAS monitoring fields in AddSparkDialog and EditSparkDialog", () => {
  beforeEach(() => {
    vi.mocked(addSpark).mockResolvedValue({ success: true, spark: nasConfig });
    vi.mocked(fetchSparks).mockResolvedValue({ sparks: [nasConfig] });
    vi.mocked(updateSpark).mockResolvedValue({ success: true, spark: nasConfig });
    vi.mocked(testSparkConfig).mockResolvedValue({ ok: true, capabilities: [] } as never);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("shows NAS monitoring fields in EditSparkDialog with defaults and saves updated NasOptions", async () => {
    render(<EditSparkDialog open sparkId="ds423" onClose={() => {}} onSaved={() => {}} />);
    await flush();

    const section = document.querySelector("[data-testid='nas-options-fields']");
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain("NAS monitoring");

    const poll = document.getElementById("edit-nas-poll-seconds") as HTMLInputElement;
    const upsName = document.getElementById("edit-nas-ups-name") as HTMLInputElement;
    const hddWarn = document.getElementById("edit-nas-hdd-warn") as HTMLInputElement;
    const smartctl = document.getElementById("edit-nas-smartctl") as HTMLInputElement;

    expect(poll.value).toBe("");
    expect(poll.placeholder).toBe("60");
    expect(hddWarn.value).toBe("50");
    expect(smartctl.checked).toBe(true);
    expect(upsName.placeholder).toBe("ups or ups@host");
    const initialName = upsName.value;
    try {
      await act(() => setLocale("zh-CN"));
      expect(upsName.placeholder).toBe("ups 或 ups@host");
      expect(upsName.value).toBe(initialName);
    } finally {
      await act(() => setLocale("en"));
    }

    // GPU clock / power sections and "This host" (isLocal) are hidden for NAS in Edit.
    expect(fetchGpuClock).not.toHaveBeenCalled();
    expect(fetchGpuPower).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("GPU clock cap");
    expect(document.body.textContent).not.toContain("This host");

    setInput(poll, "120");
    setInput(upsName, "apc@nas");
    setInput(hddWarn, "48");
    await act(async () => smartctl.click());

    const save = Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Save")!;
    await act(async () => save.click());

    expect(updateSpark).toHaveBeenCalledWith(
      "ds423",
      expect.objectContaining({
        kind: "nas",
        isLocal: false,
        llmMonitoring: false,
        nas: expect.objectContaining({
          drivePollSeconds: 120,
          smartctl: false,
          upsMonitoring: true,
          upsName: "apc@nas",
          hddWarnC: 48,
          hddCriticalC: 55,
          ssdWarnC: 70,
          ssdCriticalC: 80,
          ssdLifeWarnPct: 10,
        }),
      })
    );
  });

  it("blocks Save when NAS options are invalid (warn >= critical) and sends null when drivePollSeconds is empty", async () => {
    render(<EditSparkDialog open sparkId="ds423" onClose={() => {}} onSaved={() => {}} />);
    await flush();

    const poll = document.getElementById("edit-nas-poll-seconds") as HTMLInputElement;
    const hddWarn = document.getElementById("edit-nas-hdd-warn") as HTMLInputElement;
    const save = Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Save") as HTMLButtonElement;

    // Setting warn >= critical (55 >= 55) shows inline error and disables Save.
    setInput(hddWarn, "55");
    expect(save.disabled).toBe(true);
    expect(document.body.textContent).toContain("HDD warning temperature must be lower than HDD critical temperature.");

    // Restoring valid warn, then testing bad upsName (leading "-") and out-of-range poll interval.
    setInput(hddWarn, "49");
    expect(save.disabled).toBe(false);

    const upsName = document.getElementById("edit-nas-ups-name") as HTMLInputElement;
    setInput(upsName, "-bad-ups");
    expect(save.disabled).toBe(true);
    setInput(upsName, "");
    expect(save.disabled).toBe(false);

    setInput(poll, "10");
    expect(save.disabled).toBe(true);

    // Clearing drivePollSeconds is valid and sends null.
    setInput(poll, "");
    expect(save.disabled).toBe(false);

    await act(async () => save.click());
    expect(updateSpark).toHaveBeenCalledWith(
      "ds423",
      expect.objectContaining({
        nas: expect.objectContaining({
          drivePollSeconds: null,
          hddWarnC: 49,
        }),
      })
    );
  });

  it("hides isLocal and sends llmMonitoring: false in connection-test payload for NAS in AddSparkDialog", async () => {
    render(<AddSparkDialog open onClose={() => {}} onAdded={() => {}} />);

    // Initially a Spark shows "This host"; switching to NAS hides it and forces isLocal false.
    expect(document.body.textContent).toContain("This host");
    setSelect(document.getElementById("add-spark-kind") as HTMLSelectElement, "nas");
    expect(document.body.textContent).not.toContain("This host");

    setInput(document.getElementById("add-spark-lan-ip") as HTMLInputElement, "192.168.1.90");
    const testBtn = Array.from(document.querySelectorAll("button")).find((b) => b.textContent === "Test")!;
    await act(async () => testBtn.click());

    expect(testSparkConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "nas",
        isLocal: false,
        llmMonitoring: false,
      })
    );
  });

  it("shows NAS monitoring fields on step 2 of AddSparkDialog when kind is nas", async () => {
    render(<AddSparkDialog open onClose={() => {}} onAdded={() => {}} />);

    const click = async (label: RegExp | string) => {
      const button = Array.from(document.querySelectorAll("button")).find((b) => {
        const text = b.textContent ?? "";
        return typeof label === "string" ? text === label : label.test(text);
      });
      expect(button, String(label)).toBeDefined();
      await act(async () => button!.click());
    };

    setSelect(document.getElementById("add-spark-kind") as HTMLSelectElement, "nas");
    setInput(document.getElementById("add-spark-lan-ip") as HTMLInputElement, "192.168.1.90");
    await click(/^Next: Role/);

    setInput(document.getElementById("add-spark-name") as HTMLInputElement, "Synology DS423+");
    await click(/^Next: Services/);

    const section = document.querySelector("[data-testid='nas-options-fields']");
    expect(section).not.toBeNull();
    const upsToggle = document.getElementById("add-nas-ups-monitoring") as HTMLInputElement;
    const upsName = document.getElementById("add-nas-ups-name") as HTMLInputElement;
    expect(upsToggle.checked).toBe(true);
    expect(upsName.disabled).toBe(false);

    await act(async () => upsToggle.click());
    expect(upsName.disabled).toBe(true);

    await click("Add NAS");

    expect(addSpark).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "nas",
        isLocal: false,
        llmMonitoring: false,
        nas: expect.objectContaining({
          upsMonitoring: false,
          drivePollSeconds: null,
        }),
      })
    );
  });
});
