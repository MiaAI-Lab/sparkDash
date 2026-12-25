import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { healthDetail } from "../shared/applicationText";

export type ServerMessageDescriptor = { key: string; params?: Record<string, string | number> };

/** Render only the finite descriptor vocabulary; unknown or incomplete values stay raw. */
export function renderServerMessage(t: (key: string, options?: Record<string, unknown>) => string, meta: ServerMessageDescriptor | undefined, fallback: string, overviewT?: TFunction<"overview">): string {
  if (!meta) return fallback;
  switch (meta.key) {
    case "server.error.sparkNotFound": return t("error.sparkNotFound");
    case "server.error.invalidUrl": return t("error.invalidUrl");
    case "server.error.authenticationRequired": return t("error.authenticationRequired");
    case "server.error.remoteTokenRequired": return t("error.remoteTokenRequired");
    case "server.error.hostRequired": return t("error.hostRequired");
    case "server.error.passwordRequired": return t("error.passwordRequired");
    case "server.error.promptIdRequired": return t("error.promptIdRequired");
    case "server.error.orderArray": return t("error.orderArray");
    case "server.error.disabledDevicesArray": return t("error.disabledDevicesArray");
    case "server.error.disabledInterfacesArray": return t("error.disabledInterfacesArray");
    case "server.error.llmPortsArray": return t("error.llmPortsArray");
    case "server.error.invalidPort": return t("error.invalidPort");
    case "server.error.portRequired": return t("error.portRequired");
    case "server.error.portUnconfigured": return t("error.portUnconfigured");
    case "server.error.primaryPort": return t("error.primaryPort");
    case "server.error.lastPort": return t("error.lastPort");
    case "server.error.workerApi": return t("error.workerApi");
    case "server.error.llmDisabled": return t("error.llmDisabled");
    case "server.error.comfyDisabled": return t("error.comfyDisabled");
    case "server.error.categoryRequired": return t("error.categoryRequired");
    case "server.error.benchmarkNotFound": return t("error.benchmarkNotFound");
    case "server.error.showcaseNotFound": return t("error.showcaseNotFound");
    case "server.error.modelNotFound": return t("error.modelNotFound");
    case "server.error.jobNotFound": return t("error.jobNotFound");
    case "server.error.cancelled": return t("error.cancelled");
    case "server.message.shutdownInitiated": return t("message.shutdownInitiated");
    case "server.message.gpuCapRemoved": return t("message.gpuCapRemoved");
    case "health.thermal.title.warn": return overviewT?.("health.thermal.warningTitle") ?? fallback;
    case "health.thermal.title.critical": return overviewT?.("health.thermal.criticalTitle") ?? fallback;

    case "health.thermal.detail": {
      const { temperature, warn, critical } = meta.params ?? {};
      return typeof temperature === "string" && typeof warn === "string" && typeof critical === "string"
        ? overviewT?.("health.thermal.detail", { current: temperature, warning: warn, critical }) ?? fallback
        : fallback;
    }
    case "health.low-power.detail": return typeof meta.params?.util === "string" && typeof meta.params?.power === "string" && typeof meta.params?.samples === "string" ? t("health.lowPower.detail", meta.params) : fallback;
    case "health.memory.detail": return typeof meta.params?.available === "string" && typeof meta.params?.total === "string" ? t("health.memory.detail", meta.params) : fallback;
    case "health.xid.detail": return typeof meta.params?.count === "string" ? t("health.xid.detail", meta.params) + (meta.params?.last ? t("health.xid.latest", { last: meta.params.last }) : "") : fallback;
    case "health.oom.detail": return typeof meta.params?.count === "string" ? t("health.oom.detail", meta.params) : fallback;
    case "health.concurrency.detail": return typeof meta.params?.count === "string" && typeof meta.params?.percent === "string" ? t("health.concurrency.detail", meta.params) : fallback;
    case "health.link-speed.detail": return typeof meta.params?.device === "string" && typeof meta.params?.speed === "string" ? t("health.linkSpeed.detail", meta.params) : fallback;
    case "health.thermal.hint": return overviewT?.("health.thermal.hint") ?? fallback;
    case "health.low-power.title.warn": return t("health.lowPower.title");
    case "health.low-power.hint": return t("health.lowPower.hint");
    case "health.memory.title.warn": return t("health.memory.titleWarn");
    case "health.memory.title.critical": return t("health.memory.titleCritical");
    case "health.memory.hint": return t("health.memory.hint");
    case "health.xid.title.critical": return t("health.xid.title");
    case "health.xid.hint": return t("health.xid.hint");
    case "health.oom.title.critical": return t("health.oom.title");
    case "health.oom.hint": return t("health.oom.hint");
    case "health.concurrency.title.warn": return t("health.concurrency.title");
    case "health.concurrency.hint": return t("health.concurrency.hint");
    case "health.link-speed.title.warn": return t("health.linkSpeed.title");
    case "health.link-speed.hint": return t("health.linkSpeed.hint");
    case "health.roce-link.title.critical": return t("health.roceLink.title", { count: meta.params?.count });
    case "health.roce-link.hint": return t("health.roceLink.hint");
    case "health.roce-loss.title.warn": return t("health.roceLoss.title");
    case "health.roce-loss.hint": return t("health.roceLoss.hint");
    case "health.nas-array.title.warn": return t("health.nasArray.titleWarn");
    case "health.nas-array.title.critical": return t("health.nasArray.titleCritical");
    case "health.nas-array.hint": return t("health.nasArray.hint");
    case "health.nas-drive-health.title.warn": return t("health.nasDriveHealth.titleWarn");
    case "health.nas-drive-health.title.critical": return t("health.nasDriveHealth.titleCritical");
    case "health.nas-drive-health.hint": return t("health.nasDriveHealth.hint");
    case "health.nas-drive-temp.title.warn": return t("health.nasDriveTemp.titleWarn");
    case "health.nas-drive-temp.title.critical": return t("health.nasDriveTemp.titleCritical");
    case "health.nas-drive-temp.hint": return t("health.nasDriveTemp.hint");
    case "health.nas-ssd-life.title.warn": return t("health.nasSsdLife.titleWarn");
    case "health.nas-ssd-life.hint": return t("health.nasSsdLife.hint");
    case "health.nas-ups.title.warn": return t("health.nasUps.titleWarn");
    case "health.nas-ups.title.critical": return t("health.nasUps.titleCritical");
    case "health.nas-ups.hint": return t("health.nasUps.hint");
    case "health.nas-ups-battery.title.warn": return t("health.nasUpsBattery.titleWarn");
    case "health.nas-ups-battery.hint": return t("health.nasUpsBattery.hint");
    case "health.sparkbreeze-ec-latch.title.critical": return t("health.sparkbreezeEcLatch.title");
    case "health.sparkbreeze-ec-latch.detail": return t("health.sparkbreezeEcLatch.detail");
    case "health.sparkbreeze-ec-latch.hint": return t("health.sparkbreezeEcLatch.hint");
    case "health.sparkbreeze-error.title.warn": return t("health.sparkbreezeError.titleWarn");
    case "health.sparkbreeze-error.title.critical": return t("health.sparkbreezeError.titleCritical");
    case "health.sparkbreeze-error.detail": return typeof meta.params?.reason === "string" ? t("health.sparkbreezeError.detail", { reason: meta.params.reason }) : fallback;
    case "health.sparkbreeze-error.hint": return t("health.sparkbreezeError.hint");
    case "event.sparkOnline": return t("event.sparkOnline", { name: meta.params?.name });
    case "event.sparkOffline": return t("event.sparkOffline", { name: meta.params?.name });
    case "event.sparkAdded": return t("event.sparkAdded", { name: meta.params?.name });
    case "event.sparkRemoved": return t("event.sparkRemoved", { name: meta.params?.name });
    case "event.shutdownRequested": return t("event.shutdownRequested", { name: meta.params?.name });
    case "event.wakeSent": return t("event.wakeSent", { name: meta.params?.name });
    default: return fallback;
  }
}

