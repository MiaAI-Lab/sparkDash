import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  ROCE_FAST_SCRIPT,
  RoceSampler,
  parseMlnxQos,
  parseRoceFast,
  parseRoceSlow,
  roceSlowScript,
} from "../roce.js";
import { HealthEvaluator } from "../../health/HealthEvaluator.js";
import { FAST, SLOW } from "./roce.fixtures.js";

test("parseRoceFast reads link state, rate, counters and netdev statistics", () => {
  const { devices, netdevs } = parseRoceFast(FAST);
  assert.equal(devices.length, 2);
  const d = devices.find((x) => x.name === "rocep1s0f0");
  assert.equal(d.state, "ACTIVE");
  assert.equal(d.physState, "LinkUp");
  assert.equal(d.rateGbps, 200);
  assert.equal(d.linkLayer, "Ethernet");
  assert.equal(d.netdev, "enp1s0f0np0");
  assert.equal(d.counters.out_of_buffer, 0);
  assert.ok("np_cnp_sent" in d.counters);
  assert.equal(d.data.rxData, 19993114402295);
  assert.equal(d.data.txData, 18076528673541);
  const n = netdevs.get("enp1s0f0np0");
  assert.equal(n.mtu, 9000);
  assert.equal(n.speedMbps, 200000);
  assert.equal(n.operstate, "up");
  assert.ok(n.rxBytes > 0 && n.txBytes > 0);
});

test("parseRoceFast tolerates garbage and empty output", () => {
  assert.deepEqual(parseRoceFast("").devices, []);
  assert.deepEqual(parseRoceFast("nonsense\nDEV|only|two").devices, []);
});

test("parseMlnxQos reads trust, PFC priorities, cable length and the DSCP map", () => {
  const pcp = parseMlnxQos(
    "DCBX mode: OS controlled\nPriority trust state: pcp\nCable len: 7\nPFC configuration:\n\tpriority    0   1   2   3   4   5   6   7\n\tenabled     0   0   0   0   0   0   0   0   \n\tbuffer      1   1   1   1   1   1   1   1   \n"
  );
  assert.deepEqual(pcp, { trust: "pcp", pfcPriorities: [], cableLen: 7, dscpMap: null });
  const dscp = parseMlnxQos(
    "Priority trust state: dscp\nPFC configuration:\n\tpriority    0   1   2   3   4   5   6   7\n\tenabled     0   0   0   1   0   0   0   0   \ndscp2prio mapping:\n\tprio:0 dscp:07,06,05,04,03,02,01,00,\n\tprio:3 dscp:31,30,29,28,27,26,25,24,\n"
  );
  assert.equal(dscp.trust, "dscp");
  assert.deepEqual(dscp.pfcPriorities, [3]);
  assert.deepEqual(dscp.dscpMap["3"], [31, 30, 29, 28, 27, 26, 25, 24]);
  assert.deepEqual(parseMlnxQos("").pfcPriorities, null);
});

test("parseRoceSlow reads ethtool counters, pause settings and mlnx_qos per interface", () => {
  const slow = parseRoceSlow(SLOW);
  const a = slow.get("enp1s0f0np0");
  assert.equal(a.eth.rx_discards_phy, 0);
  assert.equal(a.eth.rx_pause_ctrl_phy, 0);
  assert.deepEqual(a.flowControl, { rx: true, tx: true });
  assert.equal(a.qos.trust, "pcp");
  assert.deepEqual(a.qos.pfcPriorities, []);
  assert.ok(slow.has("enp1s0f1np1"));
});

test("the slow script only embeds valid interface names", () => {
  assert.equal(roceSlowScript(["bad name; rm -rf /", "$(x)"]), null);
  const script = roceSlowScript(["enp1s0f0np0", "x;y", "enp1s0f0np0"]);
  assert.match(script, /for n in enp1s0f0np0; do/);
  assert.doesNotMatch(script, /rm -rf/);
});

test("the fast script is plain POSIX sh and only reads", () => {
  assert.doesNotMatch(ROCE_FAST_SCRIPT, /\b(rm|sudo|tee|>|mv|chmod)\b\s/);
  assert.match(ROCE_FAST_SCRIPT, /\/sys\/class\/infiniband/);
});

function fakeRun(state) {
  return async (script) => (script.includes("mlnx_qos") ? state.slow : state.fast);
}

