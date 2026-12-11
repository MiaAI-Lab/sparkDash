import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { NasDrive, NasOptions } from "../../api/types";
import { formatBytesDecimal } from "../../shared/formatBytes";
import { driveTempTone, formatDriveTemp, isFlashDrive, resolveNasOptions } from "../../shared/nasDefaults";
import { Panel } from "../ui/Panel";
import { Tag, type TagTone } from "../ui/Tag";
import { ChevronDownIcon, DiskIcon } from "../ui/icons";

interface NasDrivesPanelProps {
  drives: NasDrive[];
  temperatureUnit: "celsius" | "fahrenheit";
  nasOptions?: Partial<NasOptions> | null;
  className?: string;
}

function kindLabel(kind: NasDrive["kind"], t: TFunction): string | null {
  if (kind === "hdd") return t("drives.kindHdd");
  if (kind === "ssd") return t("drives.kindSsd");
  if (kind === "nvme") return t("drives.kindNvme");
  return null;
}

function healthDisplay(drive: NasDrive, t: TFunction): { tone: TagTone; label: string; title: string } {
  const reasons = drive.healthReasons.length > 0 ? drive.healthReasons.join(", ") : null;
  if (drive.health === "ok") {
    return { tone: "good", label: t("drives.healthOk"), title: reasons ?? t("drives.healthOkHelp") };
  }
  if (drive.health === "warning") {
    return { tone: "warn", label: t("drives.healthWarning"), title: reasons ?? t("drives.healthWarningHelp") };
  }
  if (drive.health === "failing") {
    return { tone: "bad", label: t("drives.healthFailing"), title: reasons ?? t("drives.healthFailingHelp") };
  }
  return { tone: "neutral", label: t("drives.unknown"), title: reasons ?? t("drives.smartUnknownHelp") };
}

function formatPowerOnHours(hours: number | null | undefined, t: TFunction): { text: string; title?: string } {
  if (hours == null || !Number.isFinite(hours)) return { text: "\u2014" };
  const days = Math.round(hours / 24);
  const title = t("drives.pohTitle", { hours: hours.toLocaleString(), days: days.toLocaleString() });
  if (hours >= 8760) {
    const years = (hours / 8760).toFixed(1).replace(/\.0$/, "");
    return { text: t("drives.pohYears", { value: years }), title };
  }
  if (hours >= 24) {
    return { text: t("drives.pohDays", { value: days }), title };
  }
  return { text: t("drives.pohHours", { value: Math.round(hours) }), title };
}

/**
 * NAS per-drive health, temperature, endurance, and expandable SMART details.
 * Unknown/missing measurements stay Unknown or "—", never 0.
 */
