import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { GpuDevice, GpuMetrics, MetricGap, SparkBreezeMetrics } from "../../api/types";
import { Sparkline } from "../ui/Sparkline";
import { Panel } from "../ui/Panel";
import { Ring } from "../ui/Ring";
import { Tag, type TagTone } from "../ui/Tag";
import { ActivityIcon } from "../ui/icons";
import { MetricBar } from "../ui/MetricBar";
import { honestGap, useThrottleDetail } from "../ui/platform";
import { VramBreakdownBar } from "../ui/VramBreakdownBar";
import { shortProcessName } from "../../shared/processName";
import { useMetricsHistoryTail } from "../../hooks/metricsStore";
import { formatMb } from "../../shared/formatBytes";
import { shortGpuName } from "../../shared/gpuName";
import { formatFan, pcieLinkText, throttleReasons } from "../../shared/gpuCard";
import { GpuHistoryChart, GPU_CHART_WINDOWS } from "./GpuHistoryChart";
import {
  computeVramBreakdown,
  headroomTextClass,
  type VramBreakdownContext,
} from "../../shared/vramBreakdown";

interface GpuPanelProps {
  gpu: GpuMetrics | null;
  /** Optional SparkBreeze EC fan telemetry when nvidia-smi reports no fan % on GB10. */
  sparkbreeze?: SparkBreezeMetrics | null;
  /**
   * Draw the VRAM bars as an engine / system / free breakdown judged by
   * headroom (Settings → Detailed VRAM breakdown). null: the plain bar.
   */
  vramContext?: VramBreakdownContext | null;
  sparkId: string;
  temperatureUnit: "celsius" | "fahrenheit";
  /** GPU chip name for the title (e.g. "GB10"). */
  chip?: string | null;
  /**
   * Hide the VRAM bar and process list — set when the Unified memory panel
   * (which shows both) sits right below this one.
   */
  hideMemory?: boolean;
  className?: string;
  /** Apple Silicon Mac: no GPU power limit is available. */
  mac?: boolean;
  /** Metrics this node declared unavailable (mac agent transport). */
  unavailable?: MetricGap[] | null;
}

function celsiusToFahrenheit(c: number): number {
  return Math.round(c * 9 / 5 + 32);
}

// An empty collector sample can carry the default "Clocks not limited"
// even though neither the clock nor any of the GPU metrics was measured.
function measuredThrottle(gpu: Pick<GpuMetrics, "throttle" | "metricAvailability"> | null) {
  const t = gpu?.throttle;
  const metrics = gpu?.metricAvailability;
  if (
    t?.reason === "ok" && !t.active && t.detail === "Clocks not limited" &&
    t.smClockMHz == null && t.smClockPct == null && t.clockCapMHz == null &&
    metrics && Object.values(metrics).every(value => value === false)
  ) return null;
  return t;
}

function throttleTag(r: string | undefined): { label: "thermal" | "power" | "hw" | "unknown" | "ok" | "missing"; tone: TagTone } {
  if (!r) return { label: "missing", tone: "neutral" };
  if (r === "thermal") return { label: "thermal", tone: "bad" };
  if (r === "power") return { label: "power", tone: "neutral" };
  if (r === "hw") return { label: "hw", tone: "warn" };
  if (r === "unknown") return { label: "unknown", tone: "warn" };
  return { label: "ok", tone: "good" };
}

function tempTag(celsius: number): { label: "hot" | "warm" | "normal"; tone: TagTone } {
  if (celsius > 85) return { label: "hot", tone: "bad" };
  if (celsius > 65) return { label: "warm", tone: "warn" };
  return { label: "normal", tone: "good" };
}

function tempColorFor(celsius: number, idle = "var(--color-text)"): string {
  return celsius > 85 ? "var(--color-danger)" : celsius > 65 ? "var(--color-warning)" : idle;
}

/**
 * Fan, PCIe link and the throttle reasons of one card, as label / value rows. The fan and PCIe rows
 * show only when the server sent those readings (an NVIDIA card; "—" when the card has none).
 */
