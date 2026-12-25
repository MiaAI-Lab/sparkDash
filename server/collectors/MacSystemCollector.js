import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { SystemCollector, tagCollectionResult, parseMacGpuMemory, macGpuUsedMB } from "./SystemCollector.js";
import { sshExec } from "./ssh.js";
import { macMemoryFromOutput, macMemoryPressure } from "./macMemory.js";

const macTempProbeUrl = new URL("./macTempProbe.py", import.meta.url);

function defaultMacExec(spark, cmd, opts = {}) {
  const host = String(spark?.ssh?.host || "").trim();
  const isLocalMac = process.platform === "darwin" && (spark?.isLocal || host === "127.0.0.1" || host === "localhost");
  if (!isLocalMac) return sshExec(spark, cmd, opts);
  return new Promise((resolve, reject) => {
    execFile("/bin/sh", ["-c", cmd], { timeout: opts.timeoutMs || 10000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err && !opts.allowNonZeroExit) return reject(err);
      resolve(String(stdout || ""));
    });
  });
}

/**
 * MacSystemCollector — hardware metrics for an Apple Silicon Mac (unit kind
 * "mac"), always read over SSH with stock macOS tools. It returns the same
 * shapes as SystemCollector so poll loops and the UI need no new data paths.
 *
 * Non-privileged reads are batched into one SSH call per short window
 * (`_snapshot`). GPU activity and power come from `powermetrics`, which needs
 * passwordless `sudo -n`; when that is refused the GPU fields stay at their
 * defaults and the probe backs off instead of retrying every poll.
 */

const SNAPSHOT_TTL_MS = 1500;
const POWERMETRICS_BACKOFF_MS = 5 * 60 * 1000;
// A full HID sensor pass costs ~0.1 s of remote CPU (tens of sensors, one kernel
// round trip each), so temperature is read on its own slower cadence, not every poll.
const MACTEMP_TTL_MS = 3000;
const MACTEMP_BACKOFF_MS = 60 * 1000;
// Same plausibility band the probe applies. A reading outside it is a broken
// sensor, not a cold or hot Mac, so it must not reach the UI as a number.
const MACTEMP_PLAUSIBLE_MIN = 0;
const MACTEMP_PLAUSIBLE_MAX = 150;
const MB = 1024 * 1024;

const SECTION = "__SPARKDASH_SECTION__";

/** Shell snippet run on the Mac; each section is prefixed with a sentinel line. */
const SNAPSHOT_CMD = [
  `echo ${SECTION}sysctl`,
  "sysctl hw.memsize hw.pagesize vm.swapusage kern.boottime vm.page_pageable_internal_count vm.page_pageable_external_count vm.page_free_count vm.page_wired_count vm.page_purgeable_count kern.memorystatus_vm_pressure_level 2>/dev/null",
  `echo ${SECTION}vm_stat`,
  "vm_stat 2>/dev/null",
  `echo ${SECTION}top`,
  "top -l 1 -n 0 -s 0 2>/dev/null | grep -E '^CPU usage'",
  `echo ${SECTION}df`,
  "df -k 2>/dev/null",
  `echo ${SECTION}ioreg`,
  "/usr/sbin/ioreg -r -c IOBlockStorageDriver -k Statistics -l 2>/dev/null | grep -E '(\\+-o |\"BSD Name\"|\"Statistics\")' || true",
  `echo ${SECTION}gpu_memory`,
  "/usr/sbin/ioreg -r -d 1 -w 0 -c IOAccelerator 2>/dev/null | grep -o '\"In use system memory\"=[0-9]*' || true",
  `echo ${SECTION}netstat`,
  "IF=$(route -n get default 2>/dev/null | awk '/interface:/{print $2}'); [ -n \"$IF\" ] && netstat -ib -I \"$IF\" 2>/dev/null; [ -n \"$IF\" ] && echo \"ip $(ipconfig getifaddr \"$IF\" 2>/dev/null)\"",
].join("; ");

const POWERMETRICS_CMD =
  "sudo -n powermetrics -n 1 -i 500 --samplers gpu_power,cpu_power,thermal 2>/dev/null";

