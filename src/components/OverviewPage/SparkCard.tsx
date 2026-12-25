import { PlatformBadge, gapFor, honestValue, useThrottleDetail } from "../ui/platform";
import { RuntimeChips } from "../ui/RuntimeChips";
import { memo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type {GpuDevice, NasDrive, SparkSnapshot, MacRuntime } from "../../api/types";
import { classifyUpsStatus, driveTempTone } from "../../shared/nasDefaults";
import { resolveSparkRole } from "../../api/sparkRole";
import { usableHead } from "../../shared/sparkHead";
import { wakeSpark } from "../../api/client";
import { backendLabel } from "../../shared/llmBackends";
import { measuredGenerationTps } from "../../shared/llmRate";
import { formatDiskSize, formatMb } from "../../shared/formatBytes";
import { shortProcessName } from "../../shared/processName";
import { shortGpuName } from "../../shared/gpuName";
import { listVisibleFilesystems, mainFilesystem, metricsView } from "../../shared/mainFilesystem";
import { Tag } from "../ui/Tag";
import { HealthChips, worstSeverity } from "../ui/HealthFindings";
import { AppLink } from "../ui/AppLink";
import { idToPath } from "../../constants";
import { VramBreakdownBar } from "../ui/VramBreakdownBar";
import { MacPhysicalMemoryBar } from "../ui/MacPhysicalMemoryBar";
import { HEADROOM_THRESHOLDS_MB, computeVramBreakdown, memoryModelFor, type VramBreakdownContext } from "../../shared/vramBreakdown";
import { formatPeakWatts, powerPeakPercent } from "../../shared/powerPeak";
import { usePowerPeak } from "../../hooks/usePowerPeak";
import { ImageIcon, PowerOnIcon } from "../ui/icons";
import { formatCtx } from "./fleetStats";
import { ModelLauncher } from "./ModelLauncher";

type Unit = "celsius" | "fahrenheit";
type WakeMessage = "sent" | "failed" | { raw: string } | null;

const MULTI_RANK_HOLDER = /(?:^|[\s/\\_-])(?:tensorfold|strata|vllm|sglang|mpirun|torchrun)(?:$|[\s._-])/i;

function toF(c: number): number {
  return Math.round((c * 9) / 5 + 32);
}

function fmtStorage(mb: number, unit: boolean): string {
  const val = mb >= 1024 ? mb / 1024 : mb;
  const label = mb >= 1024 ? "GB" : "MB";
  const s = val.toFixed(1).replace(/\.0$/, "");
  return unit ? `${s} ${label}` : s;
}

function Bar({
  label,
  caption,
  pct,
  color,
  title,
  sub,
  footer,
}: {
  label: string;
  caption: string;
  pct: number;
  color: string;
  title?: string;
  /** Small line under the bar, e.g. available memory. */
  sub?: { label: string; value: string } | null;
  /** Readings that belong to this bar, under it (a GPU card's load, temperature and power). */
  footer?: ReactNode;
}) {
  const p = Math.max(0, Math.min(100, Math.round(pct)));
  return (
    <div>
      <div className="ov-lbl">
        <span title={title}>{label}</span>
        <b className="mono">{caption}</b>
      </div>
      <div className="ov-bar" role="progressbar" aria-label={label} aria-valuenow={p} aria-valuemin={0} aria-valuemax={100}>
        <i style={{ width: `${p}%`, background: color }} />
      </div>
      {sub ? (
        <div className="ov-sub">
          <span>{sub.label}</span>
          <b className="mono">{sub.value}</b>
        </div>
      ) : null}
      {footer}
    </div>
  );
}

/** One card of a multi-GPU host: its VRAM bar ("GPU 0 VRAM"), with its load, temperature and power under it. */
function GpuCardBar({ card, fmtTemp }: { card: GpuDevice; fmtTemp: (c: number) => string }) {
  const { t } = useTranslation("overview");
  const avail = card.metricAvailability;
  const vramTotalKnown = avail?.vramTotal !== false && card.vram.total > 0;
  const vramUsedKnown = avail?.vramUsed !== false;
  const vramKnown = vramUsedKnown && vramTotalKnown;
  const vramPct = card.vram.percentage;
  const hot = !!(card.throttle?.thermal || card.throttle?.hwSlowdown) || card.temperature >= 80;
  const power =
    avail?.powerDraw === false ? "—" : `${Math.round(card.power.draw)}${avail?.powerLimit === false ? "" : ` / ${Math.round(card.power.limit)}`} W`;
  return (
    <Bar
      label={t("card.gpuVram", { index: card.physicalIndex ?? card.index })}
      title={shortGpuName(card.name) || undefined}
      caption={vramKnown ? `${fmtStorage(card.vram.used, false)} / ${fmtStorage(card.vram.total, true)}` : vramTotalKnown ? `— / ${fmtStorage(card.vram.total, true)}` : "—"}
      pct={vramKnown ? vramPct : 0}
      color={vramPct >= 90 ? "var(--color-danger)" : vramPct >= 85 ? "var(--color-warning)" : "var(--color-info)"}
      footer={
        <div className="ov-gpu-stats">
          <span>
            {t("card.gpuLoad")} <b className="mono">{avail?.usage === false ? "—" : `${Math.round(card.usage)}%`}</b>
          </span>
          <span>
            {t("card.gpuTemperature")} <b className={hot ? "mono ov-gpu-stats__hot" : "mono"}>{avail?.temperature === false ? "—" : fmtTemp(card.temperature)}</b>
          </span>
          <span>
            {t("card.gpuPowerShort")} <b className="mono">{power}</b>
          </span>
        </div>
      }
    />
  );
}

function SparkCardImpl({
  spark,
  headSpark,
  vramContext = null,
  siblingServing = false,
  temperatureUnit,
  onSelect,
}: {
  spark: SparkSnapshot;
  /** The head this worker serves for (workers only). */
  headSpark?: SparkSnapshot | null;
  /** Breakdown inputs (see `vramContextFor`); null keeps the plain VRAM bar. */
  vramContext?: VramBreakdownContext | null;
  /** True when another non-worker Spark in the fleet is currently serving an LLM endpoint. */
  siblingServing?: boolean;
  temperatureUnit: Unit;
  onSelect?: (id: string) => void;
}) {
  const { t, i18n } = useTranslation("overview");
  const { t: hardwareT } = useTranslation("hardware");
  const gpu = spark.metrics.gpu;
  const um = spark.metrics.unifiedMemory;
  const memoryModel = memoryModelFor(spark.kind, spark.platform, um);
  const online = spark.online;
  // A NAS has no GPU: its card shows RAM/CPU instead of the VRAM/GPU rows.
  const isNas = spark.kind === "nas";
  const role = resolveSparkRole(spark);
  const llmList = Array.isArray(spark.metrics.llm) ? spark.metrics.llm : [];
  // Several independent LLM ports can be live on one host: show the busiest available one, else the first.
  let llmIdx = llmList.findIndex((l) => l.available);
  let bestTps = 0;
  llmList.forEach((l, i) => {
    if (!l.available) return;
    const tps = measuredGenerationTps(l) ?? 0;
    if (tps > bestTps) {
      bestTps = tps;
      llmIdx = i;
    }
  });
  const llm = llmIdx >= 0 ? llmList[llmIdx] : null;
  const [wakeMsg, setWakeMsg] = useState<WakeMessage>(null);
  const [waking, setWaking] = useState(false);

  const usage = gpu?.usage ?? 0;
  const tempRaw = gpu?.temperature ?? 0;
  const unitSuffix = temperatureUnit === "fahrenheit" ? "°F" : "°C";
  const fmtTemp = (c: number) => `${temperatureUnit === "fahrenheit" ? toF(c) : Math.round(c)}${unitSuffix}`;
  const tempMax = temperatureUnit === "fahrenheit" ? 212 : 100;
  const tempVal = temperatureUnit === "fahrenheit" ? toF(tempRaw) : tempRaw;
  // The pool view only replaces the driver view on unified-memory *hosts* (an AMD APU
  // carve-out would otherwise read as a 1 GB VRAM bar). Spark and Mac units keep the
  // gpu.vram reading in the single-bar fallback; the server stamps memoryModel.
  const unified = memoryModel === "unified" && spark.kind === "host" && um && um.total > 0 ? um : null;
  const memPct = unified?.percentage ?? gpu?.vram?.percentage ?? um?.percentage ?? 0;
  const memUsed = unified?.used ?? gpu?.vram?.used ?? um?.used ?? 0;
  const memTotal = unified?.total ?? gpu?.vram?.total ?? um?.total ?? 0;
  const memAvail = unified?.available ?? gpu?.vram?.available ?? um?.available ?? 0;
  const vramAvailable = gpu?.metricAvailability?.vramUsed !== false && gpu?.metricAvailability?.vramTotal !== false;
  const breakdown = gpu && vramAvailable && vramContext ? computeVramBreakdown(gpu.vram, gpu.processes, vramContext) : null;
  const throttle = gpu?.throttle;
  const throttleDetail = useThrottleDetail(throttle?.detail);
  const slowed = !!(throttle?.thermal || throttle?.hwSlowdown);
  const hot = slowed || tempRaw >= 80;

  const ringColor = hot ? "var(--color-warning)" : "var(--color-accent)";
  const memColor = memPct >= 90 ? "var(--color-danger)" : memPct >= 85 ? "var(--color-warning)" : "var(--color-info)";
  const tempColor = tempRaw > 80 ? "var(--color-danger)" : tempRaw >= 75 ? "var(--color-warning)" : "var(--color-success)";
  // A Spark's CPU runs much hotter than its GPU under the same load — on the GB10 the CPU
  // is the number that hits high temps first, so it belongs next to the GPU bars at a glance
  // instead of hiding behind a per-unit page visit.
  const cpuMetrics = spark.metrics.cpu ?? null;
  const cpuTempRaw = cpuMetrics && cpuMetrics.temperature != null && Number.isFinite(cpuMetrics.temperature) && cpuMetrics.temperature > 0 ? cpuMetrics.temperature : null;
  const cpuTempVal = cpuTempRaw === null ? 0 : temperatureUnit === "fahrenheit" ? toF(cpuTempRaw) : cpuTempRaw;
  const cpuTempColor = cpuTempRaw !== null && cpuTempRaw > 80 ? "var(--color-danger)" : cpuTempRaw !== null && cpuTempRaw >= 75 ? "var(--color-warning)" : "var(--color-success)";
  const cpuPower = cpuMetrics && (cpuMetrics.draw > 0 || cpuMetrics.tdp > 0) ? { draw: cpuMetrics.draw, tdp: cpuMetrics.tdp } : null;
  const cpuPowerPct = cpuPower && cpuPower.tdp > 0 ? (cpuPower.draw / cpuPower.tdp) * 100 : 0;
  const power = gpu?.power;
  // Apple publishes no power limits, so a Mac's bars scale to the highest draw
  // seen instead (see shared/powerPeak.ts). NVIDIA hosts keep draw / limit.
  const uncapGpuPower =
    spark.kind === "mac" || gpu?.metricAvailability?.powerLimit === false || !(power && power.limit > 0)
      ? (power?.draw ?? 0)
      : 0;
  const gpuPeak = usePowerPeak(spark.id, "gpu", uncapGpuPower);
  const cpuPeak = usePowerPeak(spark.id, "cpu", cpuMetrics?.draw ?? 0);
  // Mac units: a metric the node cannot measure (powermetrics needs root) is a
  // declared gap, never a 0.
  const macNoPowermetrics = spark.kind === "mac" && gpu?.powermetricsAvailable === false;
  const gpuUsageGap =
    spark.kind === "mac" && (gapFor(spark, "gpu.utilization") || macNoPowermetrics)
      ? honestValue(spark, "gpu.utilization", "", { fallbackForNonDgx: true })
      : null;
  // A Mac reports no GPU temperature without a privileged reader: unknown, not 0 °C.
  const gpuTempGap =
    spark.kind === "mac" && (gpu?.temperature == null || gpu.temperature <= 0)
      ? honestValue(spark, "gpu.temperature", "", { fallbackForNonDgx: true })
      : null;
  const macPower =
    spark.kind === "mac"
      ? honestValue(spark, "gpu.power", `${power?.draw ?? 0} W`, {
          fallbackForNonDgx: macNoPowermetrics,
        })
      : null;
  const macSystemPower = spark.kind === "mac" ? power?.systemDraw ?? 0 : 0;
  const powerPct = power && power.limit > 0 ? (power.draw / power.limit) * 100 : 0;
  // A multi-card host gets one bar per card (its VRAM, with load, temperature and power under it) in place of
  // the GPU rows: the aggregate is the busiest card's usage and the summed VRAM, which hides a model split
  // unevenly across cards (or one card sitting idle).
  const cards = gpu?.gpus && gpu.gpus.length > 1 ? gpu.gpus : null;

  // The same "main disk" as the Storage Manager's card and summary (shared policy: "/" first, never /boot/efi).
  // A NAS keeps its OS on a small "/" (DSM: an 8 GB system partition); its data volume is the main disk.
  const storageRows = Array.isArray(spark.metrics.storage) ? spark.metrics.storage : [];
  const rootDisk =
    (spark.kind === "nas" ? mainFilesystem(storageRows.filter((d) => d.label !== "/"), metricsView) : null) ??
    mainFilesystem(spark.metrics.storage, metricsView);
  const visibleDisks = listVisibleFilesystems(
    storageRows.filter((d) => !d.disabled && (spark.kind !== "nas" || d.label !== "/")),
    metricsView
  );
  const cardDisks = visibleDisks.length > 0 ? visibleDisks : rootDisk ? [rootDisk] : [];

  const comfy = spark.comfyMonitoring ? spark.metrics?.comfy : undefined;
  const hermes = spark.hermes;

  const roleText = role === "head" ? t("card.roleHead") : role === "worker" ? t("card.roleWorker") : t("card.roleStandalone");
  const roleTitle =
    role === "head"
      ? t("card.clusterHead")
      : role === "worker"
        ? spark.workerLabel?.trim()
          ? t("card.distributedWorkerNamed", { label: spark.workerLabel.trim() })
          : t("card.distributedWorker")
        : spark.llmMonitoring === false
          ? t("card.standaloneMonitoringOff")
          : t("card.standaloneSpark");

  async function onWake() {
    setWaking(true);
    setWakeMsg(null);
    try {
      const res = await wakeSpark(spark.id);
      setWakeMsg(res.success ? "sent" : res.error || res.message ? { raw: res.error || res.message! } : "failed");
    } catch (err) {
      setWakeMsg(err instanceof Error ? { raw: err.message } : "failed");
    } finally {
      setWaking(false);
    }
  }

  // Model box content: workers show their label, others the live backend + model.
  let modelEyebrowRight: string | null = null;
  let modelText: string | null = null;
  let modelTitle: string | undefined;
  const headName = headSpark?.name ?? null;
  // An offline head's last LLM reading is stale: do not present it as the worker's live model.
  const liveHead = usableHead(headSpark);
  const headLlmList = Array.isArray(liveHead?.metrics.llm) ? liveHead.metrics.llm : [];
  const headLlm = headLlmList.find((l) => l.available) ?? null;
  // Why the head reports no model, without asserting that none is loaded: a head
  // that is cold-starting, switching model or simply not monitored produces the same
  // empty probe state as an idle one, so its readiness is unknown, not established.
  const headState = !headName
    ? t("card.worker")
    : !headSpark?.online
      ? t("card.headOffline")
      : headLlmList.length
        ? t("card.headApiNotReady")
        : t("card.noHeadLlmPort");
  if (role === "worker") {
    // Prefer the head's live model; fall back to the configured / mirrored worker label.
    const label = headLlm?.modelId || spark.workerLabel?.trim() || spark.workerDerivedLabel?.trim() || null;
    modelEyebrowRight = headLlm ? formatCtx(headLlm.contextLength) : null;
    modelText = label ?? headState;
    modelTitle = headName ? t("card.workerOf", { label: label ?? headState, head: headName }) : t("card.llmWorker", { label: label ?? t("card.distributed") });
  } else if (llm) {
    // The engine name lives in the tooltip; the row itself is just model + context.
    const engine = backendLabel(llm.backend) ?? llm.backend ?? "LLM";
    modelEyebrowRight = formatCtx(llm.contextLength);
    modelText = llm.modelId ?? t("card.unknown");
    modelTitle = llm.modelId ? `${llm.modelId} · ${engine}` : engine;
  }
  // Idle Spark (nothing serving): the launcher block fills the free space instead.
  // Memory or compute in use while nothing serves yet: a model is most likely still loading.
  // When nvidia-smi names the processes holding the GPU, say so: it may be a server sparkDash does not
  // monitor (add its port under "+ Add LLM port"), not a model that is still starting.
  const gpuHolders = (gpu?.processes ?? [])
    .filter((p) => p.vramMB > 0)
    .slice(0, 3)
    .map((p) => `${shortProcessName(p.name)} (${formatMb(p.vramMB)})`);
  const hasMultiRankHolder = (gpu?.processes ?? []).some((p) => p.vramMB > 0 && MULTI_RANK_HOLDER.test(p.name));
  const suggestWorkerRole = role === "standalone" && (siblingServing || hasMultiRankHolder);
  const loadingHint =
    !llm && (memUsed >= 2048 || usage >= 10)
      ? gpuHolders.length > 0
        ? t("card.vramInUseWithHolders", { holders: gpuHolders.join(", "), memory: formatMb(memUsed), usage: Math.round(usage) })
        : t("card.vramInUse", { memory: formatMb(memUsed), usage: Math.round(usage) })
      : null;
  const showLauncher = role !== "worker" && !llm && !spark.llmMovedTo && spark.llmMonitoring !== false && spark.platform !== "windows" && spark.kind !== "nas";

  const showTps = role !== "worker" && !!llm;
  const isStrata = llm?.backend === "strata";
  const isTensorFold = llm?.backend === "tensorfold";
  // Pico publishes counters only on a front end that serves /metrics; without them a 0 is not a
  // measurement, so the card shows no figure rather than a measured-looking zero.
  const isPico = llm?.backend === "pico";
  const picoUnmeasured = isPico && llm?.generationTpsSource == null;
  const completedPrefill = llm?.prefillTpsSource?.startsWith("completed-") === true;
  // Engines that report requests (TensorFold, Strata, …) used to hide their parallelism behind
  // "N running": a unit set to --parallel 4 and one set to 8 read the same. Name the capacity too.
  const onlineLlms = llmList.filter((entry) => entry.available);
  const totalSlots = onlineLlms.reduce((sum, entry) => sum + (entry.slotsTotal > 0 ? entry.slotsTotal : 0), 0);
  const parallel = totalSlots > 0 ? totalSlots : null;
  const anyReqReported = onlineLlms.some((entry) => entry.requestsRunning != null);
  const totalRunning = onlineLlms.reduce((sum, entry) => sum + (entry.requestsRunning ?? entry.slotsActive ?? 0), 0);
  const anyWaitReported = onlineLlms.some((entry) => entry.requestsWaiting != null);
  const totalWaiting = onlineLlms.reduce((sum, entry) => sum + (entry.requestsWaiting ?? 0), 0);
  const llmChip = llm
    ? anyReqReported
      ? t("card.requestStatus", { running: totalRunning, waiting: !anyWaitReported ? t("card.queueUnknown") : t("card.queued", { count: totalWaiting }), slots: parallel == null ? "" : t("card.slots", { count: parallel }) })
      : parallel != null
        ? t("card.activeSlots", { active: onlineLlms.some((entry) => entry.slotsActive != null) ? totalRunning : "?", total: parallel })
        : null
    : null;
  const llmChipTitle =
    parallel != null && anyReqReported ? t("card.parallelRequests", { count: parallel }) : undefined;
  // TensorFold's shared cache: how much of the pool is reserved and how much is kept, from the
  // engine's own accounting. Absent for engines or builds that report no cache group.
  const cache = llm?.cache;
  const pool = cache?.pool;
  const cacheCapacity = pool?.capacityPositions ?? 0;
  const cachePct = (n: number) => (cacheCapacity > 0 ? Math.round((n / cacheCapacity) * 100) : 0);
  const cacheChip = pool
    ? t("card.cacheChip", { active: cachePct(pool.activeReservedPositions), kept: cachePct(pool.retainedPrefixPositions) })
    : null;
  const cacheChipTitle = cache && pool
    ? t("card.cacheChipTitle", {
        capacity: pool.capacityPositions.toLocaleString(i18n.resolvedLanguage),
        context: cache.contextLimitPositions?.toLocaleString(i18n.resolvedLanguage) ?? "?",
        streams: cache.streamCapacity ?? "?",
        store: cache.promptState?.enabled
          ? t("card.cacheStoreBytes", { held: cache.promptState.heldBytes ?? 0, budget: cache.promptState.budgetBytes ?? 0 })
          : t("card.cacheStoreUnreported"),
      })
    : undefined;

  const nas = isNas ? (spark.metrics.nas ?? null) : null;
  const nasArrayChip = (() => {
    if (!nas || nas.arrays.length === 0) return null;
    const syncing = nas.arrays.find((a) => a.sync != null);
    const degraded = nas.arrays.some((a) => a.degraded);
    if (syncing?.sync) {
      const action = syncing.sync.action;
      const syncIndeterminate = syncing.sync.pending || syncing.sync.progressPct == null;
      const text = syncIndeterminate
        ? (() => {
            const state = syncing.sync.pending ? t("nas.syncPending") : t("nas.syncUnknown");
            return action === "recovery"
              ? t("nas.arrayRebuildingState", { state })
              : action === "resync"
                ? t("nas.arrayResyncingState", { state })
                : action === "check" || action === "repair"
                  ? t("nas.arrayScrubbingState", { state })
                  : action === "reshape"
                    ? t("nas.arrayReshapingState", { state })
                    : t("nas.arraySyncingState", { state });
          })()
        : (() => {
            const pct = Math.round(syncing.sync.progressPct!);
            return action === "recovery"
              ? t("nas.arrayRebuilding", { percent: pct })
              : action === "resync"
                ? t("nas.arrayResyncing", { percent: pct })
                : action === "check" || action === "repair"
                  ? t("nas.arrayScrubbing", { percent: pct })
                  : action === "reshape"
                    ? t("nas.arrayReshaping", { percent: pct })
                    : t("nas.arraySyncing", { percent: pct });
          })();
      // A scrub (check/repair) is routine maintenance; a rebuild or resync is not.
      const scrub = action === "check" || action === "repair";
      return { text, tone: degraded ? ("bad" as const) : scrub ? ("neutral" as const) : ("warn" as const) };
    }
    if (degraded) return { text: t("nas.arrayDegraded"), tone: "bad" as const };
    return { text: t("nas.arrayHealthy"), tone: "good" as const };
  })();
  const nasDrivesChip = (() => {
    if (!nas || nas.drives.length === 0) return null;
    let hottest: NasDrive | null = null;
    let worstTone: "normal" | "warn" | "bad" = "normal";
    for (const d of nas.drives) {
      if (d.temperatureC != null && (hottest == null || d.temperatureC > hottest.temperatureC!)) {
        hottest = d;
      }
      const tone = driveTempTone(d.temperatureC, d.kind, spark.nasOptions);
      if (tone === "bad") worstTone = "bad";
      else if (tone === "warn" && worstTone === "normal") worstTone = "warn";
    }
    const text =
      hottest?.temperatureC != null
        ? t("nas.drivesSummary", { count: nas.drives.length, temp: fmtTemp(hottest.temperatureC) })
        : t("nas.drivesCountOnly", { count: nas.drives.length });
    return {
      text,
      tone: worstTone === "bad" ? ("bad" as const) : worstTone === "warn" ? ("warn" as const) : ("neutral" as const),
    };
  })();
  const nasUpsChip = (() => {
    const ups = nas?.ups;
    if (!ups) return null;
    const charge = ups.chargePct != null ? Math.round(ups.chargePct) : null;
    const classified = classifyUpsStatus(ups);
    if (classified.kind === "offline") {
      return { text: t("nas.upsOffline"), tone: classified.tone };
    }
    if (classified.kind === "lowBattery") {
      return {
        text: charge != null ? t("nas.upsLowBatteryCharge", { charge }) : t("nas.upsLowBattery"),
        tone: classified.tone,
      };
    }
    if (classified.kind === "onBattery") {
      return {
        text: charge != null ? t("nas.upsOnBatteryCharge", { charge }) : t("nas.upsOnBattery"),
        tone: classified.tone,
      };
    }
    if (classified.kind === "bypass") {
      return { text: t("nas.upsBypass"), tone: classified.tone };
    }
    if (classified.kind === "onMains") {
      return {
        text: charge != null ? t("nas.upsOnMainsCharge", { charge }) : t("nas.upsOnMains"),
        tone: classified.tone,
      };
    }
    return { text: ups.status.trim() || t("nas.upsUnknown"), tone: classified.tone };
  })();

  const chips = (
    <div className="ov-chips">
      {online && nasArrayChip ? <Tag tone={nasArrayChip.tone}>{nasArrayChip.text}</Tag> : null}
      {online && nasDrivesChip ? <Tag tone={nasDrivesChip.tone}>{nasDrivesChip.text}</Tag> : null}
      {online && nasUpsChip ? <Tag tone={nasUpsChip.tone}>{nasUpsChip.text}</Tag> : null}
      {online && throttle && slowed ? (
        <Tag tone="warn" title={throttleDetail || t("card.gpuClockThrottled")}>
          {throttle.thermal ? t("card.thermalThrottle") : t("card.hardwareSlowdown")}
          {throttle.smClockMHz ? ` · SM ${(throttle.smClockMHz / 1000).toFixed(1)} GHz` : ""}
        </Tag>
      ) : null}
      {online && throttle?.clockCapMHz != null ? (
        <Tag title={t("card.gpuClockLocked")}>
          {t("card.clockCap", { value: (throttle.clockCapMHz / 1000).toFixed(1) })}
        </Tag>
      ) : null}
      {online && llmChip ? <Tag tone={(llm?.requestsRunning ?? llm?.slotsActive ?? 0) > 0 ? "good" : "neutral"} title={llmChipTitle}>{llmChip}</Tag> : null}
      {online && cacheChip ? <Tag title={cacheChipTitle}>{cacheChip}</Tag> : null}
      {comfy !== undefined || spark.comfyMonitoring ? (
        !comfy?.available ? (
          <Tag title={t("card.comfyUnavailable")}>Comfy</Tag>
        ) : (comfy.queueRunning ?? 0) > 0 ? (
          <Tag tone="info" title={comfy.activeJob?.title ? t("card.comfyRunningTitle", { title: comfy.activeJob.title }) : t("card.comfyJobRunning")}>
            <ImageIcon className="h-3.5 w-3.5" />
            {comfy.activeJob?.title ? t("card.comfyRunningTitle", { title: comfy.activeJob.title }) : t("card.comfyRunning")}
            {comfy.progress?.percent != null ? ` ${Math.round(comfy.progress.percent)}%` : ""}
          </Tag>
        ) : (comfy.queuePending ?? 0) > 0 ? (
          <Tag tone="warn" title={t("card.comfyQueue", { count: comfy.queuePending })}>Comfy {"·"} {comfy.queuePending}q</Tag>
        ) : (
          <Tag title={t("card.comfyIdle")}>Comfy {"·"} {t("card.idle")}</Tag>
        )
      ) : null}
      {hermes?.monitoring && hermes.status === "running" ? <Tag tone="info">{t("card.hermesUpdating")}</Tag> : null}
      {hermes?.monitoring && hermes.status !== "running" && hermes.updateAvailable ? (
        <Tag tone="acc" title={t("card.hermesUpdateAvailable")}>{t("card.hermesUpdateAvailable")}</Tag>
      ) : null}
      {!online ? <Tag>{t("card.offline")}</Tag> : null}
    </div>
  );

  return (
    <div className={`overview-card ov-sc ${online ? "" : "is-off"} ${hot && online ? "is-hot" : ""} ${online && worstSeverity(spark.health) ? `is-health-${worstSeverity(spark.health)}` : ""} ${onSelect ? "is-link" : ""}`}>
      <div className="ov-sc__head">
        <i className={`sdot ${!online ? "sdot--off" : hot || worstSeverity(spark.health) ? "sdot--warn" : ""}`} aria-label={online ? t("card.online") : t("card.offline")} />
        <h3 className="ov-sc__name">
          {onSelect ? (
            // Stretched link: this button's ::after covers the whole card (overview.css), so the card
            // is clickable without being a button that contains buttons.
            <AppLink href={idToPath(spark.id)} className="ov-sc__link" onNavigate={() => onSelect(spark.id)} title={spark.lanIp ? `${t("card.openSpark", { name: spark.name })} · ${spark.lanIp}` : t("card.openSpark", { name: spark.name })}>
              {spark.name}
            </AppLink>
          ) : (
            spark.name
          )}
        </h3>
        <PlatformBadge spark={spark} />
        <Tag className="tag--role" tone={role === "head" ? "acc" : "neutral"} title={roleTitle}>{roleText}</Tag>
        {spark.lanIp ? <span className="ov-sc__ip mono">{spark.lanIp}</span> : null}
      </div>

      {!online || (!gpu && !isNas) ? (
        <div className="ov-sc__off">
          {online ? <HealthChips findings={spark.health} /> : null}
          <span>{online ? t("card.waitingForMetrics") : t("card.hostUnreachable")}</span>
          {!online && spark.kind === "host" ? (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={waking}
              onClick={() => void onWake()}
            >
              <PowerOnIcon className="h-3.5 w-3.5" />
              {t("card.wakeUp")}
            </button>
          ) : null}
          {wakeMsg ? <span className="ov-sc__msg">{wakeMsg === "sent" ? t("card.wakePacketSent") : wakeMsg === "failed" ? t("card.wakeFailed") : wakeMsg.raw}</span> : null}
          {chips}
        </div>
      ) : (
        <>
          <div className="ov-sc__body">
            <HealthChips findings={spark.health} />
            <div className="ov-sc__stats">
              {um?.memoryPressure !== undefined ? (
                <MacPhysicalMemoryBar memory={um} />
              ) : isNas ? null : cards ? (
                cards.map((card) => <GpuCardBar key={card.index} card={card} fmtTemp={fmtTemp} />)
              ) : breakdown ? (
                <VramBreakdownBar
                  label={breakdown.systemMB != null ? t("memory.unifiedMemory") : t("memory.vram")}
                  breakdown={breakdown}
                  showLegend
                />
              ) : gpu ? (
                <Bar
                  label={unified ? t("memory.unifiedMemory") : gpu.vram?.total ? t("memory.vram") : t("memory.unifiedMemory")}
                  caption={vramAvailable && memTotal > 0 ? `${fmtStorage(memUsed, false)} / ${fmtStorage(memTotal, true)}` : "—"}
                  pct={vramAvailable ? memPct : 0}
                  color={memColor}
                  sub={memTotal > 0 && memAvail > 0 ? { label: t("card.available"), value: formatMb(memAvail) } : null}
                />
              ) : null}
              {!gpu || cards ? null : (
                <Bar
                  label={t("card.gpu")}
                  caption={gpuUsageGap ? gpuUsageGap.text : gpu.metricAvailability?.usage === false ? "—" : `${Math.round(usage)}%`}
                  title={gpuUsageGap?.title}
                  pct={gpuUsageGap || gpu.metricAvailability?.usage === false ? 0 : usage}
                  color={ringColor}
                />
              )}
              {(spark.kind === "host" || isNas) && !unified && um?.memoryPressure === undefined && spark.metrics.ram?.total ? (
                <Bar
                  label={t("card.ram")}
                  caption={`${fmtStorage(spark.metrics.ram.used, false)} / ${fmtStorage(spark.metrics.ram.total, true)}`}
                  pct={(spark.metrics.ram.used / spark.metrics.ram.total) * 100}
                  color="var(--color-info)"
                />
              ) : null}
              {!gpu || cards ? null : (
                <>
                  <Bar
                    label={t("card.gpuTemp")}
                    caption={gpuTempGap ? gpuTempGap.text : gpu.metricAvailability?.temperature === false || gpu.temperature == null ? "—" : fmtTemp(tempRaw)}
                    title={gpuTempGap?.title}
                    pct={gpuTempGap || gpu.metricAvailability?.temperature === false || gpu.temperature == null ? 0 : (tempVal / tempMax) * 100}
                    color={tempColor}
                  />
                  {spark.kind === "mac" ? (
                    // No power limit exists on a Mac: fill against the highest
                    // draw seen, and keep system power as its own line rather
                    // than glued to the GPU figure.
                    <Bar
                      label={t("card.gpuPower")}
                      caption={
                        macPower!.muted
                          ? macPower!.text
                          : gpuPeak > 0
                            ? `${macPower!.text} · ${t("card.peak", { watts: formatPeakWatts(gpuPeak) })}`
                            : macPower!.text
                      }
                      title={macPower!.muted ? macPower!.title : t("card.powerPeakScale", { peak: formatPeakWatts(gpuPeak) })}
                      pct={macPower!.muted ? 0 : powerPeakPercent(power?.draw ?? 0, gpuPeak)}
                      color="var(--color-violet)"
                      sub={
                        !macPower!.muted && macSystemPower > 0
                          ? { label: t("card.systemPower"), value: `${Math.round(macSystemPower)} W` }
                          : null
                      }
                    />
                  ) : gpu.metricAvailability?.powerDraw !== false && (gpu.metricAvailability?.powerLimit === false || !(power && power.limit > 0)) ? (
                    <Bar
                      label={t("card.gpuPower")}
                      caption={
                        gpuPeak > 0
                          ? `${Math.round(power?.draw ?? 0)} W · ${t("card.peak", { watts: formatPeakWatts(gpuPeak) })}`
                          : `${Math.round(power?.draw ?? 0)} W`
                      }
                      title={gpuPeak > 0 ? t("card.powerPeakScale", { peak: formatPeakWatts(gpuPeak) }) : undefined}
                      pct={powerPeakPercent(power?.draw ?? 0, gpuPeak)}
                      color="var(--color-violet)"
                      sub={
                        (power?.systemDraw ?? 0) > 0
                          ? { label: t("card.systemPower"), value: `${Math.round(power!.systemDraw!)} W` }
                          : null
                      }
                    />
                  ) : gpu.metricAvailability?.powerDraw === false ? null : (
                    <Bar
                      label={t("card.gpuPower")}
                      caption={`${Math.round(power?.draw ?? 0)} / ${Math.round(power?.limit ?? 0)} W`}
                      pct={powerPct}
                      color="var(--color-violet)"
                      sub={
                        (power?.systemDraw ?? 0) > 0
                          ? { label: t("card.systemPower"), value: `${Math.round(power!.systemDraw!)} W` }
                          : null
                      }
                    />
                  )}
                </>
              )}
              {cpuTempRaw !== null ? (
                <Bar
                  label={t("card.cpuTemp")}
                  title={cpuMetrics?.temperatureLabel ? t("card.sensor", { name: cpuMetrics.temperatureLabel }) : undefined}
                  caption={fmtTemp(cpuTempRaw)}
                  pct={(cpuTempVal / tempMax) * 100}
                  color={cpuTempColor}
                />
              ) : null}
              {cpuPower ? (
                // A Mac publishes no CPU TDP: fill against the highest draw seen,
                // the same peak hold as the GPU bar, rather than pct 0.
                <Bar
                  label={t("card.cpuPower")}
                  caption={
                    cpuPower.tdp > 0
                      ? `${cpuPower.draw} / ${cpuPower.tdp} W`
                      : cpuPeak > 0
                        ? `${cpuPower.draw} W · ${t("card.peak", { watts: formatPeakWatts(cpuPeak) })}`
                        : `${cpuPower.draw} W`
                  }
                  title={cpuPower.tdp > 0 ? undefined : t("card.powerPeakScale", { peak: formatPeakWatts(cpuPeak) })}
                  pct={cpuPower.tdp > 0 ? cpuPowerPct : powerPeakPercent(cpuPower.draw, cpuPeak)}
                  color="var(--color-violet)"
                />
              ) : null}
            </div>
          </div>
          <div className="ov-sc__perf">
          {showLauncher ? <ModelLauncher spark={spark} onOpen={onSelect} busy={loadingHint} busyHolders={gpuHolders.length > 0} suggestWorkerRole={suggestWorkerRole} freeMb={memTotal > 0 ? memAvail : null} lowFreeMb={HEADROOM_THRESHOLDS_MB[memoryModel].low} /> : null}
          {role === "worker" ? (
            <div className="ov-launch ov-launch--worker">
              <div className="eyebrow">{t("card.workerOfLabel")}</div>
              {headSpark ? (
                <AppLink
                  href={idToPath(headSpark.id)}
                  className="ov-launch__head"
                  onNavigate={() => onSelect?.(headSpark.id)}
                  title={t("card.openSpark", { name: headSpark.name })}
                >
                  <i className={`sdot ${headSpark.online ? "" : "sdot--off"}`} aria-hidden />
                  {headSpark.name}
                </AppLink>
              ) : (
                <div className="ov-launch__title">{t("card.headNotSet")}</div>
              )}
              <div className="ov-launch__hint">
                {headLlm
                  ? t("card.workerHeadThroughput", {
                      backend: backendLabel(headLlm.backend) ?? headLlm.backend ?? "LLM",
                      decode: headLlm.measurementValid === false ? "—" : headLlm.generationTps.toFixed(1),
                      perStream: headLlm.perStreamTps != null ? t("card.workerHeadCompletedDecode", { value: headLlm.perStreamTps.toFixed(1) }) : "",
                      prefill: headLlm.prefillTpsSource?.startsWith("completed-") ? t("card.workerHeadCompletedPrefill", { value: Math.round(headLlm.prefillTps).toLocaleString() }) : "",
                    })
                  : headSpark
                    ? headSpark.online
                      ? headLlmList.length
                        ? t("card.headInferenceNotReady")
                        : t("card.noHeadLlmPortHint")
                      : t("card.headOfflineHint")
                    : t("card.pickHead")}
              </div>
            </div>
          ) : null}
          {role !== "worker" && spark.llmMovedTo ? (
            <div className="ov-launch ov-launch--moved" title={spark.llmMovedTo.message}>
              <div className="eyebrow">{t("card.engineOnWorker")}</div>
              <div className="ov-launch__hint">
                {t("card.workerAnswersOnPort", { name: spark.llmMovedTo.workerName, port: spark.llmMovedTo.port })}
                {spark.llmMovedTo.modelId ? ` · ${spark.llmMovedTo.modelId}` : ""} {t("card.headDoesNotAnswer")}
                {t("card.engineMayHaveMoved")}
              </div>
            </div>
          ) : null}
          {showTps && llm ? (
            <div className="ov-tps">
              <div
                title={
                  isStrata
                    ? t("card.decodeStrataHelp")
                    : undefined
                }
              >
                <div className="eyebrow" title={isTensorFold ? t("card.decodeAggregateHelp") : undefined}>{isTensorFold ? t("card.decodeAggregate") : t("card.decode")}</div>
                {llm.measurementValid === false ? (
                  <div className="big-num ov-tps__num" title={llm.measurementError ?? t("card.statsCouldNotBeRead")}>—</div>
                ) : isStrata && llm.decodeActive && llm.generationTps <= 0 ? (
                  <div className="big-num ov-tps__num ov-tps__num--live">
                    <span className="ov-tps__dots" aria-hidden />
                    <small>{t("card.decoding")}</small>
                  </div>
                ) : picoUnmeasured ? (
                  <div className="big-num ov-tps__num" title={t("card.picoNoCountersHelp")}>—</div>
                ) : (
                  <div className="big-num ov-tps__num">{llm.generationTps.toFixed(1)}<small>{t("card.tokPerSecond")}</small></div>
                )}
                {isStrata && llm.generationTpsSource === "slot-mean" && <small className="text-muted">{t("card.activeSlotMean")}</small>}
                {llm.measurementValid !== false && llm.perStreamTps != null && (
                  <small
                    className="text-muted"
                    title={isTensorFold
                      ? t("card.completedDecodeHelp")
                      : t("card.perStreamDecodeHelp")}
                  >
                    {isTensorFold ? t("card.completedDecodeRate", { value: llm.perStreamTps.toFixed(1) }) : t("card.tokPerSecondPerStream", { value: llm.perStreamTps.toFixed(1) })}
                  </small>
                )}
              </div>
              <div
                title={
                  isStrata
                    ? t("card.prefillStrataHelp")
                    : undefined
                }
              >
                <div className="eyebrow">{completedPrefill ? t("card.prefillCompleted") : t("card.prefill")}</div>
                {llm.measurementValid === false ? (
                  <div className="big-num ov-tps__num" title={llm.measurementError ?? t("card.statsCouldNotBeRead")}>—</div>
                ) : llm.prefillActive && llm.prefillTps <= 0 ? (
                  <div className="big-num ov-tps__num ov-tps__num--live" title={isStrata ? t("card.prefillProcessingStrata") : t("card.prefillProcessing")}>
                    <span className="ov-tps__dots" aria-hidden />
                    <small>{t("card.prefilling")}</small>
                  </div>
                ) : isTensorFold && llm.prefillTps <= 0 && !completedPrefill ? (
                  <div className="big-num ov-tps__num" title={t("card.prefillNotMeasuredHelp")}>—</div>
                ) : (
                  <div className="big-num ov-tps__num">{Math.round(llm.prefillTps).toLocaleString()}<small>{t("card.tokPerSecond")}</small></div>
                )}
                {isTensorFold && !completedPrefill && llm.prefillTps <= 0 && <small className="text-muted">{t("card.notMeasuredLive")}</small>}
                {llm.measurementValid !== false && completedPrefill && (
                  <small className="text-muted" title={t("card.completedPrefillHelp")}>
                    {llm.prefillTpsSource === "completed-split"
                      ? t("card.completedPrefillSplit")
                      : t("card.effectiveIncludesCached")}
                  </small>
                )}
                {isStrata && llm.prefillTps > 0 && <small className="text-muted">{t("card.lastReportedMean")}</small>}
              </div>
            </div>
          ) : null}
          </div>
          {chips}
          {/* Mac agent units report what is serving from the node's process table.
              null means this transport has no inventory: show nothing rather than
              an empty row that reads as "nothing serving". */}
          {(() => {
            if (Array.isArray(spark.metrics.runtimes)) {
              return (
                <div className="ov-runtimes" data-testid="spark-card-runtimes">
                  <div className="eyebrow">
                    {spark.metrics.agentOnline === false ? hardwareT("macRuntime.runtimesAgentUnreachable") : hardwareT("macRuntime.runtimes")}
                  </div>
                  {spark.metrics.runtimes.length > 0 ? (
                    <RuntimeChips runtimes={spark.metrics.runtimes} />
                  ) : (
                    <span className="text-muted">
                      {spark.metrics.agentOnline === false ? hardwareT("macRuntime.runtimesAgentUnknown") : hardwareT("macRuntime.nothingServing")}
                    </span>
                  )}
                </div>
              );
            }
            if (!online || spark.kind === "mac" || role === "worker") return <div className="ov-runtimes ov-runtimes--empty" aria-hidden="true" />;
            const derived: MacRuntime[] = [
              ...onlineLlms.map((entry, idx) => ({
                name: backendLabel(entry.backend) ?? entry.backend ?? "LLM",
                label: backendLabel(entry.backend) ?? entry.backend ?? "LLM",
                role: "server" as const,
                pid: entry.port ?? idx,
                command: entry.backend ?? "llm",
                script: null,
                port: entry.port ?? null,
                model: entry.modelId ?? null,
                state: ((entry.slotsActive ?? 0) > 0 || entry.generationTps > 0 || (entry.requestsRunning ?? 0) > 0 ? "serving" : "listening") as "serving" | "listening",
                detectedBy: "probe" as const,
              })),
              ...(spark.comfyMonitoring
                ? [{
                    name: "ComfyUI",
                    label: "ComfyUI",
                    role: "server" as const,
                    pid: spark.comfyPort ?? 8188,
                    command: "comfyui",
                    script: null,
                    port: spark.comfyPort ?? 8188,
                    model: comfy?.activeJob?.title ?? null,
                    state: (!comfy?.available ? "stopped" : (comfy.queueRunning ?? 0) > 0 ? "serving" : "listening") as "serving" | "listening" | "stopped",
                    detectedBy: "probe" as const,
                  }]
                : []),
            ];
            if (derived.length === 0) return <div className="ov-runtimes ov-runtimes--empty" aria-hidden="true" />;
            return (
              <div className="ov-runtimes" data-testid="spark-card-runtimes">
                <div className="eyebrow">{hardwareT("macRuntime.runtimes")}</div>
                <RuntimeChips runtimes={derived} />
              </div>
            );
          })()}
          {cardDisks.length > 0 ? (
            <div className="ov-foot">
              {cardDisks.map((disk, idx) => (
                <div className="ov-foot__row" key={disk.device || disk.label || idx}>
                  <div className="ov-kv">
                    <span>{cardDisks.length > 1 ? `${idx === 0 ? t("card.storage") + " · " : ""}${disk.label || disk.device}` : t("card.storage")}</span>
                    <b
                      className="mono"
                      title={t("card.storageUsed", { used: fmtStorage(disk.used, true), total: fmtStorage(disk.total, true), percentage: Math.round(disk.percentage) })}
                    >
                      {formatDiskSize(disk.used)} / {formatDiskSize(disk.total)}
                    </b>
                  </div>
                  <div className="ov-kv">
                    <span>{idx === 0 ? t("card.storageAvailable") : " "}</span>
                    <b className="mono">{fmtStorage(disk.available ?? Math.max(0, disk.total - disk.used), true)}</b>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="ov-foot ov-foot--empty" aria-hidden="true" />
          )}
          <div className="ov-models">
          {modelText ? (
            <div className="ov-modelrow" title={modelTitle}>
              <code>{modelText}</code>
              {modelEyebrowRight ? <span className="ov-modelrow__ctx">{modelEyebrowRight}</span> : null}
            </div>
          ) : (
            // Nothing to show, but keep the row's height so Storage lines up across the cards.
            <div className="ov-modelrow ov-modelrow--empty" aria-hidden="true">
              <code>{"\u00a0"}</code>
            </div>
          )}
          {online && role !== "worker" && [...new Set([
            ...llmList.filter((entry) => entry.available).flatMap((entry) => entry.models?.length ? entry.models : entry.modelId ? [entry.modelId] : []),
            ...(spark.metrics.residentModels ?? []).map((entry) => entry.modelId),
          ])].filter((name) => name !== modelText).map((name) => {
            const ep = llmList.find((entry) => entry.available && (entry.modelId === name || entry.models?.includes(name)));
            const epCtx = ep ? formatCtx(ep.contextLength) : null;
            const epEngine = ep ? (backendLabel(ep.backend) ?? ep.backend ?? "LLM") : null;
            const epTps = ep && ep.generationTps > 0 ? `${Math.round(ep.generationTps)} ${t("card.tokPerSecond")}` : null;
            const rightLabel = [epTps, epCtx].filter(Boolean).join(" · ") || t("card.loaded");
            const rowTitle = ep
              ? `${name} · ${epEngine}${ep.port ? ` :${ep.port}` : ""}${epCtx ? ` · ${epCtx}` : ""}`
              : t("card.loadedModelTitle", { name });
            return (
              <div className="ov-modelrow" key={name} title={rowTitle}>
                <code>{name}</code>
                <span className="ov-modelrow__ctx">{rightLabel}</span>
              </div>
            );
          })}
          </div>
        </>
      )}

    </div>
  );
}

/** Memoised: the Overview re-renders on every keystroke in its search and on each snapshot. */
export const SparkCard = memo(SparkCardImpl);
