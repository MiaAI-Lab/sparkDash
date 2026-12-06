import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { NasArray, NasDrive, NasVolume } from "../../api/types";
import { formatBytes, formatBytesPerSec } from "../../shared/formatBytes";
import { Panel } from "../ui/Panel";
import { Tag, type TagTone } from "../ui/Tag";
import { ChevronDownIcon, DiskIcon } from "../ui/icons";

interface NasStoragePanelProps {
  arrays: NasArray[];
  volumes: NasVolume[];
  drives: NasDrive[];
  className?: string;
}

function roleLabel(role: NasArray["role"], t: TFunction): { label: string; tone: TagTone } {
  if (role === "data") return { label: t("nasStorage.roleData"), tone: "info" };
  if (role === "cache") return { label: t("nasStorage.roleCache"), tone: "acc" };
  if (role === "swap") return { label: t("nasStorage.roleSwap"), tone: "neutral" };
  return { label: t("nasStorage.roleSystem"), tone: "neutral" };
}

function syncActionLabel(action: string, t: TFunction): string {
  if (action === "recovery") return t("nasStorage.syncRecovery");
  if (action === "resync") return t("nasStorage.syncResync");
  if (action === "check" || action === "repair") return t("nasStorage.syncCheck");
  if (action === "reshape") return t("nasStorage.syncReshape");
  return action;
}

function volumeStatusDisplay(status: string, t: TFunction): { label: string; tone: TagTone } {
  const lower = status.toLowerCase();
  if (lower === "normal") return { label: t("nasStorage.volumeNormal"), tone: "good" };
  if (lower === "degraded") return { label: t("nasStorage.volumeDegraded"), tone: "warn" };
  if (lower === "crashed") return { label: t("nasStorage.volumeCrashed"), tone: "bad" };
  return { label: status || t("nasStorage.unknown"), tone: "neutral" };
}

function ArrayCard({
  array,
  driveSlots,
}: {
  array: NasArray;
  driveSlots: Map<string, string>;
}) {
  const { t } = useTranslation("hardware");
  const role = roleLabel(array.role, t);
  const stateTone: TagTone = array.degraded
    ? "bad"
    : array.state === "clean" || array.state === "active"
      ? "good"
      : "neutral";
  const stateLabel = array.degraded
    ? array.state === "broken"
      ? t("nasStorage.stateBroken")
      : array.state === "inactive"
        ? t("nasStorage.stateInactive")
        : t("nasStorage.degraded")
    : array.state ?? t("nasStorage.stateUnknown");
  const slots = array.slotMap ? array.slotMap.split("") : [];
  const sync = array.sync;
  const syncLabel = sync ? syncActionLabel(sync.action, t) : null;
  const syncIndeterminate = sync != null && (sync.pending || sync.progressPct == null);

  return (
    <div
      className={`sp-nas-array ${array.degraded ? "is-degraded" : ""}`}
      data-testid={`nas-array-${array.name}`}
    >
      <div className="sp-nas-array__head">
        <div className="sp-nas-array__name">
          <span className="mono">{array.name}</span>
          {array.level && <Tag>{array.level.toUpperCase()}</Tag>}
          <Tag tone={role.tone}>{role.label}</Tag>
        </div>
        <div className="sp-chips">
          <span className="mono sp-muted">{formatBytes(array.sizeBytes)}</span>
          <Tag tone={stateTone}>{stateLabel}</Tag>
        </div>
      </div>

      {(slots.length > 0 || array.members.length > 0) && (
        <div className="sp-nas-array__slots">
          {slots.length > 0 && (
            <div
              className="sp-nas-slot-map"
              aria-label={
                array.slotsUp != null && array.slotsTotal != null
                  ? t("nasStorage.slotsSummary", { up: array.slotsUp, total: array.slotsTotal })
                  : array.slotMap ?? undefined
              }
            >
              {slots.map((ch, idx) => {
                const isUp = ch === "U";
                return (
                  <span
                    key={`${array.name}-slot-${idx}`}
                    className={`sp-nas-slot mono ${isUp ? "sp-nas-slot--up" : "sp-nas-slot--missing"}`}
                    title={isUp ? t("nasStorage.slotUp") : t("nasStorage.slotMissing")}
                  >
                    {ch}
                  </span>
                );
              })}
            </div>
          )}
          {array.members.length > 0 && (
            <div className="sp-nas-members">
              {array.members.map((m) => {
                const label = driveSlots.get(m.device) ?? m.device;
                const suffix =
                  m.state === "faulty"
                    ? ` (${t("nasStorage.memberFaulty")})`
                    : m.state === "spare"
                      ? ` (${t("nasStorage.memberSpare")})`
                      : "";
                return (
                  <Tag
                    key={`${array.name}-${m.device}-${m.slot}`}
                    tone={m.state === "faulty" ? "bad" : m.state === "spare" ? "info" : "neutral"}
                  >
                    {label}
                    {suffix}
                  </Tag>
                );
              })}
            </div>
          )}
        </div>
      )}

      {sync && syncLabel && (
        <div className="sp-nas-sync" data-testid={`nas-array-sync-${array.name}`}>
          <div className="sp-nas-sync__head">
            <span>
              <strong>{syncLabel}</strong>
            </span>
            <span className="mono sp-muted">
              {sync.pending
                ? t("nasStorage.syncPending")
                : sync.progressPct != null
                  ? `${sync.progressPct.toFixed(1)}%`
                  : t("nasStorage.unknown")}
              {sync.etaMinutes != null
                ? ` · ${t("nasStorage.syncEta", { minutes: Math.round(sync.etaMinutes) })}`
                : ""}
              {sync.speedKBps != null
                ? ` · ${formatBytesPerSec(Math.round(sync.speedKBps * 1024))}`
                : ""}
            </span>
          </div>
          <progress
            className={`sp-nas-progress ${array.degraded ? "sp-nas-progress--warn" : ""}`}
            max={100}
            aria-label={syncLabel}
            {...(syncIndeterminate ? {} : { value: sync.progressPct! })}
          />
        </div>
      )}
    </div>
  );
}

