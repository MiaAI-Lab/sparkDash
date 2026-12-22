import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MacAgentCollector } from "../MacAgentCollector.js";
import {
  MacSystemCollector,
  parseBootTime,
  parseDf,
  parseIoregDiskBytes,
  parseMacTemps,
  parseNetstatBytes,
  parsePowermetrics,
  parseSwapUsage,
  parseSysctl,
  parseTopCpu,
  parseVmStat,
  splitSections,
  unifiedMemoryFromVmStat,
  macGpuAvailability,
  macThermalThrottling,
} from "../MacSystemCollector.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (name) => fs.readFileSync(path.join(here, "fixtures", "mac", name), "utf8");

const SECTION = "__SPARKDASH_SECTION__";
const snapshotOutput = ({ netstat = fx("netstat.txt"), gpuMemory = null, sysctl = fx("sysctl.txt") } = {}) =>
  [
    ...(gpuMemory == null ? [] : [`${SECTION}gpu_memory`, gpuMemory]),
    `${SECTION}sysctl`,
    sysctl,
    `${SECTION}vm_stat`,
    fx("vm_stat.txt"),
    `${SECTION}top`,
    fx("top.txt"),
    `${SECTION}df`,
    fx("df.txt"),
    `${SECTION}netstat`,
    netstat,
    "ip 192.168.1.50",
  ].join("\n");

const spark = { id: "mac-studio", kind: "mac", isLocal: false, ssh: { user: "macuser", host: "100.64.0.10" } };

function collectorWith(handler) {
  const calls = [];
  const exec = async (_spark, cmd, opts) => {
    calls.push(cmd);
    return handler(cmd, opts);
  };
  return { collector: new MacSystemCollector(spark, { exec }), calls };
}

test("vm_stat and memsize give unified memory in MB", () => {
  const vm = parseVmStat(fx("vm_stat.txt"));
  assert.equal(vm.pageSize, 16384);
  assert.equal(vm.wired, 11872134);
  assert.equal(vm.active, 676036);
  assert.equal(vm.compressed, 97740);
  assert.equal(vm.anonymous, 533845);
  const mem = unifiedMemoryFromVmStat(vm, parseSysctl(fx("sysctl.txt"))["hw.memsize"]);
  assert.equal(mem.total, 262144);
  assert.equal(mem.gpuUsed, 0, "wired memory is not the GPU's share; the pool stays unsplit");
  assert.equal(mem.cpuUsed, 195304);
  assert.equal(mem.used, 195304);
  assert.equal(mem.available, 66840);
  assert.equal(mem.percentage, 75);
  assert.equal(mem.oomRisk, null);
});

test("an idle MLX model that macOS un-wired still counts as memory in use", () => {
  // Same loaded model, captured after the server went idle: the pages moved
  // from wired to anonymous app memory; nothing was freed.
  const vm = parseVmStat(fx("vm_stat-unwired.txt"));
  const mem = unifiedMemoryFromVmStat(vm, parseSysctl(fx("sysctl.txt"))["hw.memsize"]);
  assert.equal(mem.used, 197379);
  assert.equal(mem.available, 64765);
  assert.equal(mem.percentage, 75);
});

test("vm_stat without an Anonymous pages line falls back to active pages", () => {
  const vm = parseVmStat(fx("vm_stat.txt").replace(/^Anonymous pages:.*$/m, ""));
  assert.equal(vm.anonymous, 0);
  const mem = unifiedMemoryFromVmStat(vm, parseSysctl(fx("sysctl.txt"))["hw.memsize"]);
  assert.equal(mem.used, 197592); // wired + active + compressor
});

test("sysctl, boot time and swap parse", () => {
  const sys = parseSysctl(fx("sysctl.txt"));
  assert.equal(sys["machdep.cpu.brand_string"], "Apple M5 Ultra");
  assert.equal(parseBootTime(sys["kern.boottime"]), 1790650919);
  assert.deepEqual(parseSwapUsage(sys["vm.swapusage"]), { total: 1024, used: 78, free: 946 });
});

test("top CPU line gives usage from idle", () => {
  assert.equal(parseTopCpu(fx("top.txt")), 4);
  assert.equal(parseTopCpu("CPU usage: 50.0% user, 25.0% sys, 25.0% idle"), 75);
  assert.equal(parseTopCpu(""), null);
});

