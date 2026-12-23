import { useState, type KeyboardEvent, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { formatDateTime, useHour12 } from "../../shared/timeFormat";
import { smoothPath, type KioskTraces } from "./kioskModel";

interface Series {
  key: string;
  label: string;
  values: ReadonlyArray<number | null>;
  max: number;
  dashed?: boolean;
  unit?: string;
  format?: (value: number | null) => string;
}

interface Axis {
  max: number;
  suffix: string;
}

const WIDTH = 300;
const HEIGHT = 100;
const LEVELS = [1, 0.75, 0.5, 0.25, 0];

function lastValue(values: ReadonlyArray<number | null>): number | null {
  for (let i = values.length - 1; i >= 0; i--) if (values[i] != null) return values[i];
  return null;
}

export const pctText = (value: number | null) => value == null || !Number.isFinite(value) ? "—" : `${Math.round(value)}%`;

export function rateText(value: number | null): string {
  if (value == null) return "—";
  return value >= 100 ? value.toFixed(0) : value.toFixed(1);
}

/** The rounded peak of a tok/s trace's own scale. */
function rateScale(values: ReadonlyArray<number | null>, floor = 10): number {
  const peak = Math.max(floor, ...values.map((v) => v ?? 0));
  const mag = 10 ** Math.floor(Math.log10(peak));
  return Math.ceil(peak / mag) * mag;
}

const plotX = (index: number, count: number) => index / Math.max(1, count - 1) * WIDTH;
const plotY = (fraction: number) => (1 - fraction) * HEIGHT;

function TraceYAxis({ axis, locale, side }: { axis: Axis; locale?: string; side: "left" | "right" }) {
  const number = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 2 });
  return (
    <div className={`kiosk-trace__y-axis kiosk-trace__y-axis--${side}`} aria-hidden="true">
      {LEVELS.map((level) => <span key={level}>{number.format(level * axis.max)}{axis.suffix}</span>)}
    </div>
  );
}

function KioskTrace({
  series, className, caption, timestamps, timeZone, leftAxis, rightAxis,
}: {
  series: Series[];
  className: string;
  caption?: string;
  timestamps?: readonly number[];
  timeZone?: string;
  leftAxis?: Axis;
  rightAxis?: Axis;
}) {
  const { t, i18n } = useTranslation("statistics");
  useHour12();
  const [selectedAt, setSelectedAt] = useState<number | null>(null);
  const count = timestamps?.length ?? 0;
  // A refresh may shift the window. Keep the selected timestamp rather than its former position.
  const selected = selectedAt == null ? -1 : timestamps?.indexOf(selectedAt) ?? -1;
  const current = selected >= 0 ? selected : count - 1;
  const time = (at: number) => formatDateTime(at, { locale: i18n.resolvedLanguage, hour: "numeric", minute: "2-digit", timeZone });
  const stamp = (at: number) => formatDateTime(at, { locale: i18n.resolvedLanguage, month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone });
  const sample = (s: Series, index: number) => {
    const value = s.values[index];
    if (value == null || !Number.isFinite(value)) return "—";
    return `${Math.round(value * 1000) / 1000}${s.unit ?? ""}`;
  };
  const ticks = count ? [...new Set([0, Math.floor((count - 1) / 2), count - 1])] : [];

  const inspectPointer = (e: MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!timestamps?.length || rect.width <= 0) return;
    const fraction = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    setSelectedAt(timestamps[Math.round(fraction * (count - 1))]);
  };
  const inspectKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!timestamps?.length) return;
    let index: number;
    switch (e.key) {
      case "ArrowLeft": case "ArrowDown": index = Math.max(0, current - 1); break;
      case "ArrowRight": case "ArrowUp": index = Math.min(count - 1, current + 1); break;
      case "Home": index = 0; break;
      case "End": index = count - 1; break;
      default: return;
    }
    e.preventDefault();
    setSelectedAt(timestamps[index]);
  };

  const plot = (
    <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" aria-hidden="true">
      {leftAxis ? LEVELS.map((level) => (
        <line key={level} x1="0" x2={WIDTH} y1={plotY(level)} y2={plotY(level)} className="kiosk-trace__gridline" vectorEffect="non-scaling-stroke" />
      )) : null}
      {series.map((s) => {
        if (s.values.length < 2) return null;
        const d = smoothPath(s.values.map((v, i) => {
          if (v == null || !Number.isFinite(v)) return null;
          const fraction = Math.min(s.max, Math.max(0, v)) / s.max;
          const y = leftAxis ? plotY(fraction) : HEIGHT - 2 - fraction * (HEIGHT - 6);
          return [plotX(i, s.values.length), y] as const;
        }));
        return d ? (
          <path key={s.key} d={d} className={`kiosk-trace__line kiosk-trace__line--${s.key}${s.dashed ? " is-dashed" : ""}`} vectorEffect="non-scaling-stroke" />
        ) : null;
      })}
      {selected >= 0 ? <line className="kiosk-trace__cursor" x1={plotX(selected, count)} x2={plotX(selected, count)} y1="0" y2={HEIGHT} vectorEffect="non-scaling-stroke" /> : null}
    </svg>
  );

  if (!timestamps?.length) return <span className={`kiosk-trace ${className}`} aria-hidden="true">{plot}</span>;

  return (
    <div className={`kiosk-trace ${className}`}>
      <ul className="kiosk-trace__legend">
        {series.map((s) => (
          <li key={s.key} className={`kiosk-trace__key--${s.key}`}>
            {s.label}
            <b className="kiosk-trace__value">{selected >= 0 ? sample(s, selected) : s.format?.(lastValue(s.values)) ?? "—"}</b>
          </li>
        ))}
      </ul>
      <div className="kiosk-trace__graph">
        <div className={`kiosk-trace__layout${leftAxis ? " has-y-axis" : ""}`}>
          {leftAxis ? <TraceYAxis axis={leftAxis} side="left" locale={i18n.resolvedLanguage} /> : null}
          <div
            className="kiosk-trace__plot"
            role="slider"
            tabIndex={0}
            aria-label={t("kiosk.traceInspect")}
            aria-valuemin={0}
            aria-valuemax={count - 1}
            aria-valuenow={current}
            aria-valuetext={[stamp(timestamps[current]), ...series.map((s) => `${s.label} ${sample(s, current)}`)].join(" · ")}
            onClick={inspectPointer}
            onKeyDown={inspectKey}
          >
            {plot}
          </div>
          {rightAxis ? <TraceYAxis axis={rightAxis} side="right" locale={i18n.resolvedLanguage} /> : null}
          <div className="kiosk-trace__axis" aria-hidden="true">
            {ticks.map((index) => <span key={index}>{time(timestamps[index])}</span>)}
          </div>
        </div>
      </div>
      {caption || selected >= 0 || leftAxis ? (
        <div className="kiosk-trace__meta">
          {caption ? <span className="kiosk-trace__scale">{caption}</span> : null}
          {selected >= 0 ? <span className="kiosk-trace__sample">{t("kiosk.traceAverage", { time: stamp(timestamps[selected]) })}</span> : null}
        </div>
      ) : null}
    </div>
  );
}