/**
 * NAS RAID arrays and volumes. Data and cache arrays come first; system and
 * swap arrays stay collapsed under a disclosure by default.
 */
export function NasStoragePanel({
  arrays,
  volumes,
  drives,
  className,
}: NasStoragePanelProps) {
  const { t } = useTranslation("hardware");
  const [showSystem, setShowSystem] = useState(false);

  const driveSlots = new Map<string, string>();
  for (const d of drives) {
    driveSlots.set(d.device, d.slot ?? d.device);
  }

  const dataArrays = arrays.filter((a) => a.role === "data");
  const cacheArrays = arrays.filter((a) => a.role === "cache");
  const primaryArrays = [...dataArrays, ...cacheArrays];
  const systemArrays = arrays.filter((a) => a.role === "system" || a.role === "swap");

  return (
    <Panel
      title={t("nasStorage.title")}
      icon={<DiskIcon />}
      className={`panel-nas-storage ${className ?? ""}`}
      bodyClassName="sp-stack"
    >
      {primaryArrays.length > 0 && (
        <div className="sp-list">
          {primaryArrays.map((array) => (
            <ArrayCard key={array.name} array={array} driveSlots={driveSlots} />
          ))}
        </div>
      )}

      {systemArrays.length > 0 && (
        <div className="sp-stack sp-stack--tight">
          <button
            type="button"
            className="sp-nas-disclosure-btn"
            aria-expanded={showSystem}
            aria-controls={showSystem ? "nas-system-arrays" : undefined}
            onClick={() => setShowSystem((open) => !open)}
          >
            <ChevronDownIcon className={`sp-nas-drive__chev ${showSystem ? "is-open" : ""}`} />
            <span>{t("nasStorage.systemArrays", { count: systemArrays.length })}</span>
          </button>
          {showSystem && (
            <div id="nas-system-arrays" className="sp-list">
              {systemArrays.map((array) => (
                <ArrayCard key={array.name} array={array} driveSlots={driveSlots} />
              ))}
            </div>
          )}
        </div>
      )}

      {volumes.length > 0 && (
        <div className="sp-section">
          <div className="sp-section__head">
            <span className="eyebrow">{t("nasStorage.volumesTitle")}</span>
          </div>
          <div className="sp-list">
            {volumes.map((vol) => {
              const status = volumeStatusDisplay(vol.status, t);
              return (
                <div key={vol.path} className="sp-list-row" data-testid={`nas-volume-${vol.path}`}>
                  <div className="sp-list-row__main">
                    <span className="mono">{vol.path}</span>
                  </div>
                  <div className="sp-chips">
                    {vol.ssdCache === true && <Tag tone="info">{t("nasStorage.ssdCache")}</Tag>}
                    {vol.building && <Tag tone="warn">{t("nasStorage.volumeBuilding")}</Tag>}
                    <Tag tone={status.tone}>{status.label}</Tag>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </Panel>
  );
}