const FINDINGS = new Map<string, { warn?: string; critical?: string }>([
  ["health.thermal", { warn: "GPU is running hot", critical: "GPU is close to its shutdown temperature" }],
  ["health.memory", { warn: "Unified memory is running low", critical: "Unified memory is almost exhausted" }],
  ["health.oom", { critical: "Kernel killed a process (out of memory)" }],
  ["health.xid", { critical: "NVIDIA Xid error" }],
  ["health.low-power", { warn: "GPU has high utilisation with low power draw" }],
  ["health.concurrency", { warn: "Several models are loaded on this node" }],
  ["health.link-speed", { warn: "Network link is slower than 1 Gb/s" }],
  ["health.sparkbreeze-ec-latch", { critical: "EC mailbox latched after UEFI MOK reboot" }],
  ["health.sparkbreeze-error", { warn: "SparkBreeze fan status is stale", critical: "SparkBreeze fan controller fault" }],
]);

/** Persisted events and firing alerts may outlive the snapshot that produced them.
 * Translate only complete, known title/detail pairs, preserving custom diagnostics. */
export function knownHealthText(
  type: string, rawTitle: string, rawDetail: string,
  serverT: TFunction<"serverMessages">, overviewT: TFunction<"overview">
) {
  const titles = FINDINGS.get(type);
  if (!titles) return null;
  const severity = rawTitle === titles.warn ? "warn" : rawTitle === titles.critical ? "critical" : null;
  if (!severity) return null;
  const descriptor = healthDetail({ id: type.slice("health.".length), detail: rawDetail });
  if (!descriptor) return null;
  const title = renderServerMessage(serverT, { key: `${type}.title.${severity}` }, "", overviewT);
  const detail = renderServerMessage(serverT, descriptor, "", overviewT);
  return title && detail ? { title, detail } : null;
}

export function useServerMessage(overviewT?: TFunction<"overview">) {
  const { t, i18n } = useTranslation("serverMessages");
  return (meta: ServerMessageDescriptor | undefined, fallback: string) =>
    i18n.resolvedLanguage === "en" ? fallback : renderServerMessage(t, meta, fallback, overviewT);
}
