import type { LlmMetrics } from "../../api/types";

export interface LlmPortEntry {
  port: number;
  portIndex: number;
  llm: LlmMetrics | null;
  active: boolean;
}

export interface PartitionedLlmPorts {
  /** Ports rendered as full LlmPanel cards immediately. */
  visible: LlmPortEntry[];
  /** Idle or offline ports collapsed into the compact expandable bar by default. */
  collapsed: LlmPortEntry[];
}

/**
 * Match a configured port to its metrics snapshot by explicit `port` first so a
 * panel never shows another port's backend during a stale-array window; fall
 * back to array position only for snapshots that omit `port`.
 */
export function findLlmMetricsForPort(
  metricsLlm: LlmMetrics[] | null | undefined,
  port: number,
  portIndex: number
): LlmMetrics | null {
  return (
    metricsLlm?.find((l) => l?.port != null && l.port === port) ??
    (metricsLlm?.[portIndex]?.port == null ? (metricsLlm?.[portIndex] ?? null) : null)
  );
}

/**
 * True when an LLM port is reachable and either has a loaded model or is
 * actively serving traffic. Reachable servers with no loaded model (for example
 * an idle Ollama or llama-swap reporting `modelId: null` and `models: []`) and
 * unreachable/auth-protected ports are treated as inactive.
 */
export function isLlmPortActive(llm: LlmMetrics | null | undefined): boolean {
  if (!llm || !llm.available) return false;
  if (typeof llm.modelId === "string" && llm.modelId.trim().length > 0) return true;
  if (
    Array.isArray(llm.models) &&
    llm.models.some((m) => typeof m === "string" && m.trim().length > 0)
  ) {
    return true;
  }
  return (
    llm.prefillActive === true ||
    llm.decodeActive === true ||
    (Number.isFinite(llm.generationTps) && llm.generationTps > 0) ||
    (typeof llm.prefillTps === "number" && Number.isFinite(llm.prefillTps) && llm.prefillTps > 0)
  );
}

/**
 * Promote active (model-loaded) ports first and collapse idle/offline ports.
 * When no port is active, keep the first configured port visible so the user
 * always sees LLM status and can reach Settings, collapsing any extra idle ports.
 */
export function partitionLlmPorts(
  llmPorts: number[],
  metricsLlm: LlmMetrics[] | null | undefined
): PartitionedLlmPorts {
  const entries: LlmPortEntry[] = llmPorts.map((port, portIndex) => {
    const llm = findLlmMetricsForPort(metricsLlm, port, portIndex);
    return { port, portIndex, llm, active: isLlmPortActive(llm) };
  });

  if (entries.length === 0) {
    return { visible: [], collapsed: [] };
  }

  const activeEntries = entries.filter((entry) => entry.active);
  const inactiveEntries = entries.filter((entry) => !entry.active);

  if (activeEntries.length > 0) {
    return { visible: activeEntries, collapsed: inactiveEntries };
  }

  return {
    visible: [entries[0]],
    collapsed: entries.slice(1),
  };
}
