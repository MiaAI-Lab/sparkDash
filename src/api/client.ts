import type {
  AlertChannel,
  AlertTestResult,
  AlertsConfig,
  AlertsConfigUpdate,
  AlertsResponse,
  ActivityEvent,
  ActivityEventsPage,
  ApiError as ApiErrorBody,
  GpuClockPersistKind,
  EnergyHistory,
  MonthlyEnergy,
  TokenHistory,
  DecodeBenchJob,
  DecodeBenchListResponse,
  FleetEnergy,
  HealthResponse,
  InferenceActivity,
  HermesBatchUpdateResponse,
  GpuClockStatus,
  FleetGpuClockResult,
  GpuPowerStatus,
  HermesUpdatesResponse,
  LauncherAction,
  LauncherJob,
  LauncherJobRead,
  LauncherListResponse,
  LlmLauncher,
  LlmLauncherInput,
  LlmMetrics,
  LlmDailyResponse,
  LlmInsightsResponse,
  MetricsHistoryRange,
  MetricsHistoryResponse,
  ModelDiscoveryResponse,
  OccupancyCheck,
  OccupancyHelper,
  OccupancyHelperInput,
  Settings,
  ShowcaseListResponse,
  ShowcaseSessionState,
  ShowcaseStartRequest,
  ShowcaseStartResponse,
  SparkConfig,
  SparkTestResponse,
  RuntimeControlView,
  StartDecodeBenchRequest,
  PrefillBenchJob,
  PrefillBenchListResponse,
  StartPrefillBenchRequest,
  QualityBenchJob,
  QualityBenchListResponse,
  QualityFidelityCompare,
  QualityFleetResponse,
  StartQualityBenchRequest,
  DockerRemoveResult,
  DockerBuilderPruneResult,
  DockerStorage,
  StorageElevation,
  StorageScanJob,
  StorageScanRequest,
  StorageScanSnapshot,
  AgentJunkResult,
  StorageStatus,
  StorageContext,
  StorageFolders,
  StorageElevatedDeleteAck,
  StorageBulkDeleteJob,
  StorageQuarantineItem,
  StorageQuarantineResult,
  StorageAdvice,
  AtticMetrics,
  SparkBreezeMetrics,
  UpdateStatus,
} from "./types";
import { authHeaders, reportAuthRequired } from "./authToken";

const BASE = "";

/** A failed API call. `message` is the server's text; `code` is a machine-readable reason when the route gives one. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  /** Set by delete routes when part of the work was done before the failure. */
  readonly partial: boolean;
  readonly i18n?: ApiErrorBody["i18n"];
  constructor(message: string, status: number, code?: string, partial = false, i18n?: ApiErrorBody["i18n"]) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.partial = partial;
    this.i18n = i18n;
  }
}

// ─── Generic fetch wrapper ────────────────────────────────
export async function apiFetch<T>(path: string, opts?: RequestInit): Promise<T> {
  // Only set Content-Type for requests that actually carry a body. Setting it
  // on GET/DELETE was a no-op but could trigger an unnecessary CORS preflight
  // (OPTIONS) in some proxy setups.
  const headers: Record<string, string> = {};
  if (opts?.body) headers["Content-Type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, {
    ...opts,
    headers: { ...headers, ...authHeaders(), ...(opts?.headers as Record<string, string> | undefined) },
  });
  if (!res.ok) {
    // The server wants a token we do not have (or ours is stale): ask for one.
    if (res.status === 401) reportAuthRequired();
    const body = await res.json().catch(() => ({ error: res.statusText })) as Partial<ApiErrorBody> | null;
    throw new ApiError(
      body?.error || `HTTP ${res.status}`,
      res.status,
      typeof body?.code === "string" ? body.code : undefined,
      body?.partial === true,
      body?.i18n,
    );
  }
  return res.json();
}

// ─── Sparks CRUD ─────────────────────────────────────────
export function fetchSparks(): Promise<{ sparks: SparkConfig[] }> {
  return apiFetch("/api/sparks");
}

export function fetchFleetEnergy(): Promise<FleetEnergy> {
  return apiFetch("/api/fleet-energy");
}

/** Optional, sanitized inference request activity from a configured private source. */
export function fetchInferenceActivity(): Promise<InferenceActivity> {
  return apiFetch("/api/inference/activity");
}

/** Fleet activity log, newest first. */
export async function fetchEvents(opts?: {
  limit?: number;
  sparkId?: string;
  sinceId?: number;
}): Promise<ActivityEvent[]> {
  const q = new URLSearchParams();
  if (opts?.limit != null) q.set("limit", String(opts.limit));
  if (opts?.sparkId) q.set("sparkId", opts.sparkId);
  if (opts?.sinceId != null) q.set("sinceId", String(opts.sinceId));
  const qs = q.toString();
  const res = await apiFetch<{ events: ActivityEvent[] }>(`/api/events${qs ? `?${qs}` : ""}`);
  return Array.isArray(res.events) ? res.events : [];
}

/** Delete Activity history: everything, or only events older than `olderThanMs`. */
export function clearEvents(olderThanMs?: number): Promise<{ removed: number }> {
  const qs = olderThanMs != null ? `?olderThanMs=${Math.floor(olderThanMs)}` : "";
  return apiFetch(`/api/events${qs}`, { method: "DELETE" });
}

/** Whether this server can restart itself (Docker with a restart policy). */
export function fetchRestartAvailable(): Promise<{ available: boolean }> {
  return apiFetch("/api/restart");
}

/** Ask the server to restart; Docker brings it back a few seconds later. */
export function restartServer(): Promise<{ restarting: boolean }> {
  return apiFetch("/api/restart", { method: "POST" });
}

/** Delete recorded fleet energy: everything, or only minutes older than `olderThanMs`. */
export function clearFleetEnergy(olderThanMs?: number): Promise<{ removed: number }> {
  const qs = olderThanMs != null ? `?olderThanMs=${Math.floor(olderThanMs)}` : "";
  return apiFetch(`/api/fleet-energy${qs}`, { method: "DELETE" });
}

/** Reset counted token totals and history (all Sparks, or one). */
export function resetTokenTotals(sparkId?: string): Promise<{ removed: number }> {
  const qs = sparkId ? `?sparkId=${encodeURIComponent(sparkId)}` : "";
  return apiFetch(`/api/llm-token-totals${qs}`, { method: "DELETE" });
}

