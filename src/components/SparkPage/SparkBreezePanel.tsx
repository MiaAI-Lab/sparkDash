import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ApiError,
  applySparkBreezeClockCaps,
  controlSparkBreezeService,
  resetSparkBreezeClockCaps,
} from "../../api/client";
import type { SparkBreezeMetrics, SparkBreezeState, SparkBreezeUnit } from "../../api/types";
import { Panel } from "../ui/Panel";
import { Tag, type TagTone } from "../ui/Tag";
import { FanIcon } from "../ui/icons";

interface SparkBreezePanelProps {
  sparkId: string;
  sparkbreeze: SparkBreezeMetrics | null;
  gpuClockCapMHz?: number | null;
  temperatureUnit: "celsius" | "fahrenheit";
  className?: string;
}

const STATE_TONE: Record<SparkBreezeState, TagTone> = {
  active: "good",
  stock: "good",
  "read-only": "info",
  "ec-latch": "bad",
  degraded: "bad",
  off: "neutral",
  "not installed": "neutral",
  unknown: "neutral",
};

const LEVEL_DUTY_TARGET: Record<number, number> = {
  0: 30,
  1: 40,
  2: 54,
  3: 75,
  4: 100,
};

function formatTemp(c: number, unit: "celsius" | "fahrenheit"): string {
  if (unit === "fahrenheit") {
    return `${Math.round((c * 9) / 5 + 32)}°F`;
  }
  return `${c.toFixed(1).replace(/\.0$/, "")}°C`;
}