test("df picks the data volume over the sealed system volume", () => {
  const disks = parseDf(fx("df.txt"));
  assert.equal(disks.length, 1);
  assert.equal(disks[0].label, "/System/Volumes/Data");
  assert.equal(disks[0].device, "disk3s5");
  assert.equal(disks[0].total, 948534);
  assert.equal(disks[0].used, 456405);
  assert.equal(disks[0].available, 450651);
  assert.equal(disks[0].percentage, 51);
});

test("df includes external /Volumes/* drives and skips system/recovery/pseudo mounts", () => {
  const sample = [
    "Filesystem         1024-blocks      Used  Available Capacity iused       ifree %iused  Mounted on",
    "/dev/disk3s1s1       482746452  13433800  309939412     5%  486811  3099394120    0%   /",
    "devfs                      205       205          0   100%     711           0  100%   /dev",
    "/dev/disk3s6         482746452   4194324  309939412     2%       4  3099394120    0%   /System/Volumes/VM",
    "/dev/disk3s5         482746452 143185356  309939412    32% 2073200  3099394120    0%   /System/Volumes/Data",
    "map auto_home                0         0          0   100%       0           0     -   /System/Volumes/Data/home",
    "/dev/disk3s3         482746452   1938708  309939412     1%      59  3099394120    0%   /Volumes/Recovery",
    "/dev/disk5s1        1953394756 150374752 1802727180     8%  861492 18027271800    0%   /Volumes/MacData",
    "/dev/disk6s1        1048576000 104857600  943718400    10%     100  9437184000    0%   /Volumes/My 2TB Drive",
  ].join("\n");
  const disks = parseDf(sample);
  assert.deepEqual(
    disks.map((d) => ({ device: d.device, label: d.label })),
    [
      { device: "disk3s5", label: "/System/Volumes/Data" },
      { device: "disk5s1", label: "/Volumes/MacData" },
      { device: "disk6s1", label: "/Volumes/My 2TB Drive" },
    ]
  );
  assert.equal(disks[1].total, 1907612);
});

test("parseIoregDiskBytes parses per-volume and driver fallback counters regardless of property order", () => {
  const sample = [
    "+-o IOBlockStorageDriver  <class IOBlockStorageDriver, id 0x1>",
    '  |   "Statistics" = {"Bytes (Read)"=1000,"Bytes (Write)"=2000}',
    "  +-o External Media  <class IOMedia, id 0x2>",
    '    |   "BSD Name" = "disk6"',
    "+-o Data@5  <class AppleAPFSVolume, id 0x3>",
    '  |   "BSD Name" = "disk3s5"',
    '  |   "Statistics" = {"Bytes read from block device"=5000,"Bytes written to block device"=6000}',
  ].join("\n");
  const parsed = parseIoregDiskBytes(sample);
  assert.deepEqual(parsed.get("disk6"), { readBytes: 1000, writeBytes: 2000 });
  assert.deepEqual(parsed.get("disk3s5"), { readBytes: 5000, writeBytes: 6000 });
});

test("parseIoregDiskBytes scopes stats to nodes in nested APFS trees", () => {
  // Real `ioreg -r -c IOBlockStorageDriver -k Statistics -l` shape (Mac mini,
  // trimmed to two trees): driver -> whole-disk IOMedia -> partition scheme ->
  // APFS container scheme/media/container -> synthetic media -> volumes.
  const parsed = parseIoregDiskBytes(fx("ioreg.txt"));
  // Whole-disk IOMedia directly under each IOBlockStorageDriver inherits the
  // driver's raw counters (Samsung 970 EVO Plus 2TB, then the internal APPLE SSD).
  assert.deepEqual(parsed.get("disk4"), { readBytes: 626916917248, writeBytes: 423416738304 });
  assert.deepEqual(parsed.get("disk0"), { readBytes: 4387984588800, writeBytes: 1780303220736 });
  // APFS volumes report their own Statistics wherever the properties sit.
  assert.deepEqual(parsed.get("disk5s1"), { readBytes: 623817478144, writeBytes: 417254617088 });
  assert.deepEqual(parsed.get("disk1s1"), { readBytes: 2146304, writeBytes: 20480 });
  // Plain partitions (EFI/MSR/data) and synthetic container media have no
  // Statistics of their own and must not inherit any.
  for (const absent of ["disk4s1", "disk4s2", "disk4s3", "disk5", "disk1"]) {
    assert.equal(parsed.has(absent), false, `${absent} should not be attributed`);
  }
  // The AppleAPFSContainerScheme counters belong to a node without a BSD Name
  // and must not land on any device.
  assert.equal([...parsed.values()].some((s) => s.readBytes === 626770640896), false);
});

