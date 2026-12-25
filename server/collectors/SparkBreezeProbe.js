/**
 * SparkBreezeProbe — read-only telemetry probe for SparkBreeze on an NVIDIA DGX Spark:
 * - /run/spark-fan/status.json (mode 0644, rewritten every 2 s by spark_fan_daemon.py)
 * - /sys/devices/faux/dgx_spark_fan/status (mode 0444, live EC/driver telemetry)
 * - systemd unit states (spark-fan.service, spark-fan-module.service, spark-clock-caps.service)
 * - MokManager warm-reboot EC latch diagnostic (/sys/class/rtc/rtc0/time I/O error + 0 RPM)
 * - GB10 CPU cpufreq scaling_max_freq vs cpuinfo_max_freq (optional 3.3 GHz efficiency cap)
 *
 * Runs as a single read-only POSIX sh command as the SSH user (no root, no bus writes).
 * Every line printed starts with "sparkbreeze-probe " so SSH banners never pollute parsing.
 */
import { SPARKBREEZE_PROBE_TIMEOUT_MS, HOST_PATHS } from "../config.js";
import { sshExec } from "./ssh.js";
import fs from "fs";
import path from "path";

export const SPARKBREEZE_STATUS_FILE = "/run/spark-fan/status.json";
export const SPARKBREEZE_SYSFS_STATUS = "/sys/devices/faux/dgx_spark_fan/status";
export const SPARK_FAN_UNIT = "spark-fan.service";
export const SPARK_FAN_MODULE_UNIT = "spark-fan-module.service";
export const SPARK_CLOCK_CAPS_UNIT = "spark-clock-caps.service";
/** spark_fan_daemon.py writes status.json every 2 s (WatchdogSec=15); >15 s without update is stale. */
export const STALE_SECONDS = 15;
export const EFFICIENCY_CPU_CAP_KHZ = 3_300_000;

const STATUS_DIR = path.posix.dirname(SPARKBREEZE_STATUS_FILE);

export const SPARKBREEZE_PROBE_COMMAND = [
  `printf 'sparkbreeze-probe now %s\\n' "$(date +%s)"`,
  `if [ -d ${STATUS_DIR} ] && [ ! -x ${STATUS_DIR} ]; then printf 'sparkbreeze-probe file unreadable\\n'; ` +
    `elif [ ! -e ${SPARKBREEZE_STATUS_FILE} ]; then printf 'sparkbreeze-probe file none\\n'; ` +
    `elif [ ! -r ${SPARKBREEZE_STATUS_FILE} ]; then printf 'sparkbreeze-probe file unreadable\\n'; ` +
    `else printf 'sparkbreeze-probe json '; head -c 4096 ${SPARKBREEZE_STATUS_FILE} | tr -d '\\n'; printf '\\n'; fi`,
  `if [ -r ${SPARKBREEZE_SYSFS_STATUS} ]; then printf 'sparkbreeze-probe sysfs '; head -c 2048 ${SPARKBREEZE_SYSFS_STATUS} | tr -d '\\n'; printf '\\n'; ` +
    `else printf 'sparkbreeze-probe sysfs none\\n'; fi`,
  `for u in ${SPARK_FAN_UNIT} ${SPARK_FAN_MODULE_UNIT} ${SPARK_CLOCK_CAPS_UNIT}; do ` +
    `systemctl show -p LoadState -p ActiveState -p UnitFileState -p Result "$u" 2>/dev/null | sed "s/^/sparkbreeze-probe unit $u /"; done`,
  `if [ -e /sys/class/rtc/rtc0/time ]; then if head -c 32 /sys/class/rtc/rtc0/time >/dev/null 2>&1; ` +
    `then printf 'sparkbreeze-probe rtc ok\\n'; else printf 'sparkbreeze-probe rtc ioerr\\n'; fi; fi`,
  `for f in /sys/class/hwmon/hwmon*/fan*_input; do [ -r "$f" ] && printf 'sparkbreeze-probe hwfan %s\\n' "$(head -c 16 "$f" 2>/dev/null | tr -d '\\n')"; done`,
  `for p in /sys/devices/system/cpu/cpufreq/policy*; do [ -r "$p/cpuinfo_max_freq" ] && [ -r "$p/scaling_max_freq" ] && ` +
    `printf 'sparkbreeze-probe cpufreq %s %s\\n' "$(head -c 16 "$p/cpuinfo_max_freq" 2>/dev/null | tr -d '\\n')" "$(head -c 16 "$p/scaling_max_freq" 2>/dev/null | tr -d '\\n')"; done`,
].join("; ");

