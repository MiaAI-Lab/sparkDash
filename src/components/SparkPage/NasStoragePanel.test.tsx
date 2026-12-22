import { act } from "react";
import { describe, expect, it } from "vitest";
import { NasStoragePanel } from "./NasStoragePanel";
import { render } from "../../testing/render";
import fixture from "../../testing/nasDs423.fixture.json";
import type { NasArray, NasMetrics } from "../../api/types";

const nasFixture = fixture as unknown as NasMetrics;

describe("NasStoragePanel", () => {
  it("lists data and cache arrays first, collapses system arrays, and maps members to bay slots", () => {
    const { container } = render(
      <NasStoragePanel
        arrays={nasFixture.arrays}
        volumes={nasFixture.volumes}
        drives={nasFixture.drives}
      />
    );

    // Primary arrays (md2 data, md3 cache) are visible; system/swap arrays (md0, md1) are collapsed.
    const visibleArrays = Array.from(container.querySelectorAll<HTMLElement>("[data-testid^='nas-array-md']"));
    expect(visibleArrays.map((el) => el.getAttribute("data-testid"))).toEqual([
      "nas-array-md2",
      "nas-array-md3",
    ]);

    // Member drives are mapped to their slot labels.
    expect(visibleArrays[0].textContent).toContain("RAID5");
    expect(visibleArrays[0].textContent).toContain("Drive 1");
    expect(visibleArrays[0].textContent).toContain("Drive 2");
    expect(visibleArrays[0].textContent).toContain("Drive 3");
    expect(visibleArrays[1].textContent).toContain("RAID0");
    expect(visibleArrays[1].textContent).toContain("M.2 Drive 1");
    expect(visibleArrays[1].textContent).toContain("M.2 Drive 2");

    // Volumes section shows /volume1, Normal status, and SSD cache tag.
    const vol = container.querySelector("[data-testid='nas-volume-/volume1']")!;
    expect(vol.textContent).toContain("/volume1");
    expect(vol.textContent).toContain("SSD cache");
    expect(vol.textContent).toContain("Normal");

    // Expanding system arrays disclosure reveals md1 and md0; aria-controls only set when open.
    const disclosure = container.querySelector<HTMLButtonElement>("button.sp-nas-disclosure-btn")!;
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(disclosure.getAttribute("aria-controls")).toBeNull();
    expect(disclosure.textContent).toContain("System arrays (2)");
    act(() => disclosure.click());
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    expect(disclosure.getAttribute("aria-controls")).toBe("nas-system-arrays");
    expect(container.querySelector("[data-testid='nas-array-md0']")).not.toBeNull();
    expect(container.querySelector("[data-testid='nas-array-md1']")).not.toBeNull();
  });

  it("shows an array without a slot map (QTS system arrays) by its members alone", () => {
    const system: NasArray = {
      ...nasFixture.arrays[0],
      name: "md9",
      level: "raid1",
      role: "system",
      state: "clean",
      slotsTotal: null,
      slotsUp: 2,
      slotMap: null,
      members: [
        { device: "sdf", partition: "sdf1", slot: 0, state: "active" },
        { device: "sda", partition: "sda1", slot: 5, state: "active" },
      ],
    };
    const drives = [
      { ...nasFixture.drives[0], device: "sdf", slot: "Disk 3" },
      { ...nasFixture.drives[0], device: "sda", slot: "Disk 8" },
    ];
    const { container } = render(<NasStoragePanel arrays={[system]} volumes={[]} drives={drives} />);
    act(() => container.querySelector<HTMLButtonElement>("button.sp-nas-disclosure-btn")!.click());
    const card = container.querySelector<HTMLElement>("[data-testid='nas-array-md9']")!;
    expect(card.querySelector(".sp-nas-slot-map")).toBeNull();
    expect(card.textContent).toContain("Disk 3");
    expect(card.textContent).toContain("Disk 8");
    expect(card.textContent).toContain("clean");
  });

  it("shows a volume whose platform status is not understood (empty) as Unknown", () => {
    const volume = { device: "/dev/mapper/cachedev1", path: "/share/CACHEDEV1_DATA", status: "", building: false, ssdCache: false };
    const { container } = render(<NasStoragePanel arrays={[]} volumes={[volume]} drives={[]} />);
    const row = container.querySelector("[data-testid='nas-volume-/share/CACHEDEV1_DATA']")!;
    expect(row.textContent).toContain("/share/CACHEDEV1_DATA");
    expect(row.textContent).toContain("Unknown");
  });

  it("shows degraded tone and rebuilding progress bar when an array is recovering", () => {
    const degradedArray: NasArray = {
      ...nasFixture.arrays[0],
      state: "degraded",
      slotsUp: 2,
      slotMap: "UU_",
      degraded: true,
      sync: {
        action: "recovery",
        progressPct: 42.5,
        etaMinutes: 118,
        speedKBps: 102400,
        pending: false,
      },
    };

    const { container } = render(
      <NasStoragePanel
        arrays={[degradedArray]}
        volumes={nasFixture.volumes}
        drives={nasFixture.drives}
      />
    );

    const card = container.querySelector("[data-testid='nas-array-md2']")!;
    expect(card.className).toContain("is-degraded");
    expect(card.querySelector(".tag--bad")?.textContent).toBe("Degraded");
    expect(card.querySelectorAll(".sp-nas-slot--up")).toHaveLength(2);
    expect(card.querySelectorAll(".sp-nas-slot--missing")).toHaveLength(1);

    const syncBlock = container.querySelector("[data-testid='nas-array-sync-md2']")!;
    expect(syncBlock.textContent).toContain("Rebuilding");
    expect(syncBlock.textContent).toContain("42.5%");
    expect(syncBlock.textContent).toContain("ETA 118 min");
    expect(syncBlock.textContent).toContain("100.0 MB/s");
    const progress = syncBlock.querySelector<HTMLProgressElement>("progress")!;
    expect(progress.value).toBe(42.5);
  });

  it("renders pending or unknown resync without 0% and with an indeterminate progress bar", () => {
    const pendingArray: NasArray = {
      ...nasFixture.arrays[0],
      degraded: false,
      sync: {
        action: "resync",
        progressPct: null,
        etaMinutes: null,
        speedKBps: null,
        pending: true,
      },
    };
    const unknownPctArray: NasArray = {
      ...nasFixture.arrays[0],
      name: "md4",
      degraded: false,
      sync: {
        action: "check",
        progressPct: null,
        etaMinutes: null,
        speedKBps: null,
        pending: false,
      },
    };

    const { container } = render(
      <NasStoragePanel
        arrays={[pendingArray, unknownPctArray]}
        volumes={[{ ...nasFixture.volumes[0], ssdCache: null }]}
        drives={nasFixture.drives}
      />
    );

    const pendingBlock = container.querySelector("[data-testid='nas-array-sync-md2']")!;
    expect(pendingBlock.textContent).toContain("Pending");
    expect(pendingBlock.textContent).not.toContain("0%");
    expect(pendingBlock.querySelector("progress")?.hasAttribute("value")).toBe(false);

    const unknownBlock = container.querySelector("[data-testid='nas-array-sync-md4']")!;
    expect(unknownBlock.textContent).toContain("Unknown");
    expect(unknownBlock.textContent).not.toContain("0%");
    expect(unknownBlock.querySelector("progress")?.hasAttribute("value")).toBe(false);

    // ssdCache: null hides the SSD cache tag.
    const vol = container.querySelector("[data-testid='nas-volume-/volume1']")!;
    expect(vol.textContent).not.toContain("SSD cache");
  });
});