// The probe source travels on stdin (never argv), same seam as the training
// progress probe. `command -v` keeps a Mac without python3 a quiet "unavailable"
// instead of a shell error on every poll.
const MACTEMP_CMD =
  "if command -v python3 >/dev/null 2>&1; then python3 -I -S -; else printf '%s' 'SPARKDASH_PYTHON3_UNAVAILABLE'; fi";

/** Split sentinel-delimited output into { name: text }. */
export function splitSections(output) {
  const sections = {};
  let current = null;
  for (const line of String(output || "").split("\n")) {
    if (line.startsWith(SECTION)) {
      current = line.slice(SECTION.length).trim();
      sections[current] = [];
    } else if (current) {
      sections[current].push(line);
    }
  }
  return Object.fromEntries(Object.entries(sections).map(([k, v]) => [k, v.join("\n")]));
}

/** Parse `sysctl name: value` lines into a map. */
export function parseSysctl(text) {
  const out = {};
  for (const line of String(text || "").split("\n")) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  return out;
}

/** Boot epoch seconds from `kern.boottime` ("{ sec = 1790650919, usec = ... } ..."). */
export function parseBootTime(value) {
  const m = String(value || "").match(/sec\s*=\s*(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

/** Swap usage in MB from `vm.swapusage` ("total = 1024.00M  used = 77.94M ..."). */
export function parseSwapUsage(value) {
  const grab = (key) => {
    const m = String(value || "").match(new RegExp(`${key}\\s*=\\s*([\\d.]+)([KMG])`));
    if (!m) return 0;
    const n = parseFloat(m[1]);
    return Math.round(m[2] === "G" ? n * 1024 : m[2] === "K" ? n / 1024 : n);
  };
  return { total: grab("total"), used: grab("used"), free: grab("free") };
}

/** Parse `vm_stat` output into page counts plus the page size in bytes. */
export function parseVmStat(text) {
  const src = String(text || "");
  const pageSizeMatch = src.match(/page size of (\d+) bytes/);
  const pageSize = pageSizeMatch ? parseInt(pageSizeMatch[1], 10) : 16384;
  const pages = (label) => {
    const m = src.match(new RegExp(`${label}:\\s+(\\d+)`));
    return m ? parseInt(m[1], 10) : 0;
  };
  return {
    pageSize,
    free: pages("Pages free"),
    active: pages("Pages active"),
    inactive: pages("Pages inactive"),
    speculative: pages("Pages speculative"),
    wired: pages("Pages wired down"),
    compressed: pages("Pages occupied by compressor"),
    purgeable: pages("Pages purgeable"),
    anonymous: pages("Anonymous pages"),
    fileBacked: pages("File-backed pages"),
  };
}

/**
 * Unified memory in MB, counted like Activity Monitor's "Memory Used":
 * app memory (anonymous pages minus purgeable) + wired + compressor pages.
 * File-backed cache counts as available. Metal wires GPU allocations (MLX
 * weights, KV cache) while they are in use, but an idle MLX server's model can
 * be un-wired back into ordinary anonymous memory without being freed, so
 * wired alone is not "memory in use". Wired also holds the kernel's pages, so it
 * is not the GPU's share either: the pool is returned unsplit (`gpuUsed` 0) and
 * the collector fills the share from the GPU driver's own figure.
 */
export function unifiedMemoryFromVmStat(vm, memsizeBytes, pressureLevel) {
  const toMB = (count) => Math.round((count * vm.pageSize) / MB);
  const total = Math.round((Number(memsizeBytes) || 0) / MB);
  // Older vm_stat builds without an "Anonymous pages" line: fall back to active.
  const appPages = vm.anonymous > 0 ? Math.max(0, vm.anonymous - vm.purgeable) : vm.active;
  const used = Math.min(total || Infinity, toMB(vm.wired + appPages + vm.compressed));
  const available = Math.max(0, total - used);
  const percentage = total > 0 ? Math.round((used / total) * 100) : 0;
  const memoryPressure = macMemoryPressure(pressureLevel);
  const oomRisk = ({ normal: "low", warning: "medium", critical: "high" })[memoryPressure] ?? null;
  return { total, gpuUsed: 0, cpuUsed: used, used, available, percentage, oomRisk, memoryPressure };
}

/** CPU usage percentage from top's "CPU usage: 2.0% user, 6.25% sys, 91.74% idle". */
export function parseTopCpu(text) {
  const m = String(text || "").match(/([\d.]+)%\s+idle/);
  if (!m) return null;
  return Math.max(0, Math.min(100, Math.round(100 - parseFloat(m[1]))));
}

/** Disks (MB, like SystemCollector) from `df -k`; includes `/System/Volumes/Data` and mounted `/Volumes/*` external drives. */
export function parseDf(text, disabledDevices = []) {
  const disks = [];
  const seenData = String(text || "").includes("/System/Volumes/Data");
  for (const line of String(text || "").split("\n").slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 6) continue;
    const mount = parts.slice(8).join(" ") || parts[parts.length - 1];
    const [fsys, size, used, avail, pct] = parts;
    if (!mount.startsWith("/")) continue;
    if (mount === "/" && seenData) continue;
    const isDataOrRoot = mount === "/" || mount === "/System/Volumes/Data";
    const isExternalVolume =
      mount.startsWith("/Volumes/") &&
      mount !== "/Volumes/Recovery" &&
      !mount.startsWith("/Volumes/.");
    if (!isDataOrRoot && !isExternalVolume) continue;
    const total = Math.round((parseInt(size, 10) || 0) / 1024);
    if (total <= 0 || fsys === "devfs") continue;
    const device = fsys.split("/").pop() || fsys;
    disks.push({
      device,
      label: mount,
      used: Math.round((parseInt(used, 10) || 0) / 1024),
      total,
      available: Math.round((parseInt(avail, 10) || 0) / 1024),
      percentage: parseInt(pct, 10) || 0,
      readSpeed: 0,
      writeSpeed: 0,
      disabled: disabledDevices.includes(device) || disabledDevices.includes(mount),
    });
  }
  return disks;
}

/**
 * Parse per-device { readBytes, writeBytes } from `ioreg -r -c IOBlockStorageDriver -k Statistics -l`.
 *
 * ioreg prints one `+-o <name> <class ...>` line per node, then that node's
 * properties, then its children; the `+-o` column encodes depth. Scoping every
 * property to the node it appears under keeps the APFS container Statistics
 * sandwiched between them from bleeding into the synthetic media (diskN) and
 * volumes (diskNsM) nested inside the physical tree: a device reports its own
 * counters, and only a whole-disk IOMedia directly under an IOBlockStorageDriver
 * falls back to the driver's raw counters.
 */
export function parseIoregDiskBytes(text) {
  const byDev = new Map();
  // Open nodes as [+-o column, is IOBlockStorageDriver, BSD Name, stats]; when a
  // node closes, whatever remains on the stack is its parent.
  const stack = [];
  const close = (frame) => {
    const bsd = frame[2];
    const stats = frame[3];
    if (!bsd) return;
    if (stats !== null) {
      byDev.set(bsd, stats);
      return;
    }
    const parent = stack.length > 0 ? stack[stack.length - 1] : null;
    if (parent && parent[1] && parent[3] !== null && /^disk\d+$/.test(bsd)) {
      byDev.set(bsd, parent[3]);
    }
  };
  for (const line of String(text || "").split("\n")) {
    if (line.includes("+-o ")) {
      const col = line.indexOf("+-o");
      while (stack.length > 0 && stack[stack.length - 1][0] >= col) close(stack.pop());
      stack.push([col, line.includes("<class IOBlockStorageDriver,"), null, null]);
      continue;
    }
    if (stack.length === 0) continue;
    if (line.includes('"Statistics" =')) {
      const rb = line.match(/"Bytes(?: read from block device| \(Read\))"=(\d+)/);
      const wb = line.match(/"Bytes(?: written to block device| \(Write\))"=(\d+)/);
      if (rb && wb) {
        stack[stack.length - 1][3] = { readBytes: parseInt(rb[1], 10), writeBytes: parseInt(wb[1], 10) };
      }
      continue;
    }
    const m = line.match(/"BSD Name" = "([^"]+)"/);
    if (m) stack[stack.length - 1][2] = m[1];
  }
  while (stack.length > 0) close(stack.pop());
  return byDev;
}

/** Byte counters for the link-level row of `netstat -ib -I <iface>`. */
export function parseNetstatBytes(text) {
  for (const line of String(text || "").split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 11 && /^<Link#\d+>$/.test(parts[2])) {
      return { name: parts[0], rxBytes: parseInt(parts[6], 10) || 0, txBytes: parseInt(parts[9], 10) || 0 };
    }
  }
  return null;
}

