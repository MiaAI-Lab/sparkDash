/**
 * NasProbe: survey parsing against real Synology DS423+ and QNAP TS-832PX
 * captures (serials and other identifiers replaced) and synthetic UGOS /
 * generic Linux / failure shapes.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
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
  parseQnapDisks,
  parseQnapVolumes,
} from "../NasProbe.js";
import { HealthEvaluator } from "../../health/HealthEvaluator.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const DSM = fs.readFileSync(path.join(here, "fixtures/nas/dsm-ds423plus.txt"), "utf8");
const QTS = fs.readFileSync(path.join(here, "fixtures/nas/qts-ts832px.txt"), "utf8");
const hasSh = spawnSync("sh", ["-c", "true"]).error == null;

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
    "@@QNAPDISKS",
    "@@QNAPVOLUMES",
    "@@QNAPMOUNTS",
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
  const names = ["PLATFORM", "MDSTAT", "MDSYS", "VOLUMES", "DMMAP", "SYNODISKS", "QNAPDISKS", "QNAPVOLUMES", "QNAPMOUNTS", "BLOCK", "HWMON", "SMARTCTL", "UPS", "END"];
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

// ─── QNAP QTS: a real TS-832PX capture, read by a non-root user. Anything else is marked synthetic. ───
function qts() {
  return buildNasMetrics(splitSections(QTS), { now: 1 });
}

const nasFindings = (nas) => new HealthEvaluator().evaluate({ nas, nasThresholds: null });

test("QTS: platform identity from getsysinfo and os-release", () => {
  assert.deepEqual(qts().platform, { vendor: "qnap", model: "TS-832PX", os: "QTS 5.2.11 (20261114)" });
  // Either source alone identifies a QNAP: the os-release name or id, or a getsysinfo model.
  assert.deepEqual(parsePlatform('os_NAME="QTS"\nos_PRETTY_NAME="QTS 5.1.0"'), { vendor: "qnap", model: null, os: "QTS 5.1.0" });
  assert.equal(parsePlatform("os_ID=qts").vendor, "qnap");
  assert.deepEqual(parsePlatform('qnap_model="TS-453D"'), { vendor: "qnap", model: "TS-453D", os: null });
  // An empty model, or qts inside another word, is not QTS.
  assert.equal(parsePlatform('qnap_model=""\nos_NAME="Debian GNU/Linux"').vendor, "generic");
  assert.equal(parsePlatform("os_ID=xqts").vendor, "generic");
  assert.equal(parsePlatform("os_ID=qtsx").vendor, "generic");
});

test("QTS: drives take bay, vendor, model, serial and firmware from the enclosure record, in bay order", () => {
  const { drives } = qts();
  assert.deepEqual(
    drives.map((d) => [d.slot, d.device, d.kind]),
    [
      ["Disk 3", "sdf", "hdd"],
      ["Disk 4", "sde", "hdd"],
      ["Disk 5", "sdd", "hdd"],
      ["Disk 6", "sdc", "hdd"],
      ["Disk 8", "sda", "hdd"],
    ]
  );
  const disk = drives[0];
  assert.equal(disk.vendor, "WDC");
  // sysfs cuts the model to 16 characters and the firmware to 4; the enclosure record has both in full.
  assert.equal(disk.model, "WD202KFGX-68CKWN0");
  assert.equal(disk.firmware, "83.00A83");
  assert.equal(disk.serial, "QTSSERIAL03");
  assert.equal(disk.capacityBytes, 39063650304 * 512);
  assert.deepEqual(disk.arrays, ["md1", "md322", "md256", "md13", "md9"]);
});

test("QTS: the enclosure record gives no temperature or health; with no drivetemp row both stay unknown", () => {
  for (const d of qts().drives) {
    assert.equal(d.temperatureC, null);
    assert.equal(d.temperatureSource, null);
    assert.equal(d.health, null);
    assert.equal(d.healthSource, null);
    assert.equal(d.smart, null);
  }
});

test("QTS: the enclosure record and /sys/block each add drives; only the NAS's own SATA bays get a label", () => {
  const sections = splitSections(QTS);
  // Synthetic edits of the capture: sda keeps its record but loses its /sys/block row; sdg has a
  // row and no record, as a drive outside enclosure_0.conf would.
  sections.BLOCK = `${sections.BLOCK.replace(/^sda\t.*\n/m, "")}\nsdg\t39063650304\t1\tWD202KFGX-68CKWN \t\t83.0`;
  const { drives } = buildNasMetrics(sections);
  const sda = drives.find((d) => d.device === "sda");
  assert.equal(sda.slot, "Disk 8");
  assert.equal(sda.model, "WD202KFGX-68CKWN0");
  assert.equal(sda.capacityBytes, null);
  assert.equal(drives.at(-1).device, "sdg");
  assert.equal(drives.at(-1).slot, null);

  // Synthetic: no NVMe record has been captured, so an NVMe drive is left without a label.
  const records = ["[PhysicalDisk_1]", "pd_sys_name = /dev/sda", "[PhysicalDisk_9]", "pd_sys_name = /dev/nvme0n1"].join("\n");
  assert.deepEqual(
    buildNasMetrics({ QNAPDISKS: records }).drives.map((d) => [d.device, d.slot]),
    [
      ["sda", "Disk 1"],
      ["nvme0n1", null],
    ]
  );
});

test("QTS: a field the enclosure record lacks falls back to /sys/block, and bays sort by number (synthetic)", () => {
  const nas = buildNasMetrics({
    QNAPDISKS: ["[PhysicalDisk_12]", "pd_sys_name = /dev/sdl", "[PhysicalDisk_3]", "pd_sys_name = /dev/sdc", "model = REC MODEL", "serial_no = RECSERIAL", "revision = REC1"].join("\n"),
    BLOCK: "sdl\t7814037168\t1\tSYS MODEL\tSYSSERIAL\tSYS1\nsdc\t7814037168\t1\tSYS MODEL\tSYSSERIAL\tSYS1",
  });
  assert.deepEqual(
    nas.drives.map((d) => [d.slot, d.device, d.model, d.serial, d.firmware]),
    [
      ["Disk 3", "sdc", "REC MODEL", "RECSERIAL", "REC1"],
      ["Disk 12", "sdl", "SYS MODEL", "SYSSERIAL", "SYS1"],
    ]
  );
});

test("QTS: enclosure records without a usable kernel name or port are skipped (synthetic)", () => {
  const disks = parseQnapDisks(
    [
      "stray = before any section",
      "[Index]",
      "pd_bitmap = 0x6",
      "[PhysicalDisk_1]",
      "pd_sys_name = /dev/sda",
      "model = A",
      "[PhysicalDisk_2]",
      "pd_sys_name = ",
      "[PhysicalDisk_3]",
      "pd_sys_name = /dev/sd c",
      "[PhysicalDisk_4]",
      "pd_sys_name = /dev/../etc",
      "[PhysicalDisk_1234]",
      "pd_sys_name = /dev/sdb",
      "[Enclosure]",
      "pd_sys_name = /dev/sdz",
    ].join("\n")
  );
  assert.deepEqual([...disks.keys()], ["sda"]);
  assert.deepEqual(disks.get("sda"), { port: 1, vendor: null, model: "A", serial: null, firmware: null });
});

test("QTS: the system and swap arrays get roles, and their unused slots are not degraded", () => {
  const arrays = Object.fromEntries(qts().arrays.map((a) => [a.name, a]));
  assert.equal(arrays.md1.role, "data");
  assert.equal(arrays.md1.level, "raid6");
  assert.equal(arrays.md1.degraded, false);
  assert.equal(arrays.md1.slotMap, "UUUUU");
  assert.deepEqual(arrays.md1.sync, { action: "resync", progressPct: 65.7, etaMinutes: 592.5, speedKBps: 188112, pending: false });
  // md9 and md13 are 128-slot mirrors over every installed drive: no degraded verdict from the
  // 123 unused slots, and no slot total or slot map, since those slots are not bays.
  for (const name of ["md9", "md13"]) {
    assert.equal(arrays[name].role, "system");
    assert.equal(arrays[name].slotsUp, 5);
    assert.equal(arrays[name].slotsTotal, null);
    assert.equal(arrays[name].slotMap, null);
    assert.equal(arrays[name].degraded, false);
  }
  // Swap is a two-disk mirror; the other drives are spares.
  for (const name of ["md256", "md322"]) {
    assert.equal(arrays[name].role, "swap");
    assert.equal(arrays[name].slotMap, "UU");
    assert.deepEqual(arrays[name].members.map((m) => m.state), ["spare", "spare", "spare", "active", "active"]);
    assert.equal(arrays[name].degraded, false);
  }
});

test("QTS: a system array missing an installed data drive is degraded, without a slot count", () => {
  const sections = splitSections(QTS);
  sections.MDSTAT = sections.MDSTAT.replace(/^md9 : active raid1 .*$/m, "md9 : active raid1 sdf1[0] sdc1[3] sdd1[2] sde1[1]");
  const nas = buildNasMetrics(sections);
  const md9 = nas.arrays.find((a) => a.name === "md9");
  assert.deepEqual(md9.members.map((m) => m.device), ["sdf", "sdc", "sdd", "sde"]);
  assert.equal(md9.degraded, true);
  assert.equal(nas.arrays.find((a) => a.name === "md13").degraded, false);
  const [finding] = nasFindings(nas);
  assert.equal(finding.severity, "critical");
  assert.match(finding.detail, /^md9 \(raid1\) is degraded: missing a disk/);
  // With no bay record to go by, every data drive is expected in the system arrays, as on DSM:
  // an unreadable record must not turn the check off.
  sections.QNAPDISKS = "";
  assert.equal(buildNasMetrics(sections).arrays.find((a) => a.name === "md9").degraded, true);
});

test("QTS: only the NAS's own bays must be in the system arrays (synthetic)", () => {
  const sections = splitSections(QTS);
  // sdg and sdh stand for data drives outside enclosure_0.conf: no such unit has been captured.
  sections.MDSTAT = `md2 : active raid1 sdh3[1] sdg3[0]\n      100 blocks super 1.0 [2/2] [UU]\n${sections.MDSTAT}`;
  const arrays = Object.fromEntries(buildNasMetrics(sections).arrays.map((a) => [a.name, a]));
  assert.equal(arrays.md2.role, "data");
  assert.equal(arrays.md9.degraded, false);
  assert.equal(arrays.md13.degraded, false);
});

test("QTS: a swap mirror is not degraded by its slot count (synthetic)", () => {
  const sections = splitSections(QTS);
  sections.MDSTAT = sections.MDSTAT.replace("6702656 blocks super 1.0 [2/2] [UU]", "6702656 blocks super 1.0 [2/1] [U_]");
  const md322 = buildNasMetrics(sections).arrays.find((a) => a.name === "md322");
  assert.equal(md322.slotMap, "U_");
  assert.equal(md322.degraded, false);
  // A one-drive layout, assuming QTS still builds two-slot swap mirrors there (not captured).
  // md321 is not on the tested unit either: it is taken for swap from a report of another model.
  const single = buildNasMetrics({
    PLATFORM: 'os_NAME="QTS"',
    QNAPDISKS: "[PhysicalDisk_1]\npd_sys_name = /dev/sda",
    MDSTAT: [
      "md1 : active raid1 sda3[0]",
      "      100 blocks super 1.0 [1/1] [U]",
      "md321 : active raid1 sda5[0]",
      "      100 blocks super 1.0 [2/1] [U_]",
      "md256 : active raid1 sda2[0]",
      "      100 blocks super 1.0 [2/1] [U_]",
      "md13 : active raid1 sda4[0]",
      "      100 blocks super 1.0 [24/1] [U_______________________]",
      "md9 : active raid1 sda1[0]",
      "      100 blocks super 1.0 [24/1] [U_______________________]",
    ].join("\n"),
  });
  assert.deepEqual(single.arrays.map((a) => [a.name, a.role, a.degraded]), [
    ["md1", "data", false],
    ["md321", "swap", false],
    ["md256", "swap", false],
    ["md13", "system", false],
    ["md9", "system", false],
  ]);
  assert.deepEqual(nasFindings(single), []);
  // An explicit failure state still counts.
  sections.MDSTAT = sections.MDSTAT.replace(/^md322 : active raid1 /m, "md322 : inactive ");
  assert.equal(buildNasMetrics(sections).arrays.find((a) => a.name === "md322").degraded, true);
});

test("QTS: a data array stacked straight under cachedevN is not taken for an SSD cache (synthetic)", () => {
  const sections = splitSections(QTS);
  // The capture has LVM between md1 and cachedev1; this layout has not been captured.
  sections.MDSYS = sections.MDSYS.replace(/^md1\|.*$/m, "md1|idle|clean|cachedev1");
  assert.match(sections.MDSYS, /^md1\|idle\|clean\|cachedev1$/m);
  assert.equal(buildNasMetrics(sections).arrays.find((a) => a.name === "md1").role, "data");
});

test("the QTS array rules apply to QTS alone: elsewhere md9 is a data array and DSM's swap keeps its rule", () => {
  const generic = buildNasMetrics({
    PLATFORM: 'os_PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
    MDSTAT: "md9 : active raid1 sdb1[1]\n      100 blocks [2/1] [_U]\n",
  });
  assert.equal(generic.arrays[0].role, "data");
  assert.equal(generic.arrays[0].degraded, true);
  assert.equal(generic.arrays[0].slotsTotal, 2);
  assert.equal(generic.arrays[0].slotMap, "_U");
  // DSM: the swap array missing an installed data drive is still degraded.
  const sections = splitSections(DSM);
  sections.MDSTAT = sections.MDSTAT.replace(/^md1 : active raid1 .*$/m, "md1 : active raid1 sata3p2[0] sata2p2[2]");
  const md1 = buildNasMetrics(sections).arrays.find((a) => a.name === "md1");
  assert.equal(md1.role, "swap");
  assert.equal(md1.degraded, true);
});

test("QTS: health raises the resync as a warning, not the system arrays as a critical failure", () => {
  const findings = nasFindings(qts());
  assert.deepEqual(findings.map((f) => [f.id, f.severity]), [["nas-array", "warn"]]);
  assert.match(findings[0].detail, /^md1 \(raid6\) is running resync: 65\.7% done/);
  assert.doesNotMatch(findings[0].detail, /md9|md13/);
});

test("QTS: volumes come from volume.conf, with their mount point from /proc/mounts", () => {
  assert.deepEqual(qts().volumes, [
    { device: "/dev/mapper/cachedev1", path: "/share/CACHEDEV1_DATA", status: "normal", building: false, ssdCache: false },
  ]);
});

test("QTS: a volume over a degraded array is not called normal (synthetic)", () => {
  const degraded = () => {
    const sections = splitSections(QTS);
    sections.MDSTAT = sections.MDSTAT.replace("level 6, 512k chunk, algorithm 2 [5/5] [UUUUU]", "level 6, 512k chunk, algorithm 2 [5/4] [UUUU_]");
    return sections;
  };
  const both = buildNasMetrics(degraded());
  assert.equal(both.arrays.find((a) => a.name === "md1").degraded, true);
  assert.equal(both.volumes[0].status, "");
  // The array is found through the device-mapper stack alone, and through volume.conf's raidName alone.
  const byStack = degraded();
  byStack.QNAPVOLUMES = byStack.QNAPVOLUMES.replace(/^raidName = .*\n/m, "");
  assert.equal(buildNasMetrics(byStack).volumes[0].status, "");
  const byName = degraded();
  byName.DMMAP = "";
  assert.equal(buildNasMetrics(byName).volumes[0].status, "");
});

test("QTS: a volume is normal only at status 0 with a mount point; each flag is read from its own key (synthetic)", () => {
  const conf = [
    "[Global]",
    "volBitmap = 0x1e",
    "[VOL_1]",
    "raidName = /dev/md1",
    "mappingName = /dev/mapper/cachedev1",
    "ssdCache = yes",
    "creating = no",
    "status = -3", // a made-up value: only 0 has been seen
    "[VOL_2]",
    "mappingName = /dev/mapper/cachedev2",
    "ssdCache = no",
    "creating = yes",
    "status = 0",
    "[VOL_3]",
    "mappingName = /dev/mapper/cachedev3",
    "status = 0",
    "[VOL_4]",
    "mappingName = /dev/mapper/cachedev4",
    "status = ",
    "[VOL_5]",
    "volName = no mapper device",
    "[VOL_6]",
    "mappingName = /dev/mapper/cachedev1",
    "status = 0",
    "[VOL_x]",
    "mappingName = /dev/mapper/cachedev9",
  ].join("\n");
  const mounts = [
    "/dev/mapper/cachedev1 /share/CACHEDEV1_DATA",
    "/dev/mapper/cachedev3 /share/CACHEDEV3_DATA",
    "/dev/mapper/cachedev3 /share/CACHEDEV3_DATA/.snapshot",
    "/dev/mapper/cachedev4 /share/CACHEDEV4_DATA",
    "/dev/md9 /mnt/HDA_ROOT",
  ].join("\n");
  assert.deepEqual(parseQnapVolumes(conf, mounts), [
    { device: "/dev/mapper/cachedev1", path: "/share/CACHEDEV1_DATA", status: "", building: false, ssdCache: true, raidName: "/dev/md1" },
    { device: "/dev/mapper/cachedev2", path: "/dev/mapper/cachedev2", status: "", building: true, ssdCache: false, raidName: null },
    { device: "/dev/mapper/cachedev3", path: "/share/CACHEDEV3_DATA", status: "normal", building: null, ssdCache: null, raidName: null },
    { device: "/dev/mapper/cachedev4", path: "/share/CACHEDEV4_DATA", status: "", building: null, ssdCache: null, raidName: null },
  ]);
  // At most 32 volumes are kept.
  const many = Array.from({ length: 40 }, (_, i) => `[VOL_${i + 1}]\nmappingName = /dev/mapper/cachedev${i + 1}`).join("\n");
  assert.equal(parseQnapVolumes(many, "").length, 32);
  assert.equal(parseQnapVolumes(many, "").at(-1).device, "/dev/mapper/cachedev32");
});

test("QTS: the survey command echoes every section header of the capture, in order", () => {
  const cmd = buildSurveyCommand();
  assert.deepEqual(
    [...cmd.matchAll(/^echo '@@([A-Z]+)'$/gm)].map((m) => m[1]),
    Object.keys(splitSections(QTS))
  );
});

test("QTS: the survey command, run under sh against stand-in files, returns the records whole", { skip: !hasSh }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sparkdash-qts-survey-"));
  try {
    fs.mkdirSync(path.join(root, "etc"));
    fs.mkdirSync(path.join(root, "proc"));
    const captured = splitSections(QTS);
    // No final newline: the header after each file must still start a line.
    fs.writeFileSync(path.join(root, "etc/enclosure_0.conf"), captured.QNAPDISKS.trimEnd());
    fs.writeFileSync(path.join(root, "etc/volume.conf"), captured.QNAPVOLUMES.trimEnd());
    fs.writeFileSync(
      path.join(root, "proc/mounts"),
      ["none / tmpfs rw 0 0", "/dev/md9 /mnt/HDA_ROOT ext3 rw 0 0", "/dev/mapper/cachedev1 /share/CACHEDEV1_DATA ext4 rw 0 0", "backup:/export /share/external/nfs nfs rw 0 0", ""].join("\n")
    );
    const cmd = buildSurveyCommand({ upsMonitoring: false })
      .replaceAll("/etc/enclosure_0.conf", `${root}/etc/enclosure_0.conf`)
      .replaceAll("/etc/volume.conf", `${root}/etc/volume.conf`)
      .replaceAll("/proc/mounts", `${root}/proc/mounts`)
      .replaceAll("/sys/block", `${root}/sys/block`)
      .replaceAll("/sys/class/hwmon", `${root}/sys/class/hwmon`);
    // getsysinfo is a shell function here; only its first line is the model.
    const out = execFileSync("sh", ["-c", `getsysinfo() { echo TS-832PX; echo second line; }\n${cmd}`], { encoding: "utf8" });
    const got = splitSections(out);
    assert.match(got.PLATFORM, /^qnap_model="TS-832PX"$/m);
    assert.equal(parsePlatform(got.PLATFORM).model, "TS-832PX");
    assert.equal(parseQnapDisks(got.QNAPDISKS).size, 5);
    assert.deepEqual(parseQnapDisks(got.QNAPDISKS), parseQnapDisks(captured.QNAPDISKS));
    assert.equal(got.QNAPMOUNTS.trim(), "/dev/md9 /mnt/HDA_ROOT\n/dev/mapper/cachedev1 /share/CACHEDEV1_DATA");
    assert.deepEqual(parseQnapVolumes(got.QNAPVOLUMES, got.QNAPMOUNTS), parseQnapVolumes(captured.QNAPVOLUMES, captured.QNAPMOUNTS));
    assert.equal(parseQnapVolumes(got.QNAPVOLUMES, got.QNAPMOUNTS)[0].status, "normal");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("the survey's block listing, run under sh, leaves out mtdblock, fbdisk and fbsnap", { skip: !hasSh }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sparkdash-nas-block-"));
  try {
    for (const d of ["sda", "mtdblock0", "fbdisk0", "fbsnap0", "nvme0n1"]) {
      fs.mkdirSync(path.join(root, "sys/block", d), { recursive: true });
      fs.writeFileSync(path.join(root, "sys/block", d, "size"), "39063650304\n");
    }
    const cmd = buildSurveyCommand({ upsMonitoring: false })
      .replaceAll("/sys/block", `${root}/sys/block`)
      .replaceAll("/sys/class/hwmon", `${root}/sys/class/hwmon`);
    const got = splitSections(execFileSync("sh", ["-c", cmd], { encoding: "utf8" }));
    assert.deepEqual(got.BLOCK.split("\n").filter(Boolean).map((l) => l.split("\t")[0]), ["nvme0n1", "sda"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a survey lacking any one section header is rejected, naming it", async () => {
  for (const name of Object.keys(splitSections(QTS))) {
    const cut = QTS.replace(new RegExp(`^@@${name}\\n`, "m"), "");
    assert.notEqual(cut, QTS, name);
    const probe = new NasProbe({ id: "n", kind: "nas" }, { exec: async () => cut });
    assert.equal(await probe.probe(), null, name);
    assert.match(probe.error, new RegExp(`missing .*\\b${name}\\b`), name);
  }
});

test("QTS: the capture is a complete survey, and with no smartctl the probe asks nothing more", async () => {
  const calls = [];
  const exec = async (_spark, c) => {
    calls.push(c);
    return QTS;
  };
  const probe = new NasProbe({ id: "n", kind: "nas", nas: {} }, { exec });
  const out = await probe.probe();
  assert.equal(probe.error, null);
  assert.equal(out.drives.length, 5);
  assert.equal(calls.length, 1);
});
