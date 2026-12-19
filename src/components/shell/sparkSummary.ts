import type { SparkSnapshot } from "../../api/types";
import { isWorkerSpark } from "../../api/sparkRole";
import { measuredGenerationTps } from "../../shared/llmRate";

/**
 * Live decode tok/s of a Spark: the SUM over every reachable LLM port (a host can run several
 * independent engines, e.g. two llama.cpp servers on different ports). Entries whose stats
 * could not be read are ignored; null when there is no reachable engine or none could be measured.
 */
export function primaryDecodeTps(spark: SparkSnapshot): number | null {
  if (!Array.isArray(spark.metrics.llm)) return null;
  let total = 0;
  let measured = false;
  for (const l of spark.metrics.llm) {
    if (!l.available) continue;
    const tps = measuredGenerationTps(l);
    if (tps == null) continue;
    total += tps;
    measured = true;
  }
  return measured ? total : null;
}

export interface RailStatusLabels {
  offline: string;
  worker: string;
}

/** Short label for the rail: tok/s when an LLM is live, otherwise a status word. */
export function railSubLabel(spark: SparkSnapshot, labels: RailStatusLabels = { offline: "off", worker: "worker" }): string {
  if (!spark.online) return labels.offline;
  const tps = primaryDecodeTps(spark);
  if (tps != null) return tps >= 100 ? tps.toFixed(0) : tps.toFixed(1);
  return isWorkerSpark(spark) ? labels.worker : "—";
}

export function isThrottling(spark: SparkSnapshot): boolean {
  return Boolean(spark.online && spark.metrics.gpu?.throttle?.thermal);
}

/** First Spark that can host a showcase (has a reachable LLM and is not a worker). */
export function showcaseTarget(sparks: SparkSnapshot[]): SparkSnapshot | null {
  return (
    sparks.find((s) => s.online && !isWorkerSpark(s) && Array.isArray(s.metrics.llm) && s.metrics.llm.some((l) => l.available)) ??
    null
  );
}

export function showcaseUrl(spark: SparkSnapshot): string {
  const idx = Array.isArray(spark.metrics.llm) ? spark.metrics.llm.findIndex((l) => l.available) : -1;
  const llm = idx >= 0 ? spark.metrics.llm[idx] : null;
  const port = spark.llmPorts?.[idx] ?? spark.llmPort;
  const params = new URLSearchParams();
  if (port) params.set("port", String(port));
  if (llm?.modelId) params.set("model", llm.modelId);
  const q = params.toString() ? `?${params.toString()}` : "";
  return `/showcase/${encodeURIComponent(spark.id)}${q}`;
}

export function openShowcase(spark: SparkSnapshot) {
  window.open(showcaseUrl(spark), "_blank", "noopener,noreferrer");
}
