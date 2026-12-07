import { describe, expect, it, vi } from "vitest";

vi.mock("../../api/client", () => ({
  fetchLaunchers: () => new Promise(() => {}),
  runLauncher: vi.fn(),
  wakeSpark: vi.fn(),
}));

import { SparkCard } from "./SparkCard";
import { makeSpark } from "../../testing/fixtures";
import { render } from "../../testing/render";

describe("SparkCard stale snapshot badge", () => {
  it("marks the memory/GPU readings when the snapshot poll failed or timed out", () => {
    const { container } = render(<SparkCard spark={makeSpark("s1")} temperatureUnit="celsius" metricsStale />);
    const badges = [...container.querySelectorAll(".ov-stale-tag")];
    expect(badges.length).toBeGreaterThan(0);
    expect(badges[0].textContent).toContain("Stale data");
    expect(badges[0].getAttribute("tabindex")).toBe("0");
  });

  it("shows no badge while telemetry is fresh", () => {
    const { container } = render(<SparkCard spark={makeSpark("s1")} temperatureUnit="celsius" />);
    expect(container.querySelector(".ov-stale-tag")).toBeNull();
  });
});