export function UnitTrace({ traces, timeZone, showAxes = false }: { traces?: KioskTraces; timeZone: string; showAxes?: boolean }) {
  const { t } = useTranslation("statistics");
  if (!traces) return <div className="kiosk-card__trace" />;
  const series: Series[] = [
    { key: "gpu", label: t("kiosk.gpu"), values: traces.gpu, max: 100, unit: "%", format: pctText },
    { key: "cpu", label: t("kiosk.cpu"), values: traces.cpu, max: 100, unit: "%", format: pctText },
  ];
  const scales: string[] = [];
  const hasDecode = traces.gen.some((v) => v != null);
  const hasPrefill = traces.prefill.some((v) => v != null);
  const rateAxis = showAxes && (hasDecode || hasPrefill)
    ? { max: rateScale([...traces.gen, ...traces.prefill]), suffix: ` ${t("kiosk.tokPerSec")}` }
    : undefined;
  if (hasDecode) {
    const max = rateAxis?.max ?? rateScale(traces.gen);
    series.push({ key: "gen", label: t("kiosk.genRate"), values: traces.gen, max, format: rateText });
    scales.push(t("kiosk.traceScale", { name: t("kiosk.gen"), max }));
  }
  if (hasPrefill) {
    const max = rateAxis?.max ?? rateScale(traces.prefill, 100);
    series.push({ key: "prefill", label: t("kiosk.prefillRate"), values: traces.prefill, max, dashed: true, format: rateText });
    scales.push(t("kiosk.traceScale", { name: t("kiosk.tracePrefill"), max }));
  }
  const caption = !showAxes && scales.length ? t("kiosk.traceAutoPeak", { scales: scales.join(" · ") }) : undefined;
  return (
    <KioskTrace
      series={series}
      className="kiosk-card__trace"
      caption={caption}
      timestamps={traces.timestamps}
      timeZone={timeZone}
      leftAxis={showAxes ? { max: 100, suffix: "%" } : undefined}
      rightAxis={rateAxis}
    />
  );
}

export function DecodeTrace({ values, timestamps, timeZone }: {
  values: ReadonlyArray<number | null>;
  timestamps?: readonly number[];
  timeZone?: string;
}) {
  const { t } = useTranslation("statistics");
  const max = rateScale(values, 1);
  const series = [{ key: "gen", label: t("kiosk.genRate"), values, max, format: rateText }];
  return (
    <KioskTrace
      series={series}
      className={timestamps?.length ? "kiosk-card__trace kiosk-decode-trace" : "kiosk-kpi__trace"}
      timestamps={timestamps}
      timeZone={timeZone}
      leftAxis={timestamps?.length ? { max, suffix: ` ${t("kiosk.tokPerSec")}` } : undefined}
    />
  );
}
