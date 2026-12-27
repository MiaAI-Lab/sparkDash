/**
 * NasProbe — the NAS-specific domain for kind "nas" units, read-only.
 *
 * One SSH round trip surveys everything the shared Linux collector does not:
 * platform identity, per-drive health, RAID arrays, volumes and an attached
 * UPS. Every source is a plain read that needs no root and never spins up an
 * idle drive:
 *
 * - Synology DSM keeps its own per-disk verdicts in /run/synostorage/disks
 *   (model, serial, firmware, temperature, SMART status, SSD life and the
 *   cached SMART attribute table), world-readable on DSM 7.
 * - /proc/mdstat (+ holders in sysfs) describes every md RAID array, its
 *   members, missing slots and any resync/rebuild/scrub in progress.
 * - hwmon `drivetemp` gives passive SATA temperatures on generic kernels.
 * - NUT `upsc` reads a UPS the NAS already manages (DSM runs a NUT server).
 * - `smartctl` is the generic fallback for health; it needs root on most
 *   systems, so once every disk refuses it the probe stops asking.
 *
 * A value no interface provides stays null — the UI shows Unknown, never a
 * fabricated 0 °C or a guessed verdict.
 */
import { sshExec } from "./ssh.js";
import { NAS_DEFAULTS, NAS_UPS_NAME_RE } from "../validate.js";

const PROBE_TIMEOUT_MS = 10000;
const MAX_DRIVES = 32;
const MAX_ARRAYS = 32;
const MAX_ATTRS = 64;
const DEVICE_RE = /^[a-z0-9]+$/i;
/** 64 MiB in 512-byte sectors: anything smaller is not a data drive. */
const MIN_DRIVE_SECTORS = 131072;

/** Default per-unit options (spark.nas); SparkRegistry normalizes user input onto these. */
export { NAS_DEFAULTS };

/** DSM per-disk files worth reading (small text values). */
const SYNO_DISK_KEYS = [
  "id",
  "model",
  "vendor",
  "serial",
  "firm",
  "type",
  "temperature",
  "smart",
  "remain_life",
  "remain_life_danger",
  "bad_sec_ct",
  "critical_warning",
  "predict_status",
  "unc_status",
  "timeout_status",
  "reset_fail_status",
  "seq_status",
  "adv_status",
  "wdda_status",
];

/** DSM status files whose non-normal value means "look at this drive". */
const SYNO_STATUS_KEYS = [
  "predict_status",
  "unc_status",
  "timeout_status",
  "reset_fail_status",
  "seq_status",
  "adv_status",
  "wdda_status",
];

/**
 * Build the survey script. `upsName` is validated by the registry and again
 * here; anything else in the script is constant.
 * @param {{ upsMonitoring?: boolean, upsName?: string|null }} [opts]
 */
