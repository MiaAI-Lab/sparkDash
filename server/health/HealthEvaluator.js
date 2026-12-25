import { healthI18n } from "../i18n/messages.js";

/**
 * Fleet health findings: small, explainable rules over metrics sparkDash
 * already collects. One evaluator per Spark keeps the few bits of state the
 * rules need (sample streaks, the last kernel-error counters).
 *
 * A finding is { id, severity: "warn" | "critical", title, detail, hint }.
 * Rules never throw and never guess: a missing metric simply raises nothing.
 */

import { ETH_LOSS_COUNTERS, ETH_PRESSURE_COUNTERS } from "../collectors/roce.js";
import { NAS_DEFAULTS } from "../collectors/NasProbe.js";

/**
 * Samples the low-power condition must hold for. A stall that clears within a
 * couple of minutes is normal sync/pipeline overhead, not a stuck GPU, so the
 * streak is long enough to ignore it (30 samples: ~30 s at a 1 s poll, ~60 s at
 * the 2 s default) while still catching a sustained wedge.
 */
export const LOW_POWER_STREAK = 30;
/**
 * How long measured inference progress keeps the low-power warning suppressed.
 * Bound the evidence so an old successful poll cannot hide a sustained stall.
 */
export const LOW_POWER_PROGRESS_MS = 60 * 1000;
/** Kernel-error findings stay visible this long after the counter last rose. */
export const KERNEL_FINDING_TTL_MS = 60 * 60 * 1000;

const DEFAULT_TEMP_THRESHOLDS = Object.freeze({ warnC: 85, criticalC: 90 });
export const MEM_AVAIL_WARN_MB = 3072;
export const MEM_AVAIL_CRITICAL_MB = 1536;
const LOW_POWER_UTIL = 90;
/**
 * The draw below which "busy" is not credible. Anchored to idle draw rather
 * than a fixed guess: on a discrete card idle is ~10-20 W so 15 W sits well
 * under load, but on an integrated part like the GB10 the GPU draws ~10 W at
 * idle, so 15 W also caught ordinary memory-bound decode and barrier waits that
 * report ~96 % kernel residency at ~14 W. 11 W means "at or about idle draw",
 * which is the state this rule is looking for.
 */
const LOW_POWER_WATTS = 11;
const LINK_MIN_MBPS = 1000;
/**
 * Two backends can share a large unified pool without either being at risk: a
 * 512 GB Mac Studio serving two models with 135 GB still free is not running
 * out of memory. The finding keeps the original line (70 % in use) but only
 * while the absolute headroom is also small (under 64 GB), or fires on its own
 * once headroom drops under 15 % of the pool. On a 128 GB Spark 70 % already
 * means under 64 GB free, so smaller units are judged exactly as before. Sizes
 * are MB, the unit every collector reports total and available in.
 */
const CONCURRENCY_PCT = 70;
const CONCURRENCY_FREE_FRACTION = 0.15;
const CONCURRENCY_FREE_FLOOR_MB = 64 * 1024;
/**
 * A percentage is only used when a collector reported no usable total/available
 * pair: 85 % is the point where a large pool is down to a few percent of
 * headroom in practice, and it keeps older snapshots judged the same way.
 */
const CONCURRENCY_FALLBACK_PCT = 85;

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/**
 * Token counters and live positions that prove work between two polls.
 * Rates are deliberately absent: a probe can keep a positive rate across a
 * failed /metrics read or a counterless busy health check, so only counters
 * that actually rose are evidence.
 */
const PROGRESS_COUNTERS = Object.freeze([
  "totalOutputTokens",
  "totalPromptTokens",
  "prefillProgressTokens",
  "generationProgressTokens",
]);

/** Stable identity for one probed endpoint: port, backend and served model. */
function endpointKey(entry) {
  const port = num(entry?.port);
  const backend = typeof entry?.backend === "string" ? entry.backend : "";
  const modelId = typeof entry?.modelId === "string" ? entry.modelId : "";
  return `${port}|${backend}|${modelId}`;
}

/** Token counters and live positions, with unusable values as null. */
function progressCounters(entry) {
  const out = {};
  for (const key of PROGRESS_COUNTERS) {
    const value = num(entry?.[key]);
    out[key] = value != null && value >= 0 ? value : null;
  }
  return out;
}

