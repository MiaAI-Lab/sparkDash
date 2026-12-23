import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { SparkSnapshot } from "../../api/types";
import { fetchLlmTokenTotals } from "../../api/llmTokenClient";
import { formatTokensCompact } from "../../shared/tokenFormat";
import { TrendLine } from "../ui/TrendLine";
import { aggregateModelTotals } from "./FleetTokenTotals";
import { computeFleetTotals, pushRolling } from "./fleetStats";

interface Trends {
  decode: number[];
  power: number[];
  mem: number[];
  temp: number[];
}

// Survives leaving and re-entering the Overview within one browser session.
let persisted: Trends = { decode: [], power: [], mem: [], temp: [] };

/** Test helper: forget the samples kept across mounts. */
export function _resetFleetKpiTrends(): void {
  persisted = { decode: [], power: [], mem: [], temp: [] };
}

function Kpi({
  label,
  value,
  unit,
  right,
  trend,
  color,
  foot,
}: {
  label: string;
  value: string;
  unit: string;
  right?: ReactNode;
  trend?: readonly number[];
  color: string;
  foot?: ReactNode;
}) {
  return (
    <div className="panel ov-kpi">
      <div className="ov-kpi__row">
        <span className="eyebrow">{label}</span>
        {right}
      </div>
      <div className="big-num">
        {value}
        <small>{unit}</small>
      </div>
      {trend ? <TrendLine data={trend} height={34} color={color} min={0} /> : <div className="ov-kpi__foot">{foot}</div>}
    </div>
  );
}

/** Which tiles to show; a missing key means shown. The last slot is Tokens in last 24 hours (Online units when no tokens are tracked). */
export interface KpiVisibility {
  decode?: boolean;
  power?: boolean;
  memory?: boolean;
  tokens?: boolean;
  temp?: boolean;
}

/** Up to five fleet-wide KPI tiles computed from live snapshots. */
export function FleetKpis({
  sparks,
  snapshotKey = sparks,
  show,
  temperatureUnit = "celsius",
}: {
  sparks: SparkSnapshot[];
  /**
   * Identity of the snapshot the sparks came from. A trend sample is added when this changes
   * (a snapshot arrived), not when `sparks` is merely re-filtered by the search box.
   */
  snapshotKey?: unknown;
  show?: KpiVisibility;
  temperatureUnit?: "celsius" | "fahrenheit";
}) {
  const { t } = useTranslation("overview");
  const showDecode = show?.decode ?? true;
  const showPower = show?.power ?? true;
  const showMemory = show?.memory ?? true;
  const showTokens = show?.tokens ?? true;
  const showTemp = show?.temp ?? true;
  const totals = useMemo(() => computeFleetTotals(sparks), [sparks]);
  const totalsRef = useRef(totals);
  totalsRef.current = totals;
  const [trends, setTrends] = useState<Trends>(persisted);
  const [tokens, setTokens] = useState<{ completion: number; prompt: number } | null>(null);

  useEffect(() => {
    const t = totalsRef.current;
    setTrends((prev) => {
      const next = {
        decode: pushRolling(prev.decode, t.decodeTps),
        power: t.powerW == null ? prev.power : pushRolling(prev.power, t.powerW),
        mem: pushRolling(prev.mem, t.memUsedMb / 1024),
        temp: t.gpuTempC == null ? prev.temp : pushRolling(prev.temp, t.gpuTempC),
      };
      persisted = next;
      return next;
    });
  }, [snapshotKey]);

  useEffect(() => {
    if (!showTokens) return;
    let cancelled = false;
    const load = () =>
      fetchLlmTokenTotals("today")
        .then((res) => {
          if (cancelled) return;
          const agg = aggregateModelTotals(res.series || []);
          setTokens(agg.totalCompletion + agg.totalPrompt > 0 ? { completion: agg.totalCompletion, prompt: agg.totalPrompt } : null);
        })
        .catch(() => {
          if (!cancelled) setTokens(null);
        });
    void load();
    const t = window.setInterval(load, 60_000);
    return () => {
      cancelled = true;
      window.clearInterval(t);
    };
  }, [showTokens]);

  const memGb = totals.memUsedMb / 1024;
  const memPct = totals.memTotalMb > 0 ? Math.round((totals.memUsedMb / totals.memTotalMb) * 100) : null;
  const tokensCompact = tokens ? formatTokensCompact(tokens.completion).match(/^([\d.,]+)\s*(.*)$/) : null;

  const fahrenheit = temperatureUnit === "fahrenheit";
  const tempShown = totals.gpuTempC == null ? null : Math.round(fahrenheit ? (totals.gpuTempC * 9) / 5 + 32 : totals.gpuTempC);

  const count = [showDecode, showPower, showMemory, showTemp, showTokens].filter(Boolean).length;
  if (count === 0) return null;

  return (
    <div className="ov-kpis" data-count={count}>
      {showDecode ? (
        <Kpi
          label={t("kpis.fleetDecode")}
          value={totals.decodeTps.toFixed(1)}
          unit="tok/s"
          trend={trends.decode}
          color="var(--color-accent)"
        />
      ) : null}
      {showPower ? (
        <Kpi
          label={t("kpis.fleetPower")}
          value={totals.powerW == null ? "—" : totals.powerW.toFixed(0)}
          unit="W"
          trend={trends.power}
          color="var(--color-violet)"
        />
      ) : null}
      {showMemory ? (
        <Kpi
          label={t("kpis.memoryInUse")}
          value={memGb.toFixed(0)}
          unit="GB"
          right={memPct != null ? <span className="ov-delta mono">{memPct}%</span> : undefined}
          trend={trends.mem}
          color="var(--color-info)"
        />
      ) : null}
      {showTemp ? (
        <Kpi
          label={t("kpis.fleetTemp")}
          value={tempShown == null ? "—" : String(tempShown)}
          unit={fahrenheit ? "°F" : "°C"}
          trend={trends.temp}
          color="var(--color-warning)"
        />
      ) : null}
      {!showTokens ? null : tokens && tokensCompact ? (
        <Kpi
          label={t("kpis.tokensLast24Hours")}
          value={tokensCompact[1]}
          unit={tokensCompact[2] || "tok"}
          foot={t("kpis.generatedPrefill", { prompt: formatTokensCompact(tokens.prompt) })}
          color="var(--color-success)"
        />
      ) : (
        <Kpi
          label={t("kpis.online")}
          value={String(totals.online)}
          unit={t("kpis.ofUnits", { count: totals.total })}
          foot={totals.online === totals.total ? t("kpis.allUnitsReachable") : t("kpis.offline", { count: totals.total - totals.online })}
          color="var(--color-success)"
        />
      )}
    </div>
  );
}
