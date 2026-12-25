import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as apiClient from "../../api/client";
import { setLocale } from "../../i18n";
import { SparkBreezePanel } from "./SparkBreezePanel";
import { flush, render } from "../../testing/render";
import type { SparkBreezeMetrics, SparkBreezeUnit } from "../../api/types";

const unit = (
  present: boolean | null,
  active: boolean | null,
  state: string | null,
  enabled: boolean | null = active
): SparkBreezeUnit => ({
  present,
  active,
  enabled,
  state,
});

function makeMetrics(over: Partial<SparkBreezeMetrics> = {}): SparkBreezeMetrics {
  return {
    available: true,
    state: "active",
    why: null,
    level: 2,
    feedDeciC: 910,
    hottestC: 69.2,
    gpuC: 59.0,
    nvmeC: 53.0,
    mlx5C: 65.0,
    rpm: [3510, 3545],
    dutyPercent: [54, 54],
    baselineRpm: [2210, 2240],
    leaseMs: 9500,
    owner: "nvidia-ffa-ec",
    readOnly: false,
    ageS: 2,
    stale: false,
    ecLatch: false,
    errors: {
      ownerError: 0,
      tachError: 0,
      idleError: 0,
      nativeError: 0,
      dutyError: 0,
      lastError: 0,
      restoreError: 0,
      rpcBusyRetries: 0,
      sendRetries: 0,
    },
    daemonUnit: unit(true, true, "active"),
    moduleUnit: unit(true, true, "active"),
    clockCaps: {
      perfHwMaxKhz: 3900000,
      perfScalingMaxKhz: 3300000,
      cpuCapped: true,
      efficiencyCapActive: true,
      persisted: true,
      unit: unit(true, true, "active", true),
    },
    error: null,
    ...over,
  };
}

function readRows(container: HTMLElement) {
  return Object.fromEntries(
    Array.from(container.querySelectorAll(".sp-list-row")).map((row) => [
      row.children[0]?.textContent ?? "",
      row.children[1]?.textContent ?? "",
    ])
  );
}

afterEach(async () => {
  await act(() => setLocale("en"));
});

describe("SparkBreezePanel", () => {
  it("shows waiting state before first poll", () => {
    const { container } = render(
      <SparkBreezePanel sparkId="s1" sparkbreeze={null} temperatureUnit="celsius" />
    );
    expect(container.textContent).toContain("Waiting for first poll");
    expect(container.querySelector(".tag")?.textContent).toBe("unknown");
  });

  it("renders dual-blower RPM, 5-step level, NVMe/ConnectX temps, and GB10 efficiency caps", () => {
    const { container } = render(
      <SparkBreezePanel
        sparkId="s1"
        sparkbreeze={makeMetrics()}
        gpuClockCapMHz={2300}
        temperatureUnit="celsius"
      />
    );
    expect(container.querySelector(".tag")?.textContent).toBe("active · L2");
    const rows = readRows(container);
    expect(rows["Dual blowers"]).toBe("3,510 / 3,545 RPM (54% / 54%)");
    expect(rows["Curve step"]).toBe("L2 · 54% duty target");
    expect(rows["Hottest SoC / GPU"]).toBe("69.2°C");
    expect(rows["NVMe temperature"]).toBe("53°C");
    expect(rows["ConnectX (mlx5)"]).toBe("65°C");
    expect(rows["FF-A owner"]).toBe("nvidia-ffa-ec · 0 EC errors");
    expect(rows["GB10 clock caps"]).toBe("3.3 GHz CPU · 2300 MHz GPU (boot)");
    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox?.checked).toBe(true);
  });

  it("keeps 'Keep after reboot' checked when persisted and immediately calls the server when toggled while caps are active", async () => {
    const spy = vi
      .spyOn(apiClient, "applySparkBreezeClockCaps")
      .mockResolvedValue({ success: true, applied: true, persist: true });

    const unpersisted = makeMetrics({
      clockCaps: {
        perfHwMaxKhz: 3900000,
        perfScalingMaxKhz: 3300000,
        cpuCapped: true,
        efficiencyCapActive: true,
        persisted: false,
        unit: unit(false, false, "not installed", false),
      },
    });
    const { container } = render(
      <SparkBreezePanel
        sparkId="s1"
        sparkbreeze={unpersisted}
        gpuClockCapMHz={2300}
        temperatureUnit="celsius"
      />
    );
    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(checkbox.checked).toBe(false);

    await act(async () => checkbox.click());
    await flush();
    expect(spy).toHaveBeenCalledWith("s1", { persist: true, sudoPassword: undefined });
    expect(checkbox.checked).toBe(true);
    spy.mockRestore();
  });

  it("surfaces the MokManager warm-reboot EC latch warning callout", () => {
    const { container } = render(
      <SparkBreezePanel
        sparkId="s1"
        sparkbreeze={makeMetrics({
          state: "ec-latch",
          ecLatch: true,
          rpm: null,
          level: null,
          daemonUnit: unit(true, false, "inactive"),
          moduleUnit: unit(true, false, "failed"),
        })}
        temperatureUnit="celsius"
      />
    );
    expect(container.querySelector(".tag")?.textContent).toBe("EC latched");
    const callout = container.querySelector(".sp-callout--bad");
    expect(callout?.textContent).toContain("unplug AC power for 60 seconds");
  });

  it("translates panel labels cleanly into Korean and Simplified Chinese", async () => {
    const { container } = render(
      <SparkBreezePanel
        sparkId="s1"
        sparkbreeze={makeMetrics()}
        gpuClockCapMHz={2300}
        temperatureUnit="celsius"
      />
    );
    await act(() => setLocale("zh-CN"));
    expect(container.querySelector(".tag")?.textContent).toBe("运行中 · L2");
    const zhRows = readRows(container);
    expect(zhRows["双鼓风机"]).toBe("3,510 / 3,545 RPM (54% / 54%)");

    await act(() => setLocale("ko"));
    expect(container.querySelector(".tag")?.textContent).toBe("활성 · L2");
  });
});
