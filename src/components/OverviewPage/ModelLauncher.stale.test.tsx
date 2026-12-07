import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchLaunchers = vi.fn();
vi.mock("../../api/client", () => ({
  fetchLaunchers: (...a: unknown[]) => fetchLaunchers(...a),
  runLauncher: vi.fn(),
  addLauncher: vi.fn(),
  updateLauncher: vi.fn(),
}));

import { ModelLauncher } from "./ModelLauncher";
import { _resetLauncherCache } from "../../hooks/launcherCache";
import { makeSpark } from "../../testing/fixtures";
import { flush, render } from "../../testing/render";

describe("ModelLauncher stale/unreachable badge", () => {
  beforeEach(() => {
    _resetLauncherCache();
    fetchLaunchers.mockReset();
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("marks the busy/freeMb readings when launcher discovery fails", async () => {
    fetchLaunchers.mockRejectedValue(new Error("ssh probe timed out"));
    const { container } = render(
      <ModelLauncher spark={makeSpark("s1")} busy="GPU 96% · 90 GB in use" freeMb={7_000} lowFreeMb={8_192} />
    );
    await flush();
    const badge = container.querySelector(".ov-stale-tag");
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toContain("Stale data");
    expect(badge?.getAttribute("tabindex")).toBe("0");
  });

  it("drops the badge again once a poll succeeds", async () => {
    fetchLaunchers.mockRejectedValue(new Error("down"));
    const { container } = render(<ModelLauncher spark={makeSpark("s1")} busy="GPU 96%" />);
    await flush();
    expect(container.querySelector(".ov-stale-tag")).not.toBeNull();
    fetchLaunchers.mockResolvedValue({ launchers: [], job: null, statuses: {} });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(container.querySelector(".ov-stale-tag")).toBeNull();
  });

  it("marks the low-memory warning that quotes freeMb when a later poll failed", async () => {
    fetchLaunchers.mockResolvedValue({
      launchers: [{ id: "a", name: "Alpha", dir: "/m", startScript: "start.sh", stopScript: "stop.sh", port: 8000, notes: "" }],
      job: null,
      statuses: { a: "stopped" },
    });
    const { container } = render(
      <ModelLauncher spark={makeSpark("s1")} busy="GPU 96%" freeMb={7_000} lowFreeMb={8_192} />
    );
    await flush();
    fetchLaunchers.mockRejectedValue(new Error("down"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    const start = [...container.querySelectorAll<HTMLButtonElement>("button")].find((x) => x.textContent === "Start anyway…")!;
    await act(async () => {
      start.click();
    });
    const err = container.querySelector('[role="alert"]');
    expect(err?.textContent).toContain("Only 6.8 GB of memory is free");
    expect(err?.querySelector(".ov-stale-tag")).not.toBeNull();
  });
});