/** True when any counter rose. A reset (lower value) is a new baseline, not progress. */
function countersAdvanced(prev, next) {
  for (const key of PROGRESS_COUNTERS) {
    const before = prev[key];
    const after = next[key];
    if (before != null && after != null && after > before) return true;
  }
  return false;
}

/** A timestamp is recent only when it is a real past instant inside the window. */
function isRecentProgress(at, now) {
  return at != null && at <= now && now - at < LOW_POWER_PROGRESS_MS;
}

/**
 * The GPU thresholds below are tuned for NVIDIA cards. Other vendors (Intel Arc
 * today) stay in the displayed panel and the power totals but are not judged
 * here: their temperature, utilisation and power-cap behaviour differ, so the
 * rules are fed from the NVIDIA devices only. A host with no per-device list
 * (older snapshot shape) or only NVIDIA cards gets the aggregate unchanged.
 * Returns null when the host has GPUs but none are NVIDIA.
 */
function nvidiaView(gpu) {
  const devices = Array.isArray(gpu?.gpus) ? gpu.gpus : null;
  if (!devices || devices.every((d) => (d?.vendor ?? "nvidia") === "nvidia")) return gpu;
  const nv = devices.filter((d) => (d?.vendor ?? "nvidia") === "nvidia");
  if (!nv.length) return gpu?.kernelErrors ? { kernelErrors: gpu.kernelErrors } : null;
  const max = (key) => Math.max(...nv.map((d) => num(d[key]) ?? 0));
  const draw = nv.reduce((sum, d) => sum + (num(d.power?.draw) ?? 0), 0);
  return {
    ...gpu,
    temperature: max("temperature"),
    usage: max("usage"),
    power: { ...gpu.power, draw: Math.round(draw * 100) / 100 },
  };
}

export class HealthEvaluator {
  /**
   * @param {{ now?: () => number, thresholds?: () => { warnC: number, criticalC: number, memWarnMb?: number } }} [opts]
   *   `thresholds` is read on every evaluation, so a settings change applies
   *   on the next sample without rebuilding the evaluator. `memWarnMb` is the
   *   available-memory warning floor in MB; omitting it keeps the 3 GB default.
   */
  constructor({ now = Date.now, thresholds = () => DEFAULT_TEMP_THRESHOLDS } = {}) {
    this._now = now;
    this._thresholds = thresholds;
    this._lowPowerStreak = 0;
    this._kernel = { xid: null, oom: null };
    this._kernelAt = { xid: 0, oom: 0 };
    this._kernelLast = { xid: null, oom: null };
    /** Per-endpoint cumulative counters and the last time they advanced. */
    this._llmProgress = new Map();
    /** Latest measured progress across the endpoints available right now, or null. */
    this.llmProgressAt = null;
    /** Whether local or head progress is recent enough to explain a busy low-power GPU. */
    this.lowPowerProgressing = false;
    /** Events produced by the latest evaluate() (kernel counters rising). */
    this.pendingEvents = [];
  }

  /**
   * @param {{ gpu?: any, unifiedMemory?: any, network?: any, llm?: any[], headLlmProgressAt?: number|null }} metrics
   * @param {"gpu"|"llm"|"other"} [domain] "gpu" advances the per-sample streaks,
   *   "llm" advances the per-endpoint inference-progress counters.
   * @returns {Array<{id:string,severity:string,title:string,detail:string,hint:string}>}
   */
  evaluate(metrics, domain = "other") {
    this.pendingEvents = [];
    const out = [];
    try {
      const gpu = nvidiaView(metrics?.gpu ?? null);
      const mem = metrics?.unifiedMemory ?? null;
      const net = metrics?.network ?? null;
      const llm = Array.isArray(metrics?.llm) ? metrics.llm : [];
      this._trackLlmProgress(llm, domain, metrics?.headLlmProgressAt);
      this._thermal(gpu, out);
      this._lowPower(gpu, domain, out);
      this._memory(mem, out);
      this._kernelErrors(gpu, out);
      this._concurrency(llm, mem, out);
      this._link(net, out);
      this._roce(metrics?.roce ?? null, out);
      this._nas(metrics?.nas ?? null, metrics?.nasThresholds ?? null, out);
      this._sparkbreeze(metrics?.sparkbreeze ?? null, out);
    } catch {
      /* a rule bug must never break the poll loop */
    }
    return out.map((finding) => {
      const i18n = healthI18n(finding);
      return i18n ? { ...finding, i18n } : finding;
    });
  }

