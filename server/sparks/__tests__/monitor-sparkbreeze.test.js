import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sparkdash-sparkbreeze-"));
process.env.SPARKS_JSON_PATH = path.join(tmp, "sparks.json");
process.env.SPARKS_SECRETS_PATH = path.join(tmp, "sparks-secrets.json");
process.env.SECRETS_KEY_PATH = path.join(tmp, ".secrets-key");

const { SparkMonitor } = await import("../SparkMonitor.js");
const { SparkRegistry } = await import("../SparkRegistry.js");
const { SparkBreezeProbe } = await import("../../collectors/SparkBreezeProbe.js");
const { HealthEvaluator } = await import("../../health/HealthEvaluator.js");

test.after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const ACTIVE_SAMPLE = Object.freeze({
  available: true,
  state: "active",
  why: null,
  level: 2,
  feedDeciC: 910,
  hottestC: 67.5,
  gpuC: 58,
  nvmeC: 51,
  mlx5C: 63,
  rpm: [3490, 3520],
  dutyPercent: [54, 54],
  baselineRpm: [2200, 2230],
  leaseMs: 9400,
  owner: "nvidia-ffa-ec",
  readOnly: false,
  ageS: 1,
  stale: false,
  ecLatch: false,
  errors: {
    ownerError: 0,
    tachError: 0,
    idleError: 0,
    nativeError: 0,
    dutyError: 0,
    lastError: 0,
    restoreError: 0,
    rpcBusyRetries: 0,
    sendRetries: 0,
  },
  daemonUnit: { present: true, active: true, state: "active", result: "success" },
  moduleUnit: { present: true, active: true, state: "active", result: "success" },
  clockCaps: null,
  error: null,
});

function spark(overrides = {}) {
  return {
    id: "sb-1",
    name: "Spark 1",
    kind: "spark",
    platform: "linux",
    lanIp: "192.0.2.10",
    isLocal: false,
    llmMonitoring: false,
    ssh: { host: "192.0.2.10", user: "nvidia", auth: "key" },
    ...overrides,
  };
}

test("SparkMonitor skips SparkBreeze when off and polls + evaluates health when enabled", async (t) => {
  let sample = ACTIVE_SAMPLE;
  t.mock.method(SparkBreezeProbe.prototype, "probe", async () => sample);
  const monitor = new SparkMonitor(spark({ sparkbreezeMonitoring: false }));
  t.after(() => monitor.stop());
  monitor.online = true;
  monitor._running = true;

  assert.equal(monitor.sparkbreezeProbe, null);
  await monitor._pollDomain("sparkbreeze");
  assert.equal(monitor.snapshot().sparkbreezeMonitoring, false);
  assert.equal(monitor.snapshot().metrics.sparkbreeze, null);

  monitor.updateConfig(spark({ sparkbreezeMonitoring: true }));
  assert.ok(monitor.sparkbreezeProbe instanceof SparkBreezeProbe);
  await new Promise((r) => setImmediate(r));
  await monitor._pollDomain("sparkbreeze");
  assert.equal(monitor.snapshot().sparkbreezeMonitoring, true);
  assert.deepEqual(monitor.snapshot().metrics.sparkbreeze, ACTIVE_SAMPLE);
  assert.deepEqual(monitor.snapshot().health, []);

  // Simulate MokManager warm-reboot EC latch -> raises critical health finding
  sample = {
    ...ACTIVE_SAMPLE,
    state: "ec-latch",
    ecLatch: true,
    rpm: null,
    why: "EC mailbox latched after warm reboot (rtc0 I/O error, 0 RPM)",
  };
  await monitor._pollDomain("sparkbreeze");
  const latchFinding = monitor.snapshot().health.find((f) => f.id === "sparkbreeze-ec-latch");
  assert.ok(latchFinding);
  assert.equal(latchFinding.severity, "critical");

  // Turning off SparkBreeze monitoring clears held SparkBreeze findings immediately
  monitor.updateConfig(spark({ sparkbreezeMonitoring: false }));
  assert.equal(monitor.snapshot().metrics.sparkbreeze, null);
  assert.equal(
    monitor.snapshot().health.find((f) => f.id.startsWith("sparkbreeze-")),
    undefined
  );
});

test("HealthEvaluator distinguishes stale status warning from critical driver fault", () => {
  const ev = new HealthEvaluator();
  const staleFindings = ev.evaluate({
    sparkbreeze: {
      ...ACTIVE_SAMPLE,
      state: "degraded",
      stale: true,
      why: "status.json stale (22s old while spark-fan.service is active)",
    },
  });
  assert.equal(staleFindings.length, 1);
  assert.equal(staleFindings[0].id, "sparkbreeze-error");
  assert.equal(staleFindings[0].severity, "warn");

  const faultFindings = ev.evaluate({
    sparkbreeze: {
      ...ACTIVE_SAMPLE,
      state: "degraded",
      stale: false,
      why: "spark-fan-module.service failed",
      moduleUnit: { present: true, active: false, state: "failed", result: "exit-code" },
    },
  });
  assert.equal(faultFindings.length, 1);
  assert.equal(faultFindings[0].id, "sparkbreeze-error");
  assert.equal(faultFindings[0].severity, "critical");
});

test("SparkRegistry normalizes sparkbreezeMonitoring to Linux Sparks only", () => {
  const r = new SparkRegistry();
  const norm = (over) =>
    r._normalizeConfig({ id: "s9", name: "S9", lanIp: "10.0.0.9", ...over }).sparkbreezeMonitoring;
  assert.equal(norm({ sparkbreezeMonitoring: true }), true);
  assert.equal(norm({ sparkbreezeMonitoring: true, role: "worker" }), true);
  assert.equal(norm({ sparkbreezeMonitoring: true, kind: "host" }), false);
  assert.equal(norm({ sparkbreezeMonitoring: true, kind: "mac" }), false);
  assert.equal(norm({ sparkbreezeMonitoring: true, kind: "nas" }), false);
  assert.equal(norm({ sparkbreezeMonitoring: true, platform: "windows" }), false);
  assert.equal(norm({ sparkbreezeMonitoring: true, platform: "darwin" }), false);
});
