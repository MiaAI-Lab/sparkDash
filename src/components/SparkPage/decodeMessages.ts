import type { TFunction } from "i18next";
import { APPLICATION_TEXT_MAX_LENGTH } from "../../shared/applicationText";
import { requestMessage } from "./benchRequestMessages";

type Translate = TFunction<"benchmarks">;

/** Match complete templates only. Never parse translated text or replace words in raw diagnostics. */
export function benchResultMessage(message: string, t: Translate): string {
  if (message.length > APPLICATION_TEXT_MAX_LENGTH) return message;
  if (message === "All streams failed") return t("decodeSummary.allStreamsFailed");
  if (message === "A decode benchmark is already running for this Spark") return t("decodeSummary.decodeActive");

  const streams = /^(\d+) of (\d+) streams failed$/.exec(message);
  if (streams) return t("decodeSummary.streamsFailed", { failed: streams[1], total: streams[2] });
  const context = /^Context prefill failed for stream (\d+) of (\d+)(?: at (\d+[km]?))?: (.+)$/s.exec(message);
  if (context) return t("decodeSummary.contextPrefillFailed", {
    index: context[1], total: context[2], size: context[3] ? t("decodeSummary.contextAt", { size: context[3] }) : "",
    reason: requestMessage(context[4], t),
  });
  const miss = /^(\d+) of (\d+) streams re-prefilled part of the (\d+[km]?) context \(prefix cache miss\), so their tok\/s is not a clean deep-context decode\. Enable prefix caching or raise its capacity\.$/.exec(message);
  if (miss) return t("decodeSummary.cacheMiss", { affected: miss[1], total: miss[2], size: miss[3] });
  return requestMessage(message, t);
}

export function decodeProgressMessage(message: string, t: Translate, fallback: (message: string) => string): string {
  const context = /^Prefilling (\d+[km]?) context (\d+)\/(\d+) for ×(\d+)…$/.exec(message);
  return context ? t("decodeSummary.deepProgress", {
    size: context[1], index: context[2], total: context[3], concurrency: context[4],
  }) : fallback(message);
}