  _thermal(gpu, out) {
    const t = num(gpu?.temperature);
    let { warnC, criticalC } = this._thresholds() ?? {};
    if (num(warnC) == null || num(criticalC) == null || warnC >= criticalC) ({ warnC, criticalC } = DEFAULT_TEMP_THRESHOLDS);
    if (t == null || t < warnC) return;
    const critical = t >= criticalC;
    out.push({
      id: "thermal",
      severity: critical ? "critical" : "warn",
      title: critical ? "GPU is close to its shutdown temperature" : "GPU is running hot",
      detail: `${Math.round(t)}°C (warns at ${warnC}°C, critical at ${criticalC}°C).`,
      hint: "Check airflow and the room temperature, and that nothing blocks the vents. Lower the power limit or the load if it keeps climbing.",
    });
  }

  /**
   * Remember which endpoints are doing real work. Only a fresh LLM poll may
   * advance the counters; every evaluation prunes endpoints that disappeared,
   * went unavailable or errored, so a disabled probe cannot keep a stale
   * "progressing" verdict alive.
   */
  _trackLlmProgress(llm, domain, headAt) {
    const now = this._now();
    const current = new Map();
    for (const entry of llm) {
      if (!entry || entry.available !== true || entry.measurementValid === false || entry.error) continue;
      current.set(endpointKey(entry), entry);
    }
    for (const key of this._llmProgress.keys()) {
      if (!current.has(key)) this._llmProgress.delete(key);
    }
    if (domain === "llm") {
      for (const [key, entry] of current) {
        const counters = progressCounters(entry);
        const prev = this._llmProgress.get(key);
        const at = prev && countersAdvanced(prev.counters, counters) ? now : prev?.at ?? null;
        this._llmProgress.set(key, { counters, at });
      }
    }
    let latest = null;
    for (const key of current.keys()) {
      const at = this._llmProgress.get(key)?.at ?? null;
      if (at != null && (latest == null || at > latest)) latest = at;
    }
    this.llmProgressAt = latest;
    this.lowPowerProgressing = isRecentProgress(latest, now) || isRecentProgress(num(headAt), now);
  }

  _lowPower(gpu, domain, out) {
    const util = num(gpu?.usage);
    const draw = num(gpu?.power?.draw);
    if (util == null || draw == null) {
      if (domain === "gpu") this._lowPowerStreak = 0;
      return;
    }
    const suspicious = util >= LOW_POWER_UTIL && draw < LOW_POWER_WATTS;
    if (domain === "gpu") this._lowPowerStreak = suspicious ? this._lowPowerStreak + 1 : 0;
    if (this._lowPowerStreak < LOW_POWER_STREAK) return;
    // Measured inference progress explains a busy GPU at idle draw; the streak
    // keeps counting so the warning returns as soon as the evidence ages out.
    if (this.lowPowerProgressing) return;
    out.push({
      id: "low-power",
      severity: "warn",
      title: "GPU has high utilisation with low power draw",
      detail: `${Math.round(util)}% utilisation but only ${draw.toFixed(1)} W for ${this._lowPowerStreak} samples in a row.`,
      hint: "This can be normal during memory-bound decode. Check workload progress and token throughput first; if progress has stopped, inspect driver logs and power-management settings.",
    });
  }

  _memory(mem, out) {
    // macOS reports native pressure; when it could not be read ("unknown"), fall back to headroom.
    if (mem?.memoryPressure === "normal") return;
    if (mem?.memoryPressure === "warning" || mem?.memoryPressure === "critical") {
      const critical = mem.memoryPressure === "critical";
      out.push({
        id: "memory",
        severity: critical ? "critical" : "warn",
        title: critical ? "Memory pressure is critical" : "Memory pressure is elevated",
        detail: `macOS reports ${mem.memoryPressure} memory pressure.`,
        hint: "Stop a model you are not using or lower its context length to reduce memory use.",
      });
      return;
    }
    const avail = num(mem?.available);
    const total = num(mem?.total);
    if (avail == null || total == null || total <= 0) return;
    let warnMb = num(this._thresholds()?.memWarnMb);
    if (warnMb == null || warnMb <= MEM_AVAIL_CRITICAL_MB) warnMb = MEM_AVAIL_WARN_MB;
    if (avail >= warnMb) return;
    const critical = avail < MEM_AVAIL_CRITICAL_MB;
    out.push({
      id: "memory",
      severity: critical ? "critical" : "warn",
      title: critical ? "Unified memory is almost exhausted" : "Unified memory is running low",
      detail: `${(avail / 1024).toFixed(1)} GB available of ${(total / 1024).toFixed(0)} GB.`,
      hint: "The kernel may start killing processes. Stop a model you are not using, lower the context length or the GPU memory utilisation.",
    });
  }