const LINE = /^sparkbreeze-probe (\S+)(?: (.*))?$/;
const UNIT_LINE = /^(\S+) (LoadState|ActiveState|UnitFileState|Result)=(\S*)$/;
const NO_UNIT = Object.freeze({ present: null, active: null, enabled: null, state: null, result: null });

function finiteInt(v) {
  return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null;
}

function nonNegNum(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function tempNum(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= -20 && v <= 150 ? Math.round(v * 10) / 10 : null;
}

function str(v) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s.length > 0 ? s : null;
}

function pairOfInts(v, min = 0, max = 20000) {
  if (!Array.isArray(v) || v.length < 2) return null;
  const a = Number(v[0]);
  const b = Number(v[1]);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a < min || b < min || a > max || b > max) return null;
  return [Math.round(a), Math.round(b)];
}

function unitState(u) {
  const load = u?.LoadState || null;
  const active = u?.ActiveState || null;
  const fileState = u?.UnitFileState || null;
  const result = u?.Result || null;
  if (load == null) return { ...NO_UNIT };
  if (load === "not-found") {
    return { present: false, active: false, enabled: false, state: "not installed", result: null };
  }
  let running = null;
  if (active === "active" || active === "reloading") running = true;
  else if (active === "inactive" || active === "failed") running = false;
  let enabled = null;
  if (fileState === "enabled" || fileState === "enabled-runtime") enabled = true;
  else if (fileState) enabled = false;
  return { present: true, active: running, enabled, state: active, result };
}

/**
 * Parse /sys/devices/faux/dgx_spark_fan/status key=value tokens.
 * @param {string} text
 */
export function parseDriverSysfsStatus(text) {
  if (!text || text === "none") return null;
  /** @type {Record<string, string>} */
  const kv = {};
  for (const tok of String(text).trim().split(/\s+/)) {
    const eq = tok.indexOf("=");
    if (eq <= 0) continue;
    kv[tok.slice(0, eq)] = tok.slice(eq + 1);
  }
  if (!("owner" in kv) && !("rpm" in kv) && !("policy_deci_c" in kv)) return null;
  const intOrNull = (s) => {
    if (s == null || s === "") return null;
    const n = Number(s);
    return Number.isFinite(n) ? Math.trunc(n) : null;
  };
  const parsePair = (s, max) => {
    if (!s) return null;
    const parts = s.split(",");
    if (parts.length < 2) return null;
    return pairOfInts([Number(parts[0]), Number(parts[1])], 0, max);
  };
  return {
    owner: str(kv.owner),
    ownerError: intOrNull(kv.owner_error),
    readOnly: kv.read_only === "1" ? true : kv.read_only === "0" ? false : null,
    autoRenew: kv.auto_renew === "1" ? true : kv.auto_renew === "0" ? false : null,
    leaseSec: intOrNull(kv.lease_sec),
    active: kv.active === "1" ? true : kv.active === "0" ? false : null,
    changed: kv.changed === "1" ? true : kv.changed === "0" ? false : null,
    policyDeciC: intOrNull(kv.policy_deci_c),
    rpm: parsePair(kv.rpm, 20000),
    baselineRpm: parsePair(kv.baseline_rpm, 20000),
    dutyPercent: parsePair(kv.duty_percent, 100),
    leaseMs: intOrNull(kv.lease_ms),
    tachError: intOrNull(kv.tach_error),
    idleError: intOrNull(kv.idle_error),
    nativeError: intOrNull(kv.native_error),
    dutyError: intOrNull(kv.duty_error),
    lastError: intOrNull(kv.last_error),
    restoreError: intOrNull(kv.restore_error),
    rpcBusyRetries: intOrNull(kv.rpc_busy_retries),
    sendRetries: intOrNull(kv.send_retries),
  };
}