export function SparkBreezePanel({
  sparkId,
  sparkbreeze,
  gpuClockCapMHz = null,
  temperatureUnit,
  className,
}: SparkBreezePanelProps) {
  const { t } = useTranslation("hardware");
  const [busy, setBusy] = useState(false);
  const caps = sparkbreeze?.clockCaps ?? null;
  const serverPersisted = Boolean(
    caps?.persisted ??
      (caps?.unit?.present &&
        (caps?.unit?.enabled === true ||
          (caps?.unit?.enabled == null && caps?.unit?.active === true)))
  );
  const [persistCaps, setPersistCaps] = useState<boolean>(serverPersisted);
  const [needsSudoPw, setNeedsSudoPw] = useState(false);
  const [sudoPw, setSudoPw] = useState("");
  const [actionResult, setActionResult] = useState<{ ok: boolean; message: string } | null>(null);

  useEffect(() => {
    setPersistCaps(serverPersisted);
  }, [sparkId, serverPersisted]);

  const state: SparkBreezeState = sparkbreeze?.available ? sparkbreeze.state : "unknown";
  const level = sparkbreeze?.level ?? null;

  const stateText = (s: SparkBreezeState): string => {
    switch (s) {
      case "active":
        return level != null
          ? t("sparkbreeze.stateActiveLevel", { level })
          : t("sparkbreeze.stateActive");
      case "stock":
        return t("sparkbreeze.stateStock");
      case "read-only":
        return t("sparkbreeze.stateReadOnly");
      case "ec-latch":
        return t("sparkbreeze.stateEcLatch");
      case "degraded":
        return t("sparkbreeze.stateDegraded");
      case "off":
        return t("sparkbreeze.stateOff");
      case "not installed":
        return t("sparkbreeze.stateNotInstalled");
      default:
        return t("sparkbreeze.stateUnknown");
    }
  };

  const unitText = (u: SparkBreezeUnit): string | null => {
    if (u.present == null) return null;
    if (!u.present) return t("sparkbreeze.stateNotInstalled");
    if (u.state === "active") return t("sparkbreeze.unitRunning");
    if (u.state === "inactive") return t("sparkbreeze.unitStopped");
    if (u.state === "failed") return t("sparkbreeze.unitFailed");
    return u.state ?? t("sparkbreeze.stateUnknown");
  };

  const explain = (): { text: string; bad: boolean } | null => {
    if (!sparkbreeze) return null;
    if (!sparkbreeze.available) {
      return sparkbreeze.error ? { text: sparkbreeze.error, bad: false } : null;
    }
    if (state === "ec-latch") {
      return { text: t("sparkbreeze.ecLatchExplain"), bad: true };
    }
    if (state === "degraded") {
      return { text: sparkbreeze.why ?? t("sparkbreeze.degradedExplain"), bad: true };
    }
    if (state === "read-only") {
      return { text: t("sparkbreeze.readOnlyExplain"), bad: false };
    }
    if (state === "not installed") {
      return { text: t("sparkbreeze.notInstalledExplain"), bad: false };
    }
    return null;
  };

  const runAction = async (fn: (pw?: string) => Promise<void>) => {
    setBusy(true);
    setActionResult(null);
    const pw = sudoPw.trim() || undefined;
    try {
      await fn(pw);
      setSudoPw("");
      setNeedsSudoPw(false);
    } catch (err) {
      if (err instanceof ApiError && (err.code === "no-sudo" || err.code === "bad-password")) {
        setNeedsSudoPw(true);
      }
      setActionResult({
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleService = (action: "start" | "stop" | "restart") => {
    void runAction(async (pw) => {
      await controlSparkBreezeService(sparkId, action, pw);
      setActionResult({
        ok: true,
        message:
          action === "stop"
            ? t("sparkbreeze.servicePausedMsg")
            : t("sparkbreeze.serviceStartedMsg"),
      });
    });
  };

  const handleApplyCaps = () => {
    void runAction(async (pw) => {
      await applySparkBreezeClockCaps(sparkId, { persist: persistCaps, sudoPassword: pw });
      setActionResult({
        ok: true,
        message: persistCaps
          ? t("sparkbreeze.capsAppliedPersistMsg")
          : t("sparkbreeze.capsAppliedMsg"),
      });
    });
  };

  const handleResetCaps = () => {
    void runAction(async (pw) => {
      await resetSparkBreezeClockCaps(sparkId, pw);
      setPersistCaps(false);
      setActionResult({ ok: true, message: t("sparkbreeze.capsResetMsg") });
    });
  };

  const handleTogglePersist = (nextPersist: boolean) => {
    setPersistCaps(nextPersist);
    // When efficiency caps (or an existing boot service) are already active on the Spark,
    // toggling "Keep after reboot" immediately installs or removes spark-clock-caps.service
    // so the user doesn't have to click Apply a second time for the checkbox to stick.
    if (!efficiencyActive && !serverPersisted) return;
    void runAction(async (pw) => {
      try {
        await applySparkBreezeClockCaps(sparkId, { persist: nextPersist, sudoPassword: pw });
        setActionResult({
          ok: true,
          message: nextPersist
            ? t("sparkbreeze.capsAppliedPersistMsg")
            : t("sparkbreeze.capsPersistRemovedMsg"),
        });
      } catch (err) {
        setPersistCaps(serverPersisted);
        throw err;
      }
    });
  };

  const note = explain();
  const rpm = sparkbreeze?.rpm ?? null;
  const duty = sparkbreeze?.dutyPercent ?? null;
  const installed =
    sparkbreeze?.available &&
    Boolean(
      sparkbreeze.daemonUnit.present ||
        sparkbreeze.moduleUnit.present ||
        sparkbreeze.owner != null
    );
  const serviceRunning = sparkbreeze?.daemonUnit.active === true;
  const efficiencyActive = Boolean(caps?.efficiencyCapActive) && (gpuClockCapMHz == null || gpuClockCapMHz <= 2300);
  const anyCapActive = Boolean(caps?.cpuCapped) || gpuClockCapMHz != null || serverPersisted;

  const errorCount = sparkbreeze?.errors
    ? [
        sparkbreeze.errors.ownerError,
        sparkbreeze.errors.tachError,
        sparkbreeze.errors.restoreError,
        sparkbreeze.errors.lastError,
      ].filter((v) => typeof v === "number" && v !== 0).length
    : 0;

  const daemonLabel = sparkbreeze ? unitText(sparkbreeze.daemonUnit) : null;

  return (
    <Panel
      title={t("sparkbreeze.title")}
      hint={t("sparkbreeze.hint")}
      accent={state === "ec-latch" || state === "degraded"}
      icon={<FanIcon />}
      className={className}
      bodyClassName="sp-stack"
      actions={<Tag tone={STATE_TONE[state]}>{stateText(state)}</Tag>}
    >
      {note && <p className={`sp-callout ${note.bad ? "sp-callout--bad" : ""}`}>{note.text}</p>}

      <div className="sp-list">
        {rpm && (
          <Row
            label={t("sparkbreeze.blowers")}
            value={
              duty
                ? t("sparkbreeze.rpmWithDuty", {
                    fan1: rpm[0].toLocaleString("en-US"),
                    fan2: rpm[1].toLocaleString("en-US"),
                    duty1: duty[0],
                    duty2: duty[1],
                  })
                : t("sparkbreeze.rpmPair", {
                    fan1: rpm[0].toLocaleString("en-US"),
                    fan2: rpm[1].toLocaleString("en-US"),
                  })
            }
            tabular
          />
        )}
        {level != null && (
          <Row
            label={t("sparkbreeze.curveLevel")}
            value={
              level === 0
                ? t("sparkbreeze.levelStock")
                : t("sparkbreeze.levelActive", {
                    level,
                    duty: LEVEL_DUTY_TARGET[level] ?? 100,
                  })
            }
            tabular
          />
        )}
        {sparkbreeze?.hottestC != null && (
          <Row
            label={t("sparkbreeze.hottestSoc")}
            value={formatTemp(sparkbreeze.hottestC, temperatureUnit)}
            tabular
          />
        )}
        {sparkbreeze?.nvmeC != null && (
          <Row
            label={t("sparkbreeze.nvmeTemp")}
            value={formatTemp(sparkbreeze.nvmeC, temperatureUnit)}
            tabular
          />
        )}
        {sparkbreeze?.mlx5C != null && (
          <Row
            label={t("sparkbreeze.mlx5Temp")}
            value={formatTemp(sparkbreeze.mlx5C, temperatureUnit)}
            tabular
          />
        )}
        {sparkbreeze?.feedDeciC != null && sparkbreeze.feedDeciC > 0 && (
          <Row
            label={t("sparkbreeze.policyFeed")}
            value={
              sparkbreeze.leaseMs != null
                ? t("sparkbreeze.feedWithLease", {
                    temp: formatTemp(sparkbreeze.feedDeciC / 10, temperatureUnit),
                    leaseS: (sparkbreeze.leaseMs / 1000).toFixed(1),
                  })
                : formatTemp(sparkbreeze.feedDeciC / 10, temperatureUnit)
            }
            tabular
          />
        )}
        {sparkbreeze?.owner && (
          <Row
            label={t("sparkbreeze.ecOwner")}
            value={
              errorCount > 0
                ? t("sparkbreeze.ownerWithErrors", {
                    owner: sparkbreeze.owner,
                    count: errorCount,
                  })
                : t("sparkbreeze.ownerHealthy", { owner: sparkbreeze.owner })
            }
            tabular
            danger={errorCount > 0}
          />
        )}
        {caps?.perfScalingMaxKhz != null && (
          <Row
            label={t("sparkbreeze.efficiencyCaps")}
            value={
              efficiencyActive
                ? serverPersisted
                  ? t("sparkbreeze.capsActivePersistValue", {
                      cpuGhz: (caps.perfScalingMaxKhz / 1_000_000).toFixed(1),
                      gpuMhz: gpuClockCapMHz ?? 2300,
                    })
                  : t("sparkbreeze.capsActiveValue", {
                      cpuGhz: (caps.perfScalingMaxKhz / 1_000_000).toFixed(1),
                      gpuMhz: gpuClockCapMHz ?? 2300,
                    })
                : caps.cpuCapped
                  ? t("sparkbreeze.cpuCapOnlyValue", {
                      cpuGhz: (caps.perfScalingMaxKhz / 1_000_000).toFixed(2),
                    })
                  : t("sparkbreeze.capsStockValue", {
                      cpuGhz: (caps.perfScalingMaxKhz / 1_000_000).toFixed(1),
                    })
            }
            tabular
          />
        )}
        {daemonLabel && state !== "active" && state !== "stock" && (
          <Row label={t("sparkbreeze.service")} value={daemonLabel} />
        )}
        {sparkbreeze?.ageS != null && !sparkbreeze.stale && (
          <Row
            label={t("sparkbreeze.updated")}
            value={t("sparkbreeze.secondsAgo", { s: Math.max(0, sparkbreeze.ageS) })}
            tabular
          />
        )}
        {!sparkbreeze && <p className="sp-muted">{t("sparkbreeze.waiting")}</p>}
      </div>

      {sparkbreeze?.available && (
        <div className="space-y-2 border-t border-border pt-2.5">
          {installed && (
            <div className="flex flex-wrap items-center gap-1.5">
              {serviceRunning ? (
                <button
                  type="button"
                  className="btn btn--sm"
                  disabled={busy}
                  onClick={() => handleService("stop")}
                >
                  {t("sparkbreeze.pauseToStock")}
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn--sm btn--primary"
                  disabled={busy || state === "ec-latch"}
                  onClick={() => handleService("start")}
                >
                  {t("sparkbreeze.enableCurve")}
                </button>
              )}
              <button
                type="button"
                className="btn btn--sm btn--ghost"
                disabled={busy || state === "ec-latch"}
                onClick={() => handleService("restart")}
              >
                {t("sparkbreeze.restartService")}
              </button>
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                className="btn btn--sm"
                disabled={busy}
                onClick={handleApplyCaps}
                title={t("sparkbreeze.applyCapsHint")}
              >
                {t("sparkbreeze.applyCaps")}
              </button>
              {anyCapActive && (
                <button
                  type="button"
                  className="btn btn--sm btn--ghost"
                  disabled={busy}
                  onClick={handleResetCaps}
                >
                  {t("sparkbreeze.resetCaps")}
                </button>
              )}
              <label className="flex items-center gap-1.5 text-xs text-muted">
                <input
                  type="checkbox"
                  checked={persistCaps}
                  disabled={busy}
                  onChange={(e) => handleTogglePersist(e.target.checked)}
                />
                <span>{t("sparkbreeze.persistCaps")}</span>
              </label>
            </div>
          </div>

          {needsSudoPw && (
            <div className="space-y-1">
              <label className="field-label" htmlFor={`sb-sudo-${sparkId}`}>
                {t("sparkbreeze.sudoPassword")}
              </label>
              <input
                id={`sb-sudo-${sparkId}`}
                type="password"
                autoComplete="off"
                className="field-input"
                value={sudoPw}
                disabled={busy}
                onChange={(e) => setSudoPw(e.target.value)}
                placeholder={t("sparkbreeze.sudoPlaceholder")}
              />
            </div>
          )}

          {actionResult && (
            <p
              className={`text-xs ${actionResult.ok ? "text-success" : "text-danger"}`}
              role={actionResult.ok ? "status" : "alert"}
            >
              {actionResult.message}
            </p>
          )}
        </div>
      )}
    </Panel>
  );
}

function Row({
  label,
  value,
  tabular,
  danger,
}: {
  label: string;
  value: string;
  tabular?: boolean;
  danger?: boolean;
}) {
  return (
    <div className="sp-list-row">
      <span className="sp-muted">{label}</span>
      <span className={`sp-clip ${tabular ? "mono" : ""} ${danger ? "text-danger" : "text-text"}`}>
        {value}
      </span>
    </div>
  );
}
