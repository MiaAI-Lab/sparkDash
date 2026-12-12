import type { TFunction } from "i18next";
import type { MetricsHistoryCacheEvent } from "../../api/types";

const eventKeys = {
  engine_restart: (t: TFunction) => t("spark:llmServer.cacheEvents.engineRestart"),
  counter_reset: (t: TFunction) => t("spark:llmServer.cacheEvents.counterReset"),
  observation_backwards: (t: TFunction) => t("spark:llmServer.cacheEvents.observationBackwards"),
  telemetry_lost: (t: TFunction) => t("spark:llmServer.cacheEvents.telemetryLost"),
  telemetry_invalid: (t: TFunction) => t("spark:llmServer.cacheEvents.telemetryInvalid"),
  histogram_edges_changed: (t: TFunction) => t("spark:llmServer.cacheEvents.histogramEdgesChanged"),
  clock_skew: (t: TFunction) => t("spark:llmServer.cacheEvents.clockSkew"),
  collection_gap: (t: TFunction) => t("spark:llmServer.cacheEvents.collectionGap"),
  cache_pressure: (t: TFunction) => t("spark:llmServer.cacheEvents.cachePressure"),
} satisfies Record<MetricsHistoryCacheEvent["kind"], (t: TFunction) => string>;

/** Known cache events are localized; future event kinds retain their diagnostic name. */
export function cacheEventLabel(t: TFunction, kind: string): string {
  if (!Object.prototype.hasOwnProperty.call(eventKeys, kind)) return kind.replaceAll("_", " ");
  return eventKeys[kind as MetricsHistoryCacheEvent["kind"]](t);
}