test("netstat link row gives byte counters", () => {
  assert.deepEqual(parseNetstatBytes(fx("netstat.txt")), {
    name: "en1",
    rxBytes: 392966387598,
    txBytes: 7952987339,
  });
  assert.equal(parseNetstatBytes("garbage"), null);
});

test("powermetrics text parses busy and idle samples", () => {
  assert.deepEqual(parsePowermetrics(fx("powermetrics-busy.txt")), {
    gpuActivePct: 100,
    gpuFreqMHz: 1620,
    gpuW: 84.9,
    cpuW: 5.1,
    aneW: 0,
    combinedW: 90,
    thermalPressure: "Nominal",
  });
  const idle = parsePowermetrics(fx("powermetrics.txt"));
  assert.equal(idle.gpuActivePct, 3.34);
  assert.equal(idle.gpuFreqMHz, 596);
  assert.equal(idle.thermalPressure, "Nominal");
});

test("section splitting keeps each command's output", () => {
  const sections = splitSections(snapshotOutput());
  assert.deepEqual(Object.keys(sections), ["sysctl", "vm_stat", "top", "df", "netstat"]);
  assert.match(sections.netstat, /^ip 192\.168\.1\.50$/m);
});

test("collector batches non-sudo reads into one SSH call and maps shapes", async () => {
  const { collector, calls } = collectorWith((cmd) => {
    if (cmd.includes("powermetrics")) return fx("powermetrics-busy.txt");
    if (cmd.includes("python3")) return fx("mactemp.json");
    return snapshotOutput();
  });
  const [cpu, ram, um, storage, gpu] = await Promise.all([
    collector.collectCpu(),
    collector.collectRam(),
    collector.collectUnifiedMemory(),
    collector.collectStorage(),
    collector.collectGpu(),
  ]);
  // Two distinct remote programs, not two calls per collector: the batched shell
  // snapshot and the temperature probe. Both run unprivileged, and collectCpu and
  // collectGpu share one probe call through the in-flight dedup.
  assert.equal(calls.filter((c) => !c.includes("powermetrics") && !c.includes("python3")).length, 1);
  assert.equal(calls.filter((c) => c.includes("python3")).length, 1);
  assert.equal(cpu.usage, 4);
  assert.equal(cpu.temperature, 48.49);
  assert.equal(cpu.temperatureSource, "smc", "the sensor group that answered is forwarded for the panel tooltip");
  assert.equal(cpu.temperatureLabel, "CPU", "unset, CpuPanel would label this an ACPI/board thermal zone");
  assert.equal(ram.total, 262144);
  assert.equal(ram.swap.used, 78);
  assert.equal(um.gpuUsed, 0, "no GPU driver figure in this snapshot");
  assert.equal(um.cpuUsed, um.used);
  assert.deepEqual(um.bandwidth, { current: 0, peak: 0 });
  assert.equal(storage[0].label, "/System/Volumes/Data");
  assert.equal(gpu.usage, 100);
  assert.equal(gpu.temperature, 52.61, "GPU die temperature comes from AppleSMC Tg* in the same probe call");
  assert.deepEqual(gpu.unavailable, [], "a real reading clears the unavailable reason");
  assert.equal(gpu.power.draw, 84.9);
  // The fixture's sysctl reports Mac17,15 (Mac Studio M5 Ultra, 9 W idle):
  // 9 W + (90 W measured - 2.5 W SoC idle share).
  assert.equal(gpu.power.systemDraw, 96.5);
  assert.equal(gpu.power.systemPowerSource, "apple-idle");
  assert.equal(gpu.vram.total, 262144);
  assert.equal(gpu.vram.used, um.used, "the GPU card shows all unified memory in use");
  assert.equal(gpu.throttle.smClockMHz, 1620);
  assert.equal(gpu.powermetricsAvailable, true);
  assert.equal((await collector.collectCpu()).draw, 5.1);
});

test("a laptop SSH host keeps the powermetrics rails alone (#383)", async () => {
  const sysctl = fx("sysctl.txt").replace(/^hw\.model:.*$/m, "hw.model: Mac17,6");
  const { collector } = collectorWith((cmd) => {
    if (cmd.includes("powermetrics")) return fx("powermetrics-busy.txt");
    if (cmd.includes("python3")) return fx("mactemp.json");
    return snapshotOutput({ sysctl });
  });
  const gpu = await collector.collectGpu();
  assert.equal(gpu.power.systemDraw, 90);
  assert.equal(gpu.power.systemPowerSource, "powermetrics");
});

