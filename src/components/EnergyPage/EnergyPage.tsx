import { RestartButton } from "../ui/RestartButton";
import { formatClock, useHour12 } from "../../shared/timeFormat";
import { activeTimeZone } from "../../shared/timeZone";
import { energySparks } from "../../shared/deviceKind";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { clearFleetEnergy, fetchEnergyHistory, fetchFleetEnergy } from "../../api/client";
import { ClearMenu } from "../ui/ClearMenu";
import type { EnergyHistory, FleetEnergy, Settings, SparkSnapshot } from "../../api/types";
import { StackedBarChart, type BarBucket, type BarLine, type BarSeries } from "../ui/StackedBarChart";
import type { EnergyTariff } from "../../shared/energyTariff";
import { LineAreaChart, type LineOverlay, type LinePoint } from "../ui/LineAreaChart";
import { Tag } from "../ui/Tag";
import { MonthlyEnergy } from "./MonthlyEnergy";
import { SettingsLink } from "../ui/SettingsLink";
import { MeterAlert, MeterChips } from "./MeterStatus";
import { filledShare, formatRatio, hasWall, hourLines, nodeParts, wallRows, type HourLines, type NodeParts } from "./wallStats";
import { usePowerMeterStatus } from "../../hooks/usePowerMeters";
import {
  NODE_COLORS,
  RANGE_DAYS,
  browserTzOffset,
  buildBuckets,
  buildInsights,
  floorHour,
  formatKwh,
  formatLocalHour,
  formatMoney,
  formatShortDay,
  formatWatts,
  previousPeriodDelta,
  rangeWindow,
  rowsInRange,
  sortNodes,
  summarize,
  tariffHourPrice,
  toCsv,
  type EnergyBucket,
  type EnergyRange,
  type EnergySummary,
  type NodeSortKey,
  type PeriodDelta,
  type RangeWindow,
} from "./energyStats";
import "../../styles/energy.css";

const DAY_MS = 86_400_000;
const HISTORY_POLL_MS = 60_000;
const LIVE_POLL_MS = 15_000;

const RANGES: EnergyRange[] = ["24h", "7d", "14d", "31d"];

export function energyRangeLabel(t: ReturnType<typeof useTranslation>["t"], range: EnergyRange) {
  return range === "24h" ? t("energy.range24h") : range === "7d" ? t("energy.range7d") : range === "14d" ? t("energy.range14d") : t("energy.range31d");
}

export function energyRangeLong(t: ReturnType<typeof useTranslation>["t"], range: EnergyRange) {
  return range === "24h" ? t("energy.range24hLong") : range === "7d" ? t("energy.range7dLong") : range === "14d" ? t("energy.range14dLong") : t("energy.range31dLong");
}

