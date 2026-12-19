import { describe, expect, it } from "vitest";
import { OverviewPage } from "./OverviewPage";
import { MetricBar } from "../ui/MetricBar";
import { render } from "../../testing/render";
import { makeSpark } from "../../testing/fixtures";

/** RTX PRO 6000 host as observed live: sglang holds 93.9 of 95.6 GB. */
function rtxHost(llmAvailable = true) {
  const spark = makeSpark("rtx");
  Object.assign(spark, { kind: "host" });
  spark.metrics.gpu!.vram = { used: 94_612, total: 97_887, available: 3_275, percentage: 97 };
  spark.metrics.gpu!.processes = [
    { pid: 4009, name: "sglang::scheduler", vramMB: 93_932 },
    { pid: 3824, name: "python", vramMB: 550 },
  ];
  Object.assign(spark.metrics.llm[0], { available: llmAvailable, backend: "sglang", kvCacheUsage: 0 });
  return spark;
}

/** spark-1 as observed live: unified pool 94% full, 7.2 GB available. */
function spark1() {
  const spark = makeSpark("spark-1");
  Object.assign(spark, { role: "head" });
  spark.metrics.gpu!.vram = { used: 101_008, total: 124_610, available: 7_412, percentage: 81 };
  spark.metrics.gpu!.processes = [{ pid: 92_271, name: "python3", vramMB: 101_008 }];
  spark.metrics.unifiedMemory = {
    total: 124_610,
    gpuUsed: 101_008,
    cpuUsed: 16_190,
    used: 117_198,
    available: 7_412,
    percentage: 94,
    oomRisk: "high",
    bandwidth: { current: 0, peak: 400 },
  };
  Object.assign(spark.metrics.llm[0], { backend: "tensorfold", kvCacheUsage: 0.0549 });
  return spark;
}

/** specter-strix-halo as observed live: an AMD APU whose 1 GB VRAM carve-out sits in a 124 GB pool. */
function apuHost() {
  const spark = makeSpark("apu");
  Object.assign(spark, { kind: "host" });
  spark.metrics.gpu!.vram = { used: 152, total: 1_024, available: 872, percentage: 15 };
  spark.metrics.unifiedMemory = {
    memoryModel: "unified",
    total: 127_429,
    gpuUsed: 0,
    cpuUsed: 47_109,
    used: 47_109,
    available: 80_320,
    percentage: 37,
    oomRisk: null,
    bandwidth: { current: 0, peak: 400 },
  };
  return spark;
}

/** spark-2 as observed live: a worker whose python3 rank holds 97.6 GB. */
function workerOf(headId: string) {
  const spark = makeSpark("spark-2");
  Object.assign(spark, { role: "worker", workerNode: true, workerHeadId: headId });
  spark.metrics.gpu!.vram = { used: 99_952, total: 124_610, available: 9_652, percentage: 80 };
  spark.metrics.gpu!.processes = [{ pid: 92_271, name: "/usr/bin/python3", vramMB: 99_952 }];
  spark.metrics.llm = [];
  return spark;
}

const cards = (container: HTMLElement) =>
  Array.from(container.querySelectorAll<HTMLElement>(".overview-card"));

function availableStat(card: HTMLElement) {
  const label = Array.from(card.querySelectorAll("span")).find((s) => s.textContent === "Available");
  return label?.nextElementSibling as HTMLElement | undefined;
}

