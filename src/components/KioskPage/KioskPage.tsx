import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import "../../styles/kiosk.css";
import { fetchFleetEnergy, fetchSettings } from "../../api/client";
import type { FleetEnergy, Settings, SparkSnapshot, StaleCollectorDomain } from "../../api/types";
import { resolveSparkRole } from "../../api/sparkRole";
import { OVERVIEW_ID, idToPath } from "../../constants";
import { useSnapshot } from "../../hooks/useSnapshot";
import { useFleetAlerts } from "../../hooks/useFleetAlerts";
import { fleetExceptions, formatTemperature } from "../../shared/fleetExceptions";
import { formatDiskSize, formatMb } from "../../shared/formatBytes";
import { formatSince } from "../../shared/formatSince";
import { makeHeadResolver } from "../../shared/sparkHead";
import { formatTokensCompact } from "../../shared/tokenFormat";
import { formatDateTime, publishHour12, useHour12 } from "../../shared/timeFormat";
import { activeTimeZone, setConfiguredTimeZone } from "../../shared/timeZone";
import { vramContextFor, type VramBreakdownContext } from "../../shared/vramBreakdown";
import { computeFleetTotals } from "../OverviewPage/fleetStats";
import type { FleetAlert } from "../OverviewPage/FleetAlertStrip";
import { BoltIcon, ChartIcon, ChevronRightIcon } from "../ui/icons";
import { KioskPanel } from "./KioskPanel";
import { DecodeTrace, UnitTrace, pctText, rateText } from "./KioskTrace";
import { fleetDecodeHistory, kioskCard, kioskColumns, kioskFleetStats, parseKioskOptions, type KioskFleetStats, type KioskServedModel, type KioskTraces } from "./kioskModel";
import { useKioskTraces } from "./useKioskTraces";

type TempUnit = "celsius" | "fahrenheit";
type Panel = { kind: "unit"; id: string; alertKey?: string } | { kind: "daily" | "decode" };

const SETTINGS_REFRESH_MS = 5 * 60_000;
const ENERGY_REFRESH_MS = 60_000;
const CURSOR_IDLE_MS = 3_000;
const COMPACT_MAX_WIDTH = 1100;
const COMPACT_MAX_HEIGHT = 650;
const COMPACT_COLUMN_WIDTH = 380;
const COMPACT_DECODE_COLUMN_WIDTH = 480;
/** Cards on one screen (3 × 2 on a 16:9 wall); a larger fleet keeps their size and scrolls. */
const SCREEN_UNITS = 6;
const NO_STALE_DOMAINS: readonly StaleCollectorDomain[] = [];

function Stat({ label, value, unit, live = false, stale = false }: { label: string; value: string; unit?: string; live?: boolean; stale?: boolean }) {
  return (
    <span className={`kiosk-stat${stale ? " is-stale" : ""}`}>
      <span className="kiosk-stat__label">{label}</span>
      <span className={`kiosk-stat__value${live ? " is-live" : ""}`}>
        {value}
        {unit ? <small>{unit}</small> : null}
      </span>
    </span>
  );
}

function ModelPill({ text, ctx, muted = false }: KioskServedModel & { muted?: boolean }) {
  return (
    <span className={`kiosk-model${muted ? " is-muted" : ""}`} title={ctx ? `${text} · ${ctx}` : text}>
      <code>{text}</code>
      {ctx ? <span>{ctx}</span> : null}
    </span>
  );
}

/**
 * One unit on the wall: the Overview card's key figures in large type, sized from the grid cell
 * (container query units), so six units read from across a room.
 */