/** GPU, CPU and thermal readings from `powermetrics` text output. */
export function parsePowermetrics(text) {
  const src = String(text || "");
  const num = (re) => {
    const m = src.match(re);
    return m ? parseFloat(m[1]) : null;
  };
  const mw = (re) => {
    const v = num(re);
    return v == null ? null : Math.round(v / 100) / 10; // mW -> W, one decimal
  };
  const pressure = src.match(/Current pressure level:\s*(\w+)/);
  return {
    gpuActivePct: num(/GPU HW active residency:\s*([\d.]+)%/),
    gpuFreqMHz: num(/GPU HW active frequency:\s*([\d.]+)\s*MHz/),
    gpuW: mw(/GPU Power:\s*([\d.]+)\s*mW/),
    cpuW: mw(/CPU Power:\s*([\d.]+)\s*mW/),
    aneW: mw(/ANE Power:\s*([\d.]+)\s*mW/),
    combinedW: mw(/Combined Power \(CPU \+ GPU \+ ANE\):\s*([\d.]+)\s*mW/),
    thermalPressure: pressure ? pressure[1] : null,
  };
}

const MAC_THROTTLING_PRESSURES = new Set(["heavy", "trapping", "sleeping", "serious", "critical", "slow"]);

/**
 * True when macOS reports thermal pressure that actually throttles clocks.
 *
 * `powermetrics` prints Nominal, Moderate, Heavy, Trapping, and Sleeping.
 * Moderate means active cooling has ramped up under sustained load while
 * holding full boost clocks (`pmset -g therm` still reports no thermal or
 * performance warning); Heavy and above (plus pmset's slow/critical states)
 * indicate actual throttling.
 */