test("agent and SSH collectors estimate the same desktop system power (#383)", async () => {
  const agentSnapshot = JSON.parse(fx("agent-snapshot.json"));
  const agentData = {
    ...agentSnapshot,
    host: { ...agentSnapshot.host, model: "Mac17,14" },
    gpu: { powermetrics: "ok", activePercent: 25, freqMHz: 1200, powerW: 30, cpuW: 10, combinedPowerW: 40 },
  };
  const agent = new MacAgentCollector(spark, {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => agentData }),
    exec: async () => snapshotOutput(),
  });
  const agentGpu = await agent.collectGpu();

  const powermetrics = [
    "CPU Power: 10000 mW",
    "GPU Power: 30000 mW",
    "ANE Power: 0 mW",
    "Combined Power (CPU + GPU + ANE): 40000 mW",
    "**** Thermal pressure ****",
    "Current pressure level: Nominal",
    "**** GPU usage ****",
    "GPU HW active frequency: 1200 MHz",
    "GPU HW active residency: 25.00%",
  ].join("\n");
  const sysctl = fx("sysctl.txt").replace(/^hw\.model:.*$/m, "hw.model: Mac17,14");
  const { collector } = collectorWith((cmd) => {
    if (cmd.includes("powermetrics")) return powermetrics;
    if (cmd.includes("python3")) return fx("mactemp.json");
    return snapshotOutput({ sysctl });
  });
  const sshGpu = await collector.collectGpu();

  // Mac Studio (M5 Max, 2026): 7 W idle + (40 W - 2.5 W SoC idle share).
  for (const gpu of [agentGpu, sshGpu]) {
    assert.equal(gpu.power.systemDraw, 44.5);
    assert.equal(gpu.power.systemPowerSource, "apple-idle");
  }
});

test("the GPU's share of unified memory is the driver's figure, not wired memory", async () => {
  const gpuMemory = '"In use system memory"=104857600\n"In use system memory"=52428800';
  const { collector, calls } = collectorWith((cmd) =>
    cmd.includes("powermetrics") ? "" : snapshotOutput({ gpuMemory })
  );
  const um = await collector.collectUnifiedMemory();
  assert.match(calls[0], /IOAccelerator/);
  assert.equal(um.gpuUsed, 150);
  assert.equal(um.cpuUsed, um.used - 150);

  const implausible = collectorWith(() => snapshotOutput({ gpuMemory: '"In use system memory"=999999999999999' }));
  const unsplit = await implausible.collector.collectUnifiedMemory();
  assert.equal(unsplit.gpuUsed, 0, "a figure above the pool's use leaves it unsplit");
  assert.equal(unsplit.cpuUsed, unsplit.used);
});

test("network speeds come from counter deltas between samples", async () => {
  let rx = 1000;
  const { collector } = collectorWith(() =>
    snapshotOutput({
      netstat: `Name Mtu Network Address Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll\nen1 1500 <Link#25> 7c:d6:2c:0d:6d:31 1 0 ${rx} 1 0 500 0`,
    })
  );
  const first = await collector.collectNetwork();
  assert.equal(first.primaryInterface, "en1");
  assert.equal(first.interfaces[0].rxSpeed, 0);
  assert.equal(first.interfaces[0].ip, "192.168.1.50");
  collector._snapshotCache = null;
  collector._lastNet.time -= 2000;
  rx = 5000;
  const second = await collector.collectNetwork();
  assert.ok(second.interfaces[0].rxSpeed >= 1900 && second.interfaces[0].rxSpeed <= 2100);
  assert.equal(second.interfaces[0].txSpeed, 0);
});

test("sudo refusal leaves GPU fields at defaults and backs off", async () => {
  const { collector, calls } = collectorWith((cmd) => (cmd.includes("powermetrics") ? "" : snapshotOutput()));
  const gpu = await collector.collectGpu();
  assert.equal(gpu.powermetricsAvailable, false);
  assert.equal(gpu.usage, null);
  assert.equal(gpu.power.draw, null);
  assert.equal(gpu.vram.total, 262144);
  collector._snapshotCache = null;
  await collector.collectGpu();
  assert.equal(calls.filter((c) => c.includes("powermetrics")).length, 1);
});