test("RoceSampler computes rates and counter deltas from consecutive samples", async () => {
  const state = { fast: FAST, slow: SLOW };
  let t = 1_000_000;
  const sampler = new RoceSampler({ run: fakeRun(state), now: () => t });
  const first = await sampler.sample();
  assert.equal(first.devices.length, 2);
  assert.equal(first.devices[0].rxBps, null); // no baseline yet
  assert.equal(first.devices[0].rdmaRxBps, null);
  assert.equal(first.devices[0].qos.trust, "pcp");

  t += 5_000;
  // 5 s later: +5,000,000 rx bytes, +5,000,000 4-byte words of RDMA data, and out_of_buffer +4.
  state.fast = FAST
    .replace(/(NET\|enp1s0f0np0\|up\|9000\|200000\|)(\d+)/, (_, a, rx) => `${a}${Number(rx) + 5_000_000}`)
    .replace(/(DATA\|rocep1s0f0\|)(\d+)\|(\d+)/, (_, a, rx, tx) => `${a}${Number(rx) + 5_000_000}|${tx}`)
    .replace(/(CNT\|rocep1s0f0\|out_of_buffer\|)0/, "$14");
  const second = await sampler.sample();
  const d = second.devices.find((x) => x.name === "rocep1s0f0");
  assert.equal(Math.round(d.rxBps), 1_000_000);
  assert.equal(Math.round(d.rdmaRxBps), 4_000_000); // 5,000,000 words × 4 bytes over 5 s
  assert.equal(d.deltas.out_of_buffer, 4);
  // out_of_buffer is receiver pressure (the peer retries after an RNR NAK), not packet loss.
  assert.deepEqual(d.pressure.rising, ["out_of_buffer"]);
  assert.equal(d.pressure.streak, 1);
  assert.deepEqual(d.loss.rising, []);
  assert.equal(d.loss.streak, 0);
});

test("an RDMA counter that goes backwards is a reset, not a negative rate", async () => {
  const state = { fast: FAST, slow: SLOW };
  let t = 1_000_000;
  const sampler = new RoceSampler({ run: fakeRun(state), now: () => t });
  await sampler.sample();
  t += 5_000;
  state.fast = FAST.replace(/(DATA\|rocep1s0f0\|)(\d+)\|(\d+)/, (_, a, rx, tx) => `${a}${Number(rx) - 1_000}|${tx}`);
  const d = (await sampler.sample()).devices.find((x) => x.name === "rocep1s0f0");
  assert.equal(d.rdmaRxBps, null);
});

test("RoceSampler throttles to one fast sample per ~4.5 s", async () => {
  let runs = 0;
  let t = 0;
  const sampler = new RoceSampler({
    run: async (s) => {
      runs += 1;
      return s.includes("mlnx_qos") ? SLOW : FAST;
    },
    now: () => t,
  });
  await sampler.sample();
  const after = runs;
  t += 2_000;
  await sampler.sample();
  assert.equal(runs, after);
});

test("a unit without RDMA devices is skipped and re-checked only every 10 minutes", async () => {
  let runs = 0;
  let t = 0;
  const sampler = new RoceSampler({ run: async () => (runs++, ""), now: () => t });
  assert.equal(await sampler.sample(), null);
  t += 60_000;
  assert.equal(await sampler.sample(), null);
  assert.equal(runs, 1);
  t += 10 * 60_000;
  await sampler.sample();
  assert.equal(runs, 2);
});

test("the loss streak grows while counters keep rising and resets when they stop", async () => {
  const state = { fast: FAST, slow: SLOW };
  let t = 0;
  const sampler = new RoceSampler({ run: fakeRun(state), now: () => t });
  await sampler.sample();
  let value = 0;
  const streaks = [];
  for (let i = 0; i < 4; i++) {
    t += 5_000;
    value += 10;
    state.fast = FAST.replace(/(CNT\|rocep1s0f0\|packet_seq_err\|)0/, `$1${value}`);
    const r = await sampler.sample();
    streaks.push(r.devices.find((x) => x.name === "rocep1s0f0").loss.streak);
  }
  assert.deepEqual(streaks, [1, 2, 3, 4]);
  t += 5_000; // counter unchanged
  const r = await sampler.sample();
  assert.equal(r.devices.find((x) => x.name === "rocep1s0f0").loss.streak, 0);
});