const KioskCardView = memo(function KioskCardView({
  spark,
  headSpark,
  vramContext,
  traces,
  tempUnit,
  layout,
  showCompactDecode,
  commonModel,
  timeZone,
  frameStale,
  staleDomains,
  onOpen,
}: {
  spark: SparkSnapshot;
  headSpark: SparkSnapshot | null;
  vramContext: VramBreakdownContext | null;
  traces: KioskTraces | undefined;
  tempUnit: TempUnit;
  layout: "wall" | "compact" | "panel";
  showCompactDecode: boolean;
  commonModel: KioskServedModel | null;
  timeZone: string;
  frameStale: boolean;
  staleDomains: readonly StaleCollectorDomain[];
  onOpen?: (id: string) => void;
}) {
  const { t } = useTranslation("statistics");
  const c = kioskCard(spark, headSpark, vramContext, t);
  const temp = (v: number | null) => (v == null ? "—" : formatTemperature(v, tempUnit));
  const gpuStale = frameStale || staleDomains.includes("gpu");
  const cpuStale = frameStale || staleDomains.includes("cpu");
  const memoryStale = gpuStale || staleDomains.includes("memory");
  const llmStale = frameStale || staleDomains.includes("llm");
  const readingsStale = c.online && (frameStale || staleDomains.length > 0);
  const memory = c.memory;
  const lowMemory = layout !== "panel" && c.online && !memoryStale && memory?.free != null && memory.tone !== "ok";
  const role = c.role !== "standalone" ? (
    <span className="kiosk-card__role">{c.role === "head" ? t("kiosk.roleHead") : t("kiosk.roleWorker")}</span>
  ) : null;
  const identity = (
    <>
      <span className={`kiosk-dot${c.online ? "" : " is-off"}`} />
      <span className="kiosk-card__name">{c.name}</span>
      {role}
    </>
  );
  const notices = readingsStale || lowMemory ? (
    <span className="kiosk-card__notices">
      {readingsStale ? <span className="kiosk-card__notice">{t("kiosk.staleReadings")}</span> : null}
      {lowMemory ? <span className={`kiosk-card__notice${memory.tone === "critical" ? " is-critical" : ""}`}>{t("kiosk.lowMemory")}</span> : null}
    </span>
  ) : null;
  const modelInHeader = c.model && !c.model.muted && c.model.text === commonModel?.text && (c.model.ctx == null || c.model.ctx === commonModel.ctx);
  const model = c.online && c.model && !modelInHeader ? <ModelPill {...c.model} /> : null;
  const ip = c.ip ? <span className="kiosk-card__ip">{c.ip}</span> : null;
  const memoryDisplay = layout !== "panel" && memory ? (
    <span className={`kiosk-mem${memoryStale ? " is-stale" : ""}`}>
      <span className="kiosk-mem__row">
        <span className="kiosk-mem__label">{memory.label}</span>
        <span className="kiosk-mem__free" data-headroom={memory.tone}>
          {memory.free ?? "—"}
        </span>
      </span>
      {memory.free != null || memory.segments.length > 0 ? (
        <span className="kiosk-mem__bar" aria-hidden="true">
          {memory.segments.map((seg) => (
            <span key={seg.key} className={`mem-seg-${seg.key}`} style={{ ["--pct" as string]: `${seg.pct}%` }} />
          ))}
        </span>
      ) : null}
      {memory.legend.length > 0 || memory.ram ? (
        <span className="kiosk-mem__legend">
          {memory.legend.map((it) => (
            <span key={it.key}>
              <i className={`mem-seg-${it.key}`} />
              {it.label} {it.gb} GB
            </span>
          ))}
          {memory.ram ? <span>{t("kiosk.ram", { value: memory.ram })}</span> : null}
        </span>
      ) : null}
    </span>
  ) : null;
  const glanceStats = (
    <>
      <Stat label={t("kiosk.gpu")} value={pctText(c.gpuPct)} stale={gpuStale} />
      <Stat label={t("kiosk.cpu")} value={pctText(c.cpuPct)} stale={cpuStale} />
      <Stat label={t("kiosk.gpuTemp")} value={temp(c.gpuTempC)} stale={gpuStale} />
      <Stat label={t("kiosk.cpuTemp")} value={temp(c.cpuTempC)} stale={cpuStale} />
    </>
  );
  const decode = c.rates ? <Stat label={t("kiosk.decode")} value={c.rates.decode} unit={t("kiosk.tokPerSec")} live={c.rates.decodeLive && !llmStale} stale={llmStale} /> : null;
  const glanceDecode = showCompactDecode ? decode : null;
  const details = (
    <>
      <div className="kiosk-card__stats">
        {glanceStats}
        <Stat label={t("kiosk.gpuPower")} value={c.gpuW == null ? "—" : `${Math.round(c.gpuW)} W`} stale={gpuStale} />
        <Stat label={t("kiosk.diskFree")} value={c.diskFreeMb == null ? "—" : formatDiskSize(c.diskFreeMb)} stale={frameStale} />
        {decode}
        {c.rates ? <Stat label={t("kiosk.prefill")} value={c.rates.prefill} unit={c.rates.prefill === t("kiosk.prefilling") ? undefined : t("kiosk.tokPerSec")} stale={llmStale} /> : null}
      </div>
      <UnitTrace traces={traces} timeZone={timeZone} showAxes={layout === "panel"} />
    </>
  );
  const offline = (
    <span className="kiosk-card__offline">
      <span>{t("kiosk.offline")}</span>
      {c.offlineReason ? <small>{c.offlineReason}</small> : null}
    </span>
  );

  if (layout === "panel") return (
    <div className="kiosk-node-panel">
      {role || ip || notices ? <div className="kiosk-node-panel__meta">{role}{notices}{ip}</div> : null}
      {model}
      {c.online ? details : offline}
    </div>
  );

  return (
    <article className={`kiosk-card${c.online ? "" : " is-offline"}`} aria-label={c.online ? c.name : t("kiosk.offlineAria", { name: c.name })}>
      {layout === "compact" ? (
        <button type="button" className="kiosk-card__summary" aria-haspopup="dialog" onClick={() => onOpen?.(spark.id)}>
          <span className="kiosk-card__head">
            {identity}
            <ChevronRightIcon className="kiosk-card__chevron" />
          </span>
          {c.online ? (
            <>
              <span className={`kiosk-card__glance${glanceDecode ? " has-decode" : ""}`}>{glanceStats}{glanceDecode}</span>
              {memoryDisplay}
            </>
          ) : offline}
          {notices}
        </button>
      ) : (
        <div className="kiosk-card__in">
          <header className="kiosk-card__head">
            {identity}
            {model}
            {ip}
          </header>
          {notices}
          {c.online ? <>{memoryDisplay}{details}</> : offline}
        </div>
      )}
    </article>
  );
});