  _kernelErrors(gpu, out) {
    const ke = gpu?.kernelErrors;
    if (!ke) return;
    const now = this._now();
    const rules = [
      ["xid", "xid", "NVIDIA Xid error", "A GPU or driver error was logged by the kernel",
        "Look up the Xid code in NVIDIA's Xid catalog. Repeated driver-class Xids point at hardware or a driver bug."],
      ["oom", "oom", "Kernel killed a process (out of memory)", "The kernel's OOM killer ended a process",
        "Something ran out of memory. Lower the model's memory use or stop other workloads."],
    ];
    for (const [key, id, title, what, hint] of rules) {
      const count = num(key === "xid" ? ke.xid : ke.oomKills);
      if (count == null) continue;
      const prev = this._kernel[key];
      this._kernel[key] = count;
      if (prev != null && count > prev) {
        this._kernelAt[key] = now;
        const last = key === "xid" && typeof ke.lastXid === "string" && ke.lastXid ? ` (${ke.lastXid})` : "";
        this.pendingEvents.push({
          type: `health.${id}`,
          severity: "error",
          message: `${title}: ${count - prev} new since the last check${last}`,
        });
        this._kernelLast[key] = key === "xid" ? ke.lastXid ?? null : null;
      }
      if (this._kernelAt[key] && now - this._kernelAt[key] < KERNEL_FINDING_TTL_MS) {
        const extra = key === "xid" && this._kernelLast.xid ? ` Latest: ${this._kernelLast.xid}.` : "";
        out.push({
          id,
          severity: "critical",
          title,
          detail: `${what} within the last hour (${count} since boot).${extra}`,
          hint,
        });
      }
    }
  }

  _concurrency(llm, mem, out) {
    if (mem?.memoryPressure === "normal") return;
    const serving = llm.filter((l) => l && l.available && l.modelId);
    const ids = new Set(serving.map((l) => l.modelId));
    if (ids.size < 2) return;
    const avail = num(mem?.available);
    const total = num(mem?.total);
    const pct = num(mem?.percentage);
    // Judge the free headroom where the collector reports it. A percentage alone
    // cannot tell a 512 GB pool with 135 GB free from a 128 GB pool with 30 GB
    // left, and the first is not a problem; the absolute pair can.
    let tight;
    if (avail != null && total != null && total > 0) {
      const usedPct = pct != null ? pct : ((total - avail) / total) * 100;
      tight =
        (usedPct >= CONCURRENCY_PCT && avail < CONCURRENCY_FREE_FLOOR_MB) ||
        avail < total * CONCURRENCY_FREE_FRACTION;
    } else if (pct != null) {
      tight = pct >= CONCURRENCY_FALLBACK_PCT;
    } else {
      return;
    }
    if (!tight) return;
    // The detail keeps its one translatable shape (see server/i18n/messages.js);
    // derive the percentage when an older snapshot carried only the pair.
    const usedPct = pct != null ? Math.round(pct) : Math.round(((total - avail) / total) * 100);
    out.push({
      id: "concurrency",
      severity: "warn",
      title: "Several models are loaded on this node",
      detail: `${ids.size} different models are serving while ${usedPct}% of memory is in use.`,
      hint: "Heavy backends compete for the same unified memory. Stop the ones you are not using to avoid out-of-memory kills.",
    });
  }

  _link(net, out) {
    const mbps = num(net?.linkSpeedMbps);
    if (mbps == null || mbps <= 0 || mbps >= LINK_MIN_MBPS) return;
    out.push({
      id: "link-speed",
      severity: "warn",
      title: "Network link is slower than 1 Gb/s",
      detail: `${net?.primaryInterface ?? "The primary interface"} negotiated ${mbps} Mb/s.`,
      hint: "Check the cable and the switch port. A cluster running over a degraded link slows every tensor-parallel step.",
    });
  }
}


