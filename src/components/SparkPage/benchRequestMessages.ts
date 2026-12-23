import type { TFunction } from "i18next";

type Translate = TFunction<"benchmarks">;

/** Keep server diagnostics and validation inputs in state, translating only when rendered. */
export type BenchError = string | { render: (t: Translate) => string };

export function benchErrorLabel(error: BenchError | null, t: Translate, format: (message: string, t: Translate) => string): string | null {
  if (error == null) return null;
  if (typeof error !== "string") return error.render(t);
  if (error === "Benchmark not found") return t("dialog.interrupted");
  return format(error, t);
}

/** Fixed strings from the streaming, decode and prefill collectors, including old saved rows. */
export function requestMessage(message: string, t: Translate): string {
  switch (message) {
    case "Interrupted — server restarted while the benchmark was running": return t("benchRequest.restarted");
    case "Interrupted — server shutting down": return t("benchRequest.shuttingDown");
    case "Cancelled by user": return t("benchRequest.cancelledByUser");
    case "Invalid LLM port": return t("benchRequest.invalidPort");
    case "The whole prompt was served from the prefix cache": return t("benchRequest.cached");
    case "The whole prompt was served from the prefix cache, so no prefill was measured": return t("benchRequest.cachedNoMeasurement");
    case "No first token was streamed back, so no prefill time was measured": return t("benchRequest.noTiming");
    case "Server reported prompt tokens but streamed no first token, so TTFT could not be measured": return t("benchRequest.noTtft");
    case "No first token":
    case "no first token": return t("benchRequest.noFirstToken");
    case "No prefill rate could be computed": return t("benchRequest.noComputedRate");
    case "No prefill rate was measured": return t("prefill.noRate");
    case "no prefill rate was measured": return t("benchRequest.noMeasuredRate");
    case "Cancelled": return t("status.cancelled");
    case "Request failed": return t("benchRequest.requestFailed");
    case "Request aborted or timed out": return t("benchRequest.requestAborted");
    case "Empty response body (streaming unsupported?)": return t("benchRequest.emptyResponse");
    case "fetch failed": return t("benchRequest.fetchFailed", { error: message });
  }
  const timeout = /^Timed out after (\d+)s waiting for first token at (\d+[km]?)$/.exec(message);
  if (timeout) return t("benchRequest.timeout", { seconds: timeout[1], size: timeout[2] });
  const requestTimeout = /^[Tt]imed out after (\d+)s$/.exec(message);
  if (requestTimeout) return t("benchRequest.timedOut", { seconds: requestTimeout[1] });
  const idle = /^HTTP idle timeout \((UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|HeadersTimeoutError|BodyTimeoutError)\): no data from the LLM for (\d+) minutes$/.exec(message);
  if (idle) return t("benchRequest.idleTimeout", { code: idle[1], minutes: idle[2] });
  return message;
}
