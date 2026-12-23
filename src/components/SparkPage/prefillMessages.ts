import type { TFunction } from "i18next";
import { APPLICATION_TEXT_MAX_LENGTH } from "../../shared/applicationText";
import { requestMessage } from "./benchRequestMessages";

type Translate = TFunction<"benchmarks">;

/** Match complete templates only. Never parse translated text or replace words in raw diagnostics. */
export function benchResultMessage(message: string, t: Translate): string {
  if (message.length > APPLICATION_TEXT_MAX_LENGTH) return message;
  if (message === "A prefill benchmark is already running for this Spark") return t("prefillSummary.prefillActive");

  const partial = /^(\d+) of (\d+) samples succeeded \((.+)\); later repeats were skipped$/s.exec(message);
  if (partial) return t("prefillSummary.partial", {
    done: partial[1], total: partial[2], reason: requestMessage(partial[3], t),
  });
  const cancelled = /^(\d+) of (\d+) samples completed before the run was cancelled$/.exec(message);
  if (cancelled) return t("prefillSummary.partialCancelled", { done: cancelled[1], total: cancelled[2] });
  const samples = /^(\d+)\/(\d+) samples$/.exec(message);
  if (samples) return t("prefillSummary.samples", { done: samples[1], total: samples[2] });
  // The server formats the context length with its own locale. Keep those separators.
  const skipped = /^Skipped: (\d+[km]?) plus template and reply does not fit the model context \(([\d,. '\u00a0\u202f]+) tokens\)$/.exec(message);
  if (skipped) return t("prefillSummary.skipped", { size: skipped[1], limit: skipped[2] });
  const minimum = /^Select at least one context size \((\d+) tokens or more\)$/.exec(message);
  if (minimum) return t("prefillSummary.minimumSize", { min: minimum[1] });
  const range = /^Select at least one context size \((\d+)–([\d,. '\u00a0\u202f]+) tokens\)$/.exec(message);
  if (range) return t("prefillSummary.sizeRange", { min: range[1], max: range[2] });
  const budget = /^Prefill benchmark exceeds the (\d+)-token work budget$/.exec(message);
  if (budget) return t("prefillSummary.prefillBudget", { limit: budget[1] });
  return requestMessage(message, t);
}
