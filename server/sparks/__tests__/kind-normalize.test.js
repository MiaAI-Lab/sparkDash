import test from "node:test";
import assert from "node:assert/strict";
import { SparkRegistry } from "../SparkRegistry.js";

const r = Object.create(SparkRegistry.prototype);
const n = (partial) =>
  r._normalizeConfig({ id: "u1", name: "U1", lanIp: "10.0.0.9", ...partial });

test("kind mac round-trips through normalization", () => {
  assert.equal(n({ kind: "mac" }).kind, "mac");
});

test("kind apu round-trips as a Linux GPU host with unified memory", () => {
  const normalized = n({ kind: "apu", platform: "linux", isLocal: true });
  assert.equal(normalized.kind, "apu");
  assert.equal(normalized.platform, "linux");
  assert.equal(normalized.isLocal, true);
  assert.equal(n({ kind: "apu", atticMonitoring: true }).atticMonitoring, false);
});

test("existing kinds are unchanged and unknown kinds default to spark", () => {
  assert.equal(n({ kind: "host" }).kind, "host");
  assert.equal(n({ kind: "spark" }).kind, "spark");
  assert.equal(n({}).kind, "spark");
  assert.equal(n({ kind: "windows" }).kind, "spark");
  assert.equal(n({ kind: "MAC" }).kind, "spark");
});

test("mac agent endpoint normalizes, and only for mac units", () => {
  assert.deepEqual(n({ kind: "mac", agent: { port: "8790" } }).agent, {
    url: null,
    host: null,
    port: 8790,
  });
  assert.deepEqual(
    n({ kind: "mac", agent: { url: " http://mac.tailnet:9000 ", port: 1 } }).agent,
    { url: "http://mac.tailnet:9000", host: null, port: 1 }
  );
  assert.deepEqual(n({ kind: "mac", agent: { host: "10.0.0.9" } }).agent, {
    url: null,
    host: "10.0.0.9",
    port: null,
  });
  // Nothing usable in the block → stay on the SSH transport.
  assert.equal(n({ kind: "mac", agent: {} }).agent, null);
  assert.equal(n({ kind: "mac", agent: { port: 70000 } }).agent, null);
  assert.equal(n({ kind: "mac", agent: { port: "nope" } }).agent, null);
  assert.equal(n({ kind: "mac" }).agent, null);
  // A DGX Spark carrying an agent block ignores it.
  assert.equal(n({ kind: "spark", agent: { port: 8790 } }).agent, null);
});

test("a Mac always uses darwin and remote collection, including legacy Windows configurations", () => {
  const normalized = n({ kind: "mac", platform: "windows", isLocal: true });
  assert.equal(normalized.platform, "darwin");
  assert.equal(normalized.isLocal, false);
});

test("Mac control uses an optional independent validated port", () => {
  assert.equal(n({ kind: "mac", agent: { port: 8791, controlPort: 8790 } }).agent.controlPort, 8790);
  assert.equal(n({ kind: "mac", agent: { port: 8791, controlPort: 70000 } }).agent.controlPort, undefined);
});

test("kind nas round-trips through normalization as a remote Linux unit", () => {
  const normalized = n({ kind: "nas", platform: "windows", isLocal: true });
  assert.equal(normalized.kind, "nas");
  assert.equal(normalized.platform, "linux");
  assert.equal(normalized.agent, null);
});

test("a NAS keeps LLM probing off unless it is explicitly enabled", () => {
  assert.equal(n({ kind: "nas" }).llmMonitoring, false);
  assert.equal(n({ kind: "nas", llmMonitoring: true }).llmMonitoring, true);
  assert.equal(n({ kind: "nas", llmMonitoring: false }).llmMonitoring, false);
  // Other standalone kinds keep the opt-out default.
  assert.equal(n({ kind: "spark" }).llmMonitoring, true);
  assert.equal(n({ kind: "host" }).llmMonitoring, true);
});

test("spark-attic never applies to a NAS", () => {
  assert.equal(n({ kind: "nas", atticMonitoring: true }).atticMonitoring, false);
});

test("NAS options fill defaults, clamp ranges and reject unsafe UPS names", () => {
  const d = n({ kind: "nas" }).nas;
  assert.deepEqual(d, {
    drivePollSeconds: null,
    smartctl: true,
    upsMonitoring: true,
    upsName: null,
    hddWarnC: 50,
    hddCriticalC: 55,
    ssdWarnC: 70,
    ssdCriticalC: 80,
    ssdLifeWarnPct: 10,
  });
  const custom = n({ kind: "nas", nas: { drivePollSeconds: 300, smartctl: false, upsName: "ups@10.0.0.5", hddWarnC: 45, hddCriticalC: 52 } }).nas;
  assert.equal(custom.drivePollSeconds, 300);
  assert.equal(custom.smartctl, false);
  assert.equal(custom.upsName, "ups@10.0.0.5");
  assert.deepEqual([custom.hddWarnC, custom.hddCriticalC], [45, 52]);
  const bad = n({ kind: "nas", nas: { drivePollSeconds: 1, upsName: "ups; reboot", hddWarnC: 60, hddCriticalC: 50 } }).nas;
  assert.equal(bad.drivePollSeconds, null);
  assert.equal(bad.upsName, null);
  assert.deepEqual([bad.hddWarnC, bad.hddCriticalC], [50, 55]);
  assert.equal(n({ kind: "host", nas: { hddWarnC: 40 } }).nas, null);
});

test("a NAS is always remote, standalone and outside the Spark cluster roles", () => {
  const nas = n({ kind: "nas", isLocal: true, role: "head" });
  assert.equal(nas.isLocal, false);
  assert.equal(nas.role, "standalone");
  assert.equal(nas.llmMonitoring, false);
});

test("NAS units are left out of fleet energy, which needs measured or modelled power", () => {
  const reg = Object.create(SparkRegistry.prototype);
  reg._sparks = [{ id: "s1", kind: "spark" }, { id: "nas", kind: "nas" }, { id: "h1", kind: "host" }];
  assert.deepEqual(reg.sparkIds, ["s1", "nas", "h1"]);
  assert.deepEqual(reg.energySparkIds, ["s1", "h1"]);
});