export function buildSurveyCommand({ upsMonitoring = true, upsName = null } = {}) {
  const ups = typeof upsName === "string" && NAS_UPS_NAME_RE.test(upsName) ? upsName : null;
  const lines = [
    "export PATH=\"$PATH:/usr/syno/bin:/usr/syno/sbin:/usr/sbin:/sbin\"",
    "echo '@@PLATFORM'",
    "cat /etc.defaults/VERSION 2>/dev/null",
    "printf 'hw_version=\"%s\"\\n' \"$(cat /proc/sys/kernel/syno_hw_version 2>/dev/null)\"",
    "[ -r /etc/os-release ] && sed 's/^/os_/' /etc/os-release",
    "echo '@@MDSTAT'",
    "cat /proc/mdstat 2>/dev/null",
    "echo '@@MDSYS'",
    // name|sync_action|array_state|holder names (dm names when available)
    "for m in /sys/block/md*; do [ -d \"$m/md\" ] || continue; h=''; for x in \"$m\"/holders/*; do [ -e \"$x\" ] || continue; h=\"$h,$(cat \"$x/dm/name\" 2>/dev/null || basename \"$x\")\"; done; echo \"${m##*/}|$(cat \"$m/md/sync_action\" 2>/dev/null)|$(cat \"$m/md/array_state\" 2>/dev/null)|${h#,}\"; done",
    "echo '@@VOLUMES'",
    "cat /run/synostorage/volumetab 2>/dev/null",
    "echo '@@DMMAP'",
    // dm-N, mapper name, slave devices: ties each volume to the arrays (and SSD cache) under it.
    "for d in /sys/block/dm-*; do [ -r \"$d/dm/name\" ] || continue; printf '%s\\t%s\\t%s\\n' \"${d##*/}\" \"$(cat \"$d/dm/name\" 2>/dev/null)\" \"$(ls \"$d/slaves\" 2>/dev/null | tr '\\n' ' ')\"; done",
    "echo '@@SYNODISKS'",
    "if [ -d /run/synostorage/disks ]; then for d in /run/synostorage/disks/*; do n=${d##*/};" +
      ` for k in ${SYNO_DISK_KEYS.join(" ")}; do [ -r \"$d/$k\" ] && printf '%s\\t%s\\t%s\\n' \"$n\" \"$k\" \"$(head -c 256 \"$d/$k\" 2>/dev/null | tr '\\n\\t' '  ')\"; done;` +
      " [ -r \"$d/smart_info_list.cache\" ] && printf '%s\\tsmart_attrs\\t%s\\n' \"$n\" \"$(head -c 12288 \"$d/smart_info_list.cache\" 2>/dev/null | tr '\\n\\t' '  ')\"; done; fi",
    "echo '@@BLOCK'",
    // name, size (512-byte sectors), rotational, model, serial, firmware. SATA disks have no sysfs
    // serial: udev's world-readable record (ID_SERIAL_SHORT) has it, as on UGOS Pro or Debian.
    "for d in /sys/block/*; do b=${d##*/}; case $b in loop*|ram*|zram*|nbd*|sr*|fd*|dm-*|md*|synoboot*|mmcblk*|pktcdvd*|rom*) continue;; esac;" +
      " s=$(cat \"$d/device/serial\" 2>/dev/null | tr -d ' \\t\\n'); [ -n \"$s\" ] || s=$(sed -n 's/^E:ID_SERIAL_SHORT=//p' \"/run/udev/data/b$(cat \"$d/dev\" 2>/dev/null)\" 2>/dev/null | head -n1);" +
      " f=$(cat \"$d/device/firmware_rev\" \"$d/device/rev\" 2>/dev/null | head -n1 | tr -d ' \\t');" +
      " printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' \"$b\" \"$(cat \"$d/size\" 2>/dev/null)\" \"$(cat \"$d/queue/rotational\" 2>/dev/null)\"" +
      " \"$(cat \"$d/device/model\" 2>/dev/null | tr -s ' \\t\\n' '   ')\" \"$s\" \"$f\"; done",
    "echo '@@HWMON'",
    // drivetemp reads can reach the drive; DSM already keeps temperatures, so skip it there.
    "[ -d /run/synostorage/disks ] || for h in /sys/class/hwmon/hwmon*; do [ \"$(cat \"$h/name\" 2>/dev/null)\" = drivetemp ] || continue; t=$(cat \"$h/temp1_input\" 2>/dev/null); [ -n \"$t\" ] || continue;" +
      " dev=$(ls \"$h/device/block\" 2>/dev/null | head -n1); [ -n \"$dev\" ] || dev=$(basename \"$(readlink -f \"$h/..\" 2>/dev/null)\"); echo \"$dev $t\"; done",
    "echo '@@SMARTCTL'",
    "command -v smartctl >/dev/null 2>&1 && echo yes || echo no",
    "echo '@@UPS'",
  ];
  if (upsMonitoring) {
    lines.push(
      ups
        ? `command -v upsc >/dev/null 2>&1 && { echo 'ups=${ups}'; upsc '${ups}' 2>/dev/null; }`
        : "command -v upsc >/dev/null 2>&1 && for u in $(upsc -l 2>/dev/null | head -n 4); do echo \"ups=$u\"; upsc \"$u\" 2>/dev/null; done"
    );
  }
  lines.push("echo '@@END'");
  return lines.join("\n");
}

/** Sections every complete survey contains, in order. */
const SURVEY_SECTIONS = ["PLATFORM", "MDSTAT", "MDSYS", "VOLUMES", "DMMAP", "SYNODISKS", "BLOCK", "HWMON", "SMARTCTL", "UPS", "END"];
/** Per-drive bound on one smartctl read, so a slow drive cannot sink the whole round. */
const SMARTCTL_PER_DRIVE_S = 6;

/**
 * smartctl for each target (validated kernel names only). `-n standby` leaves
 * a sleeping disk asleep; NVMe gets its explicit device type; `timeout`, where
 * present, bounds each drive.
 * @param {string[]} targets
 */
export function buildSmartctlCommand(targets) {
  const safe = targets.filter((d) => DEVICE_RE.test(d));
  return [
    "export PATH=\"$PATH:/usr/sbin:/sbin:/usr/local/sbin\"",
    `T=''; command -v timeout >/dev/null 2>&1 && T='timeout ${SMARTCTL_PER_DRIVE_S}'`,
    ...safe.map((d) => `echo '@@D${d.toUpperCase()}'; $T smartctl -i -H -A -n standby${/^nvme/.test(d) ? " -d nvme" : ""} "/dev/${d}" 2>&1`),
    "echo '@@END'",
  ].join("\n");
}

/** Split `@@NAME` sections. */
export function splitSections(output) {
  const sections = {};
  let current = null;
  for (const line of String(output || "").split("\n")) {
    const m = /^@@([A-Z0-9]+)\s*$/.exec(line);
    if (m) {
      current = m[1];
      sections[current] = [];
      continue;
    }
    if (current) sections[current].push(line);
  }
  return Object.fromEntries(Object.entries(sections).map(([k, v]) => [k, v.join("\n")]));
}

const intOrNull = (v) => {
  const n = parseInt(String(v ?? "").trim(), 10);
  return Number.isFinite(n) ? n : null;
};
const numOrNull = (v) => {
  const n = parseFloat(String(v ?? "").trim());
  return Number.isFinite(n) ? n : null;
};
const cleanText = (v, max = 64) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
};

