import test from "node:test";
import assert from "node:assert/strict";
import {
  parseDriverSysfsStatus,
  parseSparkBreezeProbe,
} from "../SparkBreezeProbe.js";

const SYSFS_ACTIVE =
  "serial=SN123 owner=nvidia-ffa-ec owner_error=0 read_only=0 auto_renew=1 lease_sec=10 active=1 changed=1 policy_c=91 policy_deci_c=910 rpm=3512,3540 baseline_rpm=2210,2245 tach_error=0 idle_error=0 native_error=0 native=975,975 duty_error=0 duty_percent=54,54 mailbox=0x0 sent=42 skipped=0 last_error=0 restore_error=0 lease_ms=9500 rpc_busy_retries=0 send_retries=0";

test("parseDriverSysfsStatus parses dgx_spark_fan status attributes", () => {
  const s = parseDriverSysfsStatus(SYSFS_ACTIVE);
  assert.ok(s);
  assert.equal(s.owner, "nvidia-ffa-ec");
  assert.equal(s.readOnly, false);
  assert.equal(s.active, true);
  assert.deepEqual(s.rpm, [3512, 3540]);
  assert.deepEqual(s.dutyPercent, [54, 54]);
  assert.deepEqual(s.baselineRpm, [2210, 2245]);
  assert.equal(s.leaseMs, 9500);
});

test("parseSparkBreezeProbe reports active 5-step curve, component temps, and CPU efficiency cap", () => {
  const json = JSON.stringify({
    ts: 1700000098.4,
    level: 2,
    feed_deci_c: 910,
    hottest_c: 68.4,
    gpu_c: 59.0,
    components_c: { nvme: 52.3, mlx5: 64.1 },
    rpm: [3512, 3540],
    duty_percent: [54, 54],
    lease_ms: 9500,
    owner: "nvidia-ffa-ec",
    owner_error: 0,
    tach_error: 0,
    idle_error: 0,
    native_error: 0,
    duty_error: 0,
    last_error: 0,
    restore_error: 0,
    rpc_busy_retries: 1,
    send_retries: 0,
  });
  const out = [
    "Welcome to Ubuntu 24.04 LTS",
    "sparkbreeze-probe now 1700000100",
    `sparkbreeze-probe json ${json}`,
    `sparkbreeze-probe sysfs ${SYSFS_ACTIVE}`,
    "sparkbreeze-probe unit spark-fan.service LoadState=loaded",
    "sparkbreeze-probe unit spark-fan.service ActiveState=active",
    "sparkbreeze-probe unit spark-fan-module.service LoadState=loaded",
    "sparkbreeze-probe unit spark-fan-module.service ActiveState=active",
    "sparkbreeze-probe unit spark-clock-caps.service LoadState=loaded",
    "sparkbreeze-probe unit spark-clock-caps.service ActiveState=active",
    "sparkbreeze-probe unit spark-clock-caps.service UnitFileState=enabled",
    "sparkbreeze-probe rtc ok",
    "sparkbreeze-probe cpufreq 2808000 2808000",
    "sparkbreeze-probe cpufreq 3900000 3300000",
  ].join("\n");

  const parsed = parseSparkBreezeProbe(out);
  assert.ok(parsed);
  assert.equal(parsed.available, true);
  assert.equal(parsed.state, "active");
  assert.equal(parsed.level, 2);
  assert.equal(parsed.feedDeciC, 910);
  assert.equal(parsed.hottestC, 68.4);
  assert.equal(parsed.gpuC, 59);
  assert.equal(parsed.nvmeC, 52.3);
  assert.equal(parsed.mlx5C, 64.1);
  assert.deepEqual(parsed.rpm, [3512, 3540]);
  assert.deepEqual(parsed.dutyPercent, [54, 54]);
  assert.equal(parsed.ecLatch, false);
  assert.equal(parsed.clockCaps?.perfHwMaxKhz, 3900000);
  assert.equal(parsed.clockCaps?.perfScalingMaxKhz, 3300000);
  assert.equal(parsed.clockCaps?.cpuCapped, true);
  assert.equal(parsed.clockCaps?.efficiencyCapActive, true);
  assert.equal(parsed.clockCaps?.persisted, true);
  assert.equal(parsed.clockCaps?.unit?.enabled, true);
});