function HeadKpi({ value, unit, label, trace, onOpen, update, stale }: {
  value: string;
  unit?: string;
  label: string;
  trace?: ReadonlyArray<number | null>;
  onOpen?: () => void;
  update?: string;
  stale?: boolean;
}) {
  const Element = onOpen ? "button" : "div";
  return (
    <Element type={onOpen ? "button" : undefined} className={`kiosk-kpi${trace ? " has-trace" : ""}`} onClick={onOpen} aria-haspopup={onOpen ? "dialog" : undefined}>
      {trace ? <DecodeTrace values={trace} /> : null}
      <span className="kiosk-kpi__value">
        {value}
        {unit ? <small>{unit}</small> : null}
      </span>
      <span className="kiosk-kpi__label">{label}{onOpen ? <ChevronRightIcon className="kiosk-kpi__link" /> : null}</span>
      {update ? <span className={`kiosk-kpi__update${stale ? " is-stale" : ""}`}>{update}</span> : null}
    </Element>
  );
}

function FleetSummary({ stats, stale, onDaily }: { stats: KioskFleetStats; stale: boolean; onDaily: () => void }) {
  const { t } = useTranslation("statistics");
  const { t: translateSpark } = useTranslation("spark");
  const memory = stats.unifiedMemory;
  const activity = {
    idle: translateSpark("llmServer.state.idle"), queued: translateSpark("llmServer.state.queued"),
    serving: translateSpark("llmServer.state.serving"), prefilling: translateSpark("llmServer.state.prefilling"),
    decoding: translateSpark("llmServer.state.decoding"), unknown: translateSpark("llmServer.state.unknown"),
  };
  return (
    <div className="kiosk-fleet">
      <div className="kiosk-fleet__models">
        <span className="kiosk-fleet__label">{t("kiosk.loadedModels")}</span>
        <div className="kiosk-fleet__model-list">
          {stats.models.length ? stats.models.map((model) => (
            <span className="kiosk-fleet__model" key={model.text}>
              <ModelPill {...model} />
              <span className={`kiosk-fleet__activity is-${stale ? "unknown" : model.activity}`}>{activity[stale ? "unknown" : model.activity]}</span>
            </span>
          )) : <span>—</span>}
        </div>
      </div>
      {memory ? (
        <div className="kiosk-mem kiosk-fleet__memory">
          <div className="kiosk-mem__row">
            <span className="kiosk-fleet__label">{t("kiosk.fleetUnifiedMemory")}</span>
            <strong className="kiosk-fleet__memory-value">{t("kiosk.memoryUsed", { used: formatMb(memory.usedMb), total: formatMb(memory.totalMb) })}</strong>
          </div>
          <div className="kiosk-mem__bar" aria-hidden="true">
            <span className="kiosk-fleet__memory-fill" style={{ ["--pct" as string]: `${100 * memory.usedMb / memory.totalMb}%` }} />
          </div>
          {memory.reportingUnits < memory.totalUnits ? (
            <span className="kiosk-fleet__label">{t("kiosk.memoryReporting", { reported: memory.reportingUnits, total: memory.totalUnits })}</span>
          ) : null}
        </div>
      ) : null}
      <button type="button" className="btn btn--primary kiosk-daily" onClick={onDaily} aria-haspopup="dialog">
        <ChartIcon /> {t("kiosk.dailySummary")} <ChevronRightIcon />
      </button>
    </div>
  );
}