/** `key="value"` / `key=value` lines into an object. */
function parseKeyValues(text) {
  const out = {};
  for (const line of String(text || "").split("\n")) {
    const m = /^([A-Za-z0-9_]+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    out[m[1]] = m[2].replace(/^"(.*)"$/, "$1").trim();
  }
  return out;
}

/**
 * Platform identity from DSM's VERSION file, the Synology hardware model and
 * /etc/os-release (UGOS Pro and generic Linux).
 * @returns {{ vendor: "synology"|"ugreen"|"generic", model: string|null, os: string|null }}
 */
export function parsePlatform(text) {
  const kv = parseKeyValues(text);
  if (kv.productversion || kv.majorversion || kv.hw_version) {
    const version = kv.productversion || [kv.majorversion, kv.minorversion, kv.micro].filter(Boolean).join(".");
    let os = version ? `DSM ${version}` : "DSM";
    if (kv.buildnumber) os += `-${kv.buildnumber}`;
    const fix = intOrNull(kv.smallfixnumber);
    if (fix != null && fix > 0) os += ` Update ${fix}`;
    return { vendor: "synology", model: cleanText(kv.hw_version, 32), os };
  }
  const pretty = cleanText(kv.os_PRETTY_NAME || kv.os_NAME, 64);
  const ugreen = /ugos|ugreen/i.test(`${kv.os_NAME ?? ""} ${kv.os_PRETTY_NAME ?? ""} ${kv.os_ID ?? ""}`);
  return { vendor: ugreen ? "ugreen" : "generic", model: null, os: pretty };
}

/** Partition → whole disk: sata3p3 → sata3, sda3 → sda, nvme0n1p1 → nvme0n1. */
export function baseDisk(partition) {
  const p = String(partition || "");
  let m = /^(nvme\d+n\d+)(?:p\d+)?$/.exec(p);
  if (m) return m[1];
  m = /^(sata\d+|sas\d+)(?:p\d+)?$/.exec(p);
  if (m) return m[1];
  m = /^((?:sd|hd|vd|xvd)[a-z]+)\d*$/.exec(p);
  if (m) return m[1];
  return p;
}

/**
 * /proc/mdstat → arrays. Members keep their stacked flags ((F) faulty,
 * (S) spare, (W) write-mostly, (R) replacement); `[n/m] [UU_]` gives the
 * raid-disk count and which are up. The bracketed number after a member is
 * md's descriptor index, not a physical slot. An explicit failure word in the
 * header ("broken", "inactive") is kept as the array state.
 */
export function parseMdstat(text) {
  const arrays = [];
  let current = null;
  for (const raw of String(text || "").split("\n")) {
    const head = /^(md\d+)\s*:\s*(\S+)\s*(.*)$/.exec(raw.trim());
    if (head) {
      const [, name, state, rest] = head;
      const tokens = rest.split(/\s+/).filter(Boolean);
      let level = null;
      let status = state;
      const flags = [];
      // "active (auto-read-only) raid1 …", "active broken raid0 …", "inactive sda1[0](S)"
      while (tokens.length && !/\[\d+\]/.test(tokens[0])) {
        const token = tokens.shift();
        if (/^\(.*\)$/.test(token)) flags.push(token);
        else if (/^(raid\d+|raidf1|linear|multipath|faulty)$/i.test(token)) level = token.toLowerCase();
        else if (/^(broken|degraded|failed)$/i.test(token)) status = token.toLowerCase();
      }
      if (status === "active" && flags.some((t) => /read-only/.test(t))) status = "read-only";
      const members = [];
      for (const token of tokens) {
        const mm = /^([a-z0-9]+)\[(\d+)\]((?:\([A-Z]\))*)$/i.exec(token);
        if (!mm) continue;
        const marks = mm[3] || "";
        members.push({
          partition: mm[1],
          device: baseDisk(mm[1]),
          slot: Number(mm[2]),
          state: marks.includes("(F)") ? "faulty" : marks.includes("(S)") ? "spare" : "active",
        });
      }
      current = {
        name,
        level,
        state: status,
        sizeBytes: null,
        slotsTotal: null,
        slotsUp: null,
        slotMap: null,
        members,
        sync: null,
      };
      arrays.push(current);
      continue;
    }
    if (!current) continue;
    const line = raw.trim();
    if (!line) continue;
    const blocks = /^(\d+)\s+blocks/.exec(line);
    if (blocks) current.sizeBytes = Number(blocks[1]) * 1024;
    const slots = /\[(\d+)\/(\d+)\]\s+\[([U_]+)\]/.exec(line);
    if (slots) {
      current.slotsTotal = Number(slots[1]);
      current.slotsUp = Number(slots[2]);
      current.slotMap = slots[3];
    }
    const sync = /(resync|recovery|reshape|check|repair)\s*=\s*([\d.]+)%(?:.*?finish=([\d.]+)min)?(?:.*?speed=(\d+)K\/sec)?/.exec(line);
    if (sync) {
      current.sync = {
        action: sync[1],
        progressPct: numOrNull(sync[2]),
        etaMinutes: sync[3] != null ? numOrNull(sync[3]) : null,
        speedKBps: sync[4] != null ? intOrNull(sync[4]) : null,
        pending: false,
      };
    } else if (/(resync|recovery|reshape)\s*=\s*(PENDING|DELAYED)/i.test(line)) {
      const pend = /(resync|recovery|reshape)/i.exec(line);
      current.sync = { action: pend[1].toLowerCase(), progressPct: null, etaMinutes: null, speedKBps: null, pending: true };
    }
  }
  return arrays.slice(0, MAX_ARRAYS);
}

/** `md2|idle|clean|vg1-syno_vg_reserved_area,vg1-volume_1` lines. */
export function parseMdSys(text) {
  const map = new Map();
  for (const line of String(text || "").split("\n")) {
    const parts = line.trim().split("|");
    if (parts.length < 3 || !/^md\d+$/.test(parts[0])) continue;
    map.set(parts[0], {
      syncAction: parts[1] || null,
      arrayState: parts[2] || null,
      holders: (parts[3] || "").split(",").filter(Boolean),
    });
  }
  return map;
}

/** DSM volumetab: `/dev/mapper/cachedev_0 /volume1 normal not-building loc-internal cnr-internal`. */
export function parseVolumetab(text) {
  const volumes = [];
  for (const line of String(text || "").split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3 || !parts[1].startsWith("/")) continue;
    volumes.push({
      device: parts[0],
      path: parts[1],
      status: parts[2],
      building: parts[3] ? parts[3] !== "not-building" : null,
      ssdCache: /cachedev/.test(parts[0]),
    });
  }
  return volumes;
}