test("parseSparkBreezeProbe reports persisted=false when spark-clock-caps.service is disabled or absent", () => {
  const out = [
    "sparkbreeze-probe now 1700000100",
    "sparkbreeze-probe file none",
    "sparkbreeze-probe sysfs none",
    "sparkbreeze-probe unit spark-clock-caps.service LoadState=not-found",
    "sparkbreeze-probe unit spark-clock-caps.service ActiveState=inactive",
    "sparkbreeze-probe unit spark-clock-caps.service UnitFileState=not-found",
    "sparkbreeze-probe cpufreq 3900000 3300000",
  ].join("\n");
  const parsed = parseSparkBreezeProbe(out);
  assert.equal(parsed.clockCaps?.efficiencyCapActive, true);
  assert.equal(parsed.clockCaps?.persisted, false);
});

test("parseSparkBreezeProbe detects stock L0 idle state when feed_deci_c is 0", () => {
  const json = JSON.stringify({
    ts: 1700000100,
    level: 0,
    feed_deci_c: 0,
    hottest_c: 46.2,
    gpu_c: 41.0,
    components_c: { nvme: 44.0, mlx5: 55.0 },
    rpm: [2190, 2225],
    duty_percent: [30, 30],
    lease_ms: 0,
    owner: "nvidia-ffa-ec",
    owner_error: 0,
    tach_error: 0,
    last_error: 0,
    restore_error: 0,
  });
  const out = [
    "sparkbreeze-probe now 1700000101",
    `sparkbreeze-probe json ${json}`,
    "sparkbreeze-probe sysfs none",
    "sparkbreeze-probe unit spark-fan.service LoadState=loaded",
    "sparkbreeze-probe unit spark-fan.service ActiveState=active",
  ].join("\n");

  const parsed = parseSparkBreezeProbe(out);
  assert.equal(parsed.state, "stock");
  assert.equal(parsed.level, 0);
  assert.deepEqual(parsed.rpm, [2190, 2225]);
});

test("parseSparkBreezeProbe detects Shim MokManager warm-reboot EC latch and withholds bogus 0 RPM", () => {
  const out = [
    "sparkbreeze-probe now 1700000100",
    "sparkbreeze-probe file none",
    "sparkbreeze-probe sysfs none",
    "sparkbreeze-probe unit spark-fan.service LoadState=loaded",
    "sparkbreeze-probe unit spark-fan.service ActiveState=inactive",
    "sparkbreeze-probe unit spark-fan-module.service LoadState=loaded",
    "sparkbreeze-probe unit spark-fan-module.service ActiveState=failed",
    "sparkbreeze-probe rtc ioerr",
    "sparkbreeze-probe hwfan 0",
    "sparkbreeze-probe hwfan 0",
  ].join("\n");

  const parsed = parseSparkBreezeProbe(out);
  assert.equal(parsed.ecLatch, true);
  assert.equal(parsed.state, "ec-latch");
  assert.equal(parsed.rpm, null);
});

test("parseSparkBreezeProbe marks stale status.json as degraded when daemon claims active", () => {
  const staleJson = JSON.stringify({
    ts: 1700000000,
    level: 3,
    feed_deci_c: 970,
    hottest_c: 74.0,
    rpm: [4350, 4390],
    duty_percent: [75, 75],
  });
  const out = [
    "sparkbreeze-probe now 1700000100",
    `sparkbreeze-probe json ${staleJson}`,
    "sparkbreeze-probe sysfs none",
    "sparkbreeze-probe unit spark-fan.service LoadState=loaded",
    "sparkbreeze-probe unit spark-fan.service ActiveState=active",
  ].join("\n");

  const parsed = parseSparkBreezeProbe(out);
  assert.equal(parsed.stale, true);
  assert.equal(parsed.state, "degraded");
  assert.equal(parsed.level, null);
  assert.equal(parsed.rpm, null);
});

test("parseSparkBreezeProbe reports paused (off) with live sysfs RPM when spark-fan.service is stopped", () => {
  const sysfsStopped = SYSFS_ACTIVE.replace("active=1 changed=1 policy_c=91 policy_deci_c=910 rpm=3512,3540", "active=0 changed=0 policy_c=0 policy_deci_c=0 rpm=2215,2240").replace("duty_percent=54,54", "duty_percent=30,30");
  const out = [
    "sparkbreeze-probe now 1700000100",
    "sparkbreeze-probe file none",
    `sparkbreeze-probe sysfs ${sysfsStopped}`,
    "sparkbreeze-probe unit spark-fan.service LoadState=loaded",
    "sparkbreeze-probe unit spark-fan.service ActiveState=inactive",
    "sparkbreeze-probe unit spark-fan-module.service LoadState=loaded",
    "sparkbreeze-probe unit spark-fan-module.service ActiveState=active",
  ].join("\n");

  const parsed = parseSparkBreezeProbe(out);
  assert.equal(parsed.state, "off");
  assert.deepEqual(parsed.rpm, [2215, 2240]);
  assert.deepEqual(parsed.dutyPercent, [30, 30]);
});
