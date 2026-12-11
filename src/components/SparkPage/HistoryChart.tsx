import { useTranslation } from "react-i18next";
import { useId, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import type { HistoryStat } from "../../api/types";
import "../../styles/charts.css";

/**
 * One small-multiple line chart of the History panel. Hand-rolled SVG like the GPU
 * history chart: the plot stretches to its box (preserveAspectRatio="none" +
 * non-scaling strokes) and every label is HTML, so text stays crisp at any width.
 * The tooltip reuses the shared chart tooltip (charts.css).
 *
 * The crosshair is shared: the panel owns one timestamp, every chart draws its
 * vertical line there, and the chart under the pointer or keyboard focus also
 * shows a tooltip with the time and values.
 */

const VIEW_W = 300;
const VIEW_H = 90;
const PAD_Y = 3;
/** Consecutive buckets further apart than this many steps are a gap. */
const GAP_STEPS = 1.5;

/** Window summary for one series. */
export interface WindowStats {
  avg: number | null;
  peak: number | null;
  low: number | null;
  /** True when some bucket had no `min`, so `low` is the lowest bucket average. */
  lowFromAvg: boolean;
  /** Median of the bucket medians; null unless every sampled bucket carries one. */
  median: number | null;
}

/**
 * Window summary for one series. `avg` is the mean of the bucket averages (every range
 * returns uniform-width buckets, so that is the time-weighted mean; a partial newest
 * bucket only skews it slightly). `peak` is the largest bucket max. `low` is the smallest
 * bucket min — every series keeps one today — and otherwise the lowest bucket average,
 * flagged so the label can say which it is. `median` is the median of the bucket medians
 * and is only reported when every sampled bucket in the window carries one, so a window
 * that mixes legacy buckets cannot quietly average medians over a subset.
 */
export function windowStats(values: ReadonlyArray<HistoryStat | null>): WindowStats {
  let sum = 0;
  let n = 0;
  let peak = -Infinity;
  let low = Infinity;
  let anyLow = false;
  let missingMin = 0;
  const medians: number[] = [];
  let missingMedian = 0;
  for (const st of values) {
    if (!st) continue;
    n += 1;
    sum += st.avg;
    if (st.max > peak) peak = st.max;
    if (st.activeCount === 0) {
      // An all-idle rate bucket has no serving floor; it must not drag the
      // window's low to zero. Nothing is contributed for it.
    } else if (typeof st.min === "number" && Number.isFinite(st.min)) {
      if (st.min < low) low = st.min;
      anyLow = true;
    } else {
      missingMin += 1;
      if (st.avg < low) low = st.avg;
      anyLow = true;
    }
    if (typeof st.p50 === "number" && Number.isFinite(st.p50)) medians.push(st.p50);
    else if (st.activeCount === 0) {
      // An all-idle rate bucket has no active median by design — it is excluded
      // from the window's median population, not counted as missing.
    } else missingMedian += 1;
  }
  if (n === 0) return { avg: null, peak: null, low: null, lowFromAvg: false, median: null };
  return {
    avg: sum / n,
    peak,
    low: anyLow ? low : 0,
    lowFromAvg: missingMin > 0,
    median: missingMedian === 0 && medians.length > 0 ? medianOf(medians) : null,
  };
}

/** Median of a non-empty list: the middle value, or the mean of the two middles. */
export function medianOf(nums: number[]): number {
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Positive measured polls, weighted by sample count across the visible buckets. */
function activeWindowAverage(values: ReadonlyArray<HistoryStat | null>): number | null {
  let sum = 0;
  let count = 0;
  for (const stat of values) {
    if (!stat) continue;
    if (stat.activeSum == null || stat.activeCount == null) return null;
    sum += stat.activeSum;
    count += stat.activeCount;
  }
  return count > 0 ? sum / count : null;
}

export interface HistoryChartSeries {
  /** Configuration values remain steps, not interpolated intermediate configurations. */
  step?: boolean;
  key: string;
  label: string;
  /** A theme token, e.g. `var(--color-accent)`. */
  color: string;
  /** Aligned with the shared timeline; null = no samples in that bucket. */
  values: ReadonlyArray<HistoryStat | null>;
  /** Faint band spanning each bucket's lowest-to-highest range; edges fall back to the line. */
  band?: boolean;
  /**
   * A secondary absolute reading of a plotted value, shown after the corner readout and
   * in the tooltip row (the KV chart's pool tokens). Null hides it.
   */
  tokens?: (value: number) => string | null;
}

export interface HistoryThreshold {
  value: number;
  label: string;
  color: string;
}

export interface HistoryChartProps {
  id: string;
  title: string;
  /** Bucket start times shared by every chart in the panel, ascending. */
  timeline: readonly number[];
  stepMs: number;
  from: number;
  to: number;
  series: readonly HistoryChartSeries[];
  format: (v: number) => string;
  /** Fixed y bounds (e.g. 0–100 for a percentage); otherwise from the data. */
  yMin?: number;
  yMax?: number;
  /** Round an auto y range to this unit (1024 for MB → whole GB, 5 for degrees). */
  yUnit?: number;
  thresholds?: readonly HistoryThreshold[];
  /** Quantiles and ratios must not get a mean-of-bucket-values window summary. */
  showWindowSummary?: boolean;
  tooltipExtra?: ReactNode;
  /** The shared crosshair timestamp, or null. */
  cursorT: number | null;
  onCursor: (t: number | null) => void;
  /** Tooltip time label. */
  formatTime: (t: number) => string;
  /** x-axis start / end labels. */
  formatAxisTime: (t: number) => string;
}

/**
 * Index runs to draw as one line each: consecutive buckets that both have a
 * value and are no more than GAP_STEPS steps apart. An offline stretch (no
 * buckets at all) or a series missing from some buckets breaks the line.
 */
export function segmentRuns(
  timeline: readonly number[],
  values: ReadonlyArray<HistoryStat | null>,
  stepMs: number,
): number[][] {
  const runs: number[][] = [];
  let run: number[] = [];
  for (let i = 0; i < timeline.length; i++) {
    if (!values[i]) {
      if (run.length) runs.push(run);
      run = [];
      continue;
    }
    const prev = run[run.length - 1];
    if (prev != null && timeline[i] - timeline[prev] > stepMs * GAP_STEPS) {
      runs.push(run);
      run = [];
    }
    run.push(i);
  }
  if (run.length) runs.push(run);
  return runs;
}

/** Index of the timeline entry nearest to `t` (timeline ascending), or -1 if empty. */
export function nearestIndex(timeline: readonly number[], t: number): number {
  if (timeline.length === 0) return -1;
  let lo = 0;
  let hi = timeline.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (timeline[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(timeline[lo - 1] - t) <= Math.abs(timeline[lo] - t)) return lo - 1;
  return lo;
}

/** y bounds covering avg, the drawn band and the thresholds. */
export function yDomain(
  series: readonly HistoryChartSeries[],
  yMin?: number,
  yMax?: number,
  thresholds: readonly HistoryThreshold[] = [],
  yUnit = 1,
): { lo: number; hi: number } | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (const s of series) {
    for (const v of s.values) {
      if (!v) continue;
      // The band's floor falls back to the drawn line (median, else avg) when the
      // bucket has no minimum, so the domain must cover exactly what is drawn.
      const line = v.p50 != null ? v.p50 : v.avg;
      lo = Math.min(lo, line, s.band && v.min != null ? v.min : line);
      hi = Math.max(hi, line, s.band ? v.max : line);
    }
  }
  if (!Number.isFinite(lo)) return null;
  for (const th of thresholds) {
    lo = Math.min(lo, th.value);
    hi = Math.max(hi, th.value);
  }
  if (yMin != null) lo = Math.min(yMin, lo);
  if (yMax != null) hi = Math.max(yMax, hi);
  if (yMax == null && thresholds.length > 0) {
    // A threshold's label sits just above its line; keep the highest one off
    // the top edge, where it would collide with the line and the y-max label.
    const top = Math.max(...thresholds.map((th) => th.value));
    hi = Math.max(hi, top + (top - Math.min(lo, 0)) * 0.25);
  }
  if (yMin == null) {
    // Leave a little air under the lowest point, on a round number.
    const pad = (hi - lo) * 0.1 || Math.abs(lo) * 0.1 || 1;
    const unit = Math.max(yUnit, 10 ** Math.floor(Math.log10(hi - lo + pad)));
    lo = Math.floor((lo - pad) / unit) * unit;
  }
  if (yMax == null) hi = niceCeil(hi / yUnit) * yUnit;
  if (hi <= lo) hi = lo + 1;
  return { lo, hi };
}

/** Round up to a 1-1.2-1.5-2-2.5-3-4-5-6-8 × 10^k step. */
function niceCeil(v: number): number {
  if (!(v > 0)) return v;
  const unit = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8]) if (v <= m * unit + 1e-9) return m * unit;
  return 10 * unit;
}