function GpuCardFacts({
  device: d,
  rowClass,
  sparkbreeze = null,
}: {
  device: GpuDevice;
  rowClass: string;
  sparkbreeze?: SparkBreezeMetrics | null;
}) {
  const { t: tr } = useTranslation("spark");
  const hasNvidiaReadings = "fanPct" in d || "pcie" in d || Boolean(sparkbreeze?.available && sparkbreeze.rpm);
  const link = pcieLinkText(d.pcie);
  const fanDisplay = (() => {
    const nv = formatFan(d.fanPct);
    const sbRpm = sparkbreeze?.available ? sparkbreeze.rpm : null;
    if (!sbRpm) return nv;
    const avgDuty = sparkbreeze?.dutyPercent
      ? Math.round((sparkbreeze.dutyPercent[0] + sparkbreeze.dutyPercent[1]) / 2)
      : null;
    const lvl = sparkbreeze?.level != null ? `L${sparkbreeze.level}` : null;
    const suffix = [avgDuty != null ? `${avgDuty}%` : null, lvl].filter(Boolean).join(" · ");
    const rpmText = `${sbRpm[0].toLocaleString("en-US")} / ${sbRpm[1].toLocaleString("en-US")} RPM`;
    return suffix ? `${rpmText} (${suffix})` : rpmText;
  })();
  // Literal keys per the i18n checker; the reason set is the closed ThrottleReason union.
  const throttleLabels = {
    thermal: tr("gpu.throttle.thermal"),
    power: tr("gpu.throttle.power"),
    hw: tr("gpu.throttle.hw"),
  };
  const reasonLabel = (r: ReturnType<typeof throttleReasons>[number]) =>
    r.reason === "clockCap" ? tr("gpu.clockLocked", { mhz: r.mhz }) : throttleLabels[r.reason];
  const measured = measuredThrottle(d);
  const reasons = measured ? throttleReasons(measured).map(reasonLabel).join(" · ") || tr("gpu.throttleNone") : "—";
  const throttleDetail = useThrottleDetail(measured?.detail);
  return (
    <>
      {hasNvidiaReadings ? (
        <>
          <div className={rowClass} data-testid="gpu-fan">
            <span className="text-muted">{tr("gpu.fan")}</span>
            <span className="font-tabular text-text">{fanDisplay}</span>
          </div>
          <div className={rowClass} data-testid="gpu-pcie" title={tr("gpu.pcieLinkHelp")}>
            <span className="text-muted">{tr("gpu.pcieLink")}</span>
            <span className="font-tabular text-text">
              {link
                ? link.best
                  ? `${link.now} (${tr("gpu.pcieBest", { link: link.best })})`
                  : link.now
                : "—"}
            </span>
          </div>
        </>
      ) : null}
      <div className={rowClass} data-testid="gpu-throttle-reasons">
        <span className="text-muted">{tr("gpu.throttleReasons")}</span>
        <span className="font-tabular text-text" title={throttleDetail}>{reasons}</span>
      </div>
    </>
  );
}

