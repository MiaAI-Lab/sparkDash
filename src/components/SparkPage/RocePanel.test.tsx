import { i18n } from "../../i18n";
import { act } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import type { RoceDevice, RoceMetrics } from "../../api/types";
import { RocePanel, pfcLabel, roceSummary } from "./RocePanel";
import { render } from "../../testing/render";

const device = (over: Partial<RoceDevice> = {}): RoceDevice => ({
  name: "rocep1s0f0",
  netdev: "enp1s0f0np0",
  state: "ACTIVE",
  physState: "LinkUp",
  active: true,
  everActive: true,
  rateGbps: 200,
  linkLayer: "Ethernet",
  operstate: "up",
  mtu: 9000,
  speedMbps: 200000,
  rxBps: 1_048_576,
  txBps: 2_097_152,
  rdmaRxBps: 3_145_728,
  rdmaTxBps: 4_194_304,
  rxErrors: 0,
  txErrors: 0,
  rxDropped: 3,
  txDropped: 0,
  counters: { out_of_buffer: 12, packet_seq_err: 1, rnr_nak_retry_err: 5, req_rnr_retries_exceeded: 0, np_cnp_sent: 7 },
  deltas: { out_of_buffer: 4, packet_seq_err: 1 },
  loss: { rising: ["packet_seq_err"], streak: 1, ethStreak: 0 },
  pressure: { rising: [], streak: 0, ethStreak: 0 },
  ethDeltas: { rx_discards_phy: 2, rx_out_of_buffer: 0 },
  eth: { rx_discards_phy: 2, rx_crc_errors_phy: 0, rx_out_of_buffer: 35209 },
  flowControl: { rx: true, tx: true },
  qos: { trust: "pcp", pfcPriorities: [], cableLen: 7, dscpMap: null },
  ...over,
});

const metrics = (devices: RoceDevice[]): RoceMetrics => ({ available: true, sampledAt: 1, devices });
const calm = { rising: [], streak: 0, ethStreak: 0 };

const openPanel = (container: HTMLElement) => {
  const button = [...container.querySelectorAll("button")].find((b) => /show ports/i.test(b.textContent ?? ""));
  act(() => button?.click());
};

beforeEach(() => {
  try {
    localStorage.removeItem("sparkdash.roce.open");
  } catch {
    /* ignore */
  }
});

describe("RocePanel", () => {
  it("is collapsed by default, shows a one-line summary and remembers being opened", () => {
    const { container } = render(<RocePanel roce={metrics([device(), device({ name: "r2", netdev: "enp2" })])} />);
    expect(container.textContent).toContain("2/2 up · 200 Gb/s · PFC off · loss rising");
    expect(container.querySelector('[data-testid="roce-rocep1s0f0"]')).toBeNull();
    openPanel(container);
    expect(container.querySelector('[data-testid="roce-rocep1s0f0"]')).not.toBeNull();
    expect(container.querySelector("[aria-expanded]")?.getAttribute("aria-expanded")).toBe("true");
    const again = render(<RocePanel roce={metrics([device()])} />);
    expect(again.container.querySelector('[data-testid="roce-rocep1s0f0"]')).not.toBeNull();
  });

  it("summarises a down link and a quiet fleet", () => {
    expect(roceSummary([device({ loss: calm, state: "DOWN", active: false })], i18n.getFixedT("en", "hardware")).tone).toBe("bad");
    expect(roceSummary([device({ loss: calm })], i18n.getFixedT("en", "hardware"))).toEqual({ text: "1/1 up · 200 Gb/s · PFC off · no loss", tone: "good" });
  });

  it("tells receiver pressure apart from loss, naming the counters on the tag and the host RX drops in the table", () => {
    const pressured = device({
      loss: calm,
      pressure: { rising: ["out_of_buffer", "rx_out_of_buffer"], streak: 3, ethStreak: 2 },
      ethDeltas: { rx_discards_phy: 0, rx_out_of_buffer: 52 },
    });
    expect(roceSummary([pressured], i18n.getFixedT("en", "hardware"))).toEqual({ text: "1/1 up · 200 Gb/s · PFC off · receiver pressure", tone: "neutral" });
    const { container } = render(<RocePanel roce={metrics([pressured])} />);
    openPanel(container);
    const text = container.textContent ?? "";
    expect(text).toContain("receiver pressure");
    expect(text).not.toContain("loss rising");
    expect(container.querySelector(`.tag[title="out_of_buffer, rx_out_of_buffer"]`)?.textContent).toBe("receiver pressure");
    expect(text).toContain("Host RX out of buffer");
    expect(text).toContain("+52");
    expect(text).toContain("RNR retries exceeded");
  });

  it("renders nothing without RDMA devices", () => {
    const { container } = render(<RocePanel roce={null} />);
    expect(container.textContent).toBe("");
    expect(render(<RocePanel roce={metrics([])} />).container.textContent).toBe("");
  });

  it("shows link, speed, MTU, traffic, PFC and a rising-loss hint per port", () => {
    const { container } = render(<RocePanel roce={metrics([device()])} />);
    openPanel(container);
    const text = container.textContent ?? "";
    expect(text).toContain("RoCE / RDMA");
    expect(text).toContain("enp1s0f0np0");
    expect(text).toContain("ACTIVE");
    expect(text).toContain("200 Gb/s");
    expect(text).toContain("MTU 9000");
    expect(text).toContain("1.0 MB/s");
    expect(text).toContain("RDMA ↓ 3.0 MB/s");
    expect(text).toContain("RDMA ↑ 4.0 MB/s");
    expect(text).toContain("PFC off");
    expect(text).toContain("trust pcp");
    expect(text).toContain("loss rising");
    expect(text).toContain("1/1 up");
    // counters are in the collapsible section, with the change since the last sample
    expect(text).toContain("Out of buffer");
    expect(text).toContain("+4");
    expect(text).toContain("RX discards");
  });

  it("marks a port that was up and is down, and lists never-connected ports separately", () => {
    const down = device({ state: "DOWN", physState: "Disabled", active: false, rxBps: null, txBps: null });
    const idle = device({ name: "rocep9", netdev: "enp9", state: "DOWN", active: false, everActive: false });
    const { container } = render(<RocePanel roce={metrics([down, idle])} />);
    openPanel(container);
    expect(container.querySelector('[data-testid="roce-rocep1s0f0"]')?.className).toContain("is-down");
    expect(container.textContent).toContain("1 port not connected: enp9");
    expect(container.textContent).toContain("0/2 up");
  });

  it("describes PFC from mlnx_qos", () => {
    expect(pfcLabel(device({ qos: { trust: "dscp", pfcPriorities: [3], cableLen: 7, dscpMap: null } }), i18n.getFixedT("en", "hardware"))?.text).toBe("PFC on: 3");
    expect(pfcLabel(device({ qos: null }), i18n.getFixedT("en", "hardware"))).toBeNull();
  });
});

it("explains which rates come from netdev and which from the RDMA counters, and cumulative pause totals", () => {
  const { container } = render(<RocePanel roce={metrics([device()])} />);
  expect(container.textContent).toContain("↓/↑ are the interface's netdev traffic.");
  expect(container.textContent).toContain("RDMA ↓/↑ come from the port's own port_rcv_data / port_xmit_data counters");
  expect(container.textContent).toContain("Pause frames are cumulative totals, separate from the current PFC setting.");
});
