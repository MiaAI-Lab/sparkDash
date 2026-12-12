import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { ActivityEvent } from "../../api/types";
import { knownHealthText, renderServerMessage } from "../../i18n/serverMessages";
import { APPLICATION_TEXT_MAX_LENGTH } from "../../shared/applicationText";

type Translate = TFunction<"activity">;

function healthMessage(e: ActivityEvent, name: string, t: Translate, serverT: TFunction<"serverMessages">, overviewT: TFunction<"overview">) {
  if (e.type === "health.oom") {
    const match = /^Kernel killed a process \(out of memory\): (\d+) new since the last check$/.exec(e.message);
    return match && t("message.oom", { occurrences: match[1] });
  }
  if (e.type === "health.xid") {
    const match = /^NVIDIA Xid error: (\d+) new since the last check(?: \((.+)\))?$/.exec(e.message);
    return match && t("message.xid", { occurrences: match[1], latest: match[2] ? ` (${match[2]})` : "" });
  }
  if (!name || !e.message.startsWith(`${name}: `)) return null;
  const body = e.message.slice(name.length + 2);
  if (e.type === "health.cleared") {
    switch (body) {
      case "GPU temperature is back to normal": return t("message.temperatureNormal", { name });
      case "GPU power draw is back to normal": return t("message.powerNormal", { name });
      case "Unified memory is back to normal": return t("message.memoryNormal", { name });
      case "Model concurrency is back to normal": return t("message.concurrencyNormal", { name });
      case "Network link speed is back to normal": return t("message.linkSpeedNormal", { name });
      default: return null;
    }
  }
  const sep = body.indexOf(" — ");
  if (sep < 0) return null;
  const finding = knownHealthText(e.type, body.slice(0, sep), body.slice(sep + 3), serverT, overviewT);
  return finding ? t("message.finding", { name, ...finding }) : null;
}

function launcherMessage({ type, message }: ActivityEvent, t: Translate) {
  const request = /^(Starting|Stopping|Opening output of) (.+)$/.exec(message);
  if (request) {
    const model = request[2];
    if (type === "llm.start.requested" && request[1] === "Starting") return t("message.starting", { model });
    if (type === "llm.stop.requested" && request[1] === "Stopping") return t("message.stopping", { model });
    if (type === "llm.attach.requested" && request[1] === "Opening output of") return t("message.openingOutput", { model });
  }
  if (/^llm\.attach\.(completed|cancelled|detached|failed)$/.test(type)) {
    const closed = /^Closed output of (.+)$/.exec(message);
    return closed && t("message.closedOutput", { model: closed[1] });
  }
  const result = /^(.+): (start|stop) script (finished|cancelled|failed)(?: \(exit (-?\d+)\))?$/.exec(message);
  if (result) {
    const [, model, action, status, exit] = result;
    const stage = status === "finished" ? "completed" : status;
    if (type !== `llm.${action}.${stage}` || (exit !== undefined && status !== "failed")) return null;
    const script = action === "start" ? t("message.startScript") : t("message.stopScript");
    if (stage === "completed") return t("message.finished", { model, script });
    if (stage === "cancelled") return t("message.cancelled", { model, script });
    return t("message.failed", { model, script, reason: exit === undefined ? "" : t("message.exitCode", { exit }) });
  }
  const detached = /^(.+): stopped watching start script$/.exec(message);
  return type === "llm.start.detached" && detached ? t("message.detached", { model: detached[1] }) : null;
}

function benchmarkMessage(e: ActivityEvent, name: string, t: Translate) {
  const match = /^bench\.(decode|prefill|quality)\.(finished|cancelled|failed)$/.exec(e.type);
  if (!match || !name) return null;
  const [, kind, stage] = match;
  const prefix = `${kind[0].toUpperCase()}${kind.slice(1)} bench ${stage} on ${name}`;
  if (!e.message.startsWith(prefix)) return null;
  const tail = e.message.slice(prefix.length);
  const bench = kind === "decode" ? t("type.benchDecode") : kind === "prefill" ? t("type.benchPrefill") : t("type.benchQuality");
  if (stage === "cancelled" && !tail) return t("message.benchCancelled", { name, bench });
  if (stage === "failed" && (!tail || /^: .+$/.test(tail))) return t("message.benchFailed", { name, bench, reason: tail });
  if (stage === "finished" && (!tail || (kind === "quality" && /^: \d+(?:\.\d+)?%$/.test(tail)))) {
    return t("message.benchFinished", { name, bench, score: tail });
  }
  return null;
}

/** Same summary for live polling and persisted rows. Never rewrite the record or its diagnostic payload. */
export function useActivityMessage() {
  const { t, i18n } = useTranslation("activity");
  const { t: overviewT } = useTranslation("overview");
  const { t: serverT } = useTranslation("serverMessages");
  const language = i18n.resolvedLanguage;
  return useCallback((e: ActivityEvent): string => {
    const { type, message } = e;
    if (language === "en" || message.length > APPLICATION_TEXT_MAX_LENGTH) return message;
    if (e.i18n?.message) return renderServerMessage(serverT, e.i18n.message, message, overviewT);
    const name = e.sparkName || e.sparkId || "";
    if (type.startsWith("health.")) return healthMessage(e, name, t, serverT, overviewT) ?? message;
    if (type.startsWith("llm.")) return launcherMessage(e, t) ?? message;
    if (type.startsWith("bench.")) return benchmarkMessage(e, name, t) ?? message;
    if (name && message.startsWith(name) && (type === "gpu.throttle.thermal" || type === "gpu.throttle.cleared")) {
      const started = type === "gpu.throttle.thermal";
      const suffix = started ? /^ started thermal throttling(?: \((-?\d+)°C\))?$/ : /^ stopped thermal throttling(?: \((-?\d+)°C\))?$/;
      const match = suffix.exec(message.slice(name.length));
      if (match) {
        const temperature = match[1] === undefined ? "" : t("message.temperature", { temperature: match[1] });
        return started ? t("message.throttleStarted", { name, temperature }) : t("message.throttleStopped", { name, temperature });
      }
    }
    return message;
  }, [language, t, serverT, overviewT]);
}