// RoCE rules (see collectors/roce.js). Kept out of the class body above for readability.
/** Fast (~5 s) samples in a row with a rising RDMA counter before a finding. */
const ROCE_STREAK = 3;
/** Slow (30 s) samples in a row with a rising ethtool counter before a finding. */
const ROCE_ETH_STREAK = 2;
const ETH_COUNTER_NAMES = new Set([...ETH_LOSS_COUNTERS, ...ETH_PRESSURE_COUNTERS]);

/** What each counter means, in the words of the finding. */
const ROCE_COUNTER_NOTES = {
  packet_seq_err: "RDMA packets missing or out of order",
  local_ack_timeout_err: "RDMA acknowledgements timed out",
  implied_nak_seq_err: "RDMA acknowledgements implied a lost packet",
  req_transport_retries_exceeded: "an RDMA transfer gave up after its transport retries",
  req_rnr_retries_exceeded: "an RDMA transfer gave up after its RNR retries",
  rx_icrc_encapsulated: "RDMA packets with a bad ICRC",
  rx_discards_phy: "frames discarded at the port for lack of port buffers",
  tx_discards_phy: "frames discarded at the port on transmit",
  rx_crc_errors_phy: "frames with CRC errors at the port",
  rx_symbol_err_phy: "symbol errors on the wire",
  out_of_buffer: "the RDMA receiver had no receive buffer posted and answered RNR NAK, the peer retries",
  rnr_nak_retry_err: "this side retried after the peer's RNR NAK",
  rx_out_of_buffer: "frames were dropped because the host receive queue of the netdev had no free buffer; kernel traffic on the port, not RDMA",
};

/** "enp1: rx_out_of_buffer +52 since the last successful counter read (...), out_of_buffer +4 (...)": the counters by name, with the last change. */
function describeRising(d, names) {
  const parts = names.map((name) => {
    const eth = ETH_COUNTER_NAMES.has(name);
    const delta = num(eth ? d.ethDeltas?.[name] : d.deltas?.[name]);
    const change = delta != null && delta > 0 ? ` +${delta}${eth ? " since the last successful counter read" : ""}` : "";
    const note = ROCE_COUNTER_NOTES[name];
    return `${name}${change}${note ? ` (${note})` : ""}`;
  });
  return `${d.netdev ?? d.name}: ${parts.join(", ") || "counters rising"}`;
}

HealthEvaluator.prototype._roce = function roce(roce, out) {
  const devices = Array.isArray(roce?.devices) ? roce.devices : [];
  // A port that was up and is not any more. Ports that never came up (uncabled) are not a finding.
  const down = devices.filter((d) => d.everActive && !d.active);
  if (down.length > 0) {
    out.push({
      id: "roce-link",
      severity: "critical",
      title: down.length === 1 ? "A RoCE link went down" : `${down.length} RoCE links went down`,
      detail: down.map((d) => `${d.netdev ?? d.name}: ${d.state ?? "unknown"}${d.physState ? ` (${d.physState})` : ""}`).join(", ") + ".",
      hint: "Check the cable, the transceiver and the switch port. Tensor-parallel and NCCL traffic over this port stalls or falls back to another path.",
    });
  }
  // A signal that kept rising for several samples in a row (an unknown streak is null, never a hit).
  const sustained = (signal) =>
    devices.filter((d) => d.active && ((num(signal(d)?.streak) ?? 0) >= ROCE_STREAK || (num(signal(d)?.ethStreak) ?? 0) >= ROCE_ETH_STREAK));
  // Packets lost on the wire or transfers that gave up.
  const lossy = sustained((d) => d.loss);
  if (lossy.length > 0) {
    out.push({
      id: "roce-loss",
      severity: "warn",
      title: "RoCE is dropping packets",
      detail: lossy.map((d) => describeRising(d, d.loss.rising ?? [])).join("; ") + ".",
      hint: "Sequence, ACK-timeout and retries-exceeded errors mean RDMA packets were lost or a transfer gave up; port discards and CRC or symbol errors mean the wire or the switch dropped or corrupted frames. Check the cable, the transceiver and the switch port, and compare the PFC and trust settings on every Spark and on the switch.",
    });
  }
  // Receive pressure: RDMA may retry RNR; kernel netdev queue exhaustion drops frames in the host.
  const pressured = sustained((d) => d.pressure);
  if (pressured.length > 0) {
    const names = new Set(pressured.flatMap((d) => d.pressure.rising ?? []));
    const advice = [];
    if (names.has("out_of_buffer") || names.has("rnr_nak_retry_err")) advice.push("Check the receiving process and its RDMA receive-queue depth and buffer posting. RNR retries may recover, but req_rnr_retries_exceeded means a transfer failed; a flat failure counter alone does not prove completion.");
    if (names.has("rx_out_of_buffer")) advice.push("Host receive-queue drops affect kernel network traffic, not RDMA. Compare softnet drops, IRQ placement and transport retransmits first. Consider receive-ring or MTU tuning only in a maintenance window after measuring the impact; Ethernet ring tuning does not provision RDMA receive buffers.");
    out.push({
      id: "roce-pressure",
      severity: "warn",
      title: "Receive buffers keep running out on a RoCE port",
      detail: pressured.map((d) => describeRising(d, d.pressure.rising ?? [])).join("; ") + ".",
      hint: advice.join(" "),
    });
  }
};

