import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AlertInstance, SparkSnapshot } from "../../api/types";
import { fleetExceptions, formatTemperature } from "../../shared/fleetExceptions";
import { knownHealthText, renderServerMessage } from "../../i18n/serverMessages";
import { throttleDetailText } from "../ui/platform";
import { AlertTriangleIcon, ChevronRightIcon, XIcon } from "../ui/icons";

export type FleetAlert = {
  /** `${unitId}:${id}` — the server's alerts use the same keys. */
  key: string;
  unitId: string;
  unitName: string;
  label: string;
  detail?: string;
  severity: "critical" | "warning";
  /** Thermal / hardware throttle: safety-relevant, shown even with the full list off. */
  throttle?: boolean;
  /** When the server says the condition began (survives reloads); null = counted from first sight here. */
  startsAt: number | null;
};

/** The strip's own conditions, from the module the server's alert notifications use too. */
export function deriveAlerts(sparks: SparkSnapshot[], unit: "celsius" | "fahrenheit" = "celsius"): FleetAlert[] {
  const alerts: FleetAlert[] = [];
  for (const spark of sparks) {
    for (const ex of fleetExceptions(spark, unit)) {
      alerts.push({
        key: `${spark.id}:${ex.id}`,
        unitId: spark.id,
        unitName: spark.name,
        label: ex.label,
        ...(ex.detail ? { detail: ex.detail } : {}),
        severity: ex.severity,
        ...(ex.id === "throttle" ? { throttle: true } : {}),
        startsAt: null,
      });
    }
  }
  return alerts;
}

/**
 * The server's firing alerts as strip rows. A strip condition the browser can
 * still see takes its text from the live snapshot, so it honours the
 * temperature unit; a Health finding keeps the server's words.
 */
export function serverAlertRows(alerts: AlertInstance[], sparks: SparkSnapshot[], unit: "celsius" | "fahrenheit" = "celsius"): FleetAlert[] {
  const live = new Map(deriveAlerts(sparks, unit).map((a) => [a.key, a]));
  return alerts.map((a) => {
    const here = live.get(a.key);
    return {
      key: a.key,
      unitId: a.unitId,
      unitName: here?.unitName ?? a.unitName,
      label: here?.label ?? a.label,
      ...(here ? (here.detail ? { detail: here.detail } : {}) : a.summary && a.summary !== a.label ? { detail: a.summary } : {}),
      severity: a.severity,
      ...(a.ruleId === "throttle" ? { throttle: true } : {}),
      startsAt: a.startsAt,
    };
  });
}

/**
 * What the strip lists: the server's alerts while alert notifications are on
 * (and have arrived), otherwise its own derivation. `showExceptions` is the user
 * setting for the full list; throttle alerts are safety-relevant and always show.
 */
export function stripAlerts({
  sparks,
  alertsEnabled = false,
  serverAlerts = null,
  showExceptions = true,
  temperatureUnit = "celsius",
}: {
  sparks: SparkSnapshot[];
  alertsEnabled?: boolean;
  serverAlerts?: AlertInstance[] | null;
  showExceptions?: boolean;
  temperatureUnit?: "celsius" | "fahrenheit";
}): FleetAlert[] {
  const all = alertsEnabled && serverAlerts ? serverAlertRows(serverAlerts, sparks, temperatureUnit) : deriveAlerts(sparks, temperatureUnit);
  return showExceptions ? all : all.filter((a) => a.throttle);
}

/** Localize display copies for both the strip and desktop. Never change rule keys,
 * timestamps or the source rows used for notification de-duplication. */