function readDaemonJson(text, now) {
  let s;
  try {
    s = JSON.parse(text);
  } catch {
    return { status: "unreadable", why: "status.json is not valid JSON" };
  }
  if (!s || typeof s !== "object" || (!("level" in s) && !("feed_deci_c" in s))) {
    return { status: "unreadable", why: "not a SparkBreeze status file" };
  }
  const ts = typeof s.ts === "number" && Number.isFinite(s.ts) && s.ts > 0 ? s.ts : null;
  const ageS = now != null && ts != null ? Math.round(now - ts) : null;
  if (ageS == null) {
    return { status: "unknown", ageS: null };
  }
  if (Math.abs(ageS) > STALE_SECONDS) {
    return { status: "stale", ageS };
  }
  const level = finiteInt(s.level);
  const comps = s.components_c && typeof s.components_c === "object" ? s.components_c : {};
  return {
    status: "fresh",
    ageS: Math.max(0, ageS),
    level: level != null && level >= 0 && level <= 4 ? level : null,
    feedDeciC: nonNegNum(s.feed_deci_c),
    hottestC: tempNum(s.hottest_c),
    gpuC: tempNum(s.gpu_c),
    nvmeC: tempNum(comps.nvme),
    mlx5C: tempNum(comps.mlx5),
    rpm: pairOfInts(s.rpm, 0, 20000),
    dutyPercent: pairOfInts(s.duty_percent, 0, 100),
    leaseMs: nonNegNum(s.lease_ms),
    owner: str(s.owner),
    errors: {
      ownerError: finiteInt(s.owner_error),
      tachError: finiteInt(s.tach_error),
      idleError: finiteInt(s.idle_error),
      nativeError: finiteInt(s.native_error),
      dutyError: finiteInt(s.duty_error),
      lastError: finiteInt(s.last_error),
      restoreError: finiteInt(s.restore_error),
      rpcBusyRetries: nonNegNum(s.rpc_busy_retries),
      sendRetries: nonNegNum(s.send_retries),
    },
  };
}

function hasFatalDriverError(errors) {
  if (!errors) return false;
  for (const key of ["ownerError", "tachError", "restoreError", "lastError"]) {
    const v = errors[key];
    if (typeof v === "number" && v !== 0) return true;
  }
  return false;
}

function firstFatalDriverError(errors) {
  if (!errors) return null;
  for (const [key, label] of [
    ["ownerError", "owner_error"],
    ["tachError", "tach_error"],
    ["restoreError", "restore_error"],
    ["lastError", "last_error"],
  ]) {
    const v = errors[key];
    if (typeof v === "number" && v !== 0) return `${label}=${v}`;
  }
  return null;
}

/**
 * Pure parser for SPARKBREEZE_PROBE_COMMAND output.
 * @param {string} out
 */
