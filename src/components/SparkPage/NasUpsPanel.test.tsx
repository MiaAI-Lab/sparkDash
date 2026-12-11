import { describe, expect, it } from "vitest";
import { NasUpsPanel } from "./NasUpsPanel";
import { render } from "../../testing/render";
import fixture from "../../testing/nasDs423.fixture.json";
import type { NasMetrics, NasUps } from "../../api/types";

const nasFixture = fixture as unknown as NasMetrics;

describe("NasUpsPanel", () => {
  it("renders the on-mains UPS from the DS423+ fixture with the estimated whole-UPS power note", () => {
    const ups = nasFixture.ups!;
    const { container } = render(<NasUpsPanel ups={ups} />);

    expect(container.textContent).toContain("American Power Conversion Back-UPS ES 600M1");
    expect(container.querySelector(".tag--good")?.textContent).toBe("On mains");
    expect(container.textContent).toContain("100%");
    expect(container.textContent).toContain("87 min");
    expect(container.textContent).toContain("8%");
    expect(container.textContent).toContain("26 W / 330 W");
    expect(container.textContent).toContain("121 V");
    expect(container.textContent).toContain("13.6 V");
    expect(container.textContent).toContain("No test initiated");
    expect(container.textContent).toContain("Whole-UPS output");
    expect(container.textContent).toContain("estimated");
    expect(container.textContent).toContain("not NAS-only");
  });

  it("renders on-battery, low-battery, replace-battery, overload, and reported power note", () => {
    const onBatteryUps: NasUps = {
      ...nasFixture.ups!,
      status: "OB LB RB OVER",
      onBattery: true,
      lowBattery: true,
      replaceBattery: true,
      overload: true,
      chargePct: 18,
      runtimeSeconds: 420,
      powerSource: "reported",
    };

    const { container } = render(<NasUpsPanel ups={onBatteryUps} />);
    const badTags = Array.from(container.querySelectorAll(".tag--bad")).map((el) => el.textContent);
    expect(badTags).toContain("Low battery");
    expect(badTags).toContain("Replace battery");
    expect(badTags).toContain("Overload");
    expect(container.textContent).toContain("18%");
    expect(container.textContent).toContain("7 min");
    expect(container.textContent).toContain("Whole-UPS output reported by the UPS");
  });

  it("handles OFF, BYPASS, OL LB, and unknown/null charge states accurately", () => {
    const offUps: NasUps = {
      ...nasFixture.ups!,
      status: "OFF",
      offline: true,
      bypass: false,
      onBattery: false,
      lowBattery: false,
      chargePct: null,
    };
    const offView = render(<NasUpsPanel ups={offUps} />);
    expect(offView.container.querySelector(".tag--bad")?.textContent).toBe("UPS output off");
    expect(offView.container.textContent).not.toContain("On mains");
    expect(offView.container.querySelector("progress")?.hasAttribute("value")).toBe(false);

    const bypassUps: NasUps = {
      ...nasFixture.ups!,
      status: "OL BYPASS",
      offline: false,
      bypass: true,
      onBattery: false,
      lowBattery: false,
    };
    const bypassView = render(<NasUpsPanel ups={bypassUps} />);
    expect(bypassView.container.querySelector(".tag--warn")?.textContent).toBe("On bypass — no battery protection");
    expect(bypassView.container.textContent).not.toContain("On mains");

    const olLbUps: NasUps = {
      ...nasFixture.ups!,
      status: "OL LB",
      offline: false,
      bypass: false,
      onBattery: false,
      lowBattery: true,
    };
    const olLbView = render(<NasUpsPanel ups={olLbUps} />);
    expect(olLbView.container.querySelector(".tag--bad")?.textContent).toBe("Low battery");
    expect(olLbView.container.textContent).not.toContain("On battery");
    expect(olLbView.container.textContent).not.toContain("On mains");
  });
});