// NAS rules (see collectors/NasProbe.js). Every rule reads only what the probe
// measured: a drive with no temperature or verdict raises nothing.

/** "Drive 3 (ST4000VN006)" — the name a person finds in the NAS UI. */
function driveLabel(d) {
  const name = d.slot || d.device;
  return d.model ? `${name} (${d.model})` : name;
}

/** "about 95 min" / "about 3.2 h" left of a resync. */
function etaText(minutes) {
  const m = num(minutes);
  if (m == null) return "";
  return m >= 120 ? `, about ${(m / 60).toFixed(1)} h left` : `, about ${Math.max(1, Math.round(m))} min left`;
}

const REBUILD_ACTIONS = new Set(["recovery", "resync", "reshape"]);

HealthEvaluator.prototype._nas = function nas(nas, thresholds, out) {
  if (!nas || typeof nas !== "object") return;
  const t = { ...NAS_DEFAULTS, ...(thresholds ?? {}) };
  // Members are normalized here so a malformed list on one array cannot hide another array's finding.
  const arrays = (Array.isArray(nas.arrays) ? nas.arrays : [])
    .filter((a) => a && typeof a === "object")
    .map((a) => ({ ...a, members: Array.isArray(a.members) ? a.members.filter((m) => m && typeof m === "object") : [] }));
  const drives = (Array.isArray(nas.drives) ? nas.drives : []).filter((d) => d && typeof d === "object");
  // Each rule runs on its own: a malformed entry for one cannot hide another's finding.
  for (const rule of [nasArrayRule, nasDriveHealthRule, nasDriveTempRule, nasSsdLifeRule, nasUpsRule]) {
    try {
      rule(nas, arrays, drives, t, out);
    } catch {
      /* skip this rule for this sample */
    }
  }
};

function nasArrayRule(_nas, arrays, _drives, _t, out) {
  // Arrays: degraded or broken is critical (one more failure can lose data); a
  // rebuild in progress, or a failed spare, is a warning. Scrubs are maintenance.
  const degraded = arrays.filter((a) => a.degraded);
  const rebuilding = arrays.filter((a) => !a.degraded && a.sync && REBUILD_ACTIONS.has(a.sync.action));
  const failedSpare = arrays.filter(
    (a) => !a.degraded && !rebuilding.includes(a) && a.members.some((m) => m.state === "faulty")
  );
  if (degraded.length || rebuilding.length || failedSpare.length) {
    const parts = [
      ...degraded.map((a) => {
        const up = num(a.slotsUp);
        const total = num(a.slotsTotal);
        const faulty = a.members.filter((m) => m.state === "faulty").map((m) => m.device);
        const slots = up != null && total != null ? `${up} of ${total} disks up` : "missing a disk";
        const sync = a.sync && num(a.sync.progressPct) != null ? `, ${a.sync.action} ${a.sync.progressPct}%${etaText(a.sync.etaMinutes)}` : "";
        if (a.state === "broken" || a.state === "inactive" || a.state === "failed") {
          return `${a.name} (${a.level ?? "md"}) is ${a.state}${faulty.length ? `: faulty ${faulty.join(", ")}` : ""}`;
        }
        return `${a.name} (${a.level ?? "md"}) is degraded: ${slots}${faulty.length ? `, faulty ${faulty.join(", ")}` : ""}${sync}`;
      }),
      ...rebuilding.map((a) => {
        const pct = num(a.sync.progressPct);
        return `${a.name} (${a.level ?? "md"}) is running ${a.sync.action}${pct != null ? `: ${pct}% done${etaText(a.sync.etaMinutes)}` : a.sync.pending ? " (pending)" : ""}`;
      }),
      ...failedSpare.map((a) => {
        const faulty = a.members.filter((m) => m.state === "faulty").map((m) => m.device);
        return `${a.name} (${a.level ?? "md"}) has a failed member outside its active set: ${faulty.join(", ")}`;
      }),
    ];
    out.push({
      id: "nas-array",
      severity: degraded.length ? "critical" : "warn",
      title: degraded.length ? "A storage array is degraded" : rebuilding.length ? "A storage array is rebuilding" : "A storage array has a failed spare",
      detail: `${parts.join("; ")}.`,
      hint: degraded.length
        ? "Replace or reseat the failed drive and let the array rebuild. Until it finishes, one more drive failure can lose the data on this array: make sure the backup is current."
        : rebuilding.length
          ? "The array is redundant again once the rebuild finishes. Heavy I/O slows the rebuild; avoid replacing another drive until it completes."
          : "The array is still redundant, but its spare has failed: replace that drive so a rebuild can start when an active disk fails.",
    });
  }
}