describe("Overview VRAM bar", () => {
  it("is the breakdown by default: spark-1 shows engine + system and amber headroom", () => {
    const { container } = render(<OverviewPage sparks={[spark1()]} />);
    const card = cards(container)[0];
    const bar = card.querySelector<HTMLElement>("[data-vram-breakdown]")!;
    expect(bar).not.toBeNull();
    expect(bar.textContent).toContain("Unified memory");
    expect(
      Array.from(bar.querySelectorAll<HTMLElement>("[data-segment]")).map((s) => s.dataset.segment),
    ).toEqual(["engine", "system"]);
    const headroom = bar.querySelector<HTMLElement>("[data-headroom]")!;
    expect(headroom.textContent).toBe("7.2 GB free");
    expect(headroom.className).toContain("text-warning");
    // The legend names each colour; the header already carries the free figure.
    expect(bar.querySelector("[data-legend]")?.textContent).toContain("Model");
    expect(availableStat(card)).toBeUndefined();
  });

  it("judges the RTX host by discrete headroom: 3.2 GB free is fine", () => {
    const { container } = render(<OverviewPage sparks={[rtxHost()]} />);
    const card = cards(container)[0];
    const bar = card.querySelector<HTMLElement>("[data-vram-breakdown]")!;
    expect(bar.textContent).toContain("VRAM");
    expect(
      Array.from(bar.querySelectorAll<HTMLElement>("[data-segment]")).map((s) => s.dataset.segment),
    ).toEqual(["engine", "other"]);
    expect(bar.querySelector("[data-headroom]")?.className).toContain("text-text");
  });

  it("draws one GPU segment when no LLM endpoint is online", () => {
    const { container } = render(<OverviewPage sparks={[rtxHost(false)]} />);
    const segs = cards(container)[0].querySelectorAll<HTMLElement>("[data-segment]");
    expect(Array.from(segs).map((s) => s.dataset.segment)).toEqual(["gpu"]);
  });

  it("treats a worker as serving when its head has an endpoint online", () => {
    const { container } = render(<OverviewPage sparks={[spark1(), workerOf("spark-1")]} />);
    const bar = cards(container)[1].querySelector<HTMLElement>("[data-vram-breakdown]")!;
    expect(bar.querySelector('[data-segment="engine"]')).not.toBeNull();
    // TensorFold's ratio is one stream's share of its own window, so it is not shown as pool fill;
    // other backends keep it.
    expect(bar.querySelector('[role="tooltip"]')?.textContent).toContain("KV in use not reported by TensorFold");
  });

  it("keeps a worker's GPU as one segment when its head is offline", () => {
    const head = makeSpark("spark-1", false);
    const { container } = render(<OverviewPage sparks={[head, workerOf("spark-1")]} />);
    const bar = cards(container)[1].querySelector<HTMLElement>("[data-vram-breakdown]")!;
    expect(bar.querySelector('[data-segment="engine"]')).toBeNull();
    expect(bar.querySelector('[data-segment="gpu"]')).not.toBeNull();
  });

  it("with the setting off, renders the single threshold bar", () => {
    const { container } = render(<OverviewPage sparks={[spark1()]} showVramBreakdown={false} />);
    const card = cards(container)[0];
    expect(card.querySelector("[data-vram-breakdown]")).toBeNull();
    expect(card.querySelector("[data-segment]")).toBeNull();

    const bar = card.querySelector<HTMLElement>('[role="progressbar"][aria-label="VRAM"]')!;
    expect(bar.getAttribute("aria-valuenow")).toBe("81");
    // Plain Available line, no headroom tone.
    expect(availableStat(card)!.textContent).toBe("7.2 GB");
  });

  it("with the setting off, an APU host reads the unified pool, not the VRAM carve-out", () => {
    const { container } = render(<OverviewPage sparks={[apuHost()]} showVramBreakdown={false} />);
    const card = cards(container)[0];
    const bar = card.querySelector<HTMLElement>('[role="progressbar"][aria-label="Unified memory"]')!;
    expect(bar.getAttribute("aria-valuenow")).toBe("37");
    // The 1 GB carve-out and a duplicate RAM bar must not render beside the pool bar.
    expect(card.querySelector('[role="progressbar"][aria-label="VRAM"]')).toBeNull();
    expect(card.querySelector('[role="progressbar"][aria-label="RAM"]')).toBeNull();
  });

  it("with the setting off, the RTX host keeps its red bar", () => {
    const { container } = render(<OverviewPage sparks={[rtxHost()]} showVramBreakdown={false} />);
    const card = cards(container)[0];
    expect(card.querySelector("[data-vram-breakdown]")).toBeNull();
    const fill = card.querySelector<HTMLElement>('[role="progressbar"][aria-label="VRAM"] > i')!;
    expect(fill.getAttribute("style")).toContain("var(--color-danger)");
  });
});