/** One physical GPU on a multi-card host: name, throttle chip, usage/temp sparklines, VRAM. */
function GpuDeviceRow({
  device: d,
  vramContext,
  sparkId,
  temperatureUnit,
}: {
  device: GpuDevice;
  vramContext: VramBreakdownContext | null;
  sparkId: string;
  temperatureUnit: "celsius" | "fahrenheit";
}) {
  const { t: tr } = useTranslation("spark");
  const throttleLabels = {
    thermal: tr("gpu.throttle.thermal"),
    power: tr("gpu.throttle.power"),
    hw: tr("gpu.throttle.hw"),
    unknown: tr("gpu.throttle.unknown"),
    ok: tr("gpu.throttle.ok"),
    missing: tr("gpu.throttle.missing"),
  };
  // One card's own VRAM and processes; its KV pool is not knowable per card.
  const breakdown = vramContext && d.metricAvailability?.vramUsed !== false && d.metricAvailability?.vramTotal !== false
    ? computeVramBreakdown(d.vram, d.processes, {
        model: "discrete",
        unified: null,
        serving: vramContext.serving,
      })
    : null;
  const usageHistory = useMetricsHistoryTail(sparkId, `gpu.${d.index}.usage`);
  const tempHistory = useMetricsHistoryTail(sparkId, `gpu.${d.index}.temp`);
  const temp = temperatureUnit === "fahrenheit" ? celsiusToFahrenheit(d.temperature) : d.temperature;
  const tempLabel = d.metricAvailability?.temperature === false
    ? "—"
    : temperatureUnit === "fahrenheit" ? `${temp}°F` : `${temp}°C`;
  const tempColor = tempColorFor(d.temperature, "var(--color-accent)");
  const measured = measuredThrottle(d);
  const chip = throttleTag(measured?.reason);
  const throttleDetail = useThrottleDetail(measured?.detail);
  const short = shortGpuName(d.name);
  return (
    <div className="sp-device space-y-1.5" title={throttleDetail}>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="min-w-0 truncate font-medium text-text" title={d.name ?? undefined}>
          {d.vendor === "amd" ? `AMD GPU ${d.physicalIndex ?? d.index}` : `GPU ${d.physicalIndex ?? d.index}`}
          {short ? ` · ${short}` : ""}
        </span>
        <Tag tone={chip.tone}>{throttleLabels[chip.label]}</Tag>
      </div>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="text-muted">{tr("gpu.usage")}</span>
        <div className="flex items-center gap-2">
          <Sparkline data={usageHistory} color="var(--color-accent)" width={84} height={16} />
          <span className="font-tabular text-text">{d.metricAvailability?.usage === false ? "—" : `${d.usage}%`}</span>
        </div>
      </div>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="text-muted">{tr("gpu.temperature")}</span>
        <div className="flex items-center gap-2">
          <Sparkline data={tempHistory} color={tempColor} width={84} height={16} />
          <span className="font-tabular" style={{ color: tempColor }}>{tempLabel}</span>
        </div>
      </div>
      <div className="flex justify-between gap-2 text-xs">
        <span className="text-muted">{tr("gpu.power")}</span>
        <span className="font-tabular text-text">
          {d.metricAvailability?.powerDraw === false ? "—" : `${d.power.draw}W`} / {d.metricAvailability?.powerLimit === false ? "—" : `${d.power.limit}W`}
        </span>
      </div>
      <GpuCardFacts device={d} rowClass="flex justify-between gap-2 text-xs" />
      {d.vramSource === "pci-bar" ? (
        <div className="flex justify-between text-xs" title={tr("gpu.vramUnreadable")}>
          <span className="text-muted">{tr("gpu.vram")}</span>
          <span className="font-tabular text-text">{tr("gpu.totalMemory", { memory: formatMb(d.vram.total) })}</span>
        </div>
      ) : breakdown ? (
        <VramBreakdownBar label={tr("gpu.vram")} breakdown={breakdown} showLegend />
      ) : d.metricAvailability?.vramUsed === false || d.metricAvailability?.vramTotal === false ? (
        <div className="flex justify-between text-xs"><span className="text-muted">{tr("gpu.vram")}</span><span className="font-tabular text-text">—</span></div>
      ) : d.vram.total > 0 ? (
        <MetricBar
          label={tr("gpu.vram")}
          value={d.vram.used}
          max={d.vram.total}
          caption={`${formatMb(d.vram.used).replace(/ (GB|MB)$/, "")} / ${formatMb(d.vram.total)}`}
        />
      ) : (
        <div className="flex justify-between text-xs">
          <span className="text-muted">{tr("gpu.vram")}</span>
          <span className="font-tabular text-text">
            {d.vram.used > 0 ? tr("gpu.usedMemory", { memory: formatMb(d.vram.used) }) : "—"}
          </span>
        </div>
      )}
    </div>
  );
}