function nasDriveHealthRule(_nas, _arrays, drives, _t, out) {
  // Drive health: the platform's verdict, plus sector counters that predict failure.
  const failing = drives.filter((d) => d.health === "failing");
  const suspect = drives.filter((d) => {
    if (d.health === "failing") return false;
    const s = d.smart ?? {};
    return d.health === "warning" || (num(s.pendingSectors) ?? 0) > 0 || (num(s.offlineUncorrectable) ?? 0) > 0 || (num(s.mediaErrors) ?? 0) > 0;
  });
  if (failing.length || suspect.length) {
    const describe = (d) => {
      const s = d.smart ?? {};
      const reasons = [];
      if ((num(s.pendingSectors) ?? 0) > 0) reasons.push(`${s.pendingSectors} pending sectors`);
      if ((num(s.offlineUncorrectable) ?? 0) > 0) reasons.push(`${s.offlineUncorrectable} uncorrectable sectors`);
      if ((num(s.mediaErrors) ?? 0) > 0) reasons.push(`${s.mediaErrors} media errors`);
      for (const r of d.healthReasons ?? []) reasons.push(r);
      const verdict = d.health === "failing" || d.health === "warning" ? d.health : "SMART counters";
      return `${driveLabel(d)}: ${verdict}${reasons.length ? ` (${reasons.join(", ")})` : ""}`;
    };
    out.push({
      id: "nas-drive-health",
      severity: failing.length ? "critical" : "warn",
      title: failing.length ? "A drive is failing" : "A drive reports early signs of failure",
      detail: `${[...failing, ...suspect].map(describe).join("; ")}.`,
      hint: "Check the drive in the NAS storage manager and run an extended SMART test. Back up the data on its array and plan a replacement; pending or uncorrectable sectors usually grow.",
    });
  }
}

function nasDriveTempRule(_nas, _arrays, drives, t, out) {
  // Temperature against the per-kind thresholds (spinning vs flash).
  const hot = [];
  let critical = false;
  for (const d of drives) {
    const c = num(d.temperatureC);
    if (c == null) continue;
    const flash = d.kind === "ssd" || d.kind === "nvme";
    const warnC = flash ? t.ssdWarnC : t.hddWarnC;
    const critC = flash ? t.ssdCriticalC : t.hddCriticalC;
    if (c < warnC) continue;
    if (c >= critC) critical = true;
    hot.push(`${driveLabel(d)} ${Math.round(c)}°C (warns at ${warnC}°C, critical at ${critC}°C)`);
  }
  if (hot.length) {
    out.push({
      id: "nas-drive-temp",
      severity: critical ? "critical" : "warn",
      title: critical ? "A drive is critically hot" : "A drive is running hot",
      detail: `${hot.join("; ")}.`,
      hint: "Check the NAS fans and dust filters, the room temperature and that nothing blocks the vents. Sustained heat shortens drive life.",
    });
  }
}