test("health: a link that was up and went down is critical; an uncabled port is ignored", () => {
  const ev = new HealthEvaluator();
  const dev = (o) => ({ name: "r", netdev: "enp1", state: "ACTIVE", physState: "LinkUp", active: true, everActive: true, loss: { rising: [], streak: 0 }, ...o });
  assert.equal(ev.evaluate({ roce: { devices: [dev({}), dev({ name: "r2", state: "DOWN", active: false, everActive: false })] } }).some((f) => f.id.startsWith("roce")), false);
  const f = ev.evaluate({ roce: { devices: [dev({ state: "DOWN", physState: "Disabled", active: false })] } }).find((x) => x.id === "roce-link");
  assert.equal(f.severity, "critical");
  assert.match(f.detail, /enp1: DOWN/);
});

test("health: loss only after several samples in a row, named by the counter that rose", () => {
  const ev = new HealthEvaluator();
  const dev = (streak) => ({
    name: "r", netdev: "enp1", state: "ACTIVE", active: true, everActive: true,
    deltas: { packet_seq_err: 10 }, ethDeltas: null,
    loss: { rising: ["packet_seq_err"], streak, ethStreak: 0 },
    pressure: { rising: [], streak: 0, ethStreak: 0 },
  });
  assert.equal(ev.evaluate({ roce: { devices: [dev(2)] } }).some((f) => f.id === "roce-loss"), false);
  const f = ev.evaluate({ roce: { devices: [dev(3)] } }).find((x) => x.id === "roce-loss");
  assert.equal(f.severity, "warn");
  assert.match(f.detail, /enp1: packet_seq_err \+10 \(/);
});

test("health: receiver pressure is its own finding on the same streaks, and never roce-loss", () => {
  const ev = new HealthEvaluator();
  const dev = (pressure) => ({
    name: "r", netdev: "enp1", state: "ACTIVE", active: true, everActive: true,
    deltas: { out_of_buffer: 4 }, ethDeltas: { rx_out_of_buffer: 52 },
    loss: { rising: [], streak: 0, ethStreak: 0 },
    pressure,
  });
  const ids = (devices) => ev.evaluate({ roce: { devices } }).map((f) => f.id);
  assert.deepEqual(ids([dev({ rising: ["out_of_buffer"], streak: 2, ethStreak: 0 })]), []);
  assert.deepEqual(ids([dev({ rising: ["rx_out_of_buffer"], streak: 0, ethStreak: 1 })]), []);
  const rdma = ev.evaluate({ roce: { devices: [dev({ rising: ["out_of_buffer"], streak: 3, ethStreak: 0 })] } });
  assert.deepEqual(rdma.map((f) => f.id), ["roce-pressure"]);
  assert.equal(rdma[0].severity, "warn");
  assert.match(rdma[0].detail, /enp1: out_of_buffer \+4 \(/);
  assert.match(rdma[0].detail, /RNR NAK/);
  assert.doesNotMatch(rdma[0].detail, /recovered|TCP/);
  // A transfer that gave up is req_rnr_retries_exceeded, which belongs to the loss finding.
  assert.match(rdma[0].hint, /req_rnr_retries_exceeded/);
  assert.match(rdma[0].hint, /receiving process.*receive-queue depth/);
  assert.doesNotMatch(rdma[0].hint, /ethtool|MTU|receive-ring/);
  const eth = ev.evaluate({ roce: { devices: [dev({ rising: ["rx_out_of_buffer"], streak: 0, ethStreak: 2 })] } });
  assert.deepEqual(eth.map((f) => f.id), ["roce-pressure"]);
  assert.match(eth[0].detail, /enp1: rx_out_of_buffer \+52 since the last successful counter read \(/);
  assert.match(eth[0].detail, /not RDMA/);
  assert.match(eth[0].detail, /frames were dropped/);
  assert.match(eth[0].hint, /softnet drops, IRQ placement.*retransmits/);
  assert.match(eth[0].hint, /maintenance window/);
  assert.doesNotMatch(eth[0].hint, /ethtool -G/);
  assert.doesNotMatch(eth[0].detail, /port discards|TCP/);
  // Nothing known about the slow counters yet: no finding either way.
  assert.deepEqual(ids([dev({ rising: [], streak: 0, ethStreak: null })]), []);
});

test("one dropped frame at the port is not a finding: the discard flag lasts one slow sample, not 30 s of fast ones", async () => {
  const state = { fast: FAST, slow: SLOW };
  let t = 1_000_000;
  const sampler = new RoceSampler({ run: fakeRun(state), now: () => t });
  await sampler.sample();
  t += 30_000;
  // 30 s later rx_discards_phy rose by 1, once.
  state.slow = SLOW.replace(/(ETH\|enp1s0f0np0\n(?:.*\n)*?\s+rx_discards_phy:\s+)0/, "$11");
  const withBlip = await sampler.sample();
  const dev = withBlip.devices.find((x) => x.netdev === "enp1s0f0np0");
  assert.equal(dev.loss.ethStreak, 1);
  const streaks = [];
  for (let i = 0; i < 5; i++) {
    t += 5_000; // fast samples between slow ones must not inflate anything
    const r = await sampler.sample();
    streaks.push(r.devices.find((x) => x.netdev === "enp1s0f0np0").loss.streak);
  }
  assert.deepEqual(streaks, [0, 0, 0, 0, 0]);
  const ev = new HealthEvaluator();
  assert.equal(ev.evaluate({ roce: withBlip }).some((f) => f.id === "roce-loss"), false);
});

test("port discards rising on two slow samples in a row do raise roce-loss", async () => {
  const state = { fast: FAST, slow: SLOW };
  let t = 1_000_000;
  const sampler = new RoceSampler({ run: fakeRun(state), now: () => t });
  await sampler.sample();
  let last;
  for (let i = 1; i <= 2; i++) {
    t += 30_000;
    state.slow = SLOW.replace(/(ETH\|enp1s0f0np0\n(?:.*\n)*?\s+rx_discards_phy:\s+)0/, `$1${i * 10}`);
    last = await sampler.sample();
  }
  const dev = last.devices.find((x) => x.netdev === "enp1s0f0np0");
  assert.equal(dev.loss.ethStreak, 2);
  assert.deepEqual(dev.loss.rising, ["rx_discards_phy"]);
  assert.equal(dev.ethDeltas.rx_discards_phy, 10);
  const f = new HealthEvaluator().evaluate({ roce: last }).find((x) => x.id === "roce-loss");
  assert.match(f.detail, /enp1s0f0np0: rx_discards_phy \+10 since the last successful counter read \(/);
  assert.doesNotMatch(f.detail, /port discards/);
});

/** The SLOW fixture with one ethtool counter of one interface set to `value`. */
const withEth = (slow, netdev, key, value) => {
  const i = slow.indexOf(`ETH|${netdev}\n`);
  return slow.slice(0, i) + slow.slice(i).replace(new RegExp(`( +${key}: )\\d+`), `$1${value}`);
};
/** The SLOW fixture with one ethtool counter of one interface missing (ethtool answered without it). */
const withoutEth = (slow, netdev, key) => {
  const i = slow.indexOf(`ETH|${netdev}\n`);
  return slow.slice(0, i) + slow.slice(i).replace(new RegExp(` +${key}: \\d+\\n`), "");
};

test("rx_out_of_buffer rising on the netdev is receiver pressure, never roce-loss (replay of the live spark-1 counter)", async () => {
  const state = { fast: FAST, slow: withEth(SLOW, "enp1s0f1np1", "rx_out_of_buffer", 35_209) };
  let t = 1_000_000;
  const sampler = new RoceSampler({ run: fakeRun(state), now: () => t });
  await sampler.sample(); // baseline: 35209, as read on spark-1
  const ev = new HealthEvaluator();
  const seen = [];
  let last;
  for (const value of [35_260, 35_300]) {
    t += 30_000;
    state.slow = withEth(SLOW, "enp1s0f1np1", "rx_out_of_buffer", value);
    last = await sampler.sample();
    const d = last.devices.find((x) => x.netdev === "enp1s0f1np1");
    seen.push({ loss: d.loss.ethStreak, pressure: d.pressure.ethStreak, delta: d.ethDeltas.rx_out_of_buffer, ids: ev.evaluate({ roce: last }).map((f) => f.id) });
  }
  assert.deepEqual(seen, [
    { loss: 0, pressure: 1, delta: 51, ids: [] },
    { loss: 0, pressure: 2, delta: 40, ids: ["roce-pressure"] },
  ]);
  const d = last.devices.find((x) => x.netdev === "enp1s0f1np1");
  assert.deepEqual(d.loss.rising, []);
  assert.deepEqual(d.pressure.rising, ["rx_out_of_buffer"]);
  const f = ev.evaluate({ roce: last }).find((x) => x.id === "roce-pressure");
  assert.match(f.detail, /enp1s0f1np1: rx_out_of_buffer \+40 since the last successful counter read \(/);
  assert.doesNotMatch(f.detail, /port discards/);
  // The other port saw nothing, and says so with a known zero.
  const quiet = last.devices.find((x) => x.netdev === "enp1s0f0np0");
  assert.equal(quiet.pressure.ethStreak, 0);
  assert.equal(quiet.ethDeltas.rx_out_of_buffer, 0);
  // The burst stops: the streak resets on the next unchanged window.
  t += 30_000;
  last = await sampler.sample();
  assert.equal(last.devices.find((x) => x.netdev === "enp1s0f1np1").pressure.ethStreak, 0);
});

test("RNR retries are pressure until req_rnr_retries_exceeded says a transfer failed", async () => {
  const state = { fast: FAST, slow: SLOW };
  let t = 0;
  const sampler = new RoceSampler({ run: fakeRun(state), now: () => t });
  await sampler.sample();
  const ev = new HealthEvaluator();
  let rnr = 0;
  let r;
  for (let i = 0; i < 3; i++) {
    t += 5_000;
    rnr += 1_000;
    state.fast = FAST.replace(/(CNT\|rocep1s0f0\|rnr_nak_retry_err\|)0/, `$1${rnr}`);
    r = await sampler.sample();
  }
  let d = r.devices.find((x) => x.name === "rocep1s0f0");
  assert.deepEqual(d.pressure.rising, ["rnr_nak_retry_err"]);
  assert.equal(d.pressure.streak, 3);
  assert.deepEqual(d.loss.rising, []);
  assert.equal(d.loss.streak, 0);
  assert.deepEqual(ev.evaluate({ roce: r }).map((f) => f.id), ["roce-pressure"]);
  // The retries run out: the counter of failed transfers moves, and that is loss.
  let exceeded = 0;
  for (let i = 0; i < 3; i++) {
    t += 5_000;
    rnr += 1_000;
    exceeded += 1;
    state.fast = FAST
      .replace(/(CNT\|rocep1s0f0\|rnr_nak_retry_err\|)0/, `$1${rnr}`)
      .replace(/(CNT\|rocep1s0f0\|req_rnr_retries_exceeded\|)0/, `$1${exceeded}`);
    r = await sampler.sample();
  }
  d = r.devices.find((x) => x.name === "rocep1s0f0");
  assert.deepEqual(d.loss.rising, ["req_rnr_retries_exceeded"]);
  assert.equal(d.loss.streak, 3);
  const findings = ev.evaluate({ roce: r });
  assert.deepEqual(findings.map((f) => f.id), ["roce-loss", "roce-pressure"]);
  assert.match(findings[0].detail, /enp1s0f0np0: req_rnr_retries_exceeded \+1 \(/);
});

test("a missing or reset ethtool counter is unknown (null): not a rise, not a zero, and a failed slow read keeps the last window", async () => {
  const state = { fast: FAST, slow: withoutEth(SLOW, "enp1s0f1np1", "rx_out_of_buffer"), slowFail: false };
  let t = 1_000_000;
  const run = async (script) => {
    if (!script.includes("mlnx_qos")) return state.fast;
    if (state.slowFail) throw new Error("ssh timed out");
    return state.slow;
  };
  const sampler = new RoceSampler({ run, now: () => t });
  const port = (r) => r.devices.find((x) => x.netdev === "enp1s0f1np1");
  const first = port(await sampler.sample());
  assert.equal(first.loss.ethStreak, null); // no slow baseline yet: unknown, not healthy
  assert.equal(first.pressure.ethStreak, null);
  assert.equal(first.ethDeltas, null);
  assert.equal(first.eth.rx_out_of_buffer, undefined);

  const step = async (slow) => {
    t += 30_000;
    state.slow = slow;
    return port(await sampler.sample());
  };
  // The counter appears with its lifetime total: no baseline for it, so no delta and no rise.
  let d = await step(withEth(SLOW, "enp1s0f1np1", "rx_out_of_buffer", 35_209));
  assert.equal(d.ethDeltas.rx_out_of_buffer, null);
  assert.equal(d.ethDeltas.rx_discards_phy, 0);
  assert.equal(d.pressure.ethStreak, 0);
  // A reset (driver reload) goes backwards: unknown, not a rise.
  d = await step(withEth(SLOW, "enp1s0f1np1", "rx_out_of_buffer", 100));
  assert.equal(d.ethDeltas.rx_out_of_buffer, null);
  assert.equal(d.pressure.ethStreak, 0);
  d = await step(withEth(SLOW, "enp1s0f1np1", "rx_out_of_buffer", 150));
  assert.equal(d.ethDeltas.rx_out_of_buffer, 50);
  assert.equal(d.pressure.ethStreak, 1);
  // Missing again: unknown this window, and the last known value stays the baseline.
  d = await step(withoutEth(SLOW, "enp1s0f1np1", "rx_out_of_buffer"));
  assert.equal(d.ethDeltas.rx_out_of_buffer, null);
  assert.equal(d.pressure.ethStreak, 0);
  d = await step(withEth(SLOW, "enp1s0f1np1", "rx_out_of_buffer", 160));
  assert.equal(d.ethDeltas.rx_out_of_buffer, 10);
  assert.equal(d.pressure.ethStreak, 1);
  // A failed slow read keeps the previous window rather than reporting a clean one.
  state.slowFail = true;
  t += 30_000;
  d = port(await sampler.sample());
  assert.equal(d.ethDeltas.rx_out_of_buffer, 10);
  assert.equal(d.pressure.ethStreak, 1);
  assert.equal(d.eth.rx_out_of_buffer, 160);
});

test("devices that vanish or a failed read keep the last sample for a few reads, then drop it", async () => {
  const state = { fast: FAST, slow: SLOW, fail: false };
  let t = 1_000_000;
  const run = async (script) => {
    if (state.fail) throw new Error("ssh timed out");
    return script.includes("mlnx_qos") ? state.slow : state.fast;
  };
  const sampler = new RoceSampler({ run, now: () => t });
  const good = await sampler.sample();
  assert.equal(good.devices.length, 2);

  // empty output (driver reload): the last good sample stands, and no 10-minute blackout
  state.fast = "";
  t += 5_000;
  assert.equal((await sampler.sample()).devices.length, 2);
  t += 20_000;
  assert.equal((await sampler.sample()).devices.length, 2);
  state.fast = FAST;
  t += 20_000;
  assert.equal((await sampler.sample()).devices.length, 2); // recovered at the normal pace

  // read failures: kept at first, then the error surfaces
  state.fail = true;
  const seen = [];
  for (let i = 0; i < 6; i++) {
    t += 20_000;
    try {
      seen.push((await sampler.sample())?.devices.length ?? null);
    } catch {
      seen.push("error");
    }
  }
  assert.deepEqual(seen.slice(0, 3), [2, 2, 2]);
  assert.ok(seen.includes("error"));
});

test("overlapping sample() calls share one read", async () => {
  let runs = 0;
  let release;
  const gate = new Promise((r) => (release = r));
  const sampler = new RoceSampler({
    run: async (s) => {
      runs += 1;
      await gate;
      return s.includes("mlnx_qos") ? SLOW : FAST;
    },
    now: () => 100_000, // past the 30 s slow interval, so one fast and one slow read happen
  });
  const a = sampler.sample();
  const b = sampler.sample();
  release();
  await Promise.all([a, b]);
  assert.equal(runs, 2); // one fast + one slow, not four
});

test("devices come back in a stable order whatever the sysfs glob order", async () => {
  const reversed = FAST.split("\n").reverse().join("\n");
  const a = await new RoceSampler({ run: fakeRun({ fast: FAST, slow: SLOW }), now: () => 0 }).sample();
  const b = await new RoceSampler({ run: fakeRun({ fast: reversed, slow: SLOW }), now: () => 0 }).sample();
  assert.deepEqual(a.devices.map((d) => d.netdev), b.devices.map((d) => d.netdev));
});