function useClock(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 1_000);
    return () => window.clearInterval(t);
  }, []);
  return now;
}

/** Keep the screen awake while the wall is visible; the lock is dropped whenever the tab is hidden. */
function useWakeLock() {
  useEffect(() => {
    const nav = navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<{ release(): Promise<void> }> } };
    if (!nav.wakeLock) return;
    let lock: { release(): Promise<void> } | null = null;
    let done = false;
    const take = () => {
      if (document.visibilityState !== "visible") return;
      nav.wakeLock!.request("screen").then(
        (l) => {
          if (done) void l.release();
          else lock = l;
        },
        () => {
          /* refused (battery saver, no user gesture): the wall still works */
        }
      );
    };
    take();
    document.addEventListener("visibilitychange", take);
    return () => {
      done = true;
      document.removeEventListener("visibilitychange", take);
      void lock?.release();
    };
  }, []);
}

/** Hide the cursor after a few seconds without movement; `true` while it is shown. */
function useCursorActive(): boolean {
  const [active, setActive] = useState(true);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    const poke = () => {
      setActive(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setActive(false), CURSOR_IDLE_MS);
    };
    poke();
    window.addEventListener("mousemove", poke);
    window.addEventListener("touchstart", poke);
    return () => {
      window.removeEventListener("mousemove", poke);
      window.removeEventListener("touchstart", poke);
      window.clearTimeout(timer.current);
    };
  }, []);
  return active;
}

/**
 * /kiosk: a wall display with no menus — fleet totals, a large-type card per unit with its
 * 30-minute trace, and the active alerts.
 * It never dims or reflows for a slow or failed fetch: it holds its last good frame and
 * says how old it is.
 */