function nasSsdLifeRule(_nas, _arrays, drives, t, out) {
  // Flash wear: the platform's remaining-life estimate.
  const worn = drives.filter((d) => num(d.remainingLifePct) != null && d.remainingLifePct <= t.ssdLifeWarnPct);
  if (worn.length) {
    out.push({
      id: "nas-ssd-life",
      severity: "warn",
      title: "An SSD is near the end of its rated life",
      detail: `${worn.map((d) => `${driveLabel(d)}: ${d.remainingLifePct}% life left`).join("; ")} (warns at ${t.ssdLifeWarnPct}%).`,
      hint: "Plan a replacement. A worn cache SSD can turn read-only or fail; remove it from the cache before it does.",
    });
  }

}

function nasUpsRule(nas, _arrays, _drives, _t, out) {
  // nas-ups: the NAS may lose power soon (on battery, low battery).
  // nas-ups-battery: the UPS may not carry it through an outage (output off,
  // bypass, worn battery, overload).
  const ups = nas.ups;
  if (!ups || typeof ups !== "object") return;
  const charge = num(ups.chargePct);
  const runtime = num(ups.runtimeSeconds);
  const extra = [charge != null ? `${Math.round(charge)}% charge` : null, runtime != null ? `${Math.round(runtime / 60)} min runtime` : null].filter(Boolean);
  const suffix = extra.length ? ` (${extra.join(", ")})` : "";
  if (ups.onBattery || ups.lowBattery) {
    out.push({
      id: "nas-ups",
      severity: ups.lowBattery ? "critical" : "warn",
      title: ups.lowBattery ? "UPS battery is low" : "NAS is running on UPS battery",
      detail: `${ups.name}: ${[ups.onBattery ? "running on battery" : null, ups.lowBattery ? "battery low" : null].filter(Boolean).join(", ")}${suffix}.`,
      hint: ups.onBattery
        ? "Mains power is out. The NAS shuts down when the battery runs low; save work on anything that depends on it."
        : /(^|\s)OL(\s|$)/.test(String(ups.status ?? ""))
          ? "The UPS is on mains but its battery is low: it may still be charging after an outage, or the battery is failing. The NAS would not ride through another outage now."
          : "The UPS reports a low battery. The NAS would not ride through an outage now; check the UPS and its battery.",
    });
  }
  if (ups.offline || ups.bypass || ups.replaceBattery || ups.overload) {
    out.push({
      id: "nas-ups-battery",
      severity: "warn",
      title: "UPS needs attention",
      detail: `${ups.name}: ${[
        ups.offline ? "output is off" : null,
        ups.bypass ? "on bypass, battery not protecting the load" : null,
        ups.replaceBattery ? "battery needs replacement" : null,
        ups.overload ? "overloaded" : null,
      ]
        .filter(Boolean)
        .join(", ")}${suffix}.`,
      hint: "Turn the UPS output back on or take it off bypass, replace a worn battery, or reduce the load, so it can carry the NAS through an outage.",
    });
  }
}

HealthEvaluator.prototype._sparkbreeze = function _sparkbreeze(sb, out) {
  if (!sb || sb.available !== true) return;
  if (sb.ecLatch === true) {
    out.push({
      id: "sparkbreeze-ec-latch",
      severity: "critical",
      title: "EC mailbox latched after UEFI MOK reboot",
      detail: "RTC and fan tachometer reads failed with 0 RPM after a warm reboot.",
      hint: "Run sudo poweroff, unplug the AC power cable for 60 seconds to discharge EC standby rails, then boot again.",
    });
    return;
  }
  if (sb.state === "degraded") {
    const staleOnly =
      sb.stale === true &&
      sb.daemonUnit?.state !== "failed" &&
      sb.moduleUnit?.state !== "failed" &&
      !(
        sb.errors &&
        [sb.errors.ownerError, sb.errors.tachError, sb.errors.restoreError, sb.errors.lastError].some(
          (v) => typeof v === "number" && v !== 0
        )
      );
    const reason = typeof sb.why === "string" && sb.why.trim() ? sb.why.trim() : "unexpected driver or service state";
    out.push({
      id: "sparkbreeze-error",
      severity: staleOnly ? "warn" : "critical",
      title: staleOnly ? "SparkBreeze fan status is stale" : "SparkBreeze fan controller fault",
      detail: `SparkBreeze reported a degraded state: ${reason}.`,
      hint: "Check spark-fan.service and /sys/devices/faux/dgx_spark_fan/status on the Spark. The 10 s kernel lease and SoC fail-safe revert fans to stock cooling automatically.",
    });
  }
};

export default HealthEvaluator;
