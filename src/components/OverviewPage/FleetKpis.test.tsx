import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../api/llmTokenClient", () => ({ fetchLlmTokenTotals: () => new Promise(() => {}) }));

import { FleetKpis, _resetFleetKpiTrends } from "./FleetKpis";
import { makeSpark } from "../../testing/fixtures";
import { render } from "../../testing/render";
import { i18n, setLocale } from "../../i18n";

describe("FleetKpis trend samples", () => {
  beforeEach(() => _resetFleetKpiTrends());

  it("adds a sample per snapshot, not per filtered re-render", () => {
    const snap1 = [makeSpark("a"), makeSpark("b")];
    const { container, root } = render(<FleetKpis sparks={snap1} snapshotKey={snap1} />);
    // One sample so far: nothing to draw.
    expect(container.querySelectorAll("svg").length).toBe(0);
    // Same snapshot, new filtered array (typing in the search box): still one sample.
    act(() => root.render(<FleetKpis sparks={[snap1[0]]} snapshotKey={snap1} />));
    act(() => root.render(<FleetKpis sparks={[snap1[1]]} snapshotKey={snap1} />));
    expect(container.querySelectorAll("svg").length).toBe(0);
    // A new snapshot arrives: second sample, the trends draw.
    const snap2 = [makeSpark("a"), makeSpark("b")];
    act(() => root.render(<FleetKpis sparks={snap2} snapshotKey={snap2} />));
    expect(container.querySelectorAll("svg").length).toBeGreaterThan(0);
  });
});

describe("FleetKpis power", () => {
  beforeEach(() => _resetFleetKpiTrends());

  it("reads a dash, not 0 W, when no unit reports power", () => {
    const unmeasured = [makeSpark("a"), makeSpark("b")];
    for (const s of unmeasured) s.metrics.gpu!.metricAvailability = { powerDraw: false } as never;
    const { container } = render(<FleetKpis sparks={unmeasured} snapshotKey={unmeasured} show={{ decode: false, memory: false, tokens: false }} />);
    expect(container.querySelector(".big-num")!.textContent).toBe("—W");
  });
});

describe("FleetKpis temperature", () => {
  beforeEach(() => _resetFleetKpiTrends());
  afterEach(async () => {
    await act(() => setLocale("en"));
  });
  const only = { decode: false, power: false, memory: false, tokens: false };

  it("labels the Fleet temp tile from each catalog, never the English fallback", async () => {
    const { container } = render(<FleetKpis sparks={[makeSpark("a")]} show={only} />);
    const label = () => container.querySelector(".ov-kpi .eyebrow")?.textContent;
    for (const locale of ["zh-CN", "zh-TW", "ko"] as const) {
      await act(async () => setLocale(locale));
      expect(label()).toBe(i18n.t("overview:kpis.fleetTemp"));
      expect(label()).not.toBe("Fleet temp");
    }
  });

  it("shows the online units' mean GPU temperature in the selected unit", () => {
    const sparks = [makeSpark("a"), makeSpark("b"), makeSpark("c")];
    sparks[2].online = false;
    sparks[0].metrics.gpu!.temperature = 60;
    sparks[1].metrics.gpu!.temperature = 51;
    sparks[2].metrics.gpu!.temperature = 99;
    const c = render(<FleetKpis sparks={sparks} snapshotKey={sparks} show={only} />).container;
    expect(c.querySelector(".big-num")!.textContent).toBe("56°C");
    const f = render(<FleetKpis sparks={sparks} snapshotKey={sparks} show={only} temperatureUnit="fahrenheit" />).container;
    expect(f.querySelector(".big-num")!.textContent).toBe("132°F");
  });

  it("reads a dash when no online unit reports a temperature, and can be hidden", () => {
    const sparks = [makeSpark("a")];
    sparks[0].metrics.gpu!.temperature = null;
    const c = render(<FleetKpis sparks={sparks} snapshotKey={sparks} show={only} />).container;
    expect(c.querySelector(".big-num")!.textContent).toBe("—°C");
    const hidden = render(<FleetKpis sparks={sparks} snapshotKey={sparks} show={{ ...only, temp: false }} />).container;
    expect(hidden.querySelector(".ov-kpis")).toBeNull();
  });
});