export function KioskPage() {
  const { t } = useTranslation("statistics");
  const options = useMemo(() => parseKioskOptions(window.location.search), []);
  const { sparks, connected, lastValidSnapshotAt, refreshInterval, serverAlerts, staleCollectors } = useSnapshot();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [energy, setEnergy] = useState<FleetEnergy | null>(null);
  const [size, setSize] = useState(() => ({ w: window.innerWidth, h: window.innerHeight }));
  const [panel, setPanel] = useState<Panel | null>(null);
  const openNode = useCallback((id: string, alertKey?: string) => setPanel({ kind: "unit", id, alertKey }), []);
  const closePanel = useCallback(() => setPanel(null), []);
  const now = useClock();
  const cursorActive = useCursorActive();
  useWakeLock();
  useHour12();

  useEffect(() => {
    if (options.theme) document.documentElement.setAttribute("data-theme", options.theme);
  }, [options.theme]);

  useEffect(() => {
    document.title = t("kiosk.documentTitle");
  }, [t]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (panel) closePanel();
      else window.location.href = idToPath(OVERVIEW_ID);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [panel, closePanel]);

  useEffect(() => {
    const onResize = () => setSize({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = () =>
      fetchSettings()
        .then((s) => {
          if (cancelled) return;
          setConfiguredTimeZone(s.timeZone);
          publishHour12(s.hour12);
          setSettings(s);
        })
        .catch(() => {
          /* keep the last settings */
        });
    void load();
    const t = window.setInterval(load, SETTINGS_REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(t);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = () =>
      fetchFleetEnergy()
        .then((e) => {
          if (!cancelled) setEnergy(e);
        })
        .catch(() => {
          /* keep the last reading */
        });
    void load();
    const t = window.setInterval(load, ENERGY_REFRESH_MS);
    return () => {
      cancelled = true;
      window.clearInterval(t);
    };
  }, []);

  const tempUnit: TempUnit = settings?.temperatureUnit === "fahrenheit" ? "fahrenheit" : "celsius";
  const shown = useMemo(() => (settings?.hideWorkers ? sparks.filter((s) => resolveSparkRole(s) !== "worker") : sparks), [sparks, settings?.hideWorkers]);
  const totals = useMemo(() => computeFleetTotals(sparks), [sparks]);
  const stats = useMemo(() => kioskFleetStats(sparks, staleCollectors), [sparks, staleCollectors]);
  const commonModel = stats.models.length === 1 ? stats.models[0] : null;
  const traces = useKioskTraces(sparks);
  const alerts = useFleetAlerts({ sparks, alertsEnabled: Boolean(settings?.alertsEnabled), serverAlerts, temperatureUnit: tempUnit });
  const firstSeen = useRef(new Map<string, number>());
  useEffect(() => {
    if (!alerts.ready) return;
    const keys = new Set(alerts.rows.map((alert) => alert.key));
    for (const key of firstSeen.current.keys()) if (!keys.has(key)) firstSeen.current.delete(key);
    for (const key of keys) if (!firstSeen.current.has(key)) firstSeen.current.set(key, Date.now());
  }, [alerts.ready, alerts.rows]);

  const localizedAlertLabels = useMemo(() => {
    const labelFor = (id: string, label: string) => {
      switch (id) {
        case "offline": return t("kiosk.alertOffline");
        case "disk": return t("kiosk.alertDisk");
        case "tailnet": return t("kiosk.alertTailnet");
        case "throttle": return label === "is thermal throttling" ? t("kiosk.alertThermalThrottle") : t("kiosk.alertHardwareSlowdown");
        default: return label;
      }
    };
    return new Map(sparks.flatMap((spark) => fleetExceptions(spark, tempUnit).map((exception) => [`${spark.id}:${exception.id}`, labelFor(exception.id, exception.label)])));
  }, [sparks, t, tempUnit]);

  const fleetGen = useMemo(() => fleetDecodeHistory(Object.values(traces)), [traces]);
  const showBreakdown = settings?.showVramBreakdown !== false;
  // Head lookup and memory-breakdown inputs for every card in one pass, as the Overview does.
  const cardContext = useMemo(() => {
    const resolveHead = makeHeadResolver(sparks);
    const byId = new Map<string, { head: SparkSnapshot | null; vram: VramBreakdownContext | null }>();
    for (const spark of sparks) {
      byId.set(spark.id, { head: resolveHead(spark), vram: showBreakdown ? vramContextFor(spark, sparks, resolveHead) : null });
    }
    return byId;
  }, [sparks, showBreakdown]);
  const compact = size.w <= COMPACT_MAX_WIDTH || size.h <= COMPACT_MAX_HEIGHT;
  const fitScreen = !compact && options.fit === "shrink";
  // One screen holds up to SCREEN_UNITS cards; a larger fleet keeps that card size and scrolls by rows.
  // The grid sits below the header; its share of the window is close enough to choose columns by.
  const perScreen = Math.min(shown.length, SCREEN_UNITS);
  const cols = compact
    ? Math.max(1, Math.min(options.cols || 2, shown.length, Math.floor(size.w / COMPACT_COLUMN_WIDTH)))
    : options.cols || kioskColumns(perScreen, size.w, size.h * 0.82);
  const showCompactDecode = size.w >= cols * COMPACT_DECODE_COLUMN_WIDTH;
  const rowsOnScreen = Math.max(1, Math.ceil(perScreen / cols));
  const scrolls = fitScreen && shown.length > cols * rowsOnScreen;
  const staleAfterMs = Math.max(10_000, 3 * (refreshInterval ?? 2_000));
  const nowMs = now.getTime();
  const stale = lastValidSnapshotAt != null && (!connected || nowMs - lastValidSnapshotAt > staleAfterMs);
  const age = formatSince(lastValidSnapshotAt, nowMs);
  const update = age == null ? t("kiosk.connecting") : stale ? t("kiosk.stale", { time: age }) : undefined;
  const tz = activeTimeZone();
  const clock = formatDateTime(now, { hour: "numeric", minute: "2-digit", timeZone: tz });
  const date = now.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: tz });
  const slotUsage = stats.running == null && stats.slotCapacity == null ? "—" : `${stats.running ?? "—"} / ${stats.slotCapacity ?? "—"}`;
  const saturated = !stale && stats.running != null && stats.slotCapacity != null && stats.running >= stats.slotCapacity && (stats.queued ?? 0) > 0;
  const selected = panel?.kind === "unit" ? sparks.find((s) => s.id === panel.id) : undefined;
  const selectedAlert = panel?.kind === "unit" ? alerts.rows.find((a) => a.key === panel.alertKey) : undefined;
  useEffect(() => {
    if (panel?.kind === "unit" && !selected) closePanel();
  }, [panel, selected, closePanel]);

  const alertAge = (alert: FleetAlert) => {
    const age = formatSince(alert.startsAt ?? firstSeen.current.get(alert.key), nowMs) ?? "0s";
    return alert.startsAt == null ? t("kiosk.alertSeen", { age }) : t("kiosk.alertDuration", { age });
  };
  const alertLabel = (alert: FleetAlert) => localizedAlertLabels.get(alert.key) ?? alert.label;
  const activeAlerts = alerts.ready ? alerts.rows : [];
  const isLlmAlert = (alert: FleetAlert) => alert.key === `${alert.unitId}:llm`;
  const llmAlerts = activeAlerts.filter(isLlmAlert);
  const nodeAlerts = activeAlerts.filter((alert) => !isLlmAlert(alert));
  const allMonitoredLlmUnavailable = sparks.every((spark) => spark.llmMonitoring === false || spark.llmPorts?.length === 0
    || llmAlerts.some((alert) => alert.unitId === spark.id));
  const llmStatus = llmAlerts.length === 0 ? null
    : allMonitoredLlmUnavailable ? t("kiosk.llmNotResponding")
    : llmAlerts.length === 1 ? t("kiosk.llmNotRespondingOnNode", { node: llmAlerts[0].unitName })
    : t("kiosk.llmNotRespondingOnNodes", { count: llmAlerts.length });
  const llmStatusMessage = <div className="kiosk-llm-status" role="status">{llmStatus}</div>;
  const alertsBand = nodeAlerts.length ? (
    <section className="kiosk-alerts" aria-label={t("kiosk.activeAlerts")}>
      {nodeAlerts.map((alert) => {
        const hasNode = cardContext.has(alert.unitId);
        const Item = hasNode ? "button" : "span";
        return (
          <Item
            key={alert.key}
            type={hasNode ? "button" : undefined}
            className={`kiosk-alert is-${alert.severity}`}
            onClick={hasNode ? () => openNode(alert.unitId, alert.key) : undefined}
            aria-haspopup={hasNode ? "dialog" : undefined}
          >
            <span><b>{alert.unitName}</b> {alertLabel(alert)} <small>{alertAge(alert)}</small></span>
            {hasNode ? <ChevronRightIcon /> : null}
          </Item>
        );
      })}
    </section>
  ) : null;
  const node = (spark: SparkSnapshot, layout: "wall" | "compact" | "panel") => {
    const ctx = cardContext.get(spark.id);
    const domains = staleCollectors?.[spark.id];
    return (
      <KioskCardView
        key={spark.id}
        spark={spark}
        headSpark={ctx?.head ?? null}
        vramContext={ctx?.vram ?? null}
        traces={traces[spark.id]}
        tempUnit={tempUnit}
        layout={layout}
        showCompactDecode={showCompactDecode}
        commonModel={commonModel}
        timeZone={tz}
        frameStale={stale}
        staleDomains={Array.isArray(domains) ? domains : NO_STALE_DOMAINS}
        onOpen={openNode}
      />
    );
  };

  return (
    <div className={`kiosk kiosk--${compact ? "compact" : options.fit}${cursorActive ? "" : " is-idle"}`}>
      <header className="kiosk-header">
        <div className={`kiosk-head${llmStatus ? " has-llm-status" : ""}`}>
          <a href={idToPath(OVERVIEW_ID)} className="kiosk-brand" aria-label={`sparkDash · ${t("kiosk.back")}`} title={t("kiosk.back")}>
            <span className="brand__mark">
              <BoltIcon className="h-[17px] w-[17px]" />
            </span>
            {compact ? null : <span>spark<span className="brand__dash">Dash</span></span>}
          </a>
          {compact ? llmStatusMessage : null}
          <div className="kiosk-head__metrics">
            <div className={`kiosk-inference${saturated ? " is-saturated" : ""}`} role="group" aria-label={t("kiosk.inferenceActivity")}>
              <HeadKpi value={rateText(totals.decodeTps)} label={t("kiosk.fleetDecode")} trace={fleetGen.values} onOpen={() => setPanel({ kind: "decode" })} />
              <HeadKpi value={slotUsage} label={t("kiosk.runningSlots")} />
              <HeadKpi value={stats.queued == null ? "—" : String(stats.queued)} label={saturated ? t("kiosk.queuedAtCapacity") : t("kiosk.queued")} />
            </div>
            <HeadKpi value={totals.powerW == null ? "—" : totals.powerW.toFixed(0)} unit={totals.powerW == null ? undefined : "W"} label={t("kiosk.gpuPower")} />
            <HeadKpi value={stats.gpuTempMaxC == null ? "—" : formatTemperature(stats.gpuTempMaxC, tempUnit)} label={t("kiosk.hottestGpu")} />
          </div>
          <div className="kiosk-head__online">
            <HeadKpi value={`${stats.online}/${stats.total}`} label={t("kiosk.online")} update={update} stale={stale} />
          </div>
          <div className="kiosk-clock">
            <div className="kiosk-clock__time">{clock}</div>
            <div className="kiosk-clock__date">{date}</div>
          </div>
        </div>
        {!compact && llmStatus ? llmStatusMessage : null}
        <FleetSummary stats={stats} stale={stale} onDaily={() => setPanel({ kind: "daily" })} />
      </header>
      {compact ? alertsBand : null}
      <main className={`kiosk-frame${fitScreen ? " is-fit" : ""}${scrolls ? " is-scrolling" : ""}`}>
        <div className="kiosk-grid" style={{ ["--kiosk-cols" as string]: cols, ["--kiosk-rows" as string]: rowsOnScreen }}>
          {shown.map((s) => node(s, compact ? "compact" : "wall"))}
        </div>
      </main>
      {compact ? null : alertsBand}
      {selected ? (
        <KioskPanel title={selected.name} onClose={closePanel}>
          {selectedAlert ? (
            <div className={`kiosk-panel__alert is-${selectedAlert.severity}`}>
              <strong>{alertLabel(selectedAlert)}</strong>
              <span>{alertAge(selectedAlert)}{selectedAlert.detail ? ` · ${selectedAlert.detail}` : ""}</span>
            </div>
          ) : null}
          {node(selected, "panel")}
        </KioskPanel>
      ) : panel?.kind === "daily" ? (
        <KioskPanel title={t("kiosk.dailySummary")} onClose={closePanel}>
          <div className="kiosk-daily__stats">
            <Stat label={energy?.estimated ? t("kiosk.dailyEnergyEstimated") : t("kiosk.dailyEnergy")} value={energy?.energy24hKwh == null ? "—" : energy.energy24hKwh.toFixed(1)} unit={energy?.energy24hKwh == null ? undefined : "kWh"} />
            <Stat label={t("kiosk.dailyTokens")} value={energy ? formatTokensCompact(energy.outputTokens24h) : "—"} />
          </div>
        </KioskPanel>
      ) : panel?.kind === "decode" ? (
        <KioskPanel title={t("kiosk.decodeHistory")} onClose={closePanel}>
          {fleetGen.values.some((v) => v != null) ? <DecodeTrace {...fleetGen} timeZone={tz} /> : <p>{t("kiosk.historyUnavailable")}</p>}
        </KioskPanel>
      ) : null}
    </div>
  );
}
