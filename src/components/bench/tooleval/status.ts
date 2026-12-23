import type { ToolEvalRunStatus } from "../../../api/types";
import type { TFunction } from "i18next";
import { message, type ToolEvalPresentation } from "./presentation";

/** Keep unfamiliar tool output intact while translating the four built-in labels. */
export function scenarioStatusLabel(status: string, t: TFunction<"tooleval">): string {
  switch (status) {
    case "pass": return t("ui.pass");
    case "partial": return t("ui.partial");
    case "fail": return t("ui.fail");
    case "other": return t("ui.other");
    default: return status;
  }
}

export type StatusTone = "good" | "bad" | "warn" | "acc" | "neutral";

export function statusTone(status: ToolEvalRunStatus): StatusTone {
  switch (status) {
    case "completed":
      return "good";
    case "failed":
      return "bad";
    case "stopped":
    case "gone":
      return "warn";
    case "running":
      return "acc";
    default:
      return "neutral";
  }
}

export function statusLabel(status: ToolEvalRunStatus, watching = true, presentation?: ToolEvalPresentation): string {
  switch (status) {
    case "running":
      return watching ? message(presentation, "status.running", "Running") : message(presentation, "status.unwatched", "Running (not watched)");
    case "completed":
      return message(presentation, "status.completed", "Completed");
    case "failed":
      return message(presentation, "status.failed", "Failed");
    case "stopped":
      return message(presentation, "status.stopped", "Stopped");
    case "gone":
      return message(presentation, "status.gone", "Gone");
    default:
      return status;
  }
}
