import { expect, it } from "vitest";
import { render } from "../../testing/render";
import type { StorageMetrics } from "../../api/types";
import { StoragePanel } from "./StoragePanel";

const baseDisk: StorageMetrics = {
  device: "nvme0n1p2",
  label: "/",
  used: 500_000,
  total: 1_000_000,
  available: 500_000,
  percentage: 50,
  readSpeed: 0,
  writeSpeed: 0,
};

it("renders inline drive temperature with limit tooltip and respects °C / °F preference", () => {
  const disk: StorageMetrics = {
    ...baseDisk,
    temperatureC: 36.9,
    tempWarnC: 82.9,
    tempCritC: 84.9,
  };
  const { container: cEl } = render(
    <StoragePanel
      storage={[disk]}
      sparkId="spark-1"
      temperatureUnit="celsius"
      disabledDevices={[]}
      onDisabledChange={() => {}}
    />
  );
  const cTemp = cEl.querySelector(".sp-storage-temp")!;
  expect(cTemp.textContent).toBe("36.9°C");
  expect(cTemp.getAttribute("title")).toContain("36.9°C");
  expect(cTemp.getAttribute("title")).toContain("82.9°C");
  expect(cTemp.getAttribute("title")).toContain("84.9°C");
  expect(cTemp.className).toContain("sp-muted");

  const { container: fEl } = render(
    <StoragePanel
      storage={[disk]}
      sparkId="spark-1"
      temperatureUnit="fahrenheit"
      disabledDevices={[]}
      onDisabledChange={() => {}}
    />
  );
  const fTemp = fEl.querySelector(".sp-storage-temp")!;
  expect(fTemp.textContent).toBe("98.4°F");
});

it("applies warning and danger tones based on SSD thresholds and drive limits", () => {
  const warmDisk: StorageMetrics = {
    ...baseDisk,
    device: "nvme0n1p2",
    label: "/",
    temperatureC: 71,
  };
  const hotDisk: StorageMetrics = {
    ...baseDisk,
    device: "nvme1n1p1",
    label: "/data",
    temperatureC: 72,
    tempWarnC: 65,
    tempCritC: 70,
  };
  const { container } = render(
    <StoragePanel
      storage={[warmDisk, hotDisk]}
      sparkId="spark-1"
      temperatureUnit="celsius"
      disabledDevices={[]}
      onDisabledChange={() => {}}
    />
  );
  const temps = Array.from(container.querySelectorAll(".sp-storage-temp"));
  expect(temps).toHaveLength(2);
  expect(temps[0].className).toContain("text-warning");
  expect(temps[1].className).toContain("text-danger");
});

it("omits temperature readout when no hwmon sensor is reported", () => {
  const { container } = render(
    <StoragePanel
      storage={[baseDisk]}
      sparkId="spark-1"
      disabledDevices={[]}
      onDisabledChange={() => {}}
    />
  );
  expect(container.querySelector(".sp-storage-temp")).toBeNull();
});