const pct = (v: number, digits = 0) => `${(v * 100).toFixed(digits)}%`;

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Repeating timer that pauses while the tab is hidden and catches up when it returns. */
function useVisiblePoll(load: () => Promise<void>, everyMs: number) {
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    let last = 0;
    const run = () => {
      last = Date.now();
      void loadRef.current();
    };
    run();
    const timer = window.setInterval(() => {
      if (!document.hidden) run();
    }, everyMs);
    const onVisible = () => {
      if (!document.hidden && Date.now() - last >= everyMs) run();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [everyMs]);
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.className = "en-offscreen";
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand("copy");
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

export function EnergyPage({
  sparks: allSparks,
  settings,
  onSelectSpark,
}: {
  sparks: SparkSnapshot[];
  settings: Settings | null;
  onSelectSpark?: (id: string) => void;
}) {
  const { t, i18n } = useTranslation("statistics");
  // NAS units are not energy nodes (no measured power); the server leaves them out too.
  const sparks = useMemo(() => energySparks(allSparks), [allSparks]);
  const energyClear = [
    { id: "7d", label: t("energy.clear.7d"), ask: t("energy.clear.7dAsk"), arg: 7 * DAY_MS },
    { id: "24h", label: t("energy.clear.24h"), ask: t("energy.clear.24hAsk"), arg: DAY_MS },
    { id: "all", label: t("energy.clear.all"), ask: t("energy.clear.allAsk"), arg: undefined },
  ] as const;
  const [history, setHistory] = useState<EnergyHistory | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [live, setLive] = useState<FleetEnergy | null>(null);
  const [range, setRange] = useState<EnergyRange>("24h");
  const [monthlyReload, setMonthlyReload] = useState(0);
  const [sort, setSort] = useState<{ key: NodeSortKey; dir: "asc" | "desc" }>({ key: "kwh", dir: "desc" });
  const [copied, setCopied] = useState<"idle" | "ok" | "fail">("idle");

  const loadHistory = useCallback(
    () =>
      fetchEnergyHistory()
        .then((next) => {
          setHistory(next);
          setHistoryError(null);
        })
        .catch((err) => setHistoryError(errMsg(err))),
    []
  );
  const loadLive = useCallback(
    () =>
      fetchFleetEnergy()
        .then(setLive)
        .catch(() => undefined),
    []
  );
  useVisiblePoll(loadHistory, HISTORY_POLL_MS);
  useVisiblePoll(loadLive, LIVE_POLL_MS);

  const hour12 = useHour12();
  const price = settings?.energyPricePerKwh ?? null;
  const currency = settings?.energyCurrency || "$";
  const names = useMemo(() => new Map(sparks.map((s) => [s.id, s.name])), [sparks]);
  const nameOf = useCallback((id: string) => names.get(id) || id, [names]);
  const tz = browserTzOffset;
  const priceMode = settings?.energyPriceMode;
  const periods = settings?.energyPricePeriods;
  const tariff = useMemo<EnergyTariff>(
    () => ({ mode: priceMode === "tou" ? "tou" : "flat", base: price, periods: periods ?? [] }),
    [priceMode, price, periods]
  );
  // Time of use: each hour is priced at its own rate. The monthly totals have no hours, so they show no cost then.
  const tou = tariff.mode === "tou" && tariff.periods.length > 0;
  const hourPrice = useMemo(() => tariffHourPrice(tariff, tz), [tariff, tz]);

  const meterStatus = usePowerMeterStatus();
  const metered = hasWall(history);
  const meterNames = meterStatus?.enabled ? [...new Set(meterStatus.meters.map((m) => m.label))] : [];
  const meterLabel = meterNames.length
    ? new Intl.ListFormat(i18n.resolvedLanguage).format(meterNames)
    : t("energy.externalMeters");

  const model = useMemo(() => {
    if (!history || history.membershipChanged) return null;
    const nodeIds = history.nodeIds;
    // With meters configured every figure is wall power (measured, gaps filled from the
    // estimate), with the GPU and CPU parts drawn over it; the raw estimate is not shown.
    const rows = hasWall(history) ? wallRows(history.hourly, nodeIds) : history.hourly;
    const win = rangeWindow(range, history.generatedAt, rows);
    const inRange = rowsInRange(rows, win.startMs, win.endHourMs);
    const rawInRange = rowsInRange(history.hourly, win.startMs, win.endHourMs);
    const wall = hasWall(history)
      ? { lines: hourLines(rawInRange, nodeIds), parts: nodeParts(rawInRange, nodeIds), filled: filledShare(rawInRange) }
      : null;
    const summary = summarize(rows, win, nodeIds, tou ? hourPrice : price);
    const mode: "hour" | "day" = range === "24h" ? "hour" : "day";
    const buckets = buildBuckets(rows, win, mode, tz, hourPrice, i18n.language);
    const hourly = buildBuckets(rows, win, "hour", tz, null, i18n.language);
    const powerBuckets = range === "24h" ? hourly : hourly.filter((b) => b.startMs >= floorHour(win.windowStartMs));
    const delta = previousPeriodDelta(rows, win, summary.kwh);
    // Under time of use the weekly-pace insight uses the range's average price.
    const insightPrice = tou ? (summary.cost != null && summary.kwh > 0 ? summary.cost / summary.kwh : null) : price;
    const insights = buildInsights({ summary, buckets, rows: inRange, mode, tz, price: insightPrice, currency, nodeName: nameOf, t, locale: i18n.language });
    return { rows, inRange, win, summary, mode, buckets, powerBuckets, delta, insights, nodeIds, wall };
  }, [history, range, price, tou, hourPrice, currency, nameOf, tz, t, i18n.language, hour12]);

  const colorOf = useMemo(() => {
    const map = new Map<string, string>();
    (model?.summary.nodes ?? []).forEach((n, i) => map.set(n.id, NODE_COLORS[i % NODE_COLORS.length]));
    return (id: string) => map.get(id) ?? NODE_COLORS[NODE_COLORS.length - 1];
  }, [model]);

  const copyCsv = async () => {
    if (!model) return;
    const ok = await copyText(toCsv(model.inRange, model.nodeIds, nameOf));
    setCopied(ok ? "ok" : "fail");
    window.setTimeout(() => setCopied("idle"), 2000);
  };

  const body = (() => {
    if (historyError && !history) {
      return (
        <section className="panel en-state" role="alert">
          <h2>{t("energy.loadError")}</h2>
          <p>{historyError}</p>
          <button type="button" className="btn btn--primary btn--sm" onClick={() => void loadHistory()}>{t("energy.retry")}</button>
        </section>
      );
    }
    if (!history) {
      return (
        <section className="panel en-state" role="status" aria-live="polite">
          <h2>{t("energy.loading")}</h2>
        </section>
      );
    }
    if (history.membershipChanged) {
      return (
        <section className="panel en-state" role="status">
          <h2>{t("energy.membershipChanged")}</h2>
          <p>
            {t("energy.membershipChangedText")}
          </p>
          <RestartButton />
        </section>
      );
    }
    if (!model || model.rows.length === 0) {
      return (
        <section className="panel en-state" role="status">
          <h2>{t("energy.warming")}</h2>
          <p>{t("energy.warmingText")}</p>
        </section>
      );
    }
    return (
      <EnergyBody
        model={model}
        live={live}
        nodeTotal={sparks.length || history.nodeIds.length}
        rangeLabel={energyRangeLong(t, range)}
        price={price}
        tou={tou}
        priced={hourPrice != null}
        currency={currency}
        nameOf={nameOf}
        colorOf={colorOf}
        sort={sort}
        setSort={setSort}
        onSelectSpark={onSelectSpark}
        stale={Boolean(historyError)}
        sparks={sparks}
        meterLabel={meterLabel}
      />
    );
  })();

  return (
    <div className="en">
      <div className="page-head">
        <div>
          <h1>{t("energy.title")}</h1>
          <p className="page-head__sub">
            {metered ? t("energy.subtitleMetered", { meter: meterLabel }) : t("energy.subtitle")}
            {history ? (
              <span className="mono en-updated">
                {" "}{t("energy.updated", { time: formatClock(history.generatedAt, { locale: i18n.language, timeZone: activeTimeZone() }) })}
                <MeterChips status={meterStatus} nameOf={nameOf} />
              </span>
            ) : null}
          </p>
        </div>
        <div className="page-head__tools">
          <div className="seg" role="group" aria-label={t("energy.rangeAria")}>
            {RANGES.map((id) => (
              <button key={id} type="button" aria-pressed={range === id} className={range === id ? "is-on" : ""} onClick={() => setRange(id)}>
                {energyRangeLabel(t, id)}
              </button>
            ))}
          </div>
          <ClearMenu
            label={t("energy.reset.label")}
            choices={energyClear}
            note={t("energy.resetNote")}
            copy={{
              cancel: t("energy.clear.cancel"),
              delete: t("energy.clear.delete"),
              deleting: t("energy.clear.deleting"),
              irreversible: t("energy.clear.irreversible"),
              nothing: t("energy.clear.nothing"),
              deleted: (count) => t("energy.clear.deleted", { count }),
              failed: t("energy.clear.failed"),
            }}
            onRun={async (ms) => {
              const { removed } = await clearFleetEnergy(ms);
              await Promise.all([loadHistory(), loadLive()]);
              setMonthlyReload((n) => n + 1);
              return removed;
            }}
          />
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => void copyCsv()} disabled={!model || model.inRange.length === 0}>
            {copied === "ok" ? t("energy.copied") : copied === "fail" ? t("energy.copyFailed") : t("energy.copyCsv")}
          </button>
          <span className="sr-only" role="status" aria-live="polite">{copied === "ok" ? t("energy.copiedStatus") : ""}</span>
        </div>
      </div>
      <MeterAlert status={meterStatus} />
      {body}
      <MonthlyEnergy nameOf={nameOf} price={price} hourPrice={tou ? hourPrice : null} currency={currency} reloadToken={monthlyReload} />
    </div>
  );
}