export function useLocalizedFleetAlerts(
  rows: FleetAlert[], sparks: SparkSnapshot[], temperatureUnit: "celsius" | "fahrenheit"
): FleetAlert[] {
  const { t, i18n } = useTranslation("overview");
  const { t: serverT } = useTranslation("serverMessages");
  const { t: sparkT } = useTranslation("spark");
  const language = i18n.resolvedLanguage;
  return useMemo(() => {
    if (!rows.length || language === "en") return rows;
    const units = new Map(sparks.map(spark => [spark.id, spark]));
    return rows.map(row => {
      const spark = units.get(row.unitId);
      const id = row.key.slice(row.unitId.length + 1);
      // The server may still be firing after the live condition has cleared.
      // Match its original label before substituting any known wording.
      if (id === "offline" && row.label === "Host unreachable") return { ...row, label: t("alerts.offline") };
      if (id === "disk" && row.label === "storage is at or above 90%") return { ...row, label: t("alerts.disk") };
      if (id === "llm" && row.label === "LLM is unavailable") return { ...row, label: t("alerts.llm") };
      if (id === "tailnet" && row.label === "tailnet is unavailable") return { ...row, label: t("alerts.tailnet") };
      if (id === "throttle" && (row.label === "is thermal throttling" || row.label === "has a hardware slowdown")) {
        const label = row.label === "is thermal throttling" ? t("alerts.thermal") : t("alerts.hardware");
        const gpu = spark?.metrics?.gpu;
        const throttle = gpu?.throttle;
        if (!throttle?.thermal && !throttle?.hwSlowdown) return { ...row, label };
        const bits = [throttleDetailText(throttle.detail, sparkT)];
        if (gpu?.temperature) bits.push(t("alerts.temperature", { value: formatTemperature(gpu.temperature, temperatureUnit) }));
        if (throttle.smClockMHz) {
          const frequency = (throttle.smClockMHz / 1000).toFixed(1);
          bits.push(throttle.smClockPct != null
            ? t("alerts.clockWithMax", { frequency, percent: Math.round(throttle.smClockPct) })
            : t("alerts.clock", { frequency }));
        }
        return { ...row, label, detail: bits.filter(Boolean).join(" · ") };
      }

      // A newer snapshot must not replace the original measurements in an alert.
      const finding = spark?.health?.find(f => f.id === id && f.title === row.label && f.detail === row.detail);
      if (finding?.i18n) {
        return {
          ...row,
          label: renderServerMessage(serverT, finding.i18n.title, row.label, t),
          detail: renderServerMessage(serverT, finding.i18n.detail, finding.detail, t),
        };
      }
      const text = knownHealthText(`health.${id}`, row.label, row.detail ?? "", serverT, t);
      return text ? { ...row, label: text.title, detail: text.detail } : row;
    });
  }, [rows, sparks, temperatureUnit, language, t, serverT, sparkT]);
}

/** Fleet exception strip. */
export function FleetAlertStrip({
  sparks,
  onSelect,
  showExceptions = true,
  temperatureUnit = "celsius",
  alertsEnabled = false,
  serverAlerts = null,
}: {
  sparks: SparkSnapshot[];
  onSelect?: (id: string) => void;
  showExceptions?: boolean;
  temperatureUnit?: "celsius" | "fahrenheit";
  /** Alert notifications on: list the server's firing alerts, with their real durations. */
  alertsEnabled?: boolean;
  serverAlerts?: AlertInstance[] | null;
}) {
  const { t } = useTranslation("overview");
  const rows = useMemo(
    () => stripAlerts({ sparks, alertsEnabled, serverAlerts, showExceptions, temperatureUnit }),
    [sparks, alertsEnabled, serverAlerts, showExceptions, temperatureUnit]
  );
  const alerts = useLocalizedFleetAlerts(rows, sparks, temperatureUnit);
  const firstSeen = useRef(new Map<string, number>());
  const [now, setNow] = useState(Date.now());
  // Dismissed alert keys (session-only: a page refresh clears them, so a
  // dismissed warning reappears on reload). Pruned when the condition clears,
  // so a re-firing alert is visible again without a refresh.
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const active = new Set(alerts.map((alert) => alert.key));
    for (const alert of alerts) if (!firstSeen.current.has(alert.key)) firstSeen.current.set(alert.key, Date.now());
    for (const key of firstSeen.current.keys()) if (!active.has(key)) firstSeen.current.delete(key);
    setDismissed((prev) => {
      let next: Set<string> | null = null;
      for (const key of prev) if (!active.has(key)) (next ??= new Set(prev)).delete(key);
      return next ?? prev;
    });
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [alerts]);
  const visible = alerts.filter((alert) => !dismissed.has(alert.key));
  if (visible.length === 0) return null;
  return (
    <section className="ov-alerts" aria-label={t("alerts.title")}>
      {visible.map((alert) => {
        const since = alert.startsAt ?? firstSeen.current.get(alert.key) ?? now;
        const mins = Math.max(0, Math.floor((now - since) / 60_000));
        return (
          <div key={alert.key} className={`alert-strip ov-alert ${alert.severity === "critical" ? "ov-alert--bad" : ""}`} role="status">
            <AlertTriangleIcon className="h-[18px] w-[18px] shrink-0" />
            <div className="ov-alert__text">
              <b>{alert.unitName}</b> {alert.label}.
              <small>{[alert.detail, t("alerts.active", { count: mins })].filter(Boolean).join(" · ")}</small>
            </div>
            <button type="button" className="btn btn--sm" onClick={() => onSelect?.(alert.unitId)}>
              {t("alerts.open", { name: alert.unitName })}
              <ChevronRightIcon className="h-3.5 w-3.5" />
            </button>
            {/* Throttle alerts are safety-relevant (always shown, per showExceptions) — not dismissible. */}
            {!alert.throttle && (
              <button
                type="button"
                className="ov-alert__dismiss"
                aria-label={t("alerts.dismiss")}
                title={t("alerts.dismiss")}
                onClick={() => setDismissed((prev) => new Set(prev).add(alert.key))}
              >
                <XIcon className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        );
      })}
    </section>
  );
}
