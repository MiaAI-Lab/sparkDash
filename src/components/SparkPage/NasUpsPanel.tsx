import { useTranslation } from "react-i18next";
import type { NasUps } from "../../api/types";
import { classifyUpsStatus } from "../../shared/nasDefaults";
import { Panel } from "../ui/Panel";
import { Tag } from "../ui/Tag";
import { BoltIcon } from "../ui/icons";

interface NasUpsPanelProps {
  ups: NasUps;
  className?: string;
}

/**
 * NAS UPS status read through NUT (upsc). Output power always carries a visible
 * note explaining it is whole-UPS output, never NAS-only.
 */
export function NasUpsPanel({ ups, className }: NasUpsPanelProps) {
  const { t } = useTranslation("hardware");

  const classified = classifyUpsStatus(ups);
  const statusTone = classified.tone;
  const statusLabel =
    classified.kind === "offline"
      ? t("nasUps.offline")
      : classified.kind === "lowBattery"
        ? t("nasUps.lowBattery")
        : classified.kind === "onBattery"
          ? t("nasUps.onBattery")
          : classified.kind === "bypass"
            ? t("nasUps.bypass")
            : classified.kind === "onMains"
              ? t("nasUps.onMains")
              : ups.status.trim() || t("nasUps.unknown");

  const chargeToneClass =
    ups.chargePct == null
      ? ""
      : ups.chargePct <= 20
        ? "sp-nas-progress--bad"
        : ups.chargePct <= 50
          ? "sp-nas-progress--warn"
          : "sp-nas-progress--good";

  const runtimeText =
    ups.runtimeSeconds != null
      ? t("nasUps.runtimeMinutes", { minutes: Math.round(ups.runtimeSeconds / 60) })
      : "\u2014";

  const outputPowerText =
    ups.powerW != null
      ? ups.nominalW != null
        ? `${ups.powerW} W / ${ups.nominalW} W`
        : `${ups.powerW} W`
      : "\u2014";

  const powerNote =
    ups.powerSource === "estimated"
      ? t("nasUps.powerNoteEstimated")
      : t("nasUps.powerNoteReported");

  return (
    <Panel
      title={t("nasUps.title")}
      icon={<BoltIcon />}
      className={`panel-nas-ups ${className ?? ""}`}
      bodyClassName="sp-stack"
    >
      <div className="sp-nas-ups__head">
        <span className="sp-nas-ups__model">{ups.model ?? t("nasUps.unknown")}</span>
        <div className="sp-chips">
          <Tag tone={statusTone} title={ups.status}>
            {statusLabel}
          </Tag>
          {ups.replaceBattery && <Tag tone="bad">{t("nasUps.replaceBattery")}</Tag>}
          {ups.overload && <Tag tone="bad">{t("nasUps.overload")}</Tag>}
        </div>
      </div>

      <div>
        <div className="sp-lbl">
          <span>{t("nasUps.charge")}</span>
          <b>{ups.chargePct != null ? `${ups.chargePct}%` : "\u2014"}</b>
        </div>
        <progress
          className={`sp-nas-progress ${chargeToneClass}`}
          max={100}
          aria-label={t("nasUps.charge")}
          {...(ups.chargePct != null ? { value: ups.chargePct } : {})}
        />
      </div>

      <div className="sp-nas-meta-grid">
        <div className="sp-nas-meta-item">
          <span className="sp-nas-meta-item__k">{t("nasUps.runtime")}</span>
          <span className="sp-nas-meta-item__v mono">{runtimeText}</span>
        </div>
        <div className="sp-nas-meta-item">
          <span className="sp-nas-meta-item__k">{t("nasUps.load")}</span>
          <span className="sp-nas-meta-item__v mono">
            {ups.loadPct != null ? `${ups.loadPct}%` : "\u2014"}
          </span>
        </div>
        <div className="sp-nas-meta-item">
          <span className="sp-nas-meta-item__k">{t("nasUps.outputPower")}</span>
          <span className="sp-nas-meta-item__v mono">{outputPowerText}</span>
        </div>
        <div className="sp-nas-meta-item">
          <span className="sp-nas-meta-item__k">{t("nasUps.inputVoltage")}</span>
          <span className="sp-nas-meta-item__v mono">
            {ups.inputVoltage != null ? `${ups.inputVoltage} V` : "\u2014"}
          </span>
        </div>
        <div className="sp-nas-meta-item">
          <span className="sp-nas-meta-item__k">{t("nasUps.batteryVoltage")}</span>
          <span className="sp-nas-meta-item__v mono">
            {ups.batteryVoltage != null ? `${ups.batteryVoltage} V` : "\u2014"}
          </span>
        </div>
        <div className="sp-nas-meta-item">
          <span className="sp-nas-meta-item__k">{t("nasUps.lastTest")}</span>
          <span className="sp-nas-meta-item__v">{ups.lastTest ?? t("nasUps.unknown")}</span>
        </div>
      </div>

      <p className="sp-nas-ups__note">{powerNote}</p>
    </Panel>
  );
}