/**
 * `dm-N<TAB>name<TAB>slaves` lines into a resolver: mapper name -> the md arrays beneath it.
 * @returns {(name: string) => Set<string>|null} null when the mapper stack could not be resolved
 */
export function parseDmMap(text) {
  const byDev = new Map();
  const byName = new Map();
  for (const line of String(text || "").split("\n")) {
    const [dev, name, slaves = ""] = line.split("\t");
    if (!/^dm-\d+$/.test(dev || "") || !name) continue;
    byDev.set(dev, slaves.trim().split(/\s+/).filter(Boolean));
    byName.set(name.trim(), dev);
  }
  return (name) => {
    const start = byName.get(name);
    if (!start) return null;
    const mds = new Set();
    const seen = new Set();
    const walk = (dev) => {
      if (seen.has(dev)) return true;
      seen.add(dev);
      const slaves = byDev.get(dev);
      if (!slaves?.length) return false;
      for (const slave of slaves) {
        if (slave.startsWith("dm-")) {
          if (!walk(slave)) return false;
        } else if (/^md\d+$/.test(slave)) {
          mds.add(slave);
        }
      }
      return true;
    };
    return walk(start) ? mds : null;
  };
}

/**
 * DSM's cached SMART table: JSON rows `[id, name, value, worst, threshold, raw, flag]`.
 * @returns {Array<{id:number,name:string,value:number|null,worst:number|null,threshold:number|null,raw:string}>|null}
 */
export function parseSynoSmartAttrs(text) {
  let rows;
  try {
    rows = JSON.parse(String(text || "").trim());
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  const out = [];
  for (const row of rows.slice(0, MAX_ATTRS)) {
    if (!Array.isArray(row) || row.length < 6 || row.slice(0, 6).some((v) => v != null && typeof v === "object")) continue;
    const id = intOrNull(row[0]);
    if (id == null) continue;
    out.push({
      id,
      name: cleanText(row[1], 48) ?? `Attribute ${id}`,
      value: intOrNull(row[2]),
      worst: intOrNull(row[3]),
      threshold: intOrNull(row[4]),
      raw: cleanText(row[5], 48) ?? "",
    });
  }
  return out;
}

/** Leading integer of a raw SMART value (`12060`, `12060h+05m`, `36 (Min/Max 21/47)`). */
function rawInt(raw) {
  const m = /^\s*(\d+)/.exec(String(raw ?? ""));
  return m ? Number(m[1]) : null;
}

/** The counters a person actually looks at, from an attribute table. */
export function smartCounters(attrs) {
  const byId = new Map((attrs || []).map((a) => [a.id, a]));
  const raw = (id) => (byId.has(id) ? rawInt(byId.get(id).raw) : null);
  // Attribute 9's unit is vendor-specific; smartctl and DSM name it by unit.
  const powerOn = byId.get(9);
  let powerOnHours = raw(9);
  if (powerOn && powerOnHours != null) {
    if (/half_?min/i.test(powerOn.name)) powerOnHours = Math.floor(powerOnHours / 120);
    else if (/minute/i.test(powerOn.name)) powerOnHours = Math.floor(powerOnHours / 60);
    else if (/second/i.test(powerOn.name)) powerOnHours = Math.floor(powerOnHours / 3600);
    else if (!/hour/i.test(powerOn.name)) powerOnHours = null;
  }
  return {
    powerOnHours,
    powerCycles: raw(12),
    reallocatedSectors: raw(5),
    pendingSectors: raw(197),
    offlineUncorrectable: raw(198),
    reportedUncorrectable: raw(187),
    crcErrors: raw(199),
    commandTimeouts: null,
    mediaErrors: null,
    percentageUsed: null,
  };
}

/** `nvme0n1\tmodel\tGeIL P3L 512GB` rows → Map(device → {key: value}). */
export function parseSynoDisks(text) {
  const disks = new Map();
  for (const line of String(text || "").split("\n")) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const [device, key, ...rest] = parts;
    if (!DEVICE_RE.test(device)) continue;
    if (!disks.has(device)) disks.set(device, {});
    disks.get(device)[key] = rest.join("\t").trim();
  }
  return disks;
}