export function NasDrivesPanel({
  drives,
  temperatureUnit,
  nasOptions,
  className,
}: NasDrivesPanelProps) {
  const { t } = useTranslation("hardware");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const opts = resolveNasOptions(nasOptions);

  const toggleDrive = (device: string) => {
    setExpanded((prev) => ({ ...prev, [device]: !prev[device] }));
  };

  return (
    <Panel
      title={t("drives.title")}
      icon={<DiskIcon />}
      className={`panel-drives ${className ?? ""}`}
      bodyClassName="sp-nas-drives"
    >
      {drives.map((drive) => {
        const isOpen = Boolean(expanded[drive.device]);
        const detailId = `nas-drive-detail-${drive.device}`;
        const bayLabel = drive.slot ?? drive.device;
        const kind = kindLabel(drive.kind, t);
        const tempTone = driveTempTone(drive.temperatureC, drive.kind, opts);
        const tempClass =
          tempTone === "bad"
            ? "sp-nas-temp sp-nas-temp--bad"
            : tempTone === "warn"
              ? "sp-nas-temp sp-nas-temp--warn"
              : "sp-nas-temp";
        const health = healthDisplay(drive, t);
        const poh = formatPowerOnHours(drive.smart?.powerOnHours, t);
        const showLife = drive.remainingLifePct != null || isFlashDrive(drive.kind);
        const lifeLow = drive.remainingLifePct != null && drive.remainingLifePct <= opts.ssdLifeWarnPct;
        const smart = drive.smart;
        const hasCounters =
          smart != null &&
          (smart.reallocatedSectors != null || smart.pendingSectors != null || smart.crcErrors != null);

        return (
          <div key={drive.device} className="sp-nas-drive" data-testid={`nas-drive-${drive.device}`}>
            <button
              type="button"
              className="sp-nas-drive__row"
              aria-expanded={isOpen}
              aria-controls={isOpen ? detailId : undefined}
              onClick={() => toggleDrive(drive.device)}
            >
              <div className="sp-nas-drive__id">
                <ChevronDownIcon className={`sp-nas-drive__chev ${isOpen ? "is-open" : ""}`} />
                <div className="sp-nas-drive__title">
                  <div className="sp-nas-drive__bay">
                    <span>{bayLabel}</span>
                    {drive.slot && <span className="mono sp-muted">{drive.device}</span>}
                    {kind && <Tag>{kind}</Tag>}
                  </div>
                  <div className="sp-nas-drive__model" title={drive.model ?? undefined}>
                    {drive.model ?? t("drives.unknown")}
                    {" · "}
                    <span className="mono">{formatBytesDecimal(drive.capacityBytes)}</span>
                  </div>
                </div>
              </div>

              <div className="sp-nas-drive__metrics">
                <div className="sp-nas-drive__stat">
                  <span className="sp-nas-drive__stat-label">{t("drives.powerOn")}</span>
                  <span className="mono" title={poh.title}>{poh.text}</span>
                </div>

                {showLife && (
                  <div className="sp-nas-drive__stat" title={t("drives.remainingLifeTitle")}>
                    <span className="sp-nas-drive__stat-label">{t("drives.remainingLife")}</span>
                    <span className={`mono ${lifeLow ? "sp-nas-val--warn" : ""}`}>
                      {drive.remainingLifePct != null ? `${drive.remainingLifePct}%` : "\u2014"}
                    </span>
                  </div>
                )}

                <div className="sp-nas-drive__stat">
                  <span className="sp-nas-drive__stat-label">{t("drives.temperature")}</span>
                  <span className={`mono ${tempClass}`} data-tone={tempTone}>
                    {drive.temperatureC != null ? formatDriveTemp(drive.temperatureC, temperatureUnit) : t("drives.unknown")}
                  </span>
                </div>

                <Tag tone={health.tone} title={health.title}>
                  {health.label}
                </Tag>
              </div>
            </button>

            {hasCounters && (
              <div className="sp-nas-drive__counters mono">
                <span className={smart.reallocatedSectors ? "sp-nas-val--warn" : undefined}>
                  {t("drives.reallocated")}: {smart.reallocatedSectors ?? "\u2014"}
                </span>
                <span className={smart.pendingSectors ? "sp-nas-val--bad" : undefined}>
                  {t("drives.pending")}: {smart.pendingSectors ?? "\u2014"}
                </span>
                <span className={smart.crcErrors ? "sp-nas-val--warn" : undefined}>
                  {t("drives.crcErrors")}: {smart.crcErrors ?? "\u2014"}
                </span>
              </div>
            )}

            {isOpen && (
              <div id={detailId} className="sp-nas-drive__detail">
                <div className="sp-nas-meta-grid">
                  <div className="sp-nas-meta-item">
                    <span className="sp-nas-meta-item__k">{t("drives.serial")}</span>
                    <span className="sp-nas-meta-item__v mono">{drive.serial ?? t("drives.unknown")}</span>
                  </div>
                  <div className="sp-nas-meta-item">
                    <span className="sp-nas-meta-item__k">{t("drives.firmware")}</span>
                    <span className="sp-nas-meta-item__v mono">{drive.firmware ?? t("drives.unknown")}</span>
                  </div>
                  <div className="sp-nas-meta-item">
                    <span className="sp-nas-meta-item__k">{t("drives.arrays")}</span>
                    <span className="sp-nas-meta-item__v mono">
                      {drive.arrays.length > 0 ? drive.arrays.join(", ") : "\u2014"}
                    </span>
                  </div>
                  <div className="sp-nas-meta-item">
                    <span className="sp-nas-meta-item__k">{t("drives.tempSource")}</span>
                    <span className="sp-nas-meta-item__v mono">
                      {drive.temperatureSource ?? t("drives.unknown")}
                    </span>
                  </div>
                </div>

                {drive.attributes && drive.attributes.length > 0 ? (
                  <div className="sp-nas-smart-wrap">
                    <table className="sp-nas-smart-table">
                      <thead>
                        <tr>
                          <th className="r">{t("drives.attrId")}</th>
                          <th>{t("drives.attrName")}</th>
                          <th className="r">{t("drives.attrValue")}</th>
                          <th className="r">{t("drives.attrWorst")}</th>
                          <th className="r">{t("drives.attrThreshold")}</th>
                          <th className="r">{t("drives.attrRaw")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {drive.attributes.map((attr) => (
                          <tr key={attr.id}>
                            <td className="r mono">{attr.id}</td>
                            <td className="mono">{attr.name}</td>
                            <td className="r mono">{attr.value ?? "\u2014"}</td>
                            <td className="r mono">{attr.worst ?? "\u2014"}</td>
                            <td className="r mono">{attr.threshold ?? "\u2014"}</td>
                            <td className="r mono">{attr.raw}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <p className="sp-muted">{t("drives.noSmartAttributes")}</p>
                )}
              </div>
            )}
          </div>
        );
      })}
    </Panel>
  );
}