export function macThermalThrottling(pressure) {
  return typeof pressure === "string" && MAC_THROTTLING_PRESSURES.has(pressure.trim().toLowerCase());
}

/**
 * What a Mac GPU reading actually measured. The base collector's default marks
 * every field unavailable (no GPU found), which the UI renders as "—"; a Mac
 * always measures unified memory, and GPU busy/power only through powermetrics.
 * A Mac has no GPU power limit.
 */
export function macGpuAvailability({ powermetrics, temperature, usage, powerDraw, memory }) {
  return {
    temperature: temperature != null,
    usage: Boolean(powermetrics) && (usage === undefined || Number.isFinite(usage)),
    powerDraw: Boolean(powermetrics) && (powerDraw === undefined || Number.isFinite(powerDraw)),
    powerLimit: false,
    vramUsed: memory === undefined || memory > 0,
    vramTotal: memory === undefined || memory > 0,
  };
}

/**
 * The probe's JSON, or null when there is nothing trustworthy to report.
 * A missing python3, a crash, an implausible reading and "no sensors" all
 * collapse to null so the UI keeps showing unavailable rather than a zero.
 */
export function parseMacTemps(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed || trimmed === "SPARKDASH_PYTHON3_UNAVAILABLE") return null;
  let doc;
  try {
    doc = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!doc || doc.ok !== true) return null;
  const finite = (entry) =>
    entry &&
    Number.isFinite(entry.celsius) &&
    entry.celsius > MACTEMP_PLAUSIBLE_MIN &&
    entry.celsius < MACTEMP_PLAUSIBLE_MAX
      ? {
          celsius: entry.celsius,
          sensors: Number.isFinite(entry.sensors) ? entry.sensors : null,
          // Which sensor group answered, in the vocabulary CpuMetrics already
          // documents ("smc", "powermetrics"). Dropped when the probe omits it.
          source: typeof entry.source === "string" && entry.source ? entry.source : null,
        }
      : null;
  const cpu = finite(doc.cpu);
  const gpu = finite(doc.gpu);
  if (!cpu && !gpu) return null;
  return { cpu, gpu };
}