/** `/sys/block` rows: name, 512-byte sectors, rotational, model, serial. */
export function parseBlock(text) {
  const out = new Map();
  for (const line of String(text || "").split("\n")) {
    const [name, size, rot, model, serial, firmware] = line.split("\t");
    if (!name || !DEVICE_RE.test(name)) continue;
    const sectors = intOrNull(size);
    // Empty card readers and unpopulated slots (0), and tiny devices that are no data drive
    // (a cloud-init seed, a USB key's boot partition): under 64 MiB.
    if (sectors != null && sectors < MIN_DRIVE_SECTORS) continue;
    out.set(name, {
      capacityBytes: sectors != null ? sectors * 512 : null,
      rotational: rot === "1" ? true : rot === "0" ? false : null,
      model: cleanText(model),
      serial: cleanText(serial, 40),
      firmware: cleanText(firmware, 16),
    });
  }
  return out;
}

/** hwmon drivetemp lines: `<device> <millidegrees>`. */
export function parseHwmonDrivetemp(text) {
  const temps = new Map();
  for (const line of String(text || "").split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 2 || !DEVICE_RE.test(parts[0])) continue;
    const milli = intOrNull(parts[1]);
    if (milli == null || milli <= -40000 || milli > 150000) continue;
    temps.set(parts[0], Math.round(milli / 100) / 10);
  }
  return temps;
}

/**
 * NUT `upsc` output (one or more `ups=<name>` blocks) → the first UPS.
 * Power: `ups.realpower` when the UPS reports watts, otherwise load% ×
 * `ups.realpower.nominal` — an estimate of the whole UPS output, which may
 * feed more than this NAS.
 */
export function parseUpsc(text) {
  // One block per `ups=<name>` header; the first UPS that answered with a status wins.
  const blocks = [];
  for (const line of String(text || "").split("\n")) {
    const header = /^ups=(\S+)$/.exec(line.trim());
    if (header) {
      blocks.push({ name: header[1], kv: {} });
      continue;
    }
    const m = /^([a-z0-9_.]+):\s*(.*)$/i.exec(line.trim());
    if (m && blocks.length) blocks[blocks.length - 1].kv[m[1]] = m[2].trim();
  }
  const found = blocks.find((b) => b.kv["ups.status"]);
  if (!found) return null;
  const { name, kv } = found;
  const flags = kv["ups.status"].split(/\s+/).filter(Boolean);
  const loadPct = numOrNull(kv["ups.load"]);
  const nominalW = numOrNull(kv["ups.realpower.nominal"]);
  const realW = numOrNull(kv["ups.realpower"]);
  let powerW = null;
  let powerSource = null;
  if (realW != null) {
    powerW = realW;
    powerSource = "reported";
  } else if (loadPct != null && nominalW != null) {
    powerW = Math.round((loadPct / 100) * nominalW);
    powerSource = "estimated";
  }
  return {
    name,
    model: cleanText([kv["ups.mfr"] || kv["device.mfr"], kv["ups.model"] || kv["device.model"]].filter(Boolean).join(" ")),
    status: flags.join(" "),
    onBattery: flags.includes("OB"),
    /** NUT "OFF": the UPS output is switched off. */
    offline: flags.includes("OFF"),
    /** NUT "BYPASS": mains passes straight through; the battery protects nothing. */
    bypass: flags.includes("BYPASS"),
    lowBattery: flags.includes("LB"),
    replaceBattery: flags.includes("RB"),
    overload: flags.includes("OVER"),
    chargePct: numOrNull(kv["battery.charge"]),
    runtimeSeconds: intOrNull(kv["battery.runtime"]),
    loadPct,
    nominalW,
    powerW,
    powerSource,
    inputVoltage: numOrNull(kv["input.voltage"]),
    batteryVoltage: numOrNull(kv["battery.voltage"]),
    lastTest: cleanText(kv["ups.test.result"]),
  };
}

/**
 * One `smartctl -i -H -A` output (ATA or NVMe).
 * @returns {{ model, serial, firmware, health, temperatureC, attrs, nvme }}
 */
export function parseSmartCtlOutput(text) {
  text = String(text || "");
  const field = (re) => {
    const m = re.exec(text);
    return m ? cleanText(m[1]) : null;
  };
  const out = {
    model: field(/^(?:Device Model|Model Number|Product)\s*:\s*(.+)$/im),
    serial: field(/^Serial Number\s*:\s*(.+)$/im),
    firmware: field(/^Firmware Version\s*:\s*(.+)$/im),
    health: null,
    temperatureC: null,
    attrs: null,
    nvme: null,
  };
  const verdict = /(?:overall-health self-assessment test result|SMART Health Status)\s*:\s*(\S+)/i.exec(text);
  if (verdict) {
    const v = verdict[1].toUpperCase();
    if (v.startsWith("PASSED") || v === "OK") out.health = "ok";
    else if (v.startsWith("FAILED")) out.health = "failing";
  }
  const attrs = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(\d{1,3})\s+([A-Za-z0-9_-]+)\s+0x[0-9a-f]+\s+(\d+)\s+(\d+)\s+(\d+)\s+\S+\s+\S+\s+\S+\s+(.+)$/i.exec(line);
    if (!m) continue;
    attrs.push({ id: Number(m[1]), name: m[2], value: Number(m[3]), worst: Number(m[4]), threshold: Number(m[5]), raw: m[6].trim().slice(0, 48) });
  }
  if (attrs.length) out.attrs = attrs.slice(0, MAX_ATTRS);
  const nvmeTemp = /^Temperature:\s*(\d+)\s*Celsius/im.exec(text);
  if (nvmeTemp) out.temperatureC = Number(nvmeTemp[1]);
  else {
    const t = attrs.find((a) => a.id === 194 || a.id === 190);
    if (t) out.temperatureC = rawInt(t.raw);
  }
  if (/NVMe|SMART\/Health Information/i.test(text)) {
    const nv = (re) => {
      const m = re.exec(text);
      return m ? Number(m[1].replace(/[,\s]/g, "")) : null;
    };
    out.nvme = {
      percentageUsed: nv(/^Percentage Used:\s*([\d,]+)%/im),
      powerOnHours: nv(/^Power On Hours:\s*([\d,]+)/im),
      powerCycles: nv(/^Power Cycles:\s*([\d,]+)/im),
      mediaErrors: nv(/^Media and Data Integrity Errors:\s*([\d,]+)/im),
      criticalWarning: (() => {
        const m = /^Critical Warning:\s*(0x[0-9a-f]+)/im.exec(text);
        return m ? parseInt(m[1], 16) : null;
      })(),
    };
  }
  return out;
}