interface Model {
  rows: EnergyHistory["hourly"];
  inRange: EnergyHistory["hourly"];
  win: RangeWindow;
  summary: EnergySummary;
  mode: "hour" | "day";
  buckets: EnergyBucket[];
  powerBuckets: EnergyBucket[];
  delta: PeriodDelta | null;
  insights: string[];
  nodeIds: string[];
  /** Present when the figures are wall power: lines and parts for the estimate beside it. */
  wall: { lines: Map<number, HourLines>; parts: Map<string, NodeParts>; filled: number } | null;
}

function EnergyBody({
  model,
  live,
  nodeTotal,
  rangeLabel,
  price,
  tou,
  priced,
  currency,
  nameOf,
  colorOf,
  sort,
  setSort,
  onSelectSpark,
  stale,
  sparks,
  meterLabel,
}: {
  model: Model;
  live: FleetEnergy | null;
  nodeTotal: number;
  rangeLabel: string;
  price: number | null;
  /** Hours are priced by time of use. */
  tou: boolean;
  /** Some price is set (flat or time of use). */
  priced: boolean;
  currency: string;
  nameOf: (id: string) => string;
  colorOf: (id: string) => string;
  sort: { key: NodeSortKey; dir: "asc" | "desc" };
  setSort: (s: { key: NodeSortKey; dir: "asc" | "desc" }) => void;
  onSelectSpark?: (id: string) => void;
  stale: boolean;
  sparks: SparkSnapshot[];
  meterLabel: string;
}) {
  const { t, i18n } = useTranslation("statistics");
  const { summary, win, mode, buckets, powerBuckets, delta, insights, wall } = model;
  const metered = wall !== null;
  const tz = browserTzOffset;
  const noData = !summary.hasData;
  const shortHistory = win.windowStartMs > win.startMs;
  const total = live?.currentNodeIds.length || nodeTotal;
  const fresh = metered
    ? live?.wall ? total - live.wall.staleNodeIds.length : null
    : live?.freshNodeCount ?? null;
  const currentWatts = metered ? live?.wall?.currentWatts30s ?? null : live?.currentWatts30s ?? null;
  // Live GPU and CPU draw of the fleet, straight from the unit snapshots.
  const liveParts = sparks.length > 0 && sparks.every((s) => s.online && s.metrics?.gpu?.power && s.metrics?.cpu)
    ? {
        gpu: sparks.reduce((sum, s) => sum + (s.metrics?.gpu?.power?.draw || 0), 0),
        cpu: sparks.reduce((sum, s) => sum + (s.metrics?.cpu?.draw || 0), 0),
      }
    : null;

  const series: BarSeries[] = summary.nodes.map((n) => ({ id: n.id, label: nameOf(n.id), color: colorOf(n.id) }));
  const barBuckets: BarBucket[] = buckets.map((b) => ({ key: b.key, label: b.label, title: b.title, values: b.nodeKwh }));
  const bucketById = new Map(buckets.map((b) => [b.key, b]));
  const unit = mode === "hour" ? "hour" : "day";
  const unitLabel = unit === "hour" ? t("energy.unit.hour") : t("energy.unit.day");
  // Small hourly costs need a third decimal to read as more than 0.
  const formatCost = (v: number) => (v > 0 && v < 0.1 ? `${currency}${v.toFixed(3)}` : formatMoney(v, currency));
  const costLine: BarLine | undefined = priced
    ? {
        label: t("energy.costLine"),
        color: "var(--color-warning)",
        values: buckets.map((b) => b.cost),
        format: formatCost,
        detail: (i) => {
          const p = buckets[i]?.pricePerKwh;
          if (p == null) return null;
          const shown = `${currency}${p.toFixed(p < 1 ? 3 : 2)}`;
          return mode === "hour" ? t("energy.priceAt", { price: shown }) : t("energy.priceAverage", { price: shown });
        },
      }
    : undefined;
  const avgPrice = summary.cost != null && summary.kwh > 0 ? summary.cost / summary.kwh : null;

  const powerPoints: LinePoint[] = powerBuckets.map((b) => ({
    key: b.key,
    label: win.range === "24h" ? b.label : formatShortDay(b.startMs, tz, i18n.language),
    title:
      b.reportingNodeCount != null && b.reportingNodeCount < total
        ? `${b.title} · ${t("energy.reportingOf", { fresh: b.reportingNodeCount, total })}`
        : b.title,
    value: b.avgWatts,
  }));
  // The line is drawn from whatever reported; say how few machines that was at the worst hour.
  const minReporting = powerBuckets.reduce<number | null>(
    (min, b) => (b.reportingNodeCount != null && b.reportingNodeCount < total
      ? (min == null ? b.reportingNodeCount : Math.min(min, b.reportingNodeCount))
      : min),
    null
  );
  const lineAt = (key: keyof HourLines) => powerBuckets.map((b) => wall?.lines.get(b.startMs)?.[key] ?? null);
  const overlays: LineOverlay[] = metered
    ? [
        { id: "gpu", label: "GPU", color: "var(--color-accent)", values: lineAt("gpu") },
        { id: "cpu", label: "CPU", color: "var(--color-violet)", values: lineAt("cpu") },
      ]
    : [];
  const effBuckets = mode === "hour" ? powerBuckets : buckets;
  const effPoints: LinePoint[] = effBuckets.map((b) => ({ key: b.key, label: b.label, title: b.title, value: b.whPer1kTokens }));
  const showEff = effPoints.filter((p) => p.value != null).length >= 2;

  const sortedNodes = sortNodes(summary.nodes, sort.key, sort.dir, nameOf);
  const maxShare = Math.max(0.0001, ...summary.nodes.map((n) => n.share));

  return (
    <>
      {stale ? <p className="en-banner en-banner--warn" role="status">{t("energy.stale")}</p> : null}
      {metered ? null : (
        <p className="en-banner" role="note">
          {t("energy.estimatedNotice")}
        </p>
      )}

      <section className="en-tiles" aria-label={t("energy.summary")}>
        <Tile label={t("energy.currentDraw")}>
          <div className="big-num mono">{currentWatts != null ? Math.round(currentWatts) : "—"}<small>W</small></div>
          <div className="en-tile__sub">
            {fresh != null ? (
              <Tag tone={fresh === 0 ? "bad" : fresh < total ? "warn" : "good"}>{t("energy.nodesFresh", { fresh, total })}</Tag>
            ) : null}
            <span>{metered && live?.wall?.currentFilled ? t("energy.currentPowerFilled") : t("energy.currentPower")}</span>
          </div>
          {metered ? (
            liveParts ? (
              <div className="en-tile__sub en-tile__parts mono">
                GPU {Math.round(liveParts.gpu)} · CPU {Math.round(liveParts.cpu)} W
              </div>
            ) : null
          ) : null}
        </Tile>
        <Tile label={t("energy.energyRange", { range: rangeLabel })}>
          <div className="big-num mono">{noData ? "—" : formatKwh(summary.kwh)}<small>{t("energy.kwh")}</small></div>
          <div className="en-tile__sub">
            {delta ? (
              <span className={delta.ratio > 0.02 ? "en-delta en-delta--up" : delta.ratio < -0.02 ? "en-delta en-delta--down" : "en-delta"}>
                {t("energy.delta", { change: `${delta.ratio > 0 ? "+" : ""}${Math.round(delta.ratio * 100)}%`, range: rangeLabel })}
              </span>
            ) : (
              <span>{t("energy.noEarlier")}</span>
            )}
            {metered && wall.filled >= 0.005 ? <Tag tone="warn">{t("energy.filledShare", { percent: pct(wall.filled, wall.filled < 0.1 ? 1 : 0) })}</Tag> : null}
          </div>
        </Tile>
        <Tile label={metered ? t("energy.cost") : t("energy.estimatedCost")}>
          <div className="big-num mono">{summary.cost != null && !noData ? formatMoney(summary.cost, currency) : "—"}</div>
          <div className="en-tile__sub">
            {!priced ? (
              <SettingsLink section="energy">{t("energy.setPrice")}</SettingsLink>
            ) : tou ? (
              <span>
                {summary.cost == null
                  ? <SettingsLink section="energy">{t("energy.setBasePrice")}</SettingsLink>
                  : summary.costPerDay != null && avgPrice != null
                    ? t("energy.costRateTou", { daily: formatMoney(summary.costPerDay, currency), price: `${currency}${avgPrice.toFixed(avgPrice < 1 ? 3 : 2)}` })
                    : "—"}
              </span>
            ) : (
              <span>{summary.costPerDay != null ? t("energy.costRate", { daily: formatMoney(summary.costPerDay, currency), price: `${currency}${price}` }) : "—"}</span>
            )}
          </div>
        </Tile>
        <Tile label={t("energy.averagePower")}>
          <div className="big-num mono">{summary.avgWatts != null ? Math.round(summary.avgWatts) : "—"}<small>W</small></div>
          <div className="en-tile__sub"><span>{t("energy.wholeFleet", { hours: summary.coveredHours >= 10 ? Math.round(summary.coveredHours) : summary.coveredHours.toFixed(1) })}</span></div>
        </Tile>
        <Tile label={t("energy.peakHour")}>
          <div className="big-num mono">{summary.peak ? Math.round(summary.peak.watts) : "—"}<small>W</small></div>
          <div className="en-tile__sub"><span>{summary.peak ? t("energy.localTime", { time: formatLocalHour(summary.peak.atMs, tz, i18n.language) }) : t("energy.noFullHour")}</span></div>
        </Tile>
        <Tile
          label={
            <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
              {t("energy.efficiency")}
              <Tag tone="neutral">{t("energy.lowerIsBetter")}</Tag>
            </span>
          }
        >
          <div className="big-num mono">{summary.whPer1kTokens != null ? (summary.whPer1kTokens < 10 ? summary.whPer1kTokens.toFixed(2) : summary.whPer1kTokens.toFixed(1)) : "—"}<small>{t("energy.efficiencyValue", { value: "" })}</small></div>
          <div className="en-tile__sub">
            <span>{summary.coveredTokens > 0 ? t("energy.outputTokens", { tokens: compact(summary.coveredTokens) }) : t("energy.noTokenData")}</span>
          </div>
        </Tile>
        <Tile label={t("energy.coverage")}>
          <div className="big-num mono">{noData ? "—" : pct(summary.coverage, summary.coverage >= 0.995 ? 0 : 1)}</div>
          <div className="en-tile__sub">
            <Tag tone={summary.coverage >= 0.9 ? "good" : summary.coverage >= 0.5 ? "warn" : "bad"}>{summary.coverage >= 0.9 ? t("energy.solid") : summary.coverage >= 0.5 ? t("energy.partial") : t("energy.sparse")}</Tag>
            <span>{shortHistory ? t("energy.sinceHistory") : t("energy.ofRange")}</span>
          </div>
        </Tile>
      </section>

      {noData ? (
        <section className="panel en-state" role="status">
          <h2>{t("energy.noEnergy", { range: rangeLabel })}</h2>
          <p>{t("energy.tryLonger")}</p>
        </section>
      ) : (
        <>
          <section className="panel en-panel" aria-labelledby="en-h-energy">
            <header className="en-panel__head">
              <div>
                <h2 id="en-h-energy">{t("energy.energyPer", { unit: unitLabel })}</h2>
                <p className="en-panel__sub">{t("energy.kwhByNode", { grouped: mode === "day" ? t("energy.groupedByDay") : "" })}</p>
              </div>
              <div className="legend" aria-label={t("energy.nodes")}>
                {series.map((s) => (
                  <span key={s.id} style={{ "--c": s.color } as React.CSSProperties}>{s.label}</span>
                ))}
                {costLine ? <span style={{ "--c": costLine.color } as React.CSSProperties}>{t("energy.costLineLegend", { currency })}</span> : null}
              </div>
            </header>
            <StackedBarChart
              buckets={barBuckets}
              series={series}
              height={240}
              format={formatKwh}
              unit="kWh"
              ariaLabel={t("energy.chartAria", { unit: unitLabel, range: rangeLabel })}
              line={costLine}
              footer={(b) => {
                const full = bucketById.get(b.key);
                if (!full || !full.hasData) return t("energy.noTelemetry");
                const c = full.expectedMs > 0 ? Math.min(1, full.fleetCoverageMs / full.expectedMs) : 0;
                return t("energy.fleetCoverageOf", { coverage: pct(c), unit: unitLabel });
              }}
            />
          </section>

          <div className={showEff ? "en-grid2" : ""}>
            <section className="panel en-panel" aria-labelledby="en-h-power">
              <header className="en-panel__head">
                <div>
                  <h2 id="en-h-power">{t("energy.averagePower")}</h2>
                  <p className="en-panel__sub">
                    {minReporting != null
                      ? t("energy.powerSubtitleReporting", { fresh: minReporting, total })
                      : t("energy.powerSubtitle")}
                  </p>
                </div>
                {metered ? (
                  <div className="legend" aria-label={t("energy.powerLines")}>
                    <span style={{ "--c": "var(--color-info)" } as React.CSSProperties}>{t("energy.wallLine")}</span>
                    {overlays.map((o) => (
                      <span key={o.id} style={{ "--c": o.color } as React.CSSProperties}>{o.label}</span>
                    ))}
                  </div>
                ) : null}
              </header>
              <LineAreaChart
                points={powerPoints}
                overlays={overlays}
                height={200}
                format={(v) => `${Math.round(v)}`}
                unit="W"
                color="var(--color-info)"
                ariaLabel={t("energy.powerChartAria", { range: rangeLabel })}
              />
            </section>
            {showEff ? (
              <section className="panel en-panel" aria-labelledby="en-h-eff">
                <header className="en-panel__head">
                  <div>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <h2 id="en-h-eff">{t("energy.efficiency")}</h2>
                      <Tag tone="neutral">{t("energy.lowerIsBetter")}</Tag>
                    </div>
                    <p className="en-panel__sub">{t("energy.efficiencyHint", { unit: unitLabel })}</p>
                  </div>
                </header>
                <LineAreaChart
                  points={effPoints}
                  height={200}
                  format={(v) => (v < 10 ? v.toFixed(1) : String(Math.round(v)))}
                  unit="Wh / 1k tok"
                  color="var(--color-violet)"
                  ariaLabel={t("energy.efficiencyChartAria", { unit: unitLabel })}
                />
              </section>
            ) : null}
          </div>

          <section className="panel en-panel" aria-labelledby="en-h-nodes">
            <header className="en-panel__head">
              <div>
                <h2 id="en-h-nodes">{t("energy.byNode")}</h2>
                <p className="en-panel__sub">{t("energy.nodeSubtitle")}</p>
              </div>
            </header>
            <div className="en-table-wrap">
              <table className="en-table">
                <caption className="sr-only">{t("energy.tableCaption", { range: rangeLabel })}</caption>
                <thead>
                  <tr>
                    <SortTh k="name" label={t("energy.spark")} sort={sort} setSort={setSort} left />
                    <SortTh k="kwh" label={t("energy.energy")} sort={sort} setSort={setSort} />
                    <SortTh k="share" label={t("energy.share")} sort={sort} setSort={setSort} wide />
                    <SortTh k="avgWatts" label={t("energy.avgW")} sort={sort} setSort={setSort} />
                    <SortTh k="peakWatts" label={t("energy.peak")} sort={sort} setSort={setSort} />
                    <SortTh k="coverage" label={t("energy.coverage")} sort={sort} setSort={setSort} />
                    <SortTh k="cost" label={t("energy.cost")} sort={sort} setSort={setSort} />
                    {metered ? (
                      <>
                        <th scope="col">{t("energy.gpu")}</th>
                        <th scope="col">{t("energy.cpu")}</th>
                      </>
                    ) : null}
                  </tr>
                </thead>
                <tbody>
                  {sortedNodes.map((n) => (
                    <tr key={n.id}>
                      <th scope="row" className="en-table__name">
                        <i className="en-swatch" style={{ background: colorOf(n.id) }} aria-hidden="true" />
                        {onSelectSpark ? (
                          <button type="button" className="en-link" onClick={() => onSelectSpark(n.id)}>{nameOf(n.id)}</button>
                        ) : (
                          nameOf(n.id)
                        )}
                      </th>
                      <td className="mono">{formatKwh(n.kwh)} {t("energy.kwh")}</td>
                      <td className="en-table__share">
                        <span className="en-share">
                          <span className="en-share__bar" aria-hidden="true"><i style={{ width: `${(n.share / maxShare) * 100}%`, background: colorOf(n.id) }} /></span>
                          <span className="mono">{pct(n.share, 1)}</span>
                        </span>
                      </td>
                      <td className="mono">{formatWatts(n.avgWatts)}</td>
                      <td className="mono" title={n.peakAtMs != null ? t("energy.localTime", { time: formatLocalHour(n.peakAtMs, tz, i18n.language) }) : undefined}>
                        {formatWatts(n.peakWatts)}
                        {n.peakAtMs != null ? <span className="en-table__when"> {formatLocalHour(n.peakAtMs, tz, i18n.language)}</span> : null}
                      </td>
                      <td className="mono">{pct(n.coverage, 1)}</td>
                      <td className="mono">{n.cost != null ? formatMoney(n.cost, currency) : "—"}</td>
                      {metered ? <PartCells parts={wall.parts.get(n.id)} /> : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {price == null ? <p className="en-panel__sub en-panel__foot">{t("energy.costHelp")}</p> : null}
          </section>
        </>
      )}

      <div className="en-grid2">
        <section className="panel en-panel" aria-labelledby="en-h-insights">
          <header className="en-panel__head"><h2 id="en-h-insights">{t("tokens.insights")}</h2></header>
          {insights.length ? (
            <ul className="en-list">
              {insights.map((line) => <li key={line}>{line}</li>)}
            </ul>
          ) : (
            <p className="en-panel__sub">{t("energy.insightsEmpty")}</p>
          )}
        </section>
        <section className="panel en-panel" aria-labelledby="en-h-notes">
          <header className="en-panel__head"><h2 id="en-h-notes">{t("energy.about")}</h2></header>
          <ul className="en-list en-list--notes">
            {metered ? (
              <>
                <li>{t("energy.notes.wall", { meter: meterLabel })}</li>
                <li>{t("energy.notes.gapsFilled", { ratios: Object.entries(live?.wall?.ratios ?? {}).map(([id, r]) => `${nameOf(id)} ${formatRatio(r)}`).join(", ") || t("energy.notes.ratiosNotLearned") })}</li>
              </>
            ) : (
              <>
                <li>{t("energy.notes.estimated")}</li>
                <li>{t("energy.notes.gaps")}</li>
              </>
            )}
            <li>{t("energy.efficiency")} {t("energy.notes.efficiency")}</li>
            <li>{t("energy.notes.retention")}</li>
            <li>{t("energy.notes.localTime", { zone: activeTimeZone() })}</li>
            <li>{t("energy.notes.membership")}</li>
          </ul>
        </section>
      </div>
    </>
  );
}

function PartCells({ parts }: { parts?: NodeParts }) {
  const kwh = (v?: number) => (v != null ? `${formatKwh(v)} kWh` : "—");
  return (
    <>
      <td className="mono">{kwh(parts?.gpuKwh)}</td>
      <td className="mono">{kwh(parts?.cpuKwh)}</td>
    </>
  );
}

function Tile({ label, children }: { label: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="panel en-tile">
      <div className="eyebrow">{label}</div>
      {children}
    </div>
  );
}

function SortTh({
  k,
  label,
  sort,
  setSort,
  left,
  wide,
}: {
  k: NodeSortKey;
  label: string;
  sort: { key: NodeSortKey; dir: "asc" | "desc" };
  setSort: (s: { key: NodeSortKey; dir: "asc" | "desc" }) => void;
  left?: boolean;
  wide?: boolean;
}) {
  const active = sort.key === k;
  return (
    <th
      scope="col"
      aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
      className={`${left ? "is-left" : ""} ${wide ? "en-table__share" : ""}`}
    >
      <button
        type="button"
        className="en-sort"
        onClick={() => setSort({ key: k, dir: active ? (sort.dir === "asc" ? "desc" : "asc") : k === "name" ? "asc" : "desc" })}
      >
        {label}
        <span aria-hidden="true" className="en-sort__arrow">{active ? (sort.dir === "asc" ? "▲" : "▼") : ""}</span>
      </button>
    </th>
  );
}

function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)} M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)} k`;
  return String(n);
}