export class MacSystemCollector extends SystemCollector {
  /**
   * @param {object} spark
   * @param {{ exec?: typeof sshExec }} [options] exec is the SSH runner (a test seam).
   */
  constructor(spark, { exec = defaultMacExec } = {}) {
    super(spark, { exec });
    /** @type {{ at: number, data: Record<string, string> } | null} */
    this._snapshotCache = null;
    /** @type {Promise<Record<string, string>> | null} */
    this._snapshotInflight = null;
    this._lastNet = null;
    this._lastPower = null;
    this._powermetricsBlockedUntil = 0;
    this._lastMacmon = null;
    this._macmonBlockedUntil = 0;
    /** @type {{ at: number, data: { cpu: object | null, gpu: object | null } } | null} */
    this._tempCache = null;
    /** @type {Promise<{ cpu: object | null, gpu: object | null } | null>} */
    this._tempInflight = null;
    this._lastTemp = null;
    this._tempBlockedUntil = 0;
  }

  _defaultGpu() {
    return { ...super._defaultGpu(), temperature: null, unavailable: [
      // powermetrics prints no die temperature on Apple Silicon, so the only source
      // is the AppleSMC Tg* sensors. This entry only survives when that probe
      // failed; collectGpu drops it once a reading exists.
      { metric: "gpu.temperature", reason: "AppleSMC Tg* sensors unreadable on this Mac (temperature probe failed or unavailable)" },
    ] };
  }

  _defaultCpu() {
    return { ...super._defaultCpu(), temperature: null, usageAvailable: false };
  }

  _defaultUnifiedMemory() {
    return { ...super._defaultUnifiedMemory(), memoryPressure: "unknown", oomRisk: null };
  }

  /** One batched SSH read shared by every collector call inside the TTL. */
  async _snapshot() {
    const now = Date.now();
    if (this._snapshotCache && now - this._snapshotCache.at < SNAPSHOT_TTL_MS) {
      return this._snapshotCache.data;
    }
    if (this._snapshotInflight) return this._snapshotInflight;
    // A Mac with no default route makes the trailing `[ -n "$IF" ] && ...`
    // guard exit nonzero even though every section printed. Keep the output.
    this._snapshotInflight = this._sshExec(this.spark, SNAPSHOT_CMD, { allowNonZeroExit: true })
      .then((out) => {
        const data = splitSections(out);
        this._snapshotCache = { at: Date.now(), data };
        return data;
      })
      .finally(() => {
        this._snapshotInflight = null;
      });
    return this._snapshotInflight;
  }

  async _powermetrics() {
    if (Date.now() < this._powermetricsBlockedUntil) return this._lastPower;
    try {
      const out = await this._sshExec(this.spark, POWERMETRICS_CMD, { timeoutMs: 8000 });
      const parsed = parsePowermetrics(out);
      if (parsed.gpuActivePct == null && parsed.combinedW == null) {
        // sudo refused or powermetrics unavailable: stop asking for a while.
        this._powermetricsBlockedUntil = Date.now() + POWERMETRICS_BACKOFF_MS;
        this._lastPower = null;
        return null;
      }
      this._lastPower = parsed;
      return parsed;
    } catch {
      this._powermetricsBlockedUntil = Date.now() + POWERMETRICS_BACKOFF_MS;
      this._lastPower = null;
      return null;
    }
  }

  /**
   * Unprivileged macmon fallback when `sudo -n powermetrics` is unavailable (#529).
   * Shares SystemCollector._macmonSample()'s 1.5 s cache/in-flight dedup and backs off
   * for 60 s when macmon is absent or fails so Macs without macmon stay quiet.
   */
  async _macmonFallback() {
    if (Date.now() < this._macmonBlockedUntil) return null;
    try {
      const sample = await this._macmonSample(this._sshExec);
      this._lastMacmon = sample;
      return sample;
    } catch {
      this._macmonBlockedUntil = Date.now() + 60_000;
      this._lastMacmon = null;
      return null;
    }
  }

  /**
   * SoC die and SSD temperatures from the HID thermal services (IOHIDEventSystemClient).
   * Unprivileged, but a full pass costs the remote ~0.1 s of CPU, so results are
   * cached for MACTEMP_TTL_MS and a failure backs off rather than being retried
   * on every poll.
   * @returns {Promise<{ cpu: object | null, gpu: object | null } | null>}
   */
  async _temps() {
    const now = Date.now();
    if (this._tempCache && now - this._tempCache.at < MACTEMP_TTL_MS) return this._tempCache.data;
    if (now < this._tempBlockedUntil) return this._lastTemp;
    if (this._tempInflight) return this._tempInflight;
    this._tempInflight = this._readTemps()
      .then((data) => {
        if (!data) {
          // Probe missing, python3 absent, or nothing plausible read: stop asking.
          this._tempBlockedUntil = Date.now() + MACTEMP_BACKOFF_MS;
          this._lastTemp = null;
          return null;
        }
        this._tempCache = { at: Date.now(), data };
        this._lastTemp = data;
        return data;
      })
      .catch(() => {
        this._tempBlockedUntil = Date.now() + MACTEMP_BACKOFF_MS;
        this._lastTemp = null;
        return null;
      })
      .finally(() => {
        this._tempInflight = null;
      });
    return this._tempInflight;
  }