test("parseMacTemps keeps plausible readings and rejects everything else", () => {
  assert.deepEqual(parseMacTemps(fx("mactemp.json")), {
    cpu: { celsius: 48.49, sensors: 36, source: "smc" },
    gpu: { celsius: 52.61, sensors: 84, source: "smc" },
  });
  assert.equal(parseMacTemps("SPARKDASH_PYTHON3_UNAVAILABLE"), null);
  assert.equal(parseMacTemps(""), null);
  assert.equal(parseMacTemps("not json"), null);
  assert.equal(parseMacTemps('{"ok":false,"error":"no AppleSMC temperature sensor produced a reading"}'), null);
  // Outside the plausible band is a broken sensor, not a very cold or hot Mac.
  assert.equal(parseMacTemps('{"ok":true,"gpu":{"celsius":900,"sensors":3}}'), null);
  // An empty GPU group stays null rather than inheriting the CPU number, and a
  // probe that omits `source` yields null instead of an invented label.
  assert.deepEqual(parseMacTemps('{"ok":true,"cpu":{"celsius":44.2,"sensors":12}}'), {
    cpu: { celsius: 44.2, sensors: 12, source: null },
    gpu: null,
  });
});

test("an unavailable HID probe leaves CPU temperature null and backs off", async () => {
  const { collector, calls } = collectorWith((cmd) => {
    if (cmd.includes("python3")) return "SPARKDASH_PYTHON3_UNAVAILABLE";
    if (cmd.includes("powermetrics")) return "";
    return snapshotOutput();
  });
  const cpu = await collector.collectCpu();
  assert.equal(cpu.temperature, null);
  assert.equal(cpu.usage, 4, "the unprivileged snapshot still works without the probe");
  collector._snapshotCache = null;
  await collector.collectCpu();
  assert.equal(calls.filter((c) => c.includes("python3")).length, 1);
});

test("malformed or failing output returns default shapes without throwing", async () => {
  const { collector } = collectorWith(() => {
    throw new Error("ssh down");
  });
  assert.deepEqual(await collector.collectCpu(), collector._defaultCpu());
  assert.deepEqual(await collector.collectRam(), collector._defaultRam());
  assert.deepEqual(await collector.collectStorage(), []);
  assert.deepEqual(await collector.collectNetwork(), collector._defaultNetwork());
  assert.deepEqual(await collector.collectUnifiedMemory(), collector._defaultUnifiedMemory());
  const gpu = await collector.collectGpu();
  assert.equal(gpu.usage, 0);
  assert.equal(await collector.detectHardware(), null);
});

test("detectHardware names the real Mac", async () => {
  const { collector } = collectorWith(() => fx("sysctl.txt"));
  const hw = await collector.detectHardware();
  assert.equal(hw.device, "Mac (Mac17,15)");
  assert.equal(hw.cpuModel, "Apple M5 Ultra");
  assert.equal(hw.cpuCores, 30);
  assert.equal(hw.totalMemoryGB, 256);
  assert.equal(hw.cudaDriver, null);
});

test("mac snapshot keeps its output when the trailing route guard exits nonzero", async () => {
  const calls = [];
  const exec = async (_spark, cmd, options) => {
    calls.push({ cmd, options });
    return snapshotOutput();
  };
  const collector = new MacSystemCollector(spark, { exec });

  const data = await collector._snapshot();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.allowNonZeroExit, true);
  assert.match(data.df, /System\/Volumes\/Data/);
});

test("Mac GPU availability: memory always, busy and power only with powermetrics", () => {
  assert.deepEqual(macGpuAvailability({ powermetrics: true, temperature: null }), {
    temperature: false, usage: true, powerDraw: true, powerLimit: false, vramUsed: true, vramTotal: true,
  });
  assert.deepEqual(macGpuAvailability({ powermetrics: false, temperature: 61 }), {
    temperature: true, usage: false, powerDraw: false, powerLimit: false, vramUsed: true, vramTotal: true,
  });
});

test("successful SSH readings carry collection provenance and a failed power read expires", async () => {
  const { collectionWasSuccessful } = await import("../SystemCollector.js");
  let fail = false;
  const collector = new MacSystemCollector(spark, { exec: async (_spark, cmd) => {
    if (cmd.startsWith("sudo")) { if (fail) throw new Error("permission refused"); return fx("powermetrics.txt"); }
    return snapshotOutput();
  } });
  assert.equal(collectionWasSuccessful(await collector.collectCpu()), true);
  const first = await collector.collectGpu();
  assert.equal(collectionWasSuccessful(first), true);
  assert.equal(first.powermetricsAvailable, true);
  fail = true;
  const next = await collector.collectGpu();
  assert.equal(next.powermetricsAvailable, false);
  assert.equal(next.metricAvailability.powerDraw, false);
});