function smartctlDenied(text) {
  return /must be root|permission denied|not permitted|operation not permitted/i.test(String(text || ""));
}

function driveKind(device, synoType, rotational) {
  if (/^nvme/.test(device)) return "nvme";
  const t = String(synoType || "").toLowerCase();
  if (t === "hdd") return "hdd";
  if (t === "ssd") return "ssd";
  if (rotational === true) return "hdd";
  if (rotational === false) return "ssd";
  return null;
}

/** DSM bay label: `id` is "3" for bay 3, "M.2 Drive 1" for M.2 slots. */
function synoSlot(id) {
  const s = cleanText(id, 24);
  if (!s) return null;
  return /^\d+$/.test(s) ? `Drive ${s}` : s;
}

const OK_STATUS = new Set(["", "normal", "not_support", "none", "-1"]);

/** Fold DSM's per-disk verdicts into one health level plus the reasons. */
export function synoHealth(raw) {
  const reasons = [];
  let level = null;
  const smart = String(raw.smart ?? "").toLowerCase();
  if (smart === "normal") level = "ok";
  else if (smart && smart !== "not_support") {
    level = /fail|crash|abnormal|bad|broken/.test(smart) ? "failing" : "warning";
    reasons.push(`smart:${smart}`);
  }
  const bump = (to, reason) => {
    reasons.push(reason);
    if (level === "failing") return;
    if (to === "failing" || level == null || level === "ok") level = to;
  };
  for (const key of SYNO_STATUS_KEYS) {
    const value = String(raw[key] ?? "").toLowerCase();
    if (!OK_STATUS.has(value)) bump(/fail|crash|abnormal|bad/.test(value) ? "failing" : "warning", `${key}:${value}`);
  }
  const badSectors = intOrNull(raw.bad_sec_ct);
  if (badSectors != null && badSectors > 0) bump("warning", `bad_sectors:${badSectors}`);
  const crit = intOrNull(raw.critical_warning);
  if (crit != null && crit > 0) bump("warning", `nvme_critical_warning:${crit}`);
  if (raw.remain_life_danger === "1") bump("warning", "remaining_life_low");
  return { level, reasons };
}

function baseDrive(device) {
  return {
    device,
    slot: null,
    kind: null,
    model: null,
    vendor: null,
    serial: null,
    firmware: null,
    capacityBytes: null,
    temperatureC: null,
    temperatureSource: null,
    health: null,
    healthSource: null,
    healthReasons: [],
    remainingLifePct: null,
    smart: null,
    attributes: null,
    arrays: [],
  };
}

/** Synology system (md0) and swap (md1) arrays span every bay with intentionally empty slots. */
function arrayRole(array, sys, vendor) {
  const holders = sys?.holders ?? [];
  // DSM uses cachedev_* for the volume wrapper even without a separate SSD cache.
  if (holders.some((h) => /cache/i.test(h) && !(vendor === "synology" && /^cachedev_/i.test(h)))) {
    return "cache";
  }
  if (vendor === "synology" && array.name === "md0") return "system";
  if (vendor === "synology" && array.name === "md1") return "swap";
  return "data";
}

/**
 * Assemble the survey (and optional smartctl answers) into `metrics.nas`.
 * Pure: everything a test needs is in the arguments.
 */