  async _readTemps() {
    const source = await readFile(macTempProbeUrl, "utf8");
    const out = await this._sshExec(this.spark, MACTEMP_CMD, {
      input: source,
      timeoutMs: 8000,
      maxBuffer: 256 * 1024,
    });
    return parseMacTemps(out);
  }

  async _unified(snap) {
    snap = snap ?? (await this._snapshot());
    const sys = parseSysctl(snap.sysctl);
    const mem = unifiedMemoryFromVmStat(parseVmStat(snap.vm_stat), sys["hw.memsize"], sys["kern.memorystatus_vm_pressure_level"]);
    const native = macMemoryFromOutput(`${snap.sysctl}\n${snap.vm_stat}`);
    const used = native.used ?? mem.used;
    const gpuUsed = macGpuUsedMB({ gpuInUseBytes: parseMacGpuMemory(snap.gpu_memory) }, used) ?? 0;
    return { ...mem, ...native, gpuUsed, cpuUsed: used - gpuUsed };
  }

  async collectGpu() {
    try {
      const [power, mem, temps] = await Promise.all([this._powermetrics(), this._unified(), this._temps()]);
      const base = this._defaultGpu();
      const macmon = power ? null : await this._macmonFallback();
      const r1 = (n) => Math.round(Number(n) * 10) / 10;
      const macmonGpuTemp = macmon && Number.isFinite(Number(macmon.temp?.gpu_temp_avg)) && Number(macmon.temp.gpu_temp_avg) > 0
        ? r1(macmon.temp.gpu_temp_avg)
        : null;
      // powermetrics prints no die temperature on Apple Silicon; the GPU's thermal
      // sensors are AppleSMC Tg* keys, readable unprivileged. When the probe is
      // unavailable (and macmon is not answering) the field stays null.
      const gpuTemperature = temps?.gpu?.celsius ?? macmonGpuTemp;
      const gpuUnavailable = gpuTemperature == null ? base.unavailable : [];
      if (!power && !macmon) {
        return tagCollectionResult({
          ...base,
          unavailable: gpuUnavailable,
          temperature: gpuTemperature,
          usage: null,
          power: { draw: null, limit: 0, systemDraw: null },
          vram: { used: mem.used, total: mem.total, percentage: mem.percentage, available: mem.available },
          powermetricsAvailable: false,
          metricAvailability: macGpuAvailability({ powermetrics: false, temperature: gpuTemperature }),
        }, mem.total > 0);
      }
      if (!power && macmon) {
        const usage = Number.isFinite(Number(macmon.gpu_usage?.[1])) ? Math.round(Number(macmon.gpu_usage[1]) * 100) : null;
        const draw = Number.isFinite(Number(macmon.gpu_power)) ? r1(macmon.gpu_power) : null;
        const systemDraw = Number.isFinite(Number(macmon.sys_power)) ? r1(macmon.sys_power) : null;
        const freq = Number.isFinite(Number(macmon.gpu_usage?.[0])) ? Math.round(Number(macmon.gpu_usage[0])) : 0;
        return tagCollectionResult({
          ...base,
          unavailable: gpuUnavailable,
          temperature: gpuTemperature,
          usage,
          power: { draw, limit: 0, systemDraw },
          vram: { used: mem.used, total: mem.total, percentage: mem.percentage, available: mem.available },
          processes: [],
          throttle: this._buildThrottle({ swThermal: false, smClockMHz: freq }),
          thermalPressure: null,
          powermetricsAvailable: true,
          metricAvailability: macGpuAvailability({ powermetrics: true, temperature: gpuTemperature, usage, powerDraw: draw, memory: mem.total }),
        }, mem.total > 0);
      }
      const thermal = macThermalThrottling(power.thermalPressure);
      return tagCollectionResult({
        ...base,
        unavailable: gpuUnavailable,
        temperature: gpuTemperature,
        usage: Number.isFinite(power.gpuActivePct) ? Math.round(power.gpuActivePct) : null,
        power: {
          draw: Number.isFinite(power.gpuW) ? power.gpuW : null,
          limit: 0,
          systemDraw: Number.isFinite(power.combinedW) ? power.combinedW : null,
        },
        vram: { used: mem.used, total: mem.total, percentage: mem.percentage, available: mem.available },
        processes: [],
        throttle: this._buildThrottle({ swThermal: thermal, smClockMHz: power.gpuFreqMHz }),
        thermalPressure: power.thermalPressure,
        powermetricsAvailable: true,
        metricAvailability: macGpuAvailability({ powermetrics: true, temperature: gpuTemperature, usage: power.gpuActivePct, powerDraw: power.gpuW, memory: mem.total }),
      }, mem.total > 0);
    } catch (err) {
      console.error(`[MacSystemCollector] GPU error for ${this.spark.id}:`, err.message);
      return this._defaultGpu();
    }
  }