test("macThermalThrottling ignores Nominal and Moderate pressure and flags Heavy or worse", () => {
  for (const ok of [null, undefined, "", "Nominal", "nominal", "Moderate", "moderate"]) {
    assert.equal(macThermalThrottling(ok), false, `expected ${String(ok)} not to flag throttling`);
  }
  for (const hot of ["Heavy", "heavy", "Trapping", "Sleeping", "serious", "critical", "slow"]) {
    assert.equal(macThermalThrottling(hot), true, `expected ${hot} to flag throttling`);
  }
});

test("MacSystemCollector does not flag Moderate powermetrics thermal pressure as throttling", async () => {
  const withPressure = (level) => fx("powermetrics-busy.txt").replace(/Current pressure level:\s*\w+/, `Current pressure level: ${level}`);
  const run = async (level) => {
    const collector = new MacSystemCollector(spark, {
      exec: async (_spark, cmd) => (cmd.includes("powermetrics") ? withPressure(level) : snapshotOutput()),
    });
    return collector.collectGpu();
  };

  const moderate = await run("Moderate");
  assert.equal(moderate.thermalPressure, "Moderate");
  assert.equal(moderate.throttle.active, false);
  assert.equal(moderate.throttle.thermal, false);

  const heavy = await run("Heavy");
  assert.equal(heavy.thermalPressure, "Heavy");
  assert.equal(heavy.throttle.active, true);
  assert.equal(heavy.throttle.reason, "thermal");
});

test("MacSystemCollector falls back to unprivileged macmon when sudo powermetrics is unavailable (#529)", async () => {
  const macmonOut = JSON.stringify({
    gpu_usage: [1398, 0.42],
    gpu_power: 18.44,
    cpu_power: 6.26,
    sys_power: 31.82,
    temp: { cpu_temp_avg: 51.3, gpu_temp_avg: 49.7 },
    soc: { chip_name: "Apple M4 Max" },
  });
  const { collector, calls } = collectorWith((cmd) => {
    if (cmd.includes("powermetrics")) return "";
    if (cmd.includes("macmon")) return macmonOut;
    if (cmd.includes("python3")) return fx("mactemp.json");
    return snapshotOutput();
  });

  const gpu = await collector.collectGpu();
  const cpu = await collector.collectCpu();
  assert.equal(gpu.powermetricsAvailable, true);
  assert.equal(gpu.usage, 42);
  assert.equal(gpu.power.draw, 18.4);
  assert.equal(gpu.power.systemDraw, 31.8);
  assert.equal(gpu.power.systemPowerSource, "macmon", "macmon's own system power estimate, with no floor added");
  assert.equal(gpu.throttle.smClockMHz, 1398);
  assert.equal(gpu.metricAvailability.usage, true);
  assert.equal(gpu.metricAvailability.powerDraw, true);
  assert.equal(gpu.temperature, 52.61, "prefers SMC temperature when available");
  assert.equal(cpu.draw, 6.3);
  assert.equal(cpu.temperatureSource, "smc");
  assert.equal(calls.filter((c) => c.includes("macmon")).length, 1, "GPU and CPU share one macmon sample");
});

test("MacSystemCollector uses macmon temperatures when both powermetrics and SMC probe are unavailable (#529)", async () => {
  const macmonOut = JSON.stringify({
    gpu_usage: [338, 0.05],
    gpu_power: 0.4,
    cpu_power: 1.2,
    sys_power: 9.5,
    temp: { cpu_temp_avg: 44.2, gpu_temp_avg: 41.8 },
  });
  const { collector } = collectorWith((cmd) => {
    if (cmd.includes("powermetrics")) return "";
    if (cmd.includes("macmon")) return macmonOut;
    if (cmd.includes("python3")) return "SPARKDASH_PYTHON3_UNAVAILABLE";
    return snapshotOutput();
  });

  const gpu = await collector.collectGpu();
  const cpu = await collector.collectCpu();
  assert.equal(gpu.temperature, 41.8);
  assert.equal(cpu.temperature, 44.2);
  assert.equal(cpu.temperatureSource, "macmon");
  assert.equal(cpu.draw, 1.2);
});
