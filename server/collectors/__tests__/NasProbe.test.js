/**
 * NasProbe: survey parsing against a real Synology DS423+ capture (serials
 * replaced) and synthetic UGOS / generic Linux / failure shapes.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  NasProbe,
  buildNasMetrics,
  buildSurveyCommand,
  splitSections,
  parseMdstat,
  parsePlatform,
  parseUpsc,
  parseSmartCtlOutput,
  synoHealth,
  baseDisk,
  smartCounters,
  parseBlock,
} from "../NasProbe.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const DSM = fs.readFileSync(path.join(here, "fixtures/nas/dsm-ds423plus.txt"), "utf8");

function dsm() {
  return buildNasMetrics(splitSections(DSM), { now: 1 });
}

test("DSM: platform identity from VERSION and the hardware model", () => {
  assert.deepEqual(dsm().platform, { vendor: "synology", model: "DS423+", os: "DSM 7.4.1-90080 Update 2" });
});

test("DSM: drives come from /run/synostorage with bay labels, in bay order", () => {
  const { drives } = dsm();
  assert.deepEqual(
    drives.map((d) => [d.slot, d.device, d.kind]),
    [
      ["Drive 1", "sata2", "hdd"],
      ["Drive 2", "sata3", "hdd"],
      ["Drive 3", "sata1", "hdd"],
      ["M.2 Drive 1", "nvme0n1", "nvme"],
      ["M.2 Drive 2", "nvme1n1", "nvme"],
    ]
  );
  const hdd = drives[2];
  assert.equal(hdd.model, "ST4000VN006-3CW104");
  assert.equal(hdd.vendor, "Seagate");
  assert.equal(hdd.firmware, "SC60");
  assert.equal(hdd.temperatureC, 31);
  assert.equal(hdd.temperatureSource, "dsm");
  assert.equal(hdd.health, "ok");
  assert.equal(hdd.capacityBytes, 4000787030016);
  assert.equal(hdd.smart.powerOnHours, 12060);
  assert.equal(hdd.smart.reallocatedSectors, 0);
  assert.equal(hdd.smart.pendingSectors, 0);
  assert.ok(hdd.attributes.length > 20);
  assert.deepEqual(hdd.arrays, ["md2", "md1", "md0"]);
});

test("DSM: NVMe keeps remaining life, an unknown vendor stays null, no invented SMART table", () => {
  const nvme = dsm().drives.find((d) => d.device === "nvme0n1");
  assert.equal(nvme.remainingLifePct, 97);
  assert.equal(nvme.vendor, null);
  assert.equal(nvme.smart, null);
  assert.equal(nvme.attributes, null);
  assert.equal(nvme.temperatureC, 50);
});

test("DSM: arrays get roles; system/swap empty bays are not degraded", () => {
  const arrays = Object.fromEntries(dsm().arrays.map((a) => [a.name, a]));
  assert.equal(arrays.md2.role, "data");
  assert.equal(arrays.md2.level, "raid5");
  assert.equal(arrays.md2.degraded, false);
  assert.equal(arrays.md3.role, "cache");
  assert.equal(arrays.md3.level, "raid0");
  assert.equal(arrays.md0.role, "system");
  assert.equal(arrays.md0.slotMap, "UUU_");
  assert.equal(arrays.md0.degraded, false);
  assert.equal(arrays.md1.role, "swap");
  assert.equal(arrays.md1.degraded, false);
});

test("DSM: volume and UPS", () => {
  const { volumes, ups } = dsm();
  assert.deepEqual(volumes, [{ device: "/dev/mapper/cachedev_0", path: "/volume1", status: "normal", building: false, ssdCache: true }]);
  assert.equal(ups.status, "OL");
  assert.equal(ups.onBattery, false);
  assert.equal(ups.chargePct, 100);
  assert.equal(ups.nominalW, 330);
  assert.equal(ups.powerSource, "estimated");
  assert.equal(ups.powerW, Math.round((ups.loadPct / 100) * 330));
});

test("disabledDevices hides a drive by device or bay label", () => {
  const m = buildNasMetrics(splitSections(DSM), { disabled: ["nvme1n1", "Drive 1"] });
  assert.deepEqual(m.drives.map((d) => d.device), ["sata3", "sata1", "nvme0n1"]);
});

test("mdstat: a degraded RAID5 rebuilding onto a new disk", () => {
  const [a] = parseMdstat(`Personalities : [raid5]
md2 : active raid5 sdd3[3] sdb3[1] sda3[0](F)
      7792588416 blocks super 1.2 level 5, 64k chunk, algorithm 2 [3/2] [_UU]
      [=>...................]  recovery =  8.5% (331234/3896294208) finish=312.4min speed=118934K/sec
`);
  assert.equal(a.level, "raid5");
  assert.equal(a.slotsUp, 2);
  assert.equal(a.slotMap, "_UU");
  assert.deepEqual(a.members.map((m) => [m.device, m.state]), [["sdd", "active"], ["sdb", "active"], ["sda", "faulty"]]);
  assert.deepEqual(a.sync, { action: "recovery", progressPct: 8.5, etaMinutes: 312.4, speedKBps: 118934, pending: false });
  const built = buildNasMetrics({ PLATFORM: "", MDSTAT: `md2 : active raid5 sdd3[3] sdb3[1] sda3[0](F)\n      100 blocks [3/2] [_UU]\n` });
  assert.equal(built.arrays[0].degraded, true);
  assert.equal(built.arrays[0].role, "data");
});

test("mdstat: a scrub and a delayed resync", () => {
  const arrays = parseMdstat(`md0 : active raid1 sdb1[1] sda1[0]
      100 blocks [2/2] [UU]
      [==>..]  check = 41.0% (1/2) finish=10.0min speed=1000K/sec
md1 : active raid1 sdb2[1] sda2[0]
      100 blocks [2/2] [UU]
        resync=DELAYED
`);
  assert.equal(arrays[0].sync.action, "check");
  assert.equal(arrays[0].sync.progressPct, 41);
  assert.equal(arrays[1].sync.pending, true);
});

test("baseDisk maps partitions to whole disks", () => {
  assert.equal(baseDisk("sata3p3"), "sata3");
  assert.equal(baseDisk("nvme0n1p1"), "nvme0n1");
  assert.equal(baseDisk("sdb3"), "sdb");
  assert.equal(baseDisk("sdaa1"), "sdaa");
});

test("platform: UGOS Pro and generic Linux from os-release", () => {
  assert.deepEqual(parsePlatform('os_NAME="UGOS Pro"\nos_PRETTY_NAME="UGOS Pro 1.3.0"\nhw_version=""'), {
    vendor: "ugreen",
    model: null,
    os: "UGOS Pro 1.3.0",
  });
  assert.deepEqual(parsePlatform('hw_version=""\nos_PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"'), {
    vendor: "generic",
    model: null,
    os: "Debian GNU/Linux 12 (bookworm)",
  });
});

test("synoHealth: a non-normal DSM status is a warning, a failing SMART verdict is failing", () => {
  assert.deepEqual(synoHealth({ smart: "normal", unc_status: "normal" }), { level: "ok", reasons: [] });
  assert.deepEqual(synoHealth({ smart: "normal", bad_sec_ct: "8" }), { level: "warning", reasons: ["bad_sectors:8"] });
  assert.equal(synoHealth({ smart: "failing" }).level, "failing");
  assert.equal(synoHealth({ smart: "normal", unc_status: "abnormal" }).level, "failing");
  assert.equal(synoHealth({}).level, null);
});

test("upsc: on battery with a reported real power", () => {
  const ups = parseUpsc("ups=eaton@10.0.0.5\nups.status: OB DISCHRG LB\nups.realpower: 140\nbattery.charge: 18\nbattery.runtime: 240\n");
  assert.equal(ups.name, "eaton@10.0.0.5");
  assert.equal(ups.onBattery, true);
  assert.equal(ups.lowBattery, true);
  assert.equal(ups.powerW, 140);
  assert.equal(ups.powerSource, "reported");
  assert.equal(parseUpsc("ups=x\nInit SSL without certificate database\n"), null);
});

test("smartctl: ATA attributes and NVMe health", () => {
  const ata = parseSmartCtlOutput(`Device Model:     WDC WD40EFRX-68N32N0
Serial Number:    WD-XYZ
Firmware Version: 82.00A82
SMART overall-health self-assessment test result: PASSED
  5 Reallocated_Sector_Ct   0x0033   200   200   140    Pre-fail  Always       -       0
  9 Power_On_Hours          0x0032   051   051   000    Old_age   Always       -       35872
194 Temperature_Celsius     0x0022   117   103   000    Old_age   Always       -       33
197 Current_Pending_Sector  0x0032   200   200   000    Old_age   Always       -       2
`);
  assert.equal(ata.model, "WDC WD40EFRX-68N32N0");
  assert.equal(ata.health, "ok");
  assert.equal(ata.temperatureC, 33);
  assert.equal(ata.attrs.find((a) => a.id === 197).raw, "2");
  const nvme = parseSmartCtlOutput(`Model Number: Samsung SSD 990 PRO 2TB
SMART overall-health self-assessment test result: PASSED
SMART/Health Information (NVMe Log 0x02)
Critical Warning:                   0x00
Temperature:                        41 Celsius
Percentage Used:                    3%
Power On Hours:                     1,234
Media and Data Integrity Errors:    0
`);
  assert.equal(nvme.temperatureC, 41);
  assert.deepEqual(nvme.nvme, { percentageUsed: 3, powerOnHours: 1234, powerCycles: null, mediaErrors: 0, criticalWarning: 0 });
});

test("survey command interpolates only a validated UPS name", () => {
  assert.match(buildSurveyCommand({ upsName: "ups@nas.local" }), /upsc 'ups@nas\.local'/);
  const unsafe = buildSurveyCommand({ upsName: "ups'; rm -rf /" });
  assert.doesNotMatch(unsafe, /rm -rf/);
  assert.match(unsafe, /upsc -l/);
  assert.doesNotMatch(buildSurveyCommand({ upsMonitoring: false }), /upsc/);
});

function genericSurvey() {
  return [
    "@@PLATFORM",
    'hw_version=""',
    'os_PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
    "@@MDSTAT",
    "@@MDSYS",
    "@@VOLUMES",
    "@@DMMAP",
    "@@SYNODISKS",
    "@@BLOCK",
    "sda\t7814037168\t1\tWDC WD40EFRX-68N\tWD-AAA",
    "nvme0n1\t1000215216\t0\tSamsung SSD 990\tS6Z",
    "@@HWMON",
    "sda 34000",
    "@@SMARTCTL",
    "yes",
    "@@UPS",
    "@@END",
  ].join("\n");
}

test("generic Linux: hwmon temperature, smartctl verdicts, and smartctl remembered once denied", async () => {
  const calls = [];
  let denied = false;
  const exec = async (_spark, cmd) => {
    calls.push(cmd);
    if (cmd.includes("@@PLATFORM")) return genericSurvey();
    if (denied) return "@@DSDA\nsmartctl: Permission denied\n@@DNVME0N1\nPermission denied\n@@END";
    return "@@DSDA\nSMART overall-health self-assessment test result: PASSED\n@@DNVME0N1\nSMART overall-health self-assessment test result: FAILED!\nSMART/Health Information\nPercentage Used: 20%\n@@END";
  };
  const probe = new NasProbe({ id: "n", kind: "nas", nas: {} }, { exec });
  const first = await probe.probe();
  const sda = first.drives.find((d) => d.device === "sda");
  assert.equal(sda.kind, "hdd");
  assert.equal(sda.temperatureC, 34);
  assert.equal(sda.temperatureSource, "hwmon");
  assert.equal(sda.health, "ok");
  const nvme = first.drives.find((d) => d.device === "nvme0n1");
  assert.equal(nvme.health, "failing");
  assert.equal(nvme.remainingLifePct, 80);
  // smartctl answers with -n standby so an idle disk is not spun up.
  assert.match(calls[1], /-n standby/);

  const fresh = new NasProbe({ id: "n", kind: "nas", nas: {} }, { exec });
  denied = true;
  await fresh.probe();
  await fresh.probe();
  assert.equal(calls.filter((c) => c.includes("smartctl -i")).length, 2, "second probe of the denied unit asks smartctl no more");
});

test("smartctl is skipped when disabled in the unit options", async () => {
  const calls = [];
  const exec = async (_spark, cmd) => {
    calls.push(cmd);
    return genericSurvey();
  };
  const probe = new NasProbe({ id: "n", kind: "nas", nas: { smartctl: false } }, { exec });
  const out = await probe.probe();
  assert.equal(calls.length, 1);
  assert.equal(out.drives.find((d) => d.device === "sda").health, null);
});

test("a failed or truncated survey resolves null so the caller keeps its last reading", async () => {
  const boom = new NasProbe({ id: "n", kind: "nas" }, { exec: async () => { throw new Error("ssh: connect timed out"); } });
  assert.equal(await boom.probe(), null);
  assert.match(boom.error, /timed out/);
  const cut = new NasProbe({ id: "n", kind: "nas" }, { exec: async () => "@@PLATFORM\nmajorversion=7\n@@MDSTAT\n" });
  assert.equal(await cut.probe(), null);
});

// ─── Review regressions ───────────────────────────────────────────────────

test("mdstat: a broken raid0 stays broken even when sysfs says clean", () => {
  const m = buildNasMetrics({
    PLATFORM: "",
    MDSTAT: "md5 : active broken raid0 sdb1[1] sda1[0]\n      100 blocks super 1.2 64k chunks\n",
    MDSYS: "md5|idle|clean|",
  });
  assert.equal(m.arrays[0].state, "broken");
  assert.equal(m.arrays[0].level, "raid0");
  assert.equal(m.arrays[0].degraded, true);
});

test("mdstat: stacked member flags and a failed spare with every raid disk up", () => {
  const [a] = parseMdstat("md2 : active raid1 sdc1[2](W)(F) sdb1[1] sda1[0]\n      100 blocks [2/2] [UU]\n");
  assert.deepEqual(a.members.map((m) => [m.device, m.state]), [["sdc", "faulty"], ["sdb", "active"], ["sda", "active"]]);
  const built = buildNasMetrics({ PLATFORM: "", MDSTAT: "md2 : active raid1 sdc1[2](F) sdb1[1] sda1[0]\n      100 blocks [2/2] [UU]\n" });
  assert.equal(built.arrays[0].degraded, false, "a failed spare is not lost redundancy");
});

test("DSM: a system array missing an installed data drive is degraded", () => {
  const sections = splitSections(DSM);
  sections.MDSTAT = sections.MDSTAT.replace(/^md0 : active raid1 .*$/m, "md0 : active raid1 sata3p1[0] sata2p1[2]");
  const md0 = buildNasMetrics(sections).arrays.find((a) => a.name === "md0");
  assert.equal(md0.role, "system");
  assert.equal(md0.degraded, true);
});

test("DSM: a cachedev volume without a cache array is not claimed to be SSD-cached", () => {
  const sections = splitSections(DSM);
  sections.MDSYS = sections.MDSYS.replace(/shared_cache[^,\n]*,?/g, "");
  const m = buildNasMetrics(sections);
  assert.equal(m.arrays.some((a) => a.role === "cache"), false);
  // The dm map shows what sits under the volume; no cache array there means no SSD cache.
  assert.equal(m.volumes[0].ssdCache, false);
  delete sections.DMMAP;
  assert.equal(buildNasMetrics(sections).volumes[0].ssdCache, null, "without a dm map it is unknown");
  assert.equal(dsm().volumes[0].ssdCache, true);
});

test("DSM: the SSD-cache tag follows the device-mapper stack of each volume", () => {
  const sections = splitSections(DSM);
  sections.VOLUMES += "\n/dev/mapper/cachedev_1 /volume2 normal not-building loc-internal cnr-internal";
  sections.DMMAP += "\ndm-5\tvg2-volume_2\tmd4 \ndm-6\tcachedev_1\tdm-5 ";
  const vols = buildNasMetrics(sections).volumes;
  assert.equal(vols.find((v) => v.path === "/volume1").ssdCache, true);
  assert.equal(vols.find((v) => v.path === "/volume2").ssdCache, false);
});

test("DSM: direct cachedev wrappers leave both RAID5 arrays classified as data", () => {
  const { arrays, volumes } = buildNasMetrics({
    PLATFORM: 'productversion="7.4.1"\nhw_version="RS820+"',
    MDSTAT: [
      "md3 : active raid5 sdea3[0] sdeb3[1] sdec3[2]",
      "      3897385088 blocks [3/3] [UUU]",
      "md2 : active raid5 sda3[0] sdb3[1] sdc3[2]",
      "      3897385088 blocks [3/3] [UUU]",
    ].join("\n"),
    MDSYS: "md3|idle|clean|cachedev_0\nmd2|idle|clean|cachedev_1",
    VOLUMES: "/dev/mapper/cachedev_1 /volume1 normal not-building\n/dev/mapper/cachedev_0 /volume2 normal not-building",
    DMMAP: "dm-0\tcachedev_0\tmd3\ndm-1\tcachedev_1\tmd2",
  });
  assert.deepEqual(arrays.map(({ name, role, slotsUp }) => [name, role, slotsUp]), [
    ["md3", "data", 3],
    ["md2", "data", 3],
  ]);
  assert.deepEqual(volumes.map(({ path, ssdCache }) => [path, ssdCache]), [
    ["/volume1", false],
    ["/volume2", false],
  ]);
});

test("DSM: an unresolved volume does not inherit another volume's SSD cache", () => {
  const sections = splitSections(DSM);
  sections.VOLUMES += "\n/dev/mapper/cachedev_1 /volume2 normal not-building";
  for (const missing of ["", "\ndm-5\tcachedev_1\tdm-6"]) {
    const { volumes } = buildNasMetrics({ ...sections, DMMAP: sections.DMMAP + missing });
    assert.equal(volumes.find((v) => v.path === "/volume1").ssdCache, true);
    assert.equal(volumes.find((v) => v.path === "/volume2").ssdCache, null);
  }
});

test("upsc: the first UPS that answers wins; OFF and BYPASS are flagged", () => {
  const ups = parseUpsc("ups=dead\nError: Driver not connected\nups=apc\nups.status: OL BYPASS\nbattery.charge: 90\n");
  assert.equal(ups.name, "apc");
  assert.equal(ups.bypass, true);
  assert.equal(ups.offline, false);
  assert.equal(parseUpsc("ups=apc\nups.status: OFF\n").offline, true);
});

test("survey command rejects a UPS name that upsc would read as an option", () => {
  assert.doesNotMatch(buildSurveyCommand({ upsName: "-h" }), /upsc '-h'/);
});

test("power-on hours follow the attribute's unit", () => {
  const minutes = parseSmartCtlOutput("  9 Power_On_Minutes        0x0032   099   099   000    Old_age   Always       -       7200\n");
  assert.equal(smartCounters(minutes.attrs).powerOnHours, 120);
  const unknown = parseSmartCtlOutput("  9 Unknown_Attribute       0x0032   099   099   000    Old_age   Always       -       7200\n");
  assert.equal(smartCounters(unknown.attrs).powerOnHours, null);
});

test("a survey missing a section is rejected, not reported as an empty NAS", async () => {
  const probe = new NasProbe({ id: "n", kind: "nas" }, { exec: async () => "@@END\n" });
  assert.equal(await probe.probe(), null);
  assert.match(probe.error, /incomplete/);
});

test("a survey with its section headers out of order is rejected", async () => {
  const names = ["PLATFORM", "MDSTAT", "MDSYS", "VOLUMES", "DMMAP", "SYNODISKS", "BLOCK", "HWMON", "SMARTCTL", "UPS", "END"];
  const reversed = [...names].reverse().map((n) => `@@${n}`).join("\n");
  const probe = new NasProbe({ id: "n", kind: "nas" }, { exec: async () => `${reversed}\n` });
  assert.equal(await probe.probe(), null);
  assert.match(probe.error, /section order/);
});

test("smartctl is asked only about drives without a platform verdict, with bounded NVMe reads", async () => {
  const calls = [];
  const survey = genericSurvey().replace("@@SYNODISKS", "@@SYNODISKS\nsda\tid\t1\nsda\tsmart\tnormal");
  const exec = async (_spark, cmd, opts) => {
    calls.push({ cmd, opts });
    return cmd.includes("@@PLATFORM") ? survey : "@@DNVME0N1\nSMART overall-health self-assessment test result: PASSED\n@@END";
  };
  const out = await new NasProbe({ id: "n", kind: "nas", nas: {} }, { exec }).probe();
  assert.doesNotMatch(calls[1].cmd, /\/dev\/sda/);
  assert.match(calls[1].cmd, /-d nvme "\/dev\/nvme0n1"/);
  assert.match(calls[1].cmd, /export PATH=/);
  assert.ok(calls[1].opts.timeoutMs >= 6000);
  assert.equal(out.drives.find((d) => d.device === "sda").health, "ok");
  assert.equal(out.drives.find((d) => d.device === "nvme0n1").health, "ok");
});

test("a malformed SMART table loses only that drive's attributes", () => {
  const sections = splitSections(DSM);
  sections.SYNODISKS = sections.SYNODISKS.replace(/^sata1\tsmart_attrs\t.*$/m, 'sata1\tsmart_attrs\t[["9",{"x":1},"1","1","1","1",0], null, 5]');
  const m = buildNasMetrics(sections);
  assert.equal(m.drives.find((d) => d.device === "sata1").attributes, null);
  assert.ok(m.drives.find((d) => d.device === "sata2").attributes.length > 20);
});

test("generic Linux: udev serial and firmware columns are read, and tiny devices are not drives", () => {
  const block = parseBlock(
    ["sda\t2097152\t1\tVDISK-HDD \tVMDISK0001\t2.5+", "vdb\t1800\t1\t\t\t", "sdz\t0\t1\t\t\t"].join("\n")
  );
  assert.deepEqual([...block.keys()], ["sda"]);
  assert.equal(block.get("sda").serial, "VMDISK0001");
  assert.equal(block.get("sda").firmware, "2.5+");
  // The older five-column shape still parses.
  assert.equal(parseBlock("sdb\t2097152\t0\tSSD\tSER2").get("sdb").firmware, null);
});