  async collectCpu() {
    try {
      const [snap, temps] = await Promise.all([this._snapshot(), this._temps()]);
      const parsedUsage = parseTopCpu(snap.top);
      const valid = parsedUsage != null && Number.isFinite(parsedUsage);
      const usage = valid ? parsedUsage : null;
      this.lastCpuUsagePct = usage;
      const macmon = this._lastPower
        ? null
        : (this._lastMacmon ?? (Date.now() < this._powermetricsBlockedUntil ? await this._macmonFallback() : null));
      const draw = Number.isFinite(this._lastPower?.cpuW)
        ? this._lastPower.cpuW
        : Number.isFinite(Number(macmon?.cpu_power))
          ? Math.round(Number(macmon.cpu_power) * 10) / 10
          : null;
      const macmonCpuTemp = macmon && Number.isFinite(Number(macmon.temp?.cpu_temp_avg)) && Number(macmon.temp.cpu_temp_avg) > 0
        ? Math.round(Number(macmon.temp.cpu_temp_avg) * 10) / 10
        : null;
      // Mean over the AppleSMC Tp/Te/Ts group, the same convention
      // agents/macos/sparkdash_mac_agent.py uses. No Apple Silicon chip exposes a
      // sensor literally named "CPU temperature", so this is a group mean rather
      // than a per-cluster reading. See macTempProbe.py for the mapping.
      const temperature = temps?.cpu?.celsius ?? macmonCpuTemp;
      const measured = temperature != null;
      // CpuPanel picks its provenance tooltip from temperatureLabel: left unset,
      // the reading gets described as "an ACPI/board thermal zone", which is wrong
      // for Apple Silicon. "CPU" is what SystemCollector uses for a CPU sensor
      // group, and it keeps the tile titled simply "CPU temperature".
      const temperatureLabel = measured ? "CPU" : null;
      const temperatureSource = temps?.cpu?.celsius != null
        ? (temps.cpu.source ?? null)
        : (macmonCpuTemp != null ? "macmon" : null);
      return tagCollectionResult(
        { usage, usageAvailable: valid, temperature, temperatureLabel, temperatureSource, draw, tdp: 0 },
        valid
      );
    } catch (err) {
      console.error(`[MacSystemCollector] CPU error for ${this.spark.id}:`, err.message);
      return this._defaultCpu();
    }
  }

  async collectRam() {
    try {
      const snap = await this._snapshot();
      const mem = await this._unified(snap);
      const swap = parseSwapUsage(parseSysctl(snap.sysctl)["vm.swapusage"]);
      return { used: mem.used, total: mem.total, percentage: mem.percentage, swap, physical: mem.physical, memoryPressure: mem.memoryPressure };
    } catch (err) {
      console.error(`[MacSystemCollector] RAM error for ${this.spark.id}:`, err.message);
      return this._defaultRam();
    }
  }

  async collectUnifiedMemory() {
    try {
      const mem = await this._unified();
      return { ...mem, bandwidth: { current: 0, peak: 0 } };
    } catch (err) {
      console.error(`[MacSystemCollector] Unified memory error for ${this.spark.id}:`, err.message);
      return this._defaultUnifiedMemory();
    }
  }