export function buildNasMetrics(sections, { smart = new Map(), now = Date.now(), disabled = [] } = {}) {
  // Each source is parsed on its own: one malformed source loses only its own fields.
  const safe = (fn, fallback) => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };
  const platform = safe(() => parsePlatform(sections.PLATFORM), { vendor: "generic", model: null, os: null });
  const syno = safe(() => parseSynoDisks(sections.SYNODISKS), new Map());
  const block = safe(() => parseBlock(sections.BLOCK), new Map());
  const hwmon = safe(() => parseHwmonDrivetemp(sections.HWMON), new Map());
  const mdsys = safe(() => parseMdSys(sections.MDSYS), new Map());
  const hidden = new Set(disabled);

  const drives = new Map();
  const driveFor = (device) => {
    if (!drives.has(device)) drives.set(device, baseDrive(device));
    return drives.get(device);
  };
  for (const device of block.keys()) driveFor(device);
  for (const device of syno.keys()) driveFor(device);

  for (const [device, d] of drives) {
    const b = block.get(device);
    if (b) {
      d.capacityBytes = b.capacityBytes;
      d.model = b.model;
      d.serial = b.serial;
      d.firmware = b.firmware ?? d.firmware;
    }
    const s = syno.get(device);
    d.kind = driveKind(device, s?.type, b?.rotational ?? null);
    const hw = hwmon.get(device);
    if (hw != null) {
      d.temperatureC = hw;
      d.temperatureSource = "hwmon";
    }
    if (s) {
      d.slot = synoSlot(s.id);
      d.model = cleanText(s.model) ?? d.model;
      const vendor = cleanText(s.vendor, 32);
      d.vendor = vendor && vendor.toLowerCase() !== "unknown" ? vendor : null;
      d.serial = cleanText(s.serial, 40) ?? d.serial;
      d.firmware = cleanText(s.firm, 24) ?? d.firmware;
      const t = numOrNull(s.temperature);
      if (t != null && t > -40 && t < 150) {
        d.temperatureC = t;
        d.temperatureSource = "dsm";
      }
      const life = intOrNull(s.remain_life);
      if (life != null && life >= 0 && life <= 100) d.remainingLifePct = life;
      const verdict = synoHealth(s);
      d.health = verdict.level;
      d.healthReasons = verdict.reasons;
      d.healthSource = verdict.level != null ? "dsm" : null;
      if (s.smart_attrs) {
        const attrs = safe(() => parseSynoSmartAttrs(s.smart_attrs), null);
        if (attrs && attrs.length) {
          d.attributes = attrs;
          d.smart = smartCounters(attrs);
        }
      }
    }
    const sc = smart.get(device);
    if (sc) {
      d.model ??= sc.model;
      d.serial ??= sc.serial;
      d.firmware ??= sc.firmware;
      if (d.temperatureC == null && sc.temperatureC != null) {
        d.temperatureC = sc.temperatureC;
        d.temperatureSource = "smartctl";
      }
      if (d.health == null && sc.health != null) {
        d.health = sc.health;
        d.healthSource = "smartctl";
      }
      if (!d.attributes && sc.attrs) {
        d.attributes = sc.attrs;
        d.smart = smartCounters(sc.attrs);
      }
      if (sc.nvme) {
        d.smart ??= smartCounters([]);
        d.smart.powerOnHours ??= sc.nvme.powerOnHours;
        d.smart.powerCycles ??= sc.nvme.powerCycles;
        d.smart.mediaErrors = sc.nvme.mediaErrors;
        d.smart.percentageUsed = sc.nvme.percentageUsed;
        if (d.remainingLifePct == null && sc.nvme.percentageUsed != null) {
          d.remainingLifePct = Math.max(0, 100 - sc.nvme.percentageUsed);
        }
        if (sc.nvme.criticalWarning) {
          d.healthReasons.push(`nvme_critical_warning:${sc.nvme.criticalWarning}`);
          if (d.health === "ok" || d.health == null) d.health = "warning";
        }
      }
    }
  }

  const parsedArrays = safe(() => parseMdstat(sections.MDSTAT), []);
  // Drives that hold data on this NAS: DSM puts its system and swap arrays on
  // every one of them, so one missing there is a real gap (an empty bay is not).
  const dataMembers = new Set();
  for (const a of parsedArrays) {
    if (arrayRole(a, mdsys.get(a.name), platform.vendor) !== "data") continue;
    for (const m of a.members) if (m.state === "active" && !/^nvme/.test(m.device)) dataMembers.add(m.device);
  }
  const FAILED_STATES = new Set(["broken", "inactive", "failed"]);
  const arrays = parsedArrays.map((a) => {
    const sys = mdsys.get(a.name);
    const role = arrayRole(a, sys, platform.vendor);
    const active = a.members.filter((m) => m.state === "active");
    const missing = a.slotsTotal != null && a.slotsUp != null ? Math.max(0, a.slotsTotal - a.slotsUp) : null;
    // An explicit failure word from mdstat wins over a sysfs "clean".
    const state = FAILED_STATES.has(a.state) ? a.state : sys?.arrayState || a.state;
    let degraded;
    if (FAILED_STATES.has(state)) degraded = true;
    else if (role === "system" || role === "swap") {
      const present = new Set(active.map((m) => m.device));
      degraded = [...dataMembers].some((d) => !present.has(d));
    } else {
      // A faulty spare or replaced member with every raid disk up is not lost redundancy.
      degraded = (missing ?? 0) > 0;
    }
    let sync = a.sync;
    if (!sync && sys?.syncAction && !["idle", "frozen", ""].includes(sys.syncAction)) {
      sync = { action: sys.syncAction, progressPct: null, etaMinutes: null, speedKBps: null, pending: false };
    }
    for (const m of a.members) {
      const drive = drives.get(m.device);
      if (drive && !drive.arrays.includes(a.name)) drive.arrays.push(a.name);
    }
    return {
      name: a.name,
      level: a.level,
      role,
      state,
      sizeBytes: a.sizeBytes,
      slotsTotal: a.slotsTotal,
      slotsUp: a.slotsUp,
      slotMap: a.slotMap,
      degraded,
      members: a.members.map(({ device, partition, slot, state: memberState }) => ({ device, partition, slot, state: memberState })),
      sync,
    };
  });
  const cacheArrays = new Set(arrays.filter((a) => a.role === "cache").map((a) => a.name));
  const arraysUnder = safe(() => parseDmMap(sections.DMMAP), () => null);
  const volumes = safe(() => parseVolumetab(sections.VOLUMES), []).map((v) => {
    // Only an array in this volume's own stack can prove it has an SSD cache.
    const under = safe(() => arraysUnder(String(v.device).replace(/^\/dev\/mapper\//, "")), null);
    let ssdCache = v.ssdCache ? null : false;
    if (v.ssdCache && under) {
      ssdCache = false;
      for (const md of under) {
        if (cacheArrays.has(md)) {
          ssdCache = true;
          break;
        }
      }
    }
    return { ...v, ssdCache };
  });

  const list = [...drives.values()]
    .filter((d) => !hidden.has(d.device) && !(d.slot && hidden.has(d.slot)))
    .sort((a, b) => slotOrder(a).localeCompare(slotOrder(b), undefined, { numeric: true }))
    .slice(0, MAX_DRIVES);

  return {
    platform,
    drives: list,
    arrays,
    volumes,
    ups: safe(() => parseUpsc(sections.UPS), null),
    sampledAt: now,
  };
}

/** HDD bays first in bay order, then M.2 slots, then anything unlabelled by device name. */
function slotOrder(d) {
  if (d.slot && /^Drive \d+$/.test(d.slot)) return `0 ${d.slot}`;
  if (d.slot) return `1 ${d.slot}`;
  return `2 ${d.device}`;
}

export class NasProbe {
  /**
   * @param {object} spark
   * @param {{ exec?: (spark: object, cmd: string, opts?: object) => Promise<string>, now?: () => number }} [options]
   */
  constructor(spark, { exec, now } = {}) {
    this.spark = spark;
    this._exec = exec ?? null;
    this._now = now ?? Date.now;
    /** null until known; false once every disk refused smartctl (never retried). */
    this._smartctlUsable = null;
    this.error = null;
  }

  /** @param {object} spark */
  setTarget(spark) {
    if (spark) this.spark = spark;
  }

  dispose() {}

  get options() {
    return { ...NAS_DEFAULTS, ...(this.spark?.nas ?? {}) };
  }

  async _run(cmd, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
    if (this._exec) return this._exec(this.spark, cmd, { timeoutMs });
    return sshExec(this.spark, cmd, { timeoutMs });
  }

  /**
   * Never throws. Resolves to `metrics.nas`, or null when the survey itself
   * failed (SSH gone, unparsable) so the caller keeps its previous reading.
   */
  async probe() {
    const opts = this.options;
    let sections;
    try {
      sections = splitSections(await this._run(buildSurveyCommand(opts)));
    } catch (err) {
      this.error = err?.message || "NAS survey failed";
      return null;
    }
    // Every section header is echoed unconditionally; a missing one means the
    // output was cut short, and an empty reading would masquerade as "no drives".
    const missing = SURVEY_SECTIONS.filter((name) => !(name in sections));
    // Headers arrive in survey order; anything else is not our script's output.
    const order = Object.keys(sections).filter((name) => SURVEY_SECTIONS.includes(name));
    if (!missing.length && order.some((name, i) => name !== SURVEY_SECTIONS[i])) missing.push("section order");
    if (missing.length) {
      this.error = `NAS survey output was incomplete (missing ${missing.join(", ")})`;
      return null;
    }

    // smartctl only for drives the platform gave no verdict for, only when
    // allowed, and never again once every disk refused it.
    const smart = new Map();
    const smartctlAvailable = String(sections.SMARTCTL || "").trim() === "yes";
    if (opts.smartctl && smartctlAvailable && this._smartctlUsable !== false) {
      const syno = parseSynoDisks(sections.SYNODISKS);
      const targets = [...parseBlock(sections.BLOCK).keys()]
        .filter((d) => synoHealth(syno.get(d) ?? {}).level == null)
        .slice(0, MAX_DRIVES);
      if (targets.length) {
        try {
          const out = await this._run(buildSmartctlCommand(targets), {
            timeoutMs: Math.min(120000, SMARTCTL_PER_DRIVE_S * 1000 * targets.length + 5000),
          });
          const parts = splitSections(out);
          let deniedAll = true;
          for (const device of targets) {
            const text = parts[`D${device.toUpperCase()}`] ?? "";
            if (!smartctlDenied(text)) deniedAll = false;
            const parsed = parseSmartCtlOutput(text);
            if (parsed.health || parsed.temperatureC != null || parsed.model || parsed.attrs) smart.set(device, parsed);
          }
          this._smartctlUsable = deniedAll && smart.size === 0 ? false : true;
        } catch {
          // transport hiccup or timeout: keep the survey readings
        }
      }
    }

    try {
      const metrics = buildNasMetrics(sections, { smart, now: this._now(), disabled: this.spark?.disabledDevices ?? [] });
      this.error = null;
      return metrics;
    } catch (err) {
      this.error = err?.message || "NAS survey could not be parsed";
      return null;
    }
  }
}
