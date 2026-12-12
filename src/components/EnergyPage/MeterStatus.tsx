import type { PowerMeterMeterStatus, PowerMeterStatus } from "../../api/powerMeters";
import { formatClock } from "../../shared/timeFormat";
import { activeTimeZone } from "../../shared/timeZone";
import { useTranslation } from "react-i18next";
import { Tag, type TagTone } from "../ui/Tag";

function clock(ms: number, locale?: string): string {
  return formatClock(ms, { locale, timeZone: activeTimeZone() });
}

function problem(m: PowerMeterMeterStatus, t: ReturnType<typeof useTranslation>["t"]): string | null {
  if (m.health === "error" || m.health === "unavailable") return m.error ?? t("energy.meter.notReading");
  if (m.history.state === "error") return t("energy.meter.historyError", { error: m.history.lastError ?? t("energy.meter.failed") });
  return null;
}

function chip(m: PowerMeterMeterStatus, t: ReturnType<typeof useTranslation>["t"]): { tone: TagTone; suffix: string } {
  if (problem(m, t)) return { tone: "bad", suffix: m.health === "ok" ? ` · ${t("energy.meter.noHistory")}` : ` · ${t("energy.meter.notReading")}` };
  if (m.health === "pending") return { tone: "neutral", suffix: ` · ${t("energy.meter.connecting")}` };
  if (m.history.state === "backfilling" || m.history.state === "pending") return { tone: "neutral", suffix: ` · ${t("energy.meter.loadingHistory")}` };
  return { tone: "good", suffix: "" };
}

/** One chip per meter: green while it reads; details (address, record, per-unit watts) on hover. */
export function MeterChips({ status, nameOf }: { status: PowerMeterStatus | null; nameOf: (id: string) => string }) {
  const { t, i18n } = useTranslation("statistics");
  if (!status?.enabled) return null;
  return (
    <>
      {status.meters.map((m) => {
        const units = status.units.filter((u) => u.meter === m.id);
        const marks = units.map((u) => u.reconciledThroughMs).filter((v): v is number => v != null);
        const { tone, suffix } = chip(m, t);
        const title = [
          m.target,
          t("energy.meter.pollEvery", { seconds: Math.round(status.pollIntervalMs / 1000) }),
          marks.length ? t("energy.meter.recordThrough", { time: clock(Math.min(...marks), i18n.resolvedLanguage) }) : null,
          ...units.map((u) => t("energy.meter.unitWatts", { name: nameOf(u.id), watts: u.fresh && u.watts != null ? `${Math.round(u.watts)} W` : "—" })),
        ]
          .filter(Boolean)
          .join(" · ");
        return (
          <Tag key={m.id} tone={tone} title={title} className="en-meter-chip">
            {m.label}
            {suffix}
          </Tag>
        );
      })}
    </>
  );
}

/** A banner only when something is wrong: a bad config, or a meter that is not reading. */
export function MeterAlert({ status }: { status: PowerMeterStatus | null }) {
  const { t } = useTranslation("statistics");
  if (!status) return null;
  if (!status.enabled) {
    return status.state === "invalid" ? (
      <p className="en-banner en-banner--warn" role="alert">{t("energy.meter.off", { error: status.error })}</p>
    ) : null;
  }
  const issues = status.meters.map((m) => [m, problem(m, t)] as const).filter(([, p]) => p);
  if (!issues.length) return null;
  return (
    <p className="en-banner en-banner--warn" role="alert">
      {t("energy.meter.missingFilled", {
        issues: issues.map(([m, error]) => t("energy.meter.issue", { name: m.label, error })).join(t("energy.meter.separator")),
      })}
    </p>
  );
}