  async collectStorage() {
    try {
      const snap = await this._snapshot();
      const disks = parseDf(snap.df, this.spark.disabledDevices || []);
      const ioByDev = parseIoregDiskBytes(snap.ioreg);
      if (ioByDev.size > 0) {
        const now = Date.now();
        const prev = this._lastDiskIo;
        const dtSec = prev ? (now - prev.time) / 1000 : 0;
        if (prev && dtSec > 0) {
          for (const d of disks) {
            const parent = (String(d.device).match(/^(disk\d+)/) || [])[1];
            // Sealed system root mounts as a snapshot (disk3s1s1) of the System
            // volume (disk3s1); only the snapshot suffix differs.
            const base = (String(d.device).match(/^(disk\d+s\d+)/) || [])[1];
            const key = ioByDev.has(d.device)
              ? d.device
              : (base && base !== d.device && ioByDev.has(base) ? base : null)
                ?? (parent && ioByDev.has(parent) ? parent : null);
            if (!key || !prev.byDev.has(key)) continue;
            const p = prev.byDev.get(key);
            const c = ioByDev.get(key);
            d.readSpeed = Math.max(0, Math.round((c.readBytes - p.readBytes) / dtSec));
            d.writeSpeed = Math.max(0, Math.round((c.writeBytes - p.writeBytes) / dtSec));
          }
        }
        this._lastDiskIo = { time: now, byDev: ioByDev };
      }
      return disks;
    } catch (err) {
      console.error(`[MacSystemCollector] Storage error for ${this.spark.id}:`, err.message);
      return [];
    }
  }

  async collectNetwork() {
    try {
      const snap = await this._snapshot();
      const counters = parseNetstatBytes(snap.netstat);
      if (!counters) return this._defaultNetwork();
      const ipMatch = String(snap.netstat || "").match(/^ip\s+([\d.]+)/m);
      const now = Date.now();
      const last = this._lastNet && this._lastNet.name === counters.name ? this._lastNet : null;
      const dtSec = last ? (now - last.time) / 1000 : 0;
      const rxSpeed = dtSec > 0 ? (counters.rxBytes - last.rxBytes) / dtSec : 0;
      const txSpeed = dtSec > 0 ? (counters.txBytes - last.txBytes) / dtSec : 0;
      this._lastNet = { ...counters, time: now };
      const interfaces = this._tagDisabledInterfaces([
        {
          name: counters.name,
          rxSpeed: Math.max(0, Math.round(rxSpeed)),
          txSpeed: Math.max(0, Math.round(txSpeed)),
          ip: ipMatch ? ipMatch[1] : null,
          operstate: "up",
          disabled: false,
        },
      ]);
      return { primaryInterface: counters.name, linkSpeedMbps: null, interfaces, wolMac: null };
    } catch (err) {
      console.error(`[MacSystemCollector] Network error for ${this.spark.id}:`, err.message);
      return this._defaultNetwork();
    }
  }

  /** Boot epoch seconds, or null. Used for uptime. */
  async readBootTime() {
    const snap = await this._snapshot();
    return parseBootTime(parseSysctl(snap.sysctl)["kern.boottime"]);
  }

  async detectHardware() {
    try {
      const out = await this._sshExec(
        this.spark,
        "sysctl hw.model hw.ncpu hw.memsize hw.perflevel0.physicalcpu hw.perflevel1.physicalcpu machdep.cpu.brand_string 2>/dev/null"
      );
      const sys = parseSysctl(out);
      const chip = sys["machdep.cpu.brand_string"] || null;
      const cores = parseInt(sys["hw.ncpu"] || "", 10);
      const memBytes = Number(sys["hw.memsize"]) || 0;
      return {
        device: sys["hw.model"] ? `Mac (${sys["hw.model"]})` : "Apple Silicon Mac",
        cpuModel: chip,
        cpuCores: Number.isInteger(cores) && cores > 0 ? cores : null,
        totalMemoryGB: memBytes > 0 ? Math.round(memBytes / 1024 ** 3) : null,
        gpuChip: chip,
        cudaDriver: null,
      };
    } catch {
      return null;
    }
  }

  /** Mac units are always remote; liveness goes through the SSH test path. */
  async pingHost() {
    await this._sshExec(this.spark, "true");
    return true;
  }
}