export function parseSparkBreezeProbe(out) {
  let now = null;
  let fileState = null;
  let jsonText = null;
  let sysfsText = null;
  let rtc = null;
  let seen = false;
  /** @type {number[]} */
  const hwFans = [];
  /** @type {Array<{ hwMax: number, scalingMax: number }>} */
  const cpuFreqs = [];
  /** @type {Record<string, { LoadState?: string, ActiveState?: string, Result?: string }>} */
  const units = {};

  for (const raw of String(out ?? "").split("\n")) {
    const m = LINE.exec(raw.trimEnd());
    if (!m) continue;
    const [, key, rest = ""] = m;
    if (key === "now") {
      seen = true;
      now = /^\d+$/.test(rest) ? Number(rest) : null;
    } else if (key === "file" && (rest === "none" || rest === "unreadable")) {
      seen = true;
      fileState = rest;
    } else if (key === "json") {
      seen = true;
      fileState = "json";
      jsonText = rest;
    } else if (key === "sysfs") {
      seen = true;
      sysfsText = rest;
    } else if (key === "unit") {
      const u = UNIT_LINE.exec(rest);
      if (u) (units[u[1]] ??= {})[u[2]] = u[3];
    } else if (key === "rtc" && (rest === "ok" || rest === "ioerr")) {
      rtc = rest;
    } else if (key === "hwfan") {
      if (/^\d+$/.test(rest.trim())) hwFans.push(Number(rest.trim()));
    } else if (key === "cpufreq") {
      const parts = rest.trim().split(/\s+/);
      if (parts.length === 2 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
        cpuFreqs.push({ hwMax: Number(parts[0]), scalingMax: Number(parts[1]) });
      }
    }
  }
  if (!seen) return null;

  const daemonUnit = unitState(units[SPARK_FAN_UNIT]);
  const moduleUnit = unitState(units[SPARK_FAN_MODULE_UNIT]);
  const clockCapsUnit = unitState(units[SPARK_CLOCK_CAPS_UNIT]);
  const sysfs = parseDriverSysfsStatus(sysfsText);
  const daemon =
    fileState === "json"
      ? readDaemonJson(jsonText, now)
      : fileState === "unreadable"
        ? { status: "unreadable", why: `cannot read ${SPARKBREEZE_STATUS_FILE}` }
        : null;

  const fresh = daemon?.status === "fresh";
  const stale = daemon?.status === "stale";
  const unreadable = daemon?.status === "unreadable";

  const errors = fresh
    ? daemon.errors
    : sysfs
      ? {
          ownerError: sysfs.ownerError,
          tachError: sysfs.tachError,
          idleError: sysfs.idleError,
          nativeError: sysfs.nativeError,
          dutyError: sysfs.dutyError,
          lastError: sysfs.lastError,
          restoreError: sysfs.restoreError,
          rpcBusyRetries: sysfs.rpcBusyRetries,
          sendRetries: sysfs.sendRetries,
        }
      : null;

  // Shim MokManager warm-reboot EC latch signature (observed 3/3 on P4242 after MOK enrollment):
  // rtc0 returns EIO and stock ACPI fans read 0 RPM (or spark-fan-module fails preflight).
  const hwFansZero = hwFans.length > 0 && hwFans.every((v) => v === 0);
  const ecLatch =
    rtc === "ioerr" &&
    (hwFansZero || moduleUnit.state === "failed" || (errors?.tachError != null && errors.tachError !== 0));

  // Prefer fresh daemon status, then live sysfs status, then positive stock hwmon tachometers.
  const hwFanPair =
    !ecLatch && hwFans.length >= 2 && (hwFans[0] > 0 || hwFans[1] > 0)
      ? /** @type {[number, number]} */ ([hwFans[0], hwFans[1]])
      : null;
  const rpm = fresh && daemon.rpm ? daemon.rpm : !ecLatch && sysfs?.rpm ? sysfs.rpm : hwFanPair;
  const dutyPercent =
    fresh && daemon.dutyPercent
      ? daemon.dutyPercent
      : !ecLatch && sysfs?.dutyPercent && sysfs.dutyError === 0
        ? sysfs.dutyPercent
        : null;
  const level = fresh ? daemon.level : null;
  const feedDeciC = fresh ? daemon.feedDeciC : sysfs?.policyDeciC ?? null;
  const leaseMs = fresh ? daemon.leaseMs : sysfs?.leaseMs ?? null;
  const owner = (fresh ? daemon.owner : null) ?? sysfs?.owner ?? null;

  // GB10 CPU efficiency cap state from cpufreq policies.
  let clockCaps = null;
  if (cpuFreqs.length > 0 || clockCapsUnit.present != null) {
    const perfHwMaxKhz = cpuFreqs.length > 0 ? Math.max(...cpuFreqs.map((c) => c.hwMax)) : null;
    const perfPolicies = perfHwMaxKhz != null ? cpuFreqs.filter((c) => c.hwMax === perfHwMaxKhz) : [];
    const perfScalingMaxKhz = perfPolicies.length > 0 ? Math.max(...perfPolicies.map((c) => c.scalingMax)) : null;
    const cpuCapped =
      perfHwMaxKhz != null && perfScalingMaxKhz != null ? perfScalingMaxKhz < perfHwMaxKhz : null;
    const efficiencyCapActive =
      perfHwMaxKhz != null &&
      perfScalingMaxKhz != null &&
      perfHwMaxKhz > EFFICIENCY_CPU_CAP_KHZ &&
      perfScalingMaxKhz <= EFFICIENCY_CPU_CAP_KHZ;
    const persisted = Boolean(
      clockCapsUnit.present &&
        (clockCapsUnit.enabled === true ||
          (clockCapsUnit.enabled == null && clockCapsUnit.active === true))
    );
    clockCaps = {
      perfHwMaxKhz,
      perfScalingMaxKhz,
      cpuCapped,
      efficiencyCapActive,
      persisted,
      unit: clockCapsUnit,
    };
  }

  const fatalErr = firstFatalDriverError(errors);
  let state = "unknown";
  let why = null;

  if (ecLatch) {
    state = "ec-latch";
    why = "EC mailbox latched after warm reboot (rtc0 I/O error, 0 RPM)";
  } else if (daemonUnit.state === "failed" || moduleUnit.state === "failed") {
    state = "degraded";
    why =
      moduleUnit.state === "failed"
        ? `${SPARK_FAN_MODULE_UNIT} failed`
        : `${SPARK_FAN_UNIT} failed`;
  } else if (unreadable) {
    state = "degraded";
    why = daemon.why;
  } else if (stale && daemonUnit.active === true) {
    state = "degraded";
    why = `status.json stale (${daemon.ageS}s old while ${SPARK_FAN_UNIT} is active)`;
  } else if (hasFatalDriverError(errors)) {
    state = "degraded";
    why = `EC driver error (${fatalErr})`;
  } else if (sysfs?.readOnly === true) {
    state = "read-only";
  } else if (fresh && (level ?? 0) > 0) {
    state = "active";
  } else if (fresh && level === 0 && daemonUnit.active !== false) {
    state = "stock";
  } else if (sysfs?.active === true) {
    state = "active";
  } else if (
    (daemonUnit.present === true || moduleUnit.present === true || sysfs != null) &&
    daemonUnit.active === false
  ) {
    state = "off";
  } else if (
    daemonUnit.present === false &&
    moduleUnit.present === false &&
    sysfs == null &&
    fileState === "none"
  ) {
    state = "not installed";
  }

  return {
    available: true,
    state,
    why,
    level,
    feedDeciC,
    hottestC: fresh ? daemon.hottestC : null,
    gpuC: fresh ? daemon.gpuC : null,
    nvmeC: fresh ? daemon.nvmeC : null,
    mlx5C: fresh ? daemon.mlx5C : null,
    rpm,
    dutyPercent,
    baselineRpm: sysfs?.baselineRpm ?? null,
    leaseMs,
    owner,
    readOnly: sysfs?.readOnly ?? null,
    ageS: fresh || stale ? daemon.ageS : null,
    stale,
    ecLatch,
    errors,
    daemonUnit,
    moduleUnit,
    clockCaps,
    error: null,
  };
}