export function GpuPanel({
  gpu,
  sparkbreeze = null,
  vramContext = null,
  sparkId,
  temperatureUnit,
  chip,
  hideMemory = false,
  className,
  mac = false,
  unavailable = null,
}: GpuPanelProps) {
  const { t: tr, i18n } = useTranslation("spark");
  const throttleLabels = {
    thermal: tr("gpu.throttle.thermal"),
    power: tr("gpu.throttle.power"),
    hw: tr("gpu.throttle.hw"),
    unknown: tr("gpu.throttle.unknown"),
    ok: tr("gpu.throttle.ok"),
    missing: tr("gpu.throttle.missing"),
  };
  const temperatureLabels = {
    hot: tr("gpu.heat.hot"),
    warm: tr("gpu.heat.warm"),
    normal: tr("gpu.heat.normal"),
  };
  const windowLabels = {
    "30m": tr("gpu.windows.thirtyMinutes"),
    "1h": tr("gpu.windows.oneHour"),
    "8h": tr("gpu.windows.eightHours"),
  };
  const [windowId, setWindowId] = useState<(typeof GPU_CHART_WINDOWS)[number]["id"]>("30m");
  const windowMs = GPU_CHART_WINDOWS.find((w) => w.id === windowId)?.ms ?? GPU_CHART_WINDOWS[0].ms;

  const temperature = gpu?.temperature ?? 0;
  const metrics = gpu?.metricAvailability;
  const temperatureAvailable = metrics?.temperature ?? true;
  const displayTemp = temperatureUnit === "fahrenheit" ? celsiusToFahrenheit(temperature) : temperature;
  const tempUnit = temperatureUnit === "fahrenheit" ? "°F" : "°C";
  const usage = gpu?.usage ?? 0;
  const powerDraw = gpu?.power?.draw ?? 0;
  const powerLimit = metrics?.powerLimit === false ? 0 : gpu?.power?.limit ?? 0;
  const systemDraw = gpu?.power?.systemDraw;

  const vramUsed = gpu?.vram?.used ?? 0;
  const vramTotal = gpu?.vram?.total ?? 0;
  const devices = gpu?.gpus ?? [];
  const multiGpu = devices.length > 1;
  const vramAvailable = metrics?.vramUsed !== false && metrics?.vramTotal !== false;
  const breakdown =
    gpu && vramAvailable && vramContext ? computeVramBreakdown(gpu.vram, gpu.processes, vramContext) : null;

  // On a Mac, GPU busy and power come from powermetrics, which needs root. When
  // the node said it could not read them (a declared gap, or the older
  // powermetricsAvailable flag), say so: 0W reads as an idle GPU, not as
  // "not measurable here".
  const declaredGaps = gpu?.unavailable ?? unavailable ?? [];
  const gaps = [...declaredGaps];
  const metricLabel = (metric: string) => {
    if (i18n.resolvedLanguage === "en") return metric;
    if (metric === "gpu.temperature") return tr("gpu.temperature");
    if (metric === "gpu.utilization") return tr("gpu.utilization");
    return tr("gpu.power");
  };
  const platformGap = (metric: string) => tr("gpu.metricUnavailablePlatform", { metric: metricLabel(metric) });
  for (const [field, metric] of [["temperature", "gpu.temperature"], ["usage", "gpu.utilization"], ["powerDraw", "gpu.power"]] as const) {
    if (metrics?.[field] === false && !gaps.some((gap) => gap.metric === metric)) {
      gaps.push({ metric, reason: tr("gpu.metricUnavailableSample", { metric: metricLabel(metric) }) });
    }
  }
  const macUnmeasured = mac && gpu?.powermetricsAvailable === false;
  const powerView = honestGap(
    gaps,
    "gpu.power",
    mac ? `${powerDraw}W` : `${powerDraw}W / ${powerLimit}W`,
    { nonDgx: macUnmeasured, nonDgxReason: platformGap("gpu.power") }
  );
  if (powerView.muted && !powerView.title) {
    powerView.title = tr("gpu.powermetricsNeedsRoot");
  }
  const usageView = honestGap(gaps, "gpu.utilization", `${usage}%`, {
    nonDgx: macUnmeasured,
    nonDgxReason: platformGap("gpu.utilization"),
  });

  const hasTemperature =
    typeof gpu?.temperature === "number" && Number.isFinite(gpu.temperature) && gpu.temperature > 0;
  const tempValueText = temperatureAvailable ? `${displayTemp}${tempUnit}` : "—";
  const tempView = honestGap(gaps, "gpu.temperature", tempValueText, {
    nonDgx: !hasTemperature && (mac || gpu?.temperature == null),
    nonDgxReason: platformGap("gpu.temperature"),
  });
  // A node that declared the gap (or a platform without the sensor) gets the
  // reason inline; a sample the probe merely could not read keeps the dash.
  const tempGapExplained =
    declaredGaps.some((gap) => gap?.metric === "gpu.temperature") || (!hasTemperature && (mac || gpu?.temperature == null));

  const t = gpu?.throttle;
  const measured = measuredThrottle(gpu);
  const throttleDetail = useThrottleDetail(measured?.detail);
  const thermal = t?.reason === "thermal";
  const throttle = throttleTag(measured?.reason);
  const temp = tempTag(temperature);
  const ringColor = thermal ? "var(--color-danger)" : "var(--color-accent)";
  const clock =
    t?.smClockMHz != null
      ? { value: (t.smClockMHz / 1000).toFixed(2), unit: "GHz" }
      : t?.smClockPct != null
        ? { value: String(Math.round(t.smClockPct)), unit: "%" }
        : { value: "—", unit: "" };

  return (
    <Panel
      title={chip ? `GPU · ${chip}` : "GPU"}
      icon={<ActivityIcon />}
      className={`panel-gpu ${className ?? ""}`}
      bodyClassName="sp-stack"
      actions={
        <div className="seg" role="group" aria-label={tr("gpu.chartWindow")}>
          {GPU_CHART_WINDOWS.map((w) => (
            <button
              key={w.id}
              type="button"
              className={w.id === windowId ? "is-on" : ""}
              aria-pressed={w.id === windowId}
              onClick={() => setWindowId(w.id)}
            >
              {windowLabels[w.id]}
            </button>
          ))}
        </div>
      }
    >
      <div className="sp-gpu-top">
        <Ring
          value={usageView.muted ? 0 : usage}
          size={140}
          strokeWidth={11}
          color={ringColor}
          label={
            usageView.muted ? (
              <span className="font-normal text-muted" title={usageView.title}>
                —
              </span>
            ) : (
              usageView.text
            )
          }
          caption={tr("gpu.utilization")}
          className="sp-gpu-top__ring"
        />
        <div className="sp-stat">
          <span className="eyebrow">{tr("gpu.temperature")}</span>
          <div className="big-num" title={tempView.title}>
            {tempView.muted ? (
              <span className="font-normal text-muted">
                {tempGapExplained ? tr("gpu.unavailableReason", { reason: tempView.title }) : "—"}
              </span>
            ) : (
              <>
                {displayTemp}
                <small>{tempUnit}</small>
              </>
            )}
          </div>
          {tempView.muted ? null : <Tag tone={temp.tone}>{temperatureLabels[temp.label]}</Tag>}
        </div>
        <div className="sp-stat">
          <span className="eyebrow">{multiGpu ? tr("gpu.allCardsPower") : tr("gpu.powerDraw")}</span>
          <div className="big-num" title={powerView.title}>
            {powerView.muted ? (
              <span className="font-normal text-muted">—</span>
            ) : mac ? (
              <>
                {powerDraw}
                <small>W</small>
              </>
            ) : (
              <>
                {powerDraw}
                <small>{powerLimit > 0 ? `/ ${powerLimit} W` : "W"}</small>
              </>
            )}
          </div>
          {systemDraw != null && systemDraw > 0 ? (
            <span className="sp-stat__sub mono">{tr("gpu.systemPower", { watts: systemDraw })}</span>
          ) : null}
        </div>
        <div className="sp-stat" title={throttleDetail}>
          <span className="eyebrow">{mac ? tr("gpu.gpuClock") : tr("gpu.smClock")}</span>
          <div className="big-num">
            {clock.value}
            <small>{clock.unit}</small>
          </div>
          <Tag tone={throttle.tone}>{throttleLabels[throttle.label]}</Tag>
          {t?.clockCapMHz != null ? (
            <span className="sp-stat__sub mono" title={tr("gpu.clockCapHelp")}>
              {tr("gpu.clockCap", { mhz: t.clockCapMHz })}
            </span>
          ) : null}
        </div>
      </div>
      {mac ? (
        <div className="sp-row">
          <span className="text-muted">{tr("gpu.thermalPressureLastRecorded")}</span>
          <span className="mono text-text" title={gpu?.thermal?.lastRecordedEvents?.join("\n")}>
            {gpu?.thermalPressure ?? tr("gpu.thermalPressureUnknown")}
          </span>
        </div>
      ) : null}

      <GpuHistoryChart sparkId={sparkId} gpu={gpu} windowMs={windowMs} />
      {!multiGpu && (
        <div className="legend">
          <span className="c-accent">{tr("gpu.utilizationLegend")}</span>
          <span className="c-violet">{tr("gpu.powerLegend")}</span>
          <span className="c-info">{tr("gpu.temperatureLegend")}</span>
        </div>
      )}

      {/* Per-card breakdown — only when the host has more than one GPU */}
      {multiGpu && (
        <div className="sp-section">
          <div className="eyebrow">{tr("gpu.cardCount", { count: devices.length })}</div>
          <div className="sp-devices">
            {devices.map((d) => (
              <GpuDeviceRow
                key={d.uuid ?? d.index}
                device={d}
                vramContext={vramContext}
                sparkId={sparkId}
                temperatureUnit={temperatureUnit}
              />
            ))}
          </div>
        </div>
      )}

      {/* The one card of a single-GPU host: its full name, fan, PCIe link and throttle reasons */}
      {!multiGpu && devices.length === 1 && (
        <div className="sp-gpu-meta" data-testid="gpu-card">
          <div className="sp-gpu-meta__item">
            <span className="text-muted">{tr("gpu.card")}</span>
            <span className="min-w-0 truncate text-text" title={devices[0].name ?? undefined}>
              {devices[0].name ?? "—"}
            </span>
          </div>
          <GpuCardFacts device={devices[0]} rowClass="sp-gpu-meta__item" sparkbreeze={sparkbreeze} />
          {(gpu?.nvErrNoMemory ?? 0) > 0 && (
            <div
              className="sp-gpu-meta__item sp-gpu-meta__item--wide"
              data-testid="gpu-allocation-errors"
              title={tr("gpu.allocationErrorsHelp")}
            >
              <span className="text-muted">{tr("gpu.allocationErrors")}</span>
              <span className="mono font-semibold text-danger">{gpu?.nvErrNoMemory}</span>
            </div>
          )}
        </div>
      )}

      {/* GPU-allocated memory (shown here only when the Unified memory panel is not) */}
      {gpu && !hideMemory && (
        <div className="sp-section">
          {!vramAvailable ? (
            <div className="sp-stat"><span className="eyebrow">{tr("gpu.vram")}</span><span className="mono">—</span></div>
          ) : breakdown ? (
            <>
              <VramBreakdownBar
                label={
                  multiGpu
                    ? tr("gpu.allCardsVram")
                    : breakdown.systemMB != null
                      ? tr("memory.title")
                      : tr("gpu.vram")
                }
                breakdown={breakdown}
                showLegend
              />
              <div className="sp-row">
                <span className="text-muted">{tr("gpu.available")}</span>
                <span className={`mono ${headroomTextClass(breakdown.tone)}`}>
                  {formatMb(breakdown.freeMB)}
                </span>
              </div>
            </>
          ) : vramTotal > 0 ? (
            <>
              <MetricBar
                label={mac ? tr("gpu.unifiedMemoryInUse") : multiGpu ? tr("gpu.allCardsVram") : tr("gpu.vram")}
                value={vramUsed}
                max={vramTotal}
                color="bg-info"
                caption={`${formatMb(vramUsed).replace(/ (GB|MB)$/, "")} / ${formatMb(vramTotal)}`}
              />
              {gpu.vram.available > 0 && (
                <div className="sp-row">
                  <span className="text-muted">{tr("gpu.available")}</span>
                  <span className="mono text-text">{formatMb(gpu.vram.available)}</span>
                </div>
              )}
            </>
          ) : (
            <div className="sp-row">
              <span className="text-muted">{mac ? tr("gpu.unifiedMemoryInUse") : tr("gpu.vram")}</span>
              <span className="mono text-text">{vramUsed > 0 ? tr("gpu.usedMemory", { memory: formatMb(vramUsed) }) : "—"}</span>
            </div>
          )}
        </div>
      )}

      {(gpu?.nvErrNoMemory ?? 0) > 0 && (multiGpu || devices.length !== 1) && (
        <div
          className="sp-gpu-meta__item"
          data-testid="gpu-allocation-errors"
          title={tr("gpu.allocationErrorsHelp")}
        >
          <span className="text-muted">{tr("gpu.allocationErrors")}</span>
          <span className="mono font-semibold text-danger">{gpu?.nvErrNoMemory}</span>
        </div>
      )}

      {/* Top GPU processes by VRAM usage */}
      {gpu && !hideMemory && gpu.processes && gpu.processes.length > 0 && (
        <GpuProcessTable processes={gpu.processes} />
      )}
    </Panel>
  );
}

/** Per-process memory table (PID · process · memory). Shared with the Unified memory panel. */
export function GpuProcessTable({
  processes,
}: {
  processes: NonNullable<GpuMetrics["processes"]>;
}) {
  const { t } = useTranslation("spark");
  return (
    <table className="sp-table">
      <thead>
        <tr>
          <th>PID</th>
          <th>{t("processes.process")}</th>
          <th className="r">{t("processes.memory")}</th>
        </tr>
      </thead>
      <tbody>
        {processes.map((proc) => (
          <tr key={proc.pid}>
            <td className="mono">{proc.pid}</td>
            <td title={`${proc.name} (PID ${proc.pid})`}>
              <span className="sp-table__name">{shortProcessName(proc.name)}</span>
            </td>
            <td className="r mono">{formatMb(proc.vramMB)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