/** One page of the fleet activity log (newest first). `beforeId` loads older events. */
export function fetchEventsPage(opts?: {
  limit?: number;
  sparkId?: string;
  beforeId?: number;
}): Promise<ActivityEventsPage> {
  const q = new URLSearchParams();
  if (opts?.limit != null) q.set("limit", String(opts.limit));
  if (opts?.sparkId) q.set("sparkId", opts.sparkId);
  if (opts?.beforeId != null) q.set("beforeId", String(opts.beforeId));
  const qs = q.toString();
  return apiFetch(`/api/events${qs ? `?${qs}` : ""}`);
}

/** Daily (35 d) and hourly (72 h) token buckets per Spark / port / model. */
export function fetchTokenHistory(): Promise<TokenHistory> {
  return apiFetch("/api/llm-token-totals/history");
}

/** Hourly fleet energy for up to 31 days, per node. */
export function fetchEnergyHistory(): Promise<EnergyHistory> {
  return apiFetch("/api/fleet-energy/history");
}

/** Permanent per-month fleet energy (survives resets, restarts and fleet changes). */
export function fetchMonthlyEnergy(): Promise<MonthlyEnergy> {
  return apiFetch("/api/fleet-energy/monthly");
}

/** Latest metrics snapshot for one Spark (includes per-port LLM modelId). */
export function fetchSparkMetrics(id: string): Promise<{
  metrics?: { llm?: LlmMetrics[] };
}> {
  return apiFetch(`/api/sparks/${id}/metrics`);
}

/** Daily busy tok/s rollups for one Spark LLM port. */
export function fetchLlmDaily(
  id: string,
  port: number,
  days = 14
): Promise<LlmDailyResponse> {
  const q = new URLSearchParams({ port: String(port), days: String(days) });
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/llm/daily?${q.toString()}`);
}

export function addSpark(config: SparkConfig): Promise<{ success: boolean; spark: SparkConfig }> {
  return apiFetch("/api/sparks", {
    method: "POST",
    body: JSON.stringify(config),
  });
}

export function updateSpark(
  id: string,
  patch: Partial<SparkConfig>
): Promise<{ success: boolean; spark: SparkConfig }> {
  return apiFetch(`/api/sparks/${id}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
}

export function deleteSpark(id: string): Promise<{ success: boolean; removed: SparkConfig }> {
  return apiFetch(`/api/sparks/${id}`, { method: "DELETE" });
}

/** Persist tab bar order (array of spark ids). */
export function reorderSparks(
  order: string[]
): Promise<{ success: boolean; sparks: SparkConfig[] }> {
  return apiFetch("/api/sparks/order", {
    method: "PUT",
    body: JSON.stringify({ order }),
  });
}

/** Save SSH password only (works while the host is offline). */
export function setSparkPassword(
  id: string,
  password: string
): Promise<{ success: boolean; spark: SparkConfig; hasPassword: boolean }> {
  return apiFetch(`/api/sparks/${id}/password`, {
    method: "PUT",
    body: JSON.stringify({ password }),
  });
}

// ─── Test connectivity ────────────────────────────────────
/** Test a registered Spark by id */
export function testSpark(id: string): Promise<SparkTestResponse> {
  return apiFetch(`/api/sparks/${id}/test`, { method: "POST" });
}

/** Ephemeral test — does not persist a Spark or start a monitor */
export function testSparkConfig(config: Omit<SparkConfig, "id"> & { id?: string }): Promise<SparkTestResponse> {
  return apiFetch("/api/sparks/test", {
    method: "POST",
    body: JSON.stringify(config),
  });
}

/** Cancel a ComfyUI job (interrupt running and/or remove from queue). */
export function cancelComfyJob(
  sparkId: string,
  promptId: string
): Promise<{ success: boolean; ok?: boolean; method?: string; message?: string }> {
  return apiFetch(`/api/sparks/${encodeURIComponent(sparkId)}/comfy/cancel`, {
    method: "POST",
    body: JSON.stringify({ promptId }),
  });
}

// ─── Disabled storage devices ─────────────────────────────
export function updateDisabledDevices(
  id: string,
  disabledDevices: string[]
): Promise<{ success: boolean; disabledDevices: string[] }> {
  return apiFetch(`/api/sparks/${id}/disabled-devices`, {
    method: "PUT",
    body: JSON.stringify({ disabledDevices }),
  });
}

// ─── Disabled network interfaces ──────────────────────────
export function updateDisabledInterfaces(
  id: string,
  disabledInterfaces: string[]
): Promise<{ success: boolean; disabledInterfaces: string[] }> {
  return apiFetch(`/api/sparks/${id}/disabled-interfaces`, {
    method: "PUT",
    body: JSON.stringify({ disabledInterfaces }),
  });
}

// ─── Manual metric refresh ────────────────────────────────
export function refreshSparkMetric(
  id: string,
  domain: string
): Promise<{ success: boolean; domain: string }> {
  return apiFetch(`/api/sparks/${id}/refresh/${domain}`, { method: "POST" });
}