function latestIndex(series: readonly HistoryChartSeries[]): number | null {
  for (let i = (series[0]?.values.length ?? 0) - 1; i >= 0; i--) {
    if (series.some((s) => s.values[i])) return i;
  }
  return null;
}

export function HistoryChart({
  id,
  title,
  timeline,
  stepMs,
  from,
  to,
  series,
  format,
  yMin,
  yMax,
  yUnit,
  thresholds = [],
  showWindowSummary = true,
  tooltipExtra,
  cursorT,
  onCursor,
  formatTime,
  formatAxisTime,
}: HistoryChartProps) {
  const { t } = useTranslation("hardware");
  const plotRef = useRef<HTMLDivElement>(null);
  /** This chart is the one under the pointer / keyboard focus: it shows the tooltip. */
  const [active, setActive] = useState(false);
  const [focused, setFocused] = useState(false);
  const tooltipId = useId();

  const domain = yDomain(series, yMin, yMax, thresholds, yUnit);
  const span = Math.max(1, to - from);
  // A bucket is drawn at its middle, clamped into the window.
  const xOf = (t: number) =>
    Math.min(VIEW_W, Math.max(0, ((t + stepMs / 2 - from) / span) * VIEW_W));
  const yOf = (v: number) =>
    domain
      ? VIEW_H - PAD_Y - ((v - domain.lo) / (domain.hi - domain.lo)) * (VIEW_H - PAD_Y * 2)
      : VIEW_H;

  const cursorIdx = cursorT != null ? nearestIndex(timeline, cursorT) : -1;
  const hasCursor = cursorIdx >= 0 && domain != null;
  const readIdx = hasCursor ? cursorIdx : latestIndex(series);

  const move = (idx: number | null) => onCursor(idx == null ? null : timeline[idx] ?? null);

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const rect = plotRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || timeline.length === 0) return;
    const frac = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    setActive(true);
    // Invert xOf: the pointer sits over a bucket's middle.
    move(nearestIndex(timeline, from + frac * span - stepMs / 2));
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const n = timeline.length;
    if (n === 0) return;
    const cur = cursorIdx >= 0 ? cursorIdx : n - 1;
    let next: number | null = null;
    if (e.key === "ArrowLeft") next = cursorIdx >= 0 ? Math.max(0, cur - 1) : cur;
    else if (e.key === "ArrowRight") next = Math.min(n - 1, cur + 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = n - 1;
    else if (e.key === "Escape") {
      e.preventDefault();
      onCursor(null);
      return;
    }
    if (next == null) return;
    e.preventDefault();
    setActive(true);
    move(next);
  };

  const crossX = hasCursor ? xOf(timeline[cursorIdx]) : null;
  const crossPct = crossX != null ? (crossX / VIEW_W) * 100 : null;
  const showTooltip = hasCursor && active;

  // One window summary per series, computed once: the stats row under the header
  // and the tooltip's summary line read the same numbers.
  const windowRows = (showWindowSummary ? series : []).flatMap((s) => {
    const w = windowStats(s.values);
    return w.avg == null
      ? []
      : [{ series: s, ...w, avg: w.avg, activeAvg: activeWindowAverage(s.values) }];
  });

  /** The value the line draws: the bucket median when the server reported one, else the average. */
  const lineValue = (v: HistoryStat): number => (v.p50 != null ? v.p50 : v.avg);

  /** What the drawn line is called, said wherever the value is read: the median when the
   * bucket carries one, else the average (legacy buckets without a stored median). */
  const lineTag = (v: HistoryStat): string =>
    v.p50 != null ? t("history.medianTag") : t("history.avgTag");

  const point = (i: number, v: number) => `${xOf(timeline[i]).toFixed(2)},${yOf(v).toFixed(2)}`;

  return (
    <div className="sp-hist-chart" data-chart={id}>
      <div className="sp-hist-chart__head" style={{ flexWrap: "wrap" }}>
        <span className="eyebrow sp-clip">{title}</span>
        <span className="sp-hist-chart__readouts mono" style={{ flexWrap: "wrap", minWidth: 0, maxWidth: "100%" }}>
          {series.map((s) => {
            const v = readIdx != null ? s.values[readIdx] : null;
            const tokens = v ? s.tokens?.(lineValue(v)) : null;
            return (
              <span key={s.key} className="sp-hist-chart__readout" data-readout={s.key}>
                {series.length > 1 && <small>{s.label}</small>}
                {v && <small data-line-stat="">{lineTag(v)}</small>}
                <b style={{ color: s.color }}>{v ? format(lineValue(v)) : "—"}</b>
                {tokens && <small data-tokens="">{tokens}</small>}
              </span>
            );
          })}
        </span>
      </div>
      <div className="sp-hist-chart__stats mono" aria-label={t("history.windowSummary")}>
        {windowRows.map(({ series: s, avg, median, peak, low, lowFromAvg, activeAvg }) => (
          <span key={s.key} className="sp-hist-chart__stat" data-stat={s.key}>
            {series.length > 1 && <small>{s.label}</small>}
            {/* The headline mean names what it is: the active average when active sums drive
                it (the idle-inclusive mean follows as "window avg" when they differ), and the
                window average otherwise. */}
            <span>{activeAvg != null ? t("history.activeAvgTag", { value: format(activeAvg) }) : t("history.average", { value: format(avg) })}</span>
            {activeAvg != null && activeAvg !== avg && <span>{t("history.windowAverage", { value: format(avg) })}</span>}
            {median != null && <span>{t("history.median", { value: format(median) })}</span>}
            <span>{t("history.peak", { value: format(peak ?? avg) })}</span>
            {low != null && (
              <span
                title={
                  lowFromAvg
                    ? t("history.lowFromAverage")
                    : undefined
                }
              >
                {t("history.low", { value: format(low) })}
                {lowFromAvg ? "*" : ""}
              </span>
            )}
          </span>
        ))}
      </div>
      <div className="sp-hist-chart__body">
        <div className="sp-hist-chart__yaxis mono" style={{ height: VIEW_H }} aria-hidden="true">
          <span data-axis="ymax">{domain ? format(domain.hi) : ""}</span>
          <span data-axis="ymin">{domain ? format(domain.lo) : ""}</span>
        </div>
        <div
          ref={plotRef}
          className="sp-hist-chart__plot"
          tabIndex={domain ? 0 : -1}
          role="group"
          aria-label={t("history.chartAria", { title, from: formatTime(from), to: formatTime(to) })}
          aria-describedby={showTooltip ? tooltipId : undefined}
          onKeyDown={onKeyDown}
          onPointerMove={onPointerMove}
          onPointerDown={onPointerMove}
          onPointerLeave={() => {
            setActive(false);
            if (!focused) onCursor(null);
          }}
          onFocus={() => {
            setFocused(true);
            setActive(true);
            if (cursorIdx < 0 && timeline.length > 0) move(timeline.length - 1);
          }}
          onBlur={() => {
            setFocused(false);
            setActive(false);
            onCursor(null);
          }}
        >
          <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} preserveAspectRatio="none" style={{ height: VIEW_H }} aria-hidden="true">
            {[PAD_Y, VIEW_H / 2, VIEW_H - PAD_Y].map((y) => (
              <line
                key={y}
                x1={0}
                x2={VIEW_W}
                y1={y}
                y2={y}
                stroke="var(--color-border)"
                strokeWidth={1}
                strokeDasharray={y === VIEW_H - PAD_Y ? undefined : "2 4"}
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {domain &&
              thresholds.map((th) => (
                <line
                  key={th.label}
                  data-threshold={th.label}
                  x1={0}
                  x2={VIEW_W}
                  y1={yOf(th.value)}
                  y2={yOf(th.value)}
                  stroke={th.color}
                  strokeWidth={1}
                  strokeDasharray="4 3"
                  opacity={0.8}
                  vectorEffect="non-scaling-stroke"
                />
              ))}
            {domain &&
              series.map((s) =>
                segmentRuns(timeline, s.values, stepMs).map((run, r) => {
                  const avgPts = run.flatMap((i, k) => s.step && k > 0
                    ? [point(i, lineValue(s.values[run[k - 1]]!)), point(i, lineValue(s.values[i]!))]
                    : [point(i, lineValue(s.values[i]!))]);
                  const bandPts = s.band
                    ? run.map((i) => point(i, s.values[i]!.max))
                    : null;
                  const bandBase = s.band
                    ? run.map((i) => {
                        const v = s.values[i]!;
                        return point(i, v.min ?? lineValue(v));
                      })
                    : null;
                  if (run.length === 1) {
                    // A lone bucket: a short tick, so it is visible at all. It draws the
                    // same value as the line would — the median when the bucket carries one.
                    const x = xOf(timeline[run[0]]);
                    const y = yOf(lineValue(s.values[run[0]]!));
                    return (
                      <line
                        key={`${s.key}-${r}`}
                        data-series={s.key}
                        x1={x - 0.6}
                        x2={x + 0.6}
                        y1={y}
                        y2={y}
                        stroke={s.color}
                        strokeWidth={2.5}
                        strokeLinecap="round"
                        vectorEffect="non-scaling-stroke"
                      />
                    );
                  }
                  return (
                    <g key={`${s.key}-${r}`}>
                      {bandPts && bandBase && (
                        <polygon
                          data-band={s.key}
                          points={[...bandPts, ...bandBase.slice().reverse()].join(" ")}
                          fill={s.color}
                          opacity={0.16}
                        />
                      )}
                      <polyline
                        data-series={s.key}
                        points={avgPts.join(" ")}
                        fill="none"
                        stroke={s.color}
                        strokeWidth={1.8}
                        strokeLinejoin="round"
                        strokeLinecap="round"
                        vectorEffect="non-scaling-stroke"
                      />
                    </g>
                  );
                }),
              )}
            {crossX != null && (
              <line
                data-crosshair=""
                x1={crossX}
                x2={crossX}
                y1={0}
                y2={VIEW_H}
                stroke="var(--color-muted)"
                strokeWidth={1}
                vectorEffect="non-scaling-stroke"
              />
            )}
          </svg>
          {domain &&
            thresholds.map((th) => (
              <span
                key={th.label}
                className="sp-hist-chart__threshold mono"
                style={{ top: `${(yOf(th.value) / VIEW_H) * 100}%`, color: th.color }}
                aria-hidden="true"
              >
                {th.label}
              </span>
            ))}
          {hasCursor &&
            series.map((s) => {
              const v = s.values[cursorIdx];
              if (!v) return null;
              return (
                <span
                  key={s.key}
                  className="sp-hist-chart__dot"
                  style={{ left: `${crossPct}%`, top: `${(yOf(lineValue(v)) / VIEW_H) * 100}%`, background: s.color }}
                  aria-hidden="true"
                />
              );
            })}
          {!domain && <p className="chart__empty">{t("history.chartEmpty")}</p>}
          {showTooltip && crossPct != null && (
            <div
              id={tooltipId}
              role="status"
              data-tooltip=""
              className="chart__tip sp-hist-chart__tip"
              style={
                crossPct < 55
                  ? { left: `calc(${crossPct}% + 8px)` }
                  : { right: `calc(${100 - crossPct}% + 8px)` }
              }
            >
              <b>{formatTime(timeline[cursorIdx])}</b>
              {series.map((s) => {
                const v = s.values[cursorIdx];
                const tokens = v ? s.tokens?.(lineValue(v)) : null;
                return (
                  <div key={s.key} className="chart__tip-row">
                    <i style={{ background: s.color }} />
                    {s.label}
                    <em>{v ? `${lineTag(v)} ${format(lineValue(v))}` : "—"}{tokens ? ` · ${tokens}` : ""}</em>
                  </div>
                );
              })}
              {series.some((s) => s.band && s.values[cursorIdx]) && (
                <div className="chart__tip-foot">
                  {series
                    .map((s) => {
                      const v = s.values[cursorIdx];
                      if (!v || !s.band) return null;
                      const edges = [
                        v.max != null ? t("history.maximum", { value: format(v.max) }) : null,
                        v.min != null ? t("history.minimum", { value: format(v.min) }) : null,
                      ].filter(Boolean);
                      return edges.length > 0 && (series.length > 1 ? `${s.label} ${edges.join(" · ")}` : edges.join(" · "));
                    })
                    .filter(Boolean)
                    .join(" · ")}
                </div>
              )}
              {tooltipExtra}
              {windowRows.length > 0 && (
                <div className="chart__tip-foot sp-hist-chart__tip-window" data-window-summary="">
                  {windowRows.map(({ series: s, avg, median, peak, low, lowFromAvg, activeAvg }) => {
                    const parts = [activeAvg != null ? t("history.activeAvgTag", { value: format(activeAvg) }) : t("history.average", { value: format(avg) })];
                    if (activeAvg != null && activeAvg !== avg) parts.push(t("history.windowAverage", { value: format(avg) }));
                    if (median != null) parts.push(t("history.median", { value: format(median) }));
                    parts.push(t("history.peak", { value: format(peak ?? avg) }));
                    if (low != null) parts.push(`${t("history.low", { value: format(low) })}${lowFromAvg ? "*" : ""}`);
                    return (
                      <div
                        key={s.key}
                        className="sp-hist-chart__tip-window-row"
                        title={
                          lowFromAvg
                            ? t("history.lowFromAverageTitle")
                            : undefined
                        }
                      >
                        <span className="sp-hist-chart__tip-window-tag">{t("history.window")}</span>{" "}
                        {series.length > 1 && (
                          <>
                            <span className="sp-hist-chart__tip-window-series">{s.label}</span>{" "}
                          </>
                        )}
                        <span>{parts.join(" · ")}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      <div className="sp-hist-chart__xaxis mono" aria-hidden="true">
        <span data-axis="xstart">{formatAxisTime(from)}</span>
        <span data-axis="xend">{formatAxisTime(to)}</span>
      </div>
    </div>
  );
}
