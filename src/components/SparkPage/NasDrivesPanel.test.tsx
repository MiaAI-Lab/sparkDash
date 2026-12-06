import { act } from "react";
import { describe, expect, it } from "vitest";
import { NasDrivesPanel } from "./NasDrivesPanel";
import { render } from "../../testing/render";
import fixture from "../../testing/nasDs423.fixture.json";
import type { NasDrive, NasMetrics } from "../../api/types";

const nasFixture = fixture as unknown as NasMetrics;

describe("NasDrivesPanel", () => {
  it("renders all 5 drives from the DS423+ fixture in bay order", () => {
    const { container } = render(
      <NasDrivesPanel drives={nasFixture.drives} temperatureUnit="celsius" />
    );
    const rows = Array.from(container.querySelectorAll<HTMLElement>("[data-testid^='nas-drive-']"));
    expect(rows).toHaveLength(5);
    const labels = rows.map((row) => row.querySelector(".sp-nas-drive__bay span")?.textContent);
    expect(labels).toEqual(["Drive 1", "Drive 2", "Drive 3", "M.2 Drive 1", "M.2 Drive 2"]);

    // HDD row shows model, decimal capacity, temperature, power-on hours, and SMART counters.
    expect(rows[0].textContent).toContain("HDD");
    expect(rows[0].textContent).toContain("ST4000VN006-3CW104");
    expect(rows[0].textContent).toContain("4.0 TB");
    expect(rows[0].textContent).toContain("29°C");
    expect(rows[0].textContent).toContain("1.4 y");
    expect(rows[0].textContent).toContain("Healthy");

    // NVMe row shows decimal capacity, remaining life %, and NVMe tag.
    expect(rows[3].textContent).toContain("NVMe");
    expect(rows[3].textContent).toContain("512 GB");
    expect(rows[3].textContent).toContain("97%");
    expect(rows[3].textContent).toContain("50°C");
  });

  it("renders Unknown and em-dash for null fields rather than fabricating 0", () => {
    const unknownDrive: NasDrive = {
      device: "sdb",
      slot: null,
      kind: null,
      model: null,
      vendor: null,
      serial: null,
      firmware: null,
      capacityBytes: null,
      temperatureC: null,
      temperatureSource: null,
      health: null,
      healthSource: null,
      healthReasons: [],
      remainingLifePct: null,
      smart: null,
      attributes: null,
      arrays: [],
    };
    const { container } = render(
      <NasDrivesPanel drives={[unknownDrive]} temperatureUnit="celsius" />
    );
    expect(container.textContent).toContain("sdb");
    // model, temperature, health are all Unknown
    expect((container.textContent?.match(/Unknown/g) ?? []).length).toBe(3);
    expect(container.textContent).toContain("\u2014");
  });

  it("expands a drive row to show metadata and the SMART attribute table", () => {
    const { container } = render(
      <NasDrivesPanel drives={nasFixture.drives} temperatureUnit="celsius" />
    );
    const firstBtn = container.querySelector<HTMLButtonElement>("[data-testid='nas-drive-sata2'] button.sp-nas-drive__row")!;
    expect(firstBtn.getAttribute("aria-expanded")).toBe("false");
    expect(firstBtn.getAttribute("aria-controls")).toBeNull();
    expect(container.querySelector(".sp-nas-smart-table")).toBeNull();

    act(() => firstBtn.click());
    expect(firstBtn.getAttribute("aria-expanded")).toBe("true");
    expect(firstBtn.getAttribute("aria-controls")).toBe("nas-drive-detail-sata2");
    const detail = container.querySelector("#nas-drive-detail-sata2")!;
    expect(detail).not.toBeNull();
    expect(detail.textContent).toContain("HDD2SERIAL02");
    expect(detail.textContent).toContain("SC60");
    expect(detail.textContent).toContain("md2, md1, md0");
    expect(detail.textContent).toContain("dsm");
    expect(detail.querySelector(".sp-nas-smart-table")).not.toBeNull();
    expect(detail.textContent).toContain("Reallocated_Sector_Ct");
    expect(detail.textContent).toContain("Power_On_Hours");
  });

  it("applies warn and critical temperature tones using HDD vs flash thresholds", () => {
    const hotHddWarn: NasDrive = { ...nasFixture.drives[0], device: "sata10", slot: "Drive 10", temperatureC: 50 };
    const hotHddCrit: NasDrive = { ...nasFixture.drives[0], device: "sata11", slot: "Drive 11", temperatureC: 56 };
    const warmNvmeOk: NasDrive = { ...nasFixture.drives[3], device: "nvme10", slot: "M.2 10", temperatureC: 55 };
    const hotNvmeWarn: NasDrive = { ...nasFixture.drives[3], device: "nvme11", slot: "M.2 11", temperatureC: 72 };
    const hotNvmeCrit: NasDrive = { ...nasFixture.drives[3], device: "nvme12", slot: "M.2 12", temperatureC: 82 };

    const { container } = render(
      <NasDrivesPanel
        drives={[hotHddWarn, hotHddCrit, warmNvmeOk, hotNvmeWarn, hotNvmeCrit]}
        temperatureUnit="celsius"
      />
    );

    const toneOf = (device: string) =>
      container.querySelector(`[data-testid='nas-drive-${device}'] .sp-nas-temp`)?.getAttribute("data-tone");

    expect(toneOf("sata10")).toBe("warn");
    expect(toneOf("sata11")).toBe("bad");
    expect(toneOf("nvme10")).toBe("normal");
    expect(toneOf("nvme11")).toBe("warn");
    expect(toneOf("nvme12")).toBe("bad");
  });

  it("converts temperatures to Fahrenheit and shows healthReasons in the health tooltip", () => {
    const failingDrive: NasDrive = {
      ...nasFixture.drives[0],
      device: "sata9",
      temperatureC: 36,
      health: "failing",
      healthReasons: ["bad_sectors:8", "unc_status:abnormal"],
    };
    const { container } = render(
      <NasDrivesPanel drives={[failingDrive]} temperatureUnit="fahrenheit" />
    );
    expect(container.textContent).toContain("96.8°F");
    const badTag = container.querySelector(".tag--bad");
    expect(badTag?.textContent).toBe("Failing");
    expect(badTag?.getAttribute("title")).toBe("bad_sectors:8, unc_status:abnormal");
  });
});
