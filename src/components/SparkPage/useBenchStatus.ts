import { useTranslation } from "react-i18next";
import { QUALITY_CATEGORIES, QUALITY_CATEGORY_LABELS } from "../../shared/qualityBench.js";
import type { QualityCategory } from "../../api/types";

/** Translate known job states without hiding a newer server's unknown status. */
export function useBenchStatus() {
  const { t } = useTranslation("benchmarks");
  return (status: string): string => {
    switch (status) {
      case "running": return t("dialog.running");
      case "completed": return t("status.completed");
      case "failed": return t("status.failed");
      case "cancelled": return t("status.cancelled");
      default: return status;
    }
  };
}

/** Match only the collectors' known progress messages. Keep remote diagnostics intact. */
export function useBenchProgress(categories?: Record<QualityCategory, string>) {
  const { t, i18n } = useTranslation("benchmarks");
  return (message: string): string => {
    if (i18n.resolvedLanguage === "en") return message;
    switch (message) {
      case "Starting…": return t("dialog.starting");
      case "Paused": return t("dialog.paused");
      case "Cancelling…": return t("progress.cancelling");
      case "Connecting to LLM…": return t("progress.connecting");
      case "Warming up…": return t("progress.warmup");
      case "Warming up via SSH tunnel…": return t("progress.warmupSsh");
      case "Calibrating…": return t("progress.calibrating");
      case "Reading /v1/models…": return t("progress.models");
      case "Probing engine…": return t("progress.probe");
    }
    const decode = /^Running concurrency (\d+)…$/.exec(message);
    if (decode) return t("progress.concurrency", { level: decode[1] });
    const prefill = /^Prefilling ([\d,.]+[km]?)(?: \(run (\d+)\/(\d+)\))?…$/i.exec(message);
    if (prefill) return prefill[2]
      ? t("progress.prefillRepeat", { size: prefill[1], index: prefill[2], total: prefill[3] })
      : t("progress.prefilling", { size: prefill[1] });
    if (!categories) return message;
    const pausing = /^Pausing — (\d+) in flight finishing…$/.exec(message);
    if (pausing) return t("progress.pausing", { pending: pausing[1] });
    const resuming = /^Resuming from ([\d,]+) scored items…$/.exec(message);
    if (resuming) return t("progress.resuming", { done: resuming[1] });
    const pass = / \(pass (\d+)\/(\d+), concurrency (\d+)\)…$/.exec(message);
    const step = pass ? message.slice(0, pass.index) : message.endsWith("…") ? message.slice(0, -1) : "";
    const category = QUALITY_CATEGORIES.find((key) => QUALITY_CATEGORY_LABELS[key] === step);
    if (!category) return message;
    const suffix = pass ? t("progress.pass", { index: pass[1], total: pass[2], level: pass[3] }) : "";
    return `${categories[category]}${suffix}…`;
  };
}