export class SparkBreezeProbe {
  /** @param {object} spark */
  constructor(spark) {
    this.spark = spark;
    this.error = null;
  }

  /** @param {object} spark */
  setTarget(spark) {
    this.spark = spark ?? this.spark;
    this.error = null;
  }

  dispose() {}

  _hasHostProc() {
    return fs.existsSync(path.join(HOST_PATHS.PROC, "1", "ns", "mnt"));
  }

  /**
   * Local Docker: enter host mount namespace so /run/spark-fan, /sys and systemd are visible.
   * @param {string} cmd
   * @returns {Promise<string>}
   */
  async _execLocal(cmd) {
    const { execFile } = await import("child_process");
    const useHostNs = this._hasHostProc();
    const file = useHostNs ? "nsenter" : "sh";
    const args = useHostNs
      ? ["--mount=" + path.join(HOST_PATHS.PROC, "1", "ns", "mnt"), "--", "sh", "-c", cmd]
      : ["-c", cmd];
    return new Promise((resolve, reject) => {
      execFile(file, args, { timeout: SPARKBREEZE_PROBE_TIMEOUT_MS }, (err, stdout, stderr) => {
        if (err) return reject(new Error(String(stderr || "").trim() || err.message));
        resolve(String(stdout).trim());
      });
    });
  }

  /**
   * Never throws — on failure returns `_default()` with `error` set.
   * @returns {Promise<object>}
   */
  async probe() {
    let out;
    try {
      out = this.spark?.isLocal
        ? await this._execLocal(SPARKBREEZE_PROBE_COMMAND)
        : await sshExec(this.spark, SPARKBREEZE_PROBE_COMMAND, { timeoutMs: SPARKBREEZE_PROBE_TIMEOUT_MS });
    } catch (err) {
      this.error = err.message || "SparkBreeze probe failed";
      return this._default();
    }

    const parsed = parseSparkBreezeProbe(out);
    if (!parsed) {
      this.error = "Unrecognised SparkBreeze probe output";
      return this._default();
    }
    this.error = null;
    return parsed;
  }

  _default() {
    return {
      available: false,
      state: "unknown",
      why: null,
      level: null,
      feedDeciC: null,
      hottestC: null,
      gpuC: null,
      nvmeC: null,
      mlx5C: null,
      rpm: null,
      dutyPercent: null,
      baselineRpm: null,
      leaseMs: null,
      owner: null,
      readOnly: null,
      ageS: null,
      stale: false,
      ecLatch: false,
      errors: null,
      daemonUnit: { ...NO_UNIT },
      moduleUnit: { ...NO_UNIT },
      clockCaps: null,
      error: this.error,
    };
  }
}