// ─── LLM decode benchmark ─────────────────────────────
/** Start an async decode bench (returns 202 job). */
export function startDecodeBench(
  id: string,
  body: StartDecodeBenchRequest
): Promise<DecodeBenchJob> {
  return apiFetch(`/api/sparks/${id}/llm/bench`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function getDecodeBench(
  id: string,
  benchId: string
): Promise<DecodeBenchJob> {
  return apiFetch(`/api/sparks/${id}/llm/bench/${benchId}`);
}

export function listDecodeBench(
  id: string,
  port?: number
): Promise<DecodeBenchListResponse> {
  const q =
    port != null && Number.isInteger(port) ? `?port=${encodeURIComponent(port)}` : "";
  return apiFetch(`/api/sparks/${id}/llm/bench${q}`);
}

export function cancelDecodeBench(
  id: string,
  benchId: string
): Promise<DecodeBenchJob> {
  return apiFetch(`/api/sparks/${id}/llm/bench/${benchId}`, {
    method: "DELETE",
  });
}

/** Clear finished benchmark history for a Spark (optionally one LLM port). */
export function clearDecodeBenchHistory(
  id: string,
  port?: number
): Promise<{ success: boolean }> {
  const q =
    port != null && Number.isInteger(port) ? `?port=${encodeURIComponent(port)}` : "";
  return apiFetch(`/api/sparks/${id}/llm/bench${q}`, { method: "DELETE" });
}

// ─── LLM prefill benchmark ────────────────────────────
export function startPrefillBench(
  id: string,
  body: StartPrefillBenchRequest
): Promise<PrefillBenchJob> {
  return apiFetch(`/api/sparks/${id}/llm/prefill-bench`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function getPrefillBench(
  id: string,
  benchId: string
): Promise<PrefillBenchJob> {
  return apiFetch(`/api/sparks/${id}/llm/prefill-bench/${benchId}`);
}

export function listPrefillBench(
  id: string,
  port?: number
): Promise<PrefillBenchListResponse> {
  const q =
    port != null && Number.isInteger(port) ? `?port=${encodeURIComponent(port)}` : "";
  return apiFetch(`/api/sparks/${id}/llm/prefill-bench${q}`);
}

export function cancelPrefillBench(
  id: string,
  benchId: string
): Promise<PrefillBenchJob> {
  return apiFetch(`/api/sparks/${id}/llm/prefill-bench/${benchId}`, {
    method: "DELETE",
  });
}

export function clearPrefillBenchHistory(
  id: string,
  port?: number
): Promise<{ success: boolean }> {
  const q =
    port != null && Number.isInteger(port) ? `?port=${encodeURIComponent(port)}` : "";
  return apiFetch(`/api/sparks/${id}/llm/prefill-bench${q}`, { method: "DELETE" });
}

// ─── LLM quality benchmark ────────────────────────────
export function startQualityBench(
  id: string,
  body: StartQualityBenchRequest
): Promise<QualityBenchJob> {
  return apiFetch(`/api/sparks/${id}/llm/quality-bench`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** Full run (with per-item rows) — active or from history. */
/** WP2: fidelity comparison of run `benchId` (test) against `withId` (reference); WP4: the reference may be on `withSpark`. */
export function getQualityFidelityCompare(
  id: string,
  benchId: string,
  withId: string,
  withSpark?: string | null
): Promise<QualityFidelityCompare> {
  const params = new URLSearchParams({ with: withId });
  if (withSpark && withSpark !== id) params.set("withSpark", withSpark);
  return apiFetch(`/api/sparks/${id}/llm/quality-bench/${benchId}/fidelity-compare?${params}`);
}

/** WP4: every unit's saved quality runs (summaries) and the pinned references. */
export function listQualityBenchFleet(): Promise<QualityFleetResponse> {
  return apiFetch("/api/quality-bench/runs");
}

/** WP4: pin a saved run as the reference for its model family. */
export function setQualityReference(sparkId: string, benchId: string): Promise<{ ok: boolean; key?: string }> {
  return apiFetch("/api/quality-bench/reference", { method: "PUT", body: JSON.stringify({ sparkId, benchId }) });
}

export function clearQualityReference(key: string): Promise<{ ok: boolean }> {
  return apiFetch(`/api/quality-bench/reference/${encodeURIComponent(key)}`, { method: "DELETE" });
}

export function getQualityBench(
  id: string,
  benchId: string
): Promise<QualityBenchJob> {
  return apiFetch(`/api/sparks/${id}/llm/quality-bench/${benchId}`);
}

/** `historyPort` scopes the saved-run list on its own: a port, or "all" for every endpoint on the unit. */
export function listQualityBench(
  id: string,
  port?: number,
  historyPort?: number | "all"
): Promise<QualityBenchListResponse> {
  const params = new URLSearchParams();
  if (port != null && Number.isInteger(port)) params.set("port", String(port));
  if (historyPort != null) params.set("historyPort", String(historyPort));
  const q = params.size ? `?${params}` : "";
  return apiFetch(`/api/sparks/${id}/llm/quality-bench${q}`);
}

export function cancelQualityBench(
  id: string,
  benchId: string
): Promise<QualityBenchJob> {
  return apiFetch(`/api/sparks/${id}/llm/quality-bench/${benchId}`, {
    method: "DELETE",
  });
}

/** Pause a run in flight: in-flight replies finish, nothing new is sent until resumed. 409 once finished. */
export function pauseQualityBench(id: string, benchId: string): Promise<QualityBenchJob> {
  return apiFetch(`/api/sparks/${id}/llm/quality-bench/${benchId}/pause`, { method: "POST" });
}

/**
 * Resume a paused run from the next item, or relaunch a finished run (interrupted, stopped or
 * cancelled) from its saved rows under the same id. 409 when there is nothing to continue.
 */
export function resumeQualityBench(id: string, benchId: string): Promise<QualityBenchJob> {
  return apiFetch(`/api/sparks/${id}/llm/quality-bench/${benchId}/resume`, { method: "POST" });
}

export function clearQualityBenchHistory(
  id: string,
  port?: number
): Promise<{ success: boolean }> {
  const q =
    port != null && Number.isInteger(port) ? `?port=${encodeURIComponent(port)}` : "";
  return apiFetch(`/api/sparks/${id}/llm/quality-bench${q}`, { method: "DELETE" });
}

/** Remove one saved run. A run still in flight must be cancelled first (409). */
export function deleteQualityBenchRun(
  id: string,
  benchId: string
): Promise<{ success: boolean }> {
  return apiFetch(`/api/sparks/${id}/llm/quality-bench/history/${benchId}`, {
    method: "DELETE",
  });
}

// ─── LLM Prompt Showcase ──────────────────────────────
/** Start a concurrent prompt showcase (returns 202 session). */
export function startShowcase(
  id: string,
  body: ShowcaseStartRequest
): Promise<ShowcaseStartResponse> {
  return apiFetch(`/api/sparks/${id}/llm/showcase`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

/** Active session + finished history summaries. */
export function listShowcase(id: string): Promise<ShowcaseListResponse> {
  return apiFetch(`/api/sparks/${id}/llm/showcase`);
}

export function getShowcase(
  id: string,
  sessionId: string,
  opts?: { since?: number }
): Promise<ShowcaseSessionState> {
  const q =
    opts?.since != null && Number.isFinite(opts.since)
      ? `?since=${encodeURIComponent(String(opts.since))}`
      : "";
  return apiFetch(`/api/sparks/${id}/llm/showcase/${sessionId}${q}`);
}

export function cancelShowcase(
  id: string,
  sessionId: string
): Promise<ShowcaseSessionState> {
  return apiFetch(`/api/sparks/${id}/llm/showcase/${sessionId}`, {
    method: "DELETE",
  });
}

/**
 * Fire-and-forget cancel sent while the page unloads (pagehide/beforeunload).
 * `keepalive` lets the request outlive the tab; it carries the same bearer
 * token as every other API call, or a token-protected server rejects it and
 * the session keeps running.
 */
export function cancelShowcaseBeacon(id: string, sessionId: string): void {
  const url = `${BASE}/api/sparks/${encodeURIComponent(id)}/llm/showcase/${encodeURIComponent(sessionId)}`;
  void fetch(url, { method: "DELETE", keepalive: true, headers: authHeaders() }).catch(() => {
    /* the page is going away — nothing to report to */
  });
}

/** Clear finished showcase history for a Spark. */
export function clearShowcaseHistory(
  id: string
): Promise<{ success: boolean }> {
  return apiFetch(`/api/sparks/${id}/llm/showcase`, { method: "DELETE" });
}

// ─── LLM probe ports (per Spark) ─────────────────────────
/** Replace all LLM ports for a Spark (hot update). */
export function updateLlmPorts(
  id: string,
  llmPorts: number[]
): Promise<{ success: boolean; llmPorts: number[] }> {
  return apiFetch(`/api/sparks/${id}/llm-ports`, {
    method: "PUT",
    body: JSON.stringify({ llmPorts }),
  });
}

/** Add a single LLM port to a Spark (hot update). */
export function addLlmPort(
  id: string,
  port: number
): Promise<{ success: boolean; llmPorts: number[] }> {
  return apiFetch(`/api/sparks/${id}/llm-ports`, {
    method: "POST",
    body: JSON.stringify({ port }),
  });
}

/** Remove an LLM port from a Spark (hot update). */
export function removeLlmPort(
  id: string,
  port: number
): Promise<{ success: boolean; llmPorts: number[] }> {
  return apiFetch(`/api/sparks/${id}/llm-ports/${port}`, {
    method: "DELETE",
  });
}

/** Backward-compat: replace all ports via the legacy single-port endpoint. */
export function updateLlmPort(
  id: string,
  llmPort: number
): Promise<{ success: boolean; llmPort: number; llmPorts: number[] }> {
  return apiFetch(`/api/sparks/${id}/llm-port`, {
    method: "PUT",
    body: JSON.stringify({ llmPort }),
  });
}

/**
 * Set or clear an optional LLM API key for one port.
 * Pass apiKey "" to clear. Key is stored encrypted server-side and never returned.
 */
export function setLlmApiKey(
  id: string,
  port: number,
  apiKey: string
): Promise<{
  success: boolean;
  hasApiKey: boolean;
  llmApiKeyPorts: number[];
}> {
  return apiFetch(`/api/sparks/${id}/llm-ports/${port}/api-key`, {
    method: "PUT",
    body: JSON.stringify({ apiKey }),
  });
}

// ─── Hermes Agent ────────────────────────────────────
/** One-click `hermes update` via SSH on the Spark (background job; 202 when started). */
export function updateHermes(id: string): Promise<{ success: boolean; reason?: string }> {
  return apiFetch(`/api/sparks/${id}/hermes/update`, { method: "POST" });
}

/** Run `hermes update` on every Spark with Hermes Agent monitoring enabled. */
export function updateAllHermes(): Promise<HermesBatchUpdateResponse> {
  return apiFetch("/api/sparks/hermes/update-all", { method: "POST" });
}

/** Force an immediate `hermes update --check` on the Spark. */
export function checkHermes(id: string): Promise<{ success: boolean }> {
  return apiFetch(`/api/sparks/${id}/hermes/check`, { method: "POST" });
}

// ─── Power management ────────────────────────────────────
export interface PowerResult {
  success: boolean;
  message?: string;
  i18n?: ApiErrorBody["i18n"];
  output?: string;
  mac?: string;
  broadcast?: string;
  error?: string;
}

export interface BatchPowerResult {
  success: boolean;
  results: {
    id: string;
    ok: boolean;
    error?: string;
    skipped?: boolean;
    mac?: string;
    broadcast?: string;
  }[];
}

/** Mac node runtime control. Never treats a non-ready state as success. */
async function runtimeControlFetch(path: string, opts?: RequestInit): Promise<RuntimeControlView> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      ...opts,
      headers: {
        ...(opts?.body ? { "Content-Type": "application/json" } : {}),
        ...authHeaders(),
        ...(opts?.headers as Record<string, string> | undefined),
      },
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : "runtime control request failed";
    return { state: "unavailable", reason, serving: null, targets: [], error: reason, transportError: true };
  }
  let body: Partial<RuntimeControlView>;
  try {
    body = await res.json();
    if (!body || typeof body !== "object") throw new Error("invalid runtime control response");
  } catch {
    const reason = "Runtime control response was unreadable; checking operation status";
    return { state: "unavailable", reason, serving: null, targets: [], error: reason, transportError: true };
  }
  if (body.state === "ready" || body.state === "unavailable" || body.state === "denied") {
    return {
      state: body.state,
      reason: body.reason ?? body.error ?? null,
      serving: body.serving ?? null,
      targets: Array.isArray(body.targets) ? body.targets : [],
      error: body.error ?? null,
      output: body.output ?? null,
      ok: body.ok,
      authorized: body.authorized,
      busy: body.busy,
      operation: body.operation,
    };
  }
  const reason = body.error || body.reason || `HTTP ${res.status}`;
  if (res.status === 403) {
    return { state: "denied", reason, serving: body.serving ?? null, targets: body.targets ?? [], error: reason };
  }
  return { state: "unavailable", reason, serving: null, targets: [], error: reason, ...(res.ok ? { transportError: true } : {}) };
}

export function fetchRuntimeControl(id: string): Promise<RuntimeControlView> {
  return runtimeControlFetch(`/api/sparks/${encodeURIComponent(id)}/runtime-control`);
}

export function startMacRuntime(id: string, runtime: string, model?: string): Promise<RuntimeControlView> {
  return runtimeControlFetch(`/api/sparks/${encodeURIComponent(id)}/runtime-control/start`, {
    method: "POST",
    body: JSON.stringify({ runtime, model: model ?? null }),
  });
}

export function stopMacRuntime(id: string, runtime: string): Promise<RuntimeControlView> {
  return runtimeControlFetch(`/api/sparks/${encodeURIComponent(id)}/runtime-control/stop`, {
    method: "POST",
    body: JSON.stringify({ runtime }),
  });
}

/** Gracefully shut down a single Spark (host script: spark-shutdown). */
export function shutdownSpark(id: string): Promise<PowerResult> {
  return apiFetch(`/api/sparks/${id}/shutdown`, { method: "POST" });
}

/** Send a Wake-on-LAN magic packet to a single Spark. */
export function wakeSpark(id: string): Promise<PowerResult> {
  return apiFetch(`/api/sparks/${id}/wake`, { method: "POST" });
}

/** Shut down Sparks that are currently online. */
export function shutdownAllSparks(): Promise<BatchPowerResult> {
  return apiFetch("/api/sparks/shutdown-all", { method: "POST" });
}

/** Send WoL to all registered Sparks that have a MAC configured. */
export function wakeAllSparks(): Promise<BatchPowerResult> {
  return apiFetch("/api/sparks/wake-all", { method: "POST" });
}

// ─── GPU clock cap (Spark units) ─────────────────────────
export function fetchGpuClock(id: string): Promise<GpuClockStatus> {
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/gpu-clock`);
}

/** Command to paste into a terminal on the unit itself: asks for the sudo password there. */
export function fetchGpuClockCommand(
  id: string,
  q: { action: "apply"; maxMHz: number; persist: boolean } | { action: "reset" }
): Promise<{ command: string }> {
  const params = new URLSearchParams({ action: q.action });
  if (q.action === "apply") {
    params.set("maxMHz", String(q.maxMHz));
    params.set("persist", q.persist ? "1" : "0");
  }
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/gpu-clock/command?${params}`);
}

/** Cap the GPU graphics clock now; `persist` also installs the boot hook this unit can take. */
export function setGpuClock(
  id: string,
  body: { maxMHz: number; minMHz?: number; persist: boolean; sudoPassword?: string }
): Promise<{ success: boolean; capMHz: number; persist: boolean; persistKind: GpuClockPersistKind }> {
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/gpu-clock`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

/** Remove the cap and its boot hook. */
export function resetGpuClock(id: string, sudoPassword?: string): Promise<{ success: boolean }> {
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/gpu-clock`, {
    method: "DELETE",
    ...(sudoPassword ? { body: JSON.stringify({ sudoPassword }) } : {}),
  });
}

/** POST /api/sparks/gpu-clock-all: cap (or, with reset, clear) the cap on every Spark. */
export function setFleetGpuClock(maxMHz: number, persist = false): Promise<{ success: boolean; applied: number; results: FleetGpuClockResult[] }> {
  return apiFetch("/api/sparks/gpu-clock-all", {
    method: "POST",
    body: JSON.stringify({ maxMHz, persist }),
  });
}

export function resetFleetGpuClock(): Promise<{ success: boolean; applied: number; results: FleetGpuClockResult[] }> {
  return apiFetch("/api/sparks/gpu-clock-all", {
    method: "POST",
    body: JSON.stringify({ reset: true }),
  });
}

// ─── GPU power limit (dedicated GPU hosts) ───────────────
export function fetchGpuPower(id: string): Promise<GpuPowerStatus> {
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/gpu-power`);
}

/** Set the listed cards' power limits now; `persist` writes the boot service, false removes it. */
export function setGpuPower(
  id: string,
  body: { limits: { uuid: string; watts: number }[]; persist: boolean; sudoPassword?: string }
): Promise<{ success: boolean; limits: { uuid: string; watts: number; index: number | null }[]; persist: boolean }> {
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/gpu-power`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

// ─── Storage Manager (Spark units) ───────────────────────
const storageUrl = (id: string, rest = "") => `/api/sparks/${encodeURIComponent(id)}/storage${rest}`;

/** Forget the sudo password the dashboard remembers for this Spark's account. */
export function forgetStorageSudo(id: string): Promise<{ success: boolean; forgotten: boolean }> {
  return apiFetch(storageUrl(id, "/sudo-password"), { method: "DELETE" });
}

export function fetchStorageStatus(id: string): Promise<StorageStatus> {
  return apiFetch(storageUrl(id));
}

/** The folders directly inside `path` on the Spark (read-only), for choosing a folder by clicking. */
export function fetchStorageFolders(id: string, path: string): Promise<StorageFolders> {
  return apiFetch(storageUrl(id, `/folders?path=${encodeURIComponent(path)}`));
}

/** How the dashboard reaches the Spark and which features that allows (probed once, cached by the server). */
export function fetchStorageContext(id: string): Promise<StorageContext> {
  return apiFetch(storageUrl(id, "/context"));
}

/** Remove agent junk: what coding agents left behind on the unit, with a smart guess per item (read-only). */
export function fetchAgentJunk(id: string): Promise<AgentJunkResult> {
  return apiFetch(storageUrl(id, "/agent-junk"));
}

/** The latest scan job and, when it changed since `since`, the scan result. */
export function fetchStorageScan(id: string, since?: number): Promise<StorageScanSnapshot> {
  return apiFetch(storageUrl(id, since ? `/scan?since=${since}` : "/scan"));
}

export function startStorageScan(id: string, body: StorageScanRequest): Promise<{ job: StorageScanJob }> {
  return apiFetch(storageUrl(id, "/scan"), { method: "POST", body: JSON.stringify(body) });
}

/**
 * Stop the scan on the Spark. Answers at once with the job "stopping"; the outcome follows in `job.stop`, and
 * the Spark stays busy until it is confirmed. 409 `not-cancellable` for a scan run through sudo.
 */
export function cancelStorageScan(id: string): Promise<{ job: StorageScanJob | null }> {
  return apiFetch(storageUrl(id, "/scan"), { method: "DELETE" });
}

/** Permanently delete a file or folder on the unit. */
export function deleteStoragePath(id: string, body: StorageElevation & { path: string }): Promise<{ success: boolean; path: string }> {
  return apiFetch(storageUrl(id, "/delete"), { method: "POST", body: JSON.stringify(body) });
}

/**
 * The delete advisor: what the Spark and the dashboard know about these paths before they are deleted (programs or
 * containers using them, git work, keys, recent changes, references, same-name-and-size items on other Sparks).
 * Read-only. `signal` stops waiting (the dialog closed or gave up).
 */
export function adviseStorageDelete(id: string, paths: string[], signal?: AbortSignal): Promise<StorageAdvice> {
  return apiFetch(storageUrl(id, "/advise"), { method: "POST", body: JSON.stringify({ paths }), signal });
}

/**
 * Delete several files and folders on the unit, one after another under one busy lock. Every path is checked
 * first (one that may not be deleted refuses the whole request). Answers at once with the job; follow it with
 * `fetchStorageDeleteMany`.
 */
export function startStorageDeleteMany(id: string, body: StorageElevation & { paths: string[] }): Promise<{ job: StorageBulkDeleteJob }> {
  return apiFetch(storageUrl(id, "/delete-many"), { method: "POST", body: JSON.stringify(body) });
}

/** A bulk delete by id (404 once it is no longer the latest), or without an id the latest one on the Spark (or null). */
export function fetchStorageDeleteMany(id: string, jobId?: string): Promise<{ job: StorageBulkDeleteJob | null }> {
  return apiFetch(storageUrl(id, jobId ? `/delete-many/${encodeURIComponent(jobId)}` : "/delete-many"));
}

/** Deletes that were staged on the Spark and never finished ("Needs attention"). */
export function fetchStorageQuarantine(id: string): Promise<{ items: StorageQuarantineItem[] }> {
  return apiFetch(storageUrl(id, "/quarantine"));
}

/**
 * Put a Needs-attention item back where it was (never replacing anything), delete it for good, or `forget` a
 * record whose item is no longer staged (refused with `payload-present` when something is staged there).
 */
export function resolveStorageQuarantine(id: string, qid: string, action: "restore" | "delete" | "forget", body: StorageElevation = {}): Promise<StorageQuarantineResult> {
  return apiFetch(storageUrl(id, `/quarantine/${encodeURIComponent(qid)}/${action}`), { method: "POST", body: JSON.stringify(body) });
}

/** Allow deleting folders as administrator on this Spark: the owner confirms the account is trusted like root. */
export function acknowledgeElevatedDelete(id: string, user: string | null): Promise<{ success: boolean; ack: StorageElevatedDeleteAck }> {
  return apiFetch(storageUrl(id, "/elevated-delete-ack"), { method: "POST", body: JSON.stringify({ confirm: true, ...(user ? { user } : {}) }) });
}

/** Turn that off again. */
export function revokeElevatedDelete(id: string): Promise<{ success: boolean; revoked: boolean }> {
  return apiFetch(storageUrl(id, "/elevated-delete-ack"), { method: "DELETE" });
}

/** `light`: only images and containers, without Docker's slow disk-use totals. */
export function fetchDockerStorage(id: string, body: StorageElevation & { light?: boolean } = {}): Promise<DockerStorage> {
  return apiFetch(storageUrl(id, "/docker"), { method: "POST", body: JSON.stringify(body) });
}

export function removeDockerContainers(id: string, body: StorageElevation & { ids: string[] }): Promise<DockerRemoveResult> {
  return apiFetch(storageUrl(id, "/docker/remove-containers"), { method: "POST", body: JSON.stringify(body) });
}

export function removeDockerImages(id: string, body: StorageElevation & { ids: string[] }): Promise<DockerRemoveResult> {
  return apiFetch(storageUrl(id, "/docker/remove-images"), { method: "POST", body: JSON.stringify(body) });
}

/** Clear Docker's unused build cache last used more than `olderThanDays` (1 to 365) days ago, on the daemon's own builder. */
export function pruneDockerBuilderCache(id: string, body: StorageElevation & { olderThanDays: number }): Promise<DockerBuilderPruneResult> {
  return apiFetch(storageUrl(id, "/docker/prune-builder-cache"), { method: "POST", body: JSON.stringify(body) });
}

// ─── Hermes update preview ───────────────────────────────
/** Per-Spark update preview (release + pending commits + resolved view). */
export function fetchHermesUpdates(id: string): Promise<HermesUpdatesResponse> {
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/hermes/updates`);
}

// ─── Health ───────────────────────────────────────────────
/** Server health and auth posture (bind host, authMode). */
export function fetchHealth(): Promise<HealthResponse> {
  return apiFetch("/api/health");
}

/** The server's cached comparison with upstream `main`; silent when it cannot check. */
export function fetchUpdateStatus(): Promise<UpdateStatus> {
  return apiFetch("/api/update-status");
}

// ─── Global settings ──────────────────────────────────────
export function fetchSettings(): Promise<Settings> {
  return apiFetch("/api/settings");
}

export function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  return apiFetch("/api/settings", {
    method: "PUT",
    body: JSON.stringify(patch),
  });
}

// ─── Alert notifications ─────────────────────────────────
export function fetchAlerts(): Promise<AlertsResponse> {
  return apiFetch("/api/alerts");
}

export function fetchAlertsConfig(): Promise<AlertsConfig> {
  return apiFetch("/api/alerts/config");
}

export function updateAlertsConfig(update: AlertsConfigUpdate): Promise<AlertsConfig> {
  return apiFetch("/api/alerts/config", {
    method: "PUT",
    body: JSON.stringify(update),
  });
}

/**
 * Send one test message. With `channel`, the unsaved draft is tested (a masked
 * URL resolves against `channelId` on the server).
 */
export function testAlertChannel(channelId: string | undefined, channel?: AlertChannel): Promise<AlertTestResult> {
  return apiFetch("/api/alerts/test", {
    method: "POST",
    body: JSON.stringify({ channelId, channel }),
  });
}

// ─── LLM launchers (register a directory, run its start.sh / stop.sh) ───
const launchersBase = (sparkId: string) => `/api/sparks/${encodeURIComponent(sparkId)}/llm-launchers`;

/** List a Spark's registered models. `withStatus` adds one SSH round trip for running/stopped. */
export function fetchLaunchers(sparkId: string, withStatus = false): Promise<LauncherListResponse> {
  return apiFetch(`${launchersBase(sparkId)}${withStatus ? "?status=1" : ""}`);
}

export function addLauncher(sparkId: string, input: LlmLauncherInput): Promise<{ launcher: LlmLauncher }> {
  return apiFetch(launchersBase(sparkId), { method: "POST", body: JSON.stringify(input) });
}

export function updateLauncher(
  sparkId: string,
  launcherId: string,
  input: Partial<LlmLauncherInput>
): Promise<{ launcher: LlmLauncher }> {
  return apiFetch(`${launchersBase(sparkId)}/${encodeURIComponent(launcherId)}`, {
    method: "PUT",
    body: JSON.stringify(input),
  });
}

/** Save the order of a Spark's model list (the full list of launcher ids, first to last). */
export function reorderLaunchers(sparkId: string, order: string[]): Promise<{ launchers: LlmLauncher[] }> {
  return apiFetch(`${launchersBase(sparkId)}/order`, { method: "PUT", body: JSON.stringify({ order }) });
}

export function removeLauncher(sparkId: string, launcherId: string): Promise<{ success: boolean }> {
  return apiFetch(`${launchersBase(sparkId)}/${encodeURIComponent(launcherId)}`, { method: "DELETE" });
}

/** Start the model's start.sh, run its stop.sh, or re-open its running output. Returns the job to follow. */
export function runLauncher(sparkId: string, launcherId: string, action: LauncherAction): Promise<{ job: LauncherJob }> {
  return apiFetch(`${launchersBase(sparkId)}/${encodeURIComponent(launcherId)}/${action}`, { method: "POST" });
}

/** Lines of a job after `since` (a sequence number), plus the unfinished last line. */
export function readLauncherJob(sparkId: string, jobId: string, since = 0): Promise<LauncherJobRead> {
  return apiFetch(`${launchersBase(sparkId)}/jobs/${encodeURIComponent(jobId)}?since=${since}`);
}

/** Stop watching the active job. A start script keeps running on the Spark. */
export function cancelLauncherJob(sparkId: string): Promise<{ success: boolean }> {
  return apiFetch(`${launchersBase(sparkId)}/jobs/active`, { method: "DELETE" });
}

/**
 * "Discover on this Spark": scan the dashboard's own unit for launchable model
 * folders, ollama weights and HF-cache repos (server caches the scan 15 s).
 */
export function discoverModels(): Promise<ModelDiscoveryResponse> {
  return apiFetch("/api/model-launcher/discover");
}

// ─── Tool Eval ───────────────────────────────────────────
import type {
  ToolEvalInstallRead,
  ToolEvalJob,
  ToolEvalPreviewResponse,
  ToolEvalProbeResponse,
  ToolEvalRun,
  ToolEvalRunList,
  ToolEvalRunRequest,
  ToolEvalSpec,
  ToolEvalStatus,
  ToolEvalUpdateCheck,
  ToolEvalStreamRead,
} from "./types";
import { ToolEvalApiError } from "./types";

const teBase = (sparkId: string) => `/api/sparks/${encodeURIComponent(sparkId)}/tool-eval`;

/** Like apiFetch, but keeps the status code, the `errors[]` list and the busy job of a failed response. */
async function teFetch<T>(path: string, opts?: RequestInit): Promise<T> {
  const headers: Record<string, string> = { ...authHeaders() };
  if (opts?.body) headers["Content-Type"] = "application/json";
  const res = await fetch(`${BASE}${path}`, { ...opts, headers: { ...headers, ...(opts?.headers as Record<string, string> | undefined) } });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}) as Record<string, unknown>);
    throw new ToolEvalApiError(
      (typeof body.error === "string" && body.error) || res.statusText || `HTTP ${res.status}`,
      res.status,
      Array.isArray(body.errors) ? body.errors.filter((e: unknown): e is string => typeof e === "string") : [],
      (body.active as ToolEvalJob | undefined) ?? null
    );
  }
  return res.json();
}

const post = (body?: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body ?? {}) });

export function fetchToolEvalSpec(): Promise<ToolEvalSpec> {
  return teFetch("/api/tool-eval/spec");
}

export function fetchToolEvalStatus(sparkId: string): Promise<ToolEvalStatus> {
  return teFetch(`${teBase(sparkId)}/status`);
}

export function fetchToolEvalUpdateCheck(sparkId: string): Promise<ToolEvalUpdateCheck> {
  return teFetch(`${teBase(sparkId)}/update-check`);
}

export function fetchToolEvalInstallCommand(sparkId: string, extras: string[], upgrade: boolean): Promise<{ command: string }> {
  const q = new URLSearchParams({ extras: extras.join(",") });
  if (upgrade) q.set("upgrade", "1");
  return teFetch(`${teBase(sparkId)}/install-command?${q}`);
}

export function startToolEvalInstall(sparkId: string, extras: string[], upgrade: boolean): Promise<{ job: ToolEvalJob; command: string }> {
  return teFetch(`${teBase(sparkId)}/install`, post({ extras, upgrade }));
}

export function readToolEvalInstall(sparkId: string, lineSince: number): Promise<ToolEvalInstallRead> {
  return teFetch(`${teBase(sparkId)}/install/stream?lineSince=${lineSince}`);
}

export function previewToolEval(sparkId: string, req: ToolEvalRunRequest): Promise<ToolEvalPreviewResponse> {
  return teFetch(`${teBase(sparkId)}/preview`, post(req));
}

export function probeToolEval(sparkId: string, options: Record<string, unknown>, port?: number): Promise<ToolEvalProbeResponse> {
  return teFetch(`${teBase(sparkId)}/probe`, post({ options, port }));
}

export function fetchToolEvalRuns(sparkId: string, type?: string): Promise<ToolEvalRunList> {
  return teFetch(`${teBase(sparkId)}/runs${type ? `?type=${encodeURIComponent(type)}` : ""}`);
}

export function startToolEvalRun(sparkId: string, req: ToolEvalRunRequest): Promise<{ run: ToolEvalRun; job: ToolEvalJob }> {
  return teFetch(`${teBase(sparkId)}/runs`, post(req));
}

export function fetchToolEvalRun(sparkId: string, runId: string): Promise<{ run: ToolEvalRun; job: ToolEvalJob | null }> {
  return teFetch(`${teBase(sparkId)}/runs/${encodeURIComponent(runId)}`);
}

export function readToolEvalRun(sparkId: string, runId: string, lineSince = 0, eventSince = 0): Promise<ToolEvalStreamRead> {
  return teFetch(`${teBase(sparkId)}/runs/${encodeURIComponent(runId)}/stream?lineSince=${lineSince}&eventSince=${eventSince}`);
}

export function attachToolEvalRun(sparkId: string, runId: string): Promise<{ job: ToolEvalJob }> {
  return teFetch(`${teBase(sparkId)}/runs/${encodeURIComponent(runId)}/attach`, post());
}

export function stopToolEvalRun(sparkId: string, runId: string): Promise<{ success: boolean; output?: string }> {
  return teFetch(`${teBase(sparkId)}/runs/${encodeURIComponent(runId)}/stop`, post());
}

export function refreshToolEvalRun(sparkId: string, runId: string): Promise<{ state: { state: string; exitCode?: number }; run: ToolEvalRun | null }> {
  return teFetch(`${teBase(sparkId)}/runs/${encodeURIComponent(runId)}/refresh`, post());
}

export function fetchToolEvalResult(sparkId: string, runId: string): Promise<{ run: ToolEvalRun | null; result: unknown }> {
  return teFetch(`${teBase(sparkId)}/runs/${encodeURIComponent(runId)}/result`);
}

export function fetchOccupancyHelpers(): Promise<{ helpers: OccupancyHelper[] }> {
  return apiFetch("/api/occupancy/helpers");
}

export function saveOccupancyHelpers(helpers: OccupancyHelperInput[]): Promise<{ helpers: OccupancyHelper[] }> {
  return apiFetch("/api/occupancy/helpers", { method: "PUT", body: JSON.stringify({ helpers }) });
}

export function deleteOccupancyHelper(id: string): Promise<{ helpers: OccupancyHelper[] }> {
  return apiFetch(`/api/occupancy/helpers/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** Connection check. The response is coverage and a count; it has no session titles. */
export function checkOccupancyHelper(url: string, token = ""): Promise<OccupancyCheck> {
  return apiFetch("/api/occupancy/helpers/check", {
    method: "POST",
    body: JSON.stringify({ url, token }),
  });
}

export function deleteToolEvalRun(sparkId: string, runId: string): Promise<{ success: boolean }> {
  return teFetch(`${teBase(sparkId)}/runs/${encodeURIComponent(runId)}`, { method: "DELETE" });
}

/** Stop watching the live job; a benchmark run keeps going on the Spark. */
export function cancelToolEvalWatch(sparkId: string): Promise<{ success: boolean }> {
  return teFetch(`${teBase(sparkId)}/watch`, { method: "DELETE" });
}

/** Recent GPU history kept by the server (parallel arrays, oldest first; `p` is null where power was unknown). */
export interface GpuHistoryResponse {
  t: number[];
  /** Null where usage / temperature was unknown (e.g. a vendor tool reported no value). */
  u: Array<number | null>;
  c: Array<number | null>;
  p: Array<number | null>;
  /** Per-card series of a multi-GPU host, parallel to `t` (null where the card had no reading). Absent on older servers. */
  gpus?: Array<{ index: number; name: string | null; u: Array<number | null>; c: Array<number | null>; p: Array<number | null> }>;
}

export function getGpuHistory(sparkId: string, windowMs: number): Promise<GpuHistoryResponse> {
  return apiFetch<GpuHistoryResponse>(`/api/sparks/${encodeURIComponent(sparkId)}/gpu-history?windowMs=${Math.round(windowMs)}`);
}

/** The 48 h / 30 d unit history (Settings → Metrics history; `{ enabled: false }` while off). */
export function getUnitHistory(
  sparkId: string,
  range: MetricsHistoryRange,
  withCounts = false
): Promise<MetricsHistoryResponse> {
  const counts = withCounts ? "&counts=1" : "";
  return apiFetch<MetricsHistoryResponse>(
    `/api/sparks/${encodeURIComponent(sparkId)}/history?range=${range}${counts}`
  );
}

/** Queue/knee/cache insights for one LLM endpoint (`{ enabled: false }` while metrics history is off). */
export function getLlmInsights(
  sparkId: string,
  port: number,
  range: MetricsHistoryRange
): Promise<LlmInsightsResponse> {
  const params = new URLSearchParams({ port: String(port), range });
  return apiFetch<LlmInsightsResponse>(
    `/api/sparks/${encodeURIComponent(sparkId)}/llm/insights?${params.toString()}`
  );
}

/** Install the pinned spark-attic release after explicit user confirmation. */
export function installSparkAttic(id: string, sudoPassword?: string): Promise<{ success: boolean }> {
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/attic/install`, { method: "POST", body: JSON.stringify({ confirm: true, stopDesktopConfirmed: true, ...(sudoPassword ? { sudoPassword } : {}) }) });
}

export function fetchAtticInstallFlags(id: string): Promise<{ passwordAllowed: boolean; plainPasswordAllowed: boolean }> {
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/attic/install`);
}

export function fetchAtticInstallStatus(id: string): Promise<{ installed: boolean | null }> {
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/attic/status`);
}

// ─── SparkBreeze fan controller & optional GB10 efficiency caps ───
export function fetchSparkBreezeInstallFlags(
  id: string
): Promise<{ passwordAllowed: boolean; plainPasswordAllowed: boolean }> {
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/sparkbreeze/install`);
}

export function fetchSparkBreezeStatus(id: string): Promise<{
  supported: boolean;
  reason?: string;
  installed: boolean | null;
  status: SparkBreezeMetrics | null;
  passwordAllowed: boolean;
  plainPasswordAllowed: boolean;
}> {
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/sparkbreeze/status`);
}

export function installSparkBreeze(
  id: string,
  opts: { sudoPassword?: string; mokPassword?: string } = {}
): Promise<{ success: boolean; mode: "live" | "mok-staged"; mokFingerprint: string | null }> {
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/sparkbreeze/install`, {
    method: "POST",
    body: JSON.stringify({
      confirm: true,
      ...(opts.sudoPassword ? { sudoPassword: opts.sudoPassword } : {}),
      ...(opts.mokPassword ? { mokPassword: opts.mokPassword } : {}),
    }),
  });
}

export function controlSparkBreezeService(
  id: string,
  action: "start" | "stop" | "restart",
  sudoPassword?: string
): Promise<{ success: boolean; state: string }> {
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/sparkbreeze/service`, {
    method: "POST",
    body: JSON.stringify({ action, ...(sudoPassword ? { sudoPassword } : {}) }),
  });
}

export function applySparkBreezeClockCaps(
  id: string,
  opts: { persist?: boolean; sudoPassword?: string } = {}
): Promise<{ success: boolean; applied: boolean; persist: boolean }> {
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/sparkbreeze/clock-caps`, {
    method: "PUT",
    body: JSON.stringify({
      persist: Boolean(opts.persist),
      ...(opts.sudoPassword ? { sudoPassword: opts.sudoPassword } : {}),
    }),
  });
}

export function resetSparkBreezeClockCaps(
  id: string,
  sudoPassword?: string
): Promise<{ success: boolean; applied: boolean; persist: boolean }> {
  return apiFetch(`/api/sparks/${encodeURIComponent(id)}/sparkbreeze/clock-caps`, {
    method: "DELETE",
    ...(sudoPassword ? { body: JSON.stringify({ sudoPassword }) } : {}),
  });
}
