/**
 * SparkMonitor wiring for NAS units (kind "nas"): the shared Linux collector,
 * with the GPU domain skipped so a missing GPU stays absent, not failed.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { SparkMonitor, createCollector } from "../SparkMonitor.js";
import { SystemCollector } from "../../collectors/SystemCollector.js";

// Constructing a NAS/host monitor starts background hardware detection over
// SSH; keep these unit tests off the network.
SystemCollector.prototype.detectHardware = async () => null;

function unit(overrides = {}) {
  return {
    id: "synology",
    name: "synology",
    lanIp: "10.0.0.20",
    isLocal: false,
    ssh: { host: "10.0.0.20", user: "monitor", auth: "key" },
    llmPorts: [],
    role: "standalone",
    llmMonitoring: false,
    disabledDevices: [],
    disabledInterfaces: [],
    kind: "nas",
    ...overrides,
  };
}

test("a NAS uses the shared Linux collector", () => {
  assert.ok(createCollector(unit()) instanceof SystemCollector);
});

test("a NAS gets a Linux NAS hardware summary, not the DGX Spark specs", () => {
  const monitor = new SparkMonitor(unit());
  assert.equal(monitor._hardwareSummary.device, "Linux NAS");
  assert.equal(monitor._hardwareSummary.cpuModel, null);
  monitor.stop?.();
});

test("the GPU domain is skipped so metrics.gpu stays absent", async () => {
  const monitor = new SparkMonitor(unit());
  monitor._running = true;
  monitor.online = true;
  let gpuPolls = 0;
  monitor.collector.collectGpu = async () => {
    gpuPolls += 1;
    return null;
  };
  await monitor._pollDomain("gpu");
  assert.equal(gpuPolls, 0);
  assert.equal(monitor._metrics.gpu, null);
  monitor.stop?.();
});

test("a GPU host still polls the GPU domain", async () => {
  const host = new SparkMonitor(unit({ kind: "host" }));
  host._running = true;
  host.online = true;
  let gpuPolls = 0;
  host.collector.collectGpu = async () => {
    gpuPolls += 1;
    return null;
  };
  await host._pollDomain("gpu");
  assert.equal(gpuPolls, 1);
  host.stop?.();
});

test("editing a unit between kinds refreshes the hardware summary", () => {
  const monitor = new SparkMonitor(unit({ kind: "nas" }));
  assert.equal(monitor._hardwareSummary.device, "Linux NAS");
  monitor.updateConfig(unit({ kind: "host" }));
  assert.equal(monitor._hardwareSummary.device, "Linux GPU host");
  monitor.updateConfig(unit({ kind: "nas" }));
  assert.equal(monitor._hardwareSummary.device, "Linux NAS");
  monitor.stop?.();
});

const NAS_READING = {
  platform: { vendor: "synology", model: "DS423+", os: "DSM 7.4.1-90080 Update 2" },
  drives: [{ device: "sata1", slot: "Drive 1", kind: "hdd", temperatureC: 61, health: "ok", smart: null, healthReasons: [] }],
  arrays: [],
  volumes: [],
  ups: null,
  sampledAt: 1,
};

test("only a NAS mounts the NAS probe", () => {
  assert.ok(new SparkMonitor(unit()).nasProbe);
  assert.equal(new SparkMonitor(unit({ kind: "host" })).nasProbe, null);
});

test("the nas domain keeps the previous reading on failure and labels the hardware", async () => {
  const monitor = new SparkMonitor(unit());
  monitor._running = true;
  monitor.online = true;
  monitor.nasProbe.probe = async () => NAS_READING;
  await monitor._pollDomain("nas");
  assert.equal(monitor._metrics.nas.drives.length, 1);
  assert.equal(monitor._hardwareSummary.device, "Synology DS423+");
  assert.equal(monitor._hardwareSummary.osVersion, "DSM 7.4.1-90080 Update 2");
  monitor.nasProbe.probe = async () => null;
  await monitor._pollDomain("nas");
  assert.equal(monitor._metrics.nas.drives.length, 1);
  monitor.stop?.();
});

test("the hardware header names the NAS vendor, with or without a model", () => {
  const monitor = new SparkMonitor(unit());
  monitor._applyNasPlatform({ vendor: "qnap", model: "TS-832PX", os: "QTS 5.2.11 (20261114)" });
  assert.equal(monitor._hardwareSummary.device, "QNAP TS-832PX");
  assert.equal(monitor._hardwareSummary.osVersion, "QTS 5.2.11 (20261114)");
  monitor._applyNasPlatform({ vendor: "ugreen", model: null, os: "UGOS Pro 1.3.0" });
  assert.equal(monitor._hardwareSummary.device, "UGREEN NAS");
  monitor._applyNasPlatform({ vendor: "generic", model: null, os: null });
  assert.equal(monitor._hardwareSummary.device, "Linux NAS");
  monitor.stop?.();
});

test("a NAS reading feeds the health rules with the unit's thresholds", async () => {
  const hot = new SparkMonitor(unit());
  hot._running = true;
  hot.online = true;
  hot.nasProbe.probe = async () => NAS_READING;
  await hot._pollDomain("nas");
  assert.equal(hot.snapshot().health.find((f) => f.id === "nas-drive-temp")?.severity, "critical");
  hot.stop?.();

  const tolerant = new SparkMonitor(unit({ nas: { hddWarnC: 62, hddCriticalC: 70 } }));
  tolerant._running = true;
  tolerant.online = true;
  tolerant.nasProbe.probe = async () => NAS_READING;
  await tolerant._pollDomain("nas");
  assert.equal(tolerant.snapshot().health.some((f) => f.id === "nas-drive-temp"), false);
  tolerant.stop?.();
});

test("hardware detection never relabels a NAS as a GPU host", async () => {
  const original = SystemCollector.prototype.detectHardware;
  SystemCollector.prototype.detectHardware = async () => ({
    device: "Linux GPU host",
    cpuModel: "Intel(R) Celeron(R) J4125 CPU @ 2.00GHz",
    cpuCores: 4,
    totalMemoryGB: 18,
    gpuChip: null,
    gpuCount: 0,
    cudaDriver: null,
    storageModel: null,
  });
  try {
    const monitor = new SparkMonitor(unit());
    await new Promise((r) => setImmediate(r));
    assert.equal(monitor._hardwareSummary.device, "Linux NAS");
    assert.equal(monitor._hardwareSummary.cpuCores, 4);
    monitor.stop?.();
  } finally {
    SystemCollector.prototype.detectHardware = original;
  }
});

test("the NAS poll uses the unit's survey interval, else the global default", () => {
  assert.equal(new SparkMonitor(unit())._nasPollMs(), 60000);
  assert.equal(new SparkMonitor(unit({ nas: { drivePollSeconds: null } }))._nasPollMs(), 60000);
  assert.equal(new SparkMonitor(unit({ nas: { drivePollSeconds: 300 } }))._nasPollMs(), 300000);
});

test("the nas domain is a no-op without a probe", async () => {
  const host = new SparkMonitor(unit({ kind: "host" }));
  host._running = true;
  host.online = true;
  await host._pollDomain("nas");
  assert.equal(host._metrics.nas, null);
  host.stop?.();
});

test("the snapshot carries NAS readings and options only for NAS units", () => {
  const monitor = new SparkMonitor(unit({ nas: { hddWarnC: 45 } }));
  monitor._metrics.nas = NAS_READING;
  const snap = monitor.snapshot();
  assert.equal(snap.metrics.nas.drives.length, 1);
  assert.equal(snap.nasOptions.hddWarnC, 45);
  monitor.stop?.();
  const host = new SparkMonitor(unit({ kind: "host" }));
  host._metrics.nas = NAS_READING;
  assert.equal(host.snapshot().metrics.nas, null);
  assert.equal("nasOptions" in host.snapshot(), false);
  host.stop?.();
});

test("an SSH outage keeps the NAS GPU absent and drops the NAS reading", () => {
  const monitor = new SparkMonitor(unit());
  monitor._metrics.nas = NAS_READING;
  monitor._lastSuccess.nas = Date.now();
  monitor._invalidateSshMetrics();
  assert.equal(monitor._metrics.gpu, null);
  assert.equal(monitor._metrics.nas, null);
  assert.equal(monitor._lastSuccess.nas, undefined);
  monitor.stop?.();
});

test("a NAS reading expires after repeated failed surveys and successes are timestamped", async () => {
  const monitor = new SparkMonitor(unit({ nas: { drivePollSeconds: 15 } }));
  monitor._running = true;
  monitor.online = true;
  monitor.nasProbe.probe = async () => NAS_READING;
  await monitor._pollDomain("nas");
  assert.ok(monitor.lastSuccess().nas > 0);
  monitor.nasProbe.probe = async () => null;
  await monitor._pollDomain("nas");
  assert.ok(monitor._metrics.nas, "one failed survey keeps the last reading");
  monitor._lastSuccess.nas = Date.now() - 4 * 15000;
  await monitor._pollDomain("nas");
  assert.equal(monitor._metrics.nas, null);
  monitor.stop?.();
});

test("a NAS survey that finishes after the unit went offline does not repopulate the snapshot", async () => {
  const monitor = new SparkMonitor(unit());
  monitor._running = true;
  monitor.online = true;
  let release;
  monitor.nasProbe.probe = () => new Promise((resolve) => { release = resolve; });
  const poll = monitor._pollDomain("nas");
  monitor.online = false;
  monitor._invalidateSshMetrics();
  release(NAS_READING);
  await poll;
  assert.equal(monitor._metrics.nas, null);
  assert.equal(monitor._lastSuccess.nas, undefined);
  monitor.stop?.();
});

test("losing the NAS sample does not report a RAID finding as recovered", () => {
  const monitor = new SparkMonitor(unit());
  let now = 1_000_000;
  monitor._healthNow = () => now;
  const events = [];
  monitor._emit = (e) => events.push(e);
  monitor._metrics.nas = {
    ...NAS_READING,
    arrays: [{ name: "md5", level: "raid0", state: "broken", degraded: true, members: [] }],
  };
  monitor._updateHealth();
  assert.ok(monitor._health.some((f) => f.id === "nas-array"));
  monitor._metrics.nas = null;
  now += 60 * 60 * 1000;
  monitor._updateHealth();
  assert.ok(monitor._health.some((f) => f.id === "nas-array"), "the last array finding is kept");
  assert.ok(!events.some((e) => e.type === "health.cleared"), "no recovery event without a fresh survey");
  monitor.stop?.();
});

test("the unified-memory domain (nvidia-smi) is skipped for a NAS", async () => {
  const monitor = new SparkMonitor(unit());
  monitor._running = true;
  monitor.online = true;
  let polls = 0;
  monitor.collector.collectUnifiedMemory = async () => {
    polls += 1;
    return null;
  };
  await monitor._pollDomain("memory");
  assert.equal(polls, 0);
  monitor.stop?.();
});

test("a NAS reports CPU power as unavailable, not a generic 185 W estimate", async () => {
  const monitor = new SparkMonitor(unit());
  assert.deepEqual(monitor._metrics.unavailable, [{ metric: "cpu.power", reason: "NAS CPU power is not measured" }]);
  const c = monitor.collector;
  c.lastCpuStat = { total: 1000, used: 100 };
  const cpu = await c._getRemoteCpu(async () => "cpu  200 0 100 900 0 0 0 0 0 0\n---\nmodel name : Intel(R) Celeron(R) J4125\n---\n");
  assert.equal(cpu.draw, 0);
  assert.equal(cpu.tdp, 0);
  assert.equal(c._isSuccessfulCpuCollection({ ...cpu, usage: 12 }), true);
  const host = new SparkMonitor(unit({ kind: "host" }));
  assert.equal(host._metrics.unavailable, null);
  assert.equal(host.collector._isSuccessfulCpuCollection({ usage: 12, draw: 0, tdp: 0 }), false);
  monitor.stop?.();
  host.stop?.();
});
