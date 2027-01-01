/**
 * LlmProbe — probes an LLM server on port 8888, auto-detects backend,
 * computes live tokens/sec (generation + prefill).
 *
 * Ported from legacy `probeLlamaServerType` and `_getLlamaMetricsFor`.
 */
import { LLM_PROBE_TIMEOUT_MS } from "../config.js";
import { classifyHostScope } from "../validate.js";
import { llmProbeHost } from "./llmHost.js";
import { openSshLlmTunnel } from "./llmTunnel.js";
import { applyThinkingFlags } from "./LlmStreaming.js";
import { createRequestWindow, vllmRequestCounters } from "./requestWindow.js";

const FAIL_RESET_THRESHOLD = 3;
/** Direct failures in a row before the probe tries an SSH tunnel to the unit's loopback. */
const TUNNEL_AFTER_FAILURES = 2;
/** Failures in a row through the tunnel before it is dropped and the direct path retried. */
const TUNNEL_DROP_AFTER_FAILURES = 5;
const TUNNEL_RETRY_MIN_MS = 60_000;
const TUNNEL_RETRY_MAX_MS = 15 * 60_000;
const REDETECT_INTERVAL_MS = 60_000;
/**
 * Longest gap between two ignis counter reads that still yields a rate. A unit's ports are
 * probed as one round that waits for its slowest port, so a stopped engine on another port
 * that times out stretches every round to about 10 s; the delta over the real elapsed time
 * is still the true average rate, and a 10 s cut-off would discard nearly every sample.
 */
const IGNIS_MAX_SAMPLE_GAP_SEC = 30;
/** ds41-fast: longest gap between two reads that still yields a rate (same reason as ignis). */
const DS41_MAX_SAMPLE_GAP_SEC = 30;
/** ds41-fast: prefill rates cover the requests that got their first token this recently. */
const DS41_PREFILL_WINDOW_MS = 60_000;
/** How long a vLLM `/version` answer is reused before it is asked for again. */
const ENGINE_VERSION_TTL_MS = 10 * 60_000;
/**
 * How long a completed-request llama.cpp/halogen rate stays published after the engine goes
 * idle. Those engines advance their token counters only when a request finishes, so the
 * instantaneous delta is zero for every poll in between; publishing that zero made the decode
 * tile flicker to 0 under constant load. The last measured rate is held while the engine
 * reports work in flight and decays to 0 after this many idle seconds.
 */
const LLAMA_CPP_RATE_HOLD_SEC = 15;

// ─── Stream-sample (engines without gauges, e.g. Pico) ────
// An engine that publishes no counters offers no honest live rate. When the
// operator opts in (Settings → stream-sample), the probe measures decode by
// sending one tiny streamed completion and timing its own tokens — the same
// first-visible-token → last-visible-token window the decode bench uses.
// It is a probe of the engine, not a reading of other clients' traffic.
/** Minimum spacing between samples; a failed or slow sample also waits this out. */
const STREAM_SAMPLE_MIN_INTERVAL_MS = 15_000;
/** Small but not tiny: a fast engine batches several tokens per flush, and a
    two-token reply has no measurable first→last window. 128 tokens is about a
    second of decode on the engines this targets — negligible at a 15 s spacing. */
const STREAM_SAMPLE_MAX_TOKENS = 128;
/** A stalled sample is abandoned, not allowed to hang the poll. */
const STREAM_SAMPLE_TIMEOUT_MS = 12_000;
const STREAM_SAMPLE_PROMPT =
  "Count from 1 to 60, with each number separated by a single space. Output only the numbers.";
/**
 * TensorFold prefill rates are the computed (and the cached) tokens of the requests that finished in the
 * last minute divided by their prefill seconds. One poll window holds one to a few requests, and a request
 * that restores a 100k-token cached prompt and computes 80 new tokens spends seconds in "prefill" while
 * computing almost nothing, so a rate per poll window swings between 30 and 1,800 tok/s on the same engine.
 */
const TENSORFOLD_PREFILL_WINDOW_MS = 60_000;
/**
 * TensorFold's cached-prompt counter, by precedence. Upstream
 * (ashhart/TensorFold) publishes `prompt_tokens_cached_total`; a build whose
 * prompt-cache tier comes from a recipe patch rather than upstream publishes
 * `prompt_cache_cached_tokens` instead; older builds only carry vLLM's
 * prefix-cache hits. All three are token-granular lifetime counters.
 */
const TENSORFOLD_CACHED_PROMPT_COUNTERS = [
  "prompt_tokens_cached_total",
  "prompt_cache_cached_tokens",
  "prefix_cache_hits_total",
];
/** owned_by values that are exactly an engine's own name (each is also its backend type). */
const OWNED_BY_ENGINES = new Set(["locals", "splash", "tensorfold", "ds4", "ds41", "sglang", "exl3", "rexl3", "q27", "freetoken", "radiance", "ninfer", "ignis", "infernix", "basalt", "dgpp", "llama-swap", "strata", "lemonade"]);
/** Current SGLang names first. Deprecated aliases still work but log a warning per hit. */
const SGLANG_SERVER_INFO_PATHS = ["/server_info", "/get_server_info"];
const SGLANG_MODEL_INFO_PATHS = ["/model_info", "/get_model_info"];
const LMSTUDIO_MODELS_PATH = "/api/v0/models";
const LMSTUDIO_PROBE_TIMEOUT_MS = 8000;
const OLLAMA_TAGS_PATH = "/api/tags";
/**
 * Fields a genuine SGLang /server_info|/get_server_info payload carries. Some
 * servers (LM Studio) answer 200 with a JSON body on EVERY path, so "is it an
 * object" is not enough to classify — require SGLang-shaped fields.
 */
const SGLANG_INFO_FIELDS = [
  "context_length",
  "max_total_tokens",
  "max_req_input_len",
  "max_total_num_tokens",
  "max_running_requests",
  "total_input_tokens",
  "total_output_tokens",
  "total_cached_tokens",
  "model_path",
  "tokenizer_path",
  "load_format",
];
/**
 * SGLang's last_gen_throughput is a sticky gauge (holds last decode rate when
 * idle). Only treat it as live after we observe a change between polls, and
 * expire back to 0 if it stops changing.
 */
const SGLANG_STICKY_TPS_LIVE_MS = 6_000;

/**
 * Prefer a short model id when the server returns a Hugging Face hub cache path.
 * e.g. /root/.cache/huggingface/hub/models--org--Name/snapshots/<hash>
 *   → org/Name
 * @param {unknown} id
 * @returns {string | null}
 */
export function normalizeModelId(id) {
  if (id == null) return null;
  const s = String(id).trim();
  if (!s) return null;

  const hub = s.match(/(?:^|\/)models--([^/]+?)(?:\/snapshots\/[^/]+)?\/?$/);
  if (hub) return hub[1].replace(/--/g, "/");

  const mid = s.match(/models--([^/]+)\/snapshots\//);
  if (mid) return mid[1].replace(/--/g, "/");

  return s;
}

/**
 * Port of a llama-swap `/running` entry's `proxy` when the engine listens on the same machine as
 * llama-swap (plain http on loopback), else null: an engine elsewhere is not this unit's to probe.
 * @param {unknown} proxy
 * @returns {number | null}
 */
export function llamaSwapEnginePort(proxy) {
  let url;
  try {
    url = new URL(String(proxy));
  } catch {
    return null;
  }
  if (url.protocol !== "http:") return null;
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return null;
  return Number(url.port) || null;
}

/** True when `id` looks like a Hugging Face hub cache directory (models--org--name). */
export function isHfHubCachePath(id) {
  if (id == null) return false;
  return /(?:^|\/)models--[^/]+/.test(String(id));
}

/**
 * Set modelId (always normalized) and modelPath (omit HF hub cache paths —
 * they duplicate the short id and clutter the LLM panel).
 * @param {unknown} raw
 */
function applyModelRef(probe, raw) {
  if (raw == null || raw === "") return;
  const s = String(raw);
  probe.modelId = normalizeModelId(s);
  probe.modelPath = isHfHubCachePath(s) ? null : s;
}

export class LlmProbe {
  constructor(spark, port = 8888, options = {}) {
    this.spark = spark;
    this.port = port;
    /** Tokens observed in sparkDash's own active benchmark or Showcase on this port. */
    this._liveDecodeTps = typeof options.liveDecodeTps === "function" ? options.liveDecodeTps : null;
    /** Opt-in (Settings): stream-sample engines that publish no gauges. */
    this._streamSampleEnabled = typeof options.streamSampleEnabled === "function" ? options.streamSampleEnabled : null;
    /** True while a bench, showcase or model launch owns the unit — samples pause. */
    this._streamSampleBlocked = typeof options.streamSampleBlocked === "function" ? options.streamSampleBlocked : null;
    this._streamSampleMinIntervalMs = Number.isFinite(options.streamSampleMinIntervalMs)
      ? options.streamSampleMinIntervalMs
      : STREAM_SAMPLE_MIN_INTERVAL_MS;
    this._streamSampleMaxTokens = Number.isFinite(options.streamSampleMaxTokens)
      ? options.streamSampleMaxTokens
      : STREAM_SAMPLE_MAX_TOKENS;
    /** Replaceable clock so tests can make the token window deterministic. */
    this._streamSampleNow = typeof options.now === "function" ? options.now : Date.now;
    this._streamSampleLastAt = 0;
    this._streamSampleBusy = false;
    /** The unit's own address; baseUrl switches to a local forward when only SSH reaches the engine. */
    this._directBase = `http://${llmProbeHost(spark)}:${port}`;
    this.baseUrl = this._directBase;
    /** @type {{ port: number, close: () => void } | null} */
    this._tunnel = null;
    this._tunnelRetryAt = 0;
    this._tunnelBackoffMs = TUNNEL_RETRY_MIN_MS;
    this._tunnelOpening = false;
    /** Replaceable in tests. */
    this._openTunnel = openSshLlmTunnel;
    /** Probe of the engine behind a llama-swap on this port (see _probeLlamaSwap); null otherwise. */
    this._engineProbe = null;
    /** Builds that probe; replaceable in tests. */
    this._newEngineProbe = (enginePort) =>
      new LlmProbe(this.spark, enginePort, {
        ...options,
        // A bench or Showcase runs against this (llama-swap) port, not the engine's.
        liveDecodeTps: this._liveDecodeTps ? () => this._liveDecodeTps(this.port) : undefined,
        // The engine probe never follows another llama-swap: two whose /running point at each
        // other would otherwise build probes without end.
        nestedEngine: true,
      });
    /** True for the probe of the engine behind a llama-swap. */
    this._nestedEngine = options.nestedEngine === true;

    // State
    this.backendType = null; // 'vllm' | 'llama.cpp' | 'sglang' | 'lmstudio' | 'ollama' | 'ds4' | 'exl3' | 'rexl3' | 'q27' | 'tensorfold' | 'ninfer' | 'freetoken' | 'radiance' | 'strata' | 'flare' | 'pico' | 'basalt' | 'llama-swap' | null
    this.serverIsOpenAI = null; // true = OpenAI-compatible
    /** Whether /v1/models (or /slots) answered without credentials. null = unknown. */
    this.authOpen = null;
    this.stepId = 0;
    this.modelId = null;
    this.modelPath = null;
    this.models = [];
    this.installedModels = null;
    /** Engine version reported by vLLM's GET /version; null until read. */
    this.engineVersion = null;
    this._engineVersionAt = 0;
    this.contextLength = null;
    this.gpuMemoryUtilization = null;
    this.slotsActive = 0;
    this.slotsTotal = 0;
    this.generationTps = 0;
    this.prefillTps = 0;
    this.decodeActive = false;
    this.generationTpsSource = null;
    /** Live cached-prefill tok/s when the backend splits kinds (ds4 / llama.cpp / sglang). null otherwise. */
    this.cachedPrefillTps = null;
    /** Live uncached/computed prefill tok/s when split is available. null otherwise. */
    this.uncachedPrefillTps = null;
    this.error = null;

    // Per-slot rate tracking (for llama.cpp native path)
    this.slotState = new Map();
    this._mlxServeLive = null;
    this.lastTokenCounts = { input: 0, output: 0 };
    /** Previous llama.cpp `/metrics` process-time counters, used for exact tok/s. */
    this._llamaCppSeconds = null;
    this._llamaCppRouter = false;
    /** Last measured llama.cpp/halogen decode rate, republished while work is in flight. */
    this._llamaCppLastGenTps = 0;
    /** Last measured llama.cpp/halogen prefill rate, republished while work is in flight. */
    this._llamaCppLastPrefillTps = 0;
    /** Last cached/uncached prefill split, republished while work is in flight. */
    this._llamaCppLastSplit = { cached: 0, uncached: 0 };
    /** Seconds since the last poll that measured a positive token delta. */
    this._llamaCppRateAgeSec = Number.POSITIVE_INFINITY;
    /** True once a real sample has seeded `lastTokenCounts`; a delta before that is a lifetime total. */
    this._tokenCountsSeeded = false;
    /** TensorFold: first /health sample with counters seeds the baseline (lifetime total is not a rate). */
    this._tensorfoldSeeded = false;
    /** Previous TensorFold `prefill_seconds_total`. null until a sample includes it. */
    this._tensorfoldPrefillSeconds = null;
    this._tensorfoldPrevCached = null;
    this._tensorfoldLastPrefill = null;
    /** Previous TensorFold /metrics `generation_tokens_total + generation_tokens_running`. */
    this._tensorfoldPromProduced = null;
    /** Previous ninfer /metrics `ninfer_generation_tokens_total` (cumulative output tokens). */
    this._ninferPrevGen = null;
    /** Previous ninfer prefill window: prompt/cached/computed tokens and the prefill-time histogram sum. */
    this._ninferPrevPrefillSum = null;
    this._ninferPrevPrefillCount = null;
    this._ninferPrevPrompt = null;
    this._ninferPrevCached = null;
    this._ninferPrevComputed = null;
    /** Per-model completion counters and phases already sampled live. */
    this._basaltWindows = new Map();
    this.completedDecodeTps = null;
    this.completedPrefillTps = null;
    /** Previous rexl3 /metrics `rexl3_completion_tokens_total` (cumulative output tokens). */
    this._rexl3PrevGen = null;
    /** Previous rexl3 prefill-window counters: cached and computed prefill tokens. */
    this._rexl3PrevCached = null;
    this._rexl3PrevComputed = null;
    /** Per-model Lemonade Prometheus baselines and monotonic session accumulators (#444). */
    this._lemonadePrev = new Map();
    this._lemonadeTotals = { output: 0, prompt: 0, computed: 0, cached: 0 };
    this._lemonadeSeeded = false;
    this._sglangModelInfoCache = null;
    this._sglangServerInfoCache = null;
    /**
     * Average decode tok/s of ONE stream (TensorFold): 1 / mean seconds per
     * output token over the last poll window, from the server's own TPOT
     * histogram. null when the backend reports no such histogram; held (not
     * zeroed) across a window in which no request finished, because the
     * histogram only updates on completion.
     */
    this.perStreamTps = null;
    /** Previous `tensorfold:request_time_per_output_token_seconds` _count / _sum. */
    this._tensorfoldTpotCount = null;
    this._tensorfoldTpotSum = null;
    /**
     * Completed-window prefill tok/s: Δprompt tokens / Δprefill seconds,
     * including cache credit and explicitly labelled effective.
     * Not a live or individual-request rate;
     * null before measurement and after 20 seconds without a valid update.
     */
    this.perStreamPrefillTps = null;
    /** When the last SANITY-PASSING prefill measurement was taken (hold expires after 20 s). */
    this._tensorfoldPrefillMeasuredAt = null;
    this.prefillTpsSource = null;
    /** Previous prompt_tokens_total / prefill histogram _sum / _count for the /metrics prefill window. */
    this._tensorfoldPromptTokens = null;
    this._tensorfoldPrefillSum = null;
    this._tensorfoldPrefillCount = null;
    /** Previous cached-prompt counter (clamped to its scrape's prompt total); null when the build publishes none. */
    this._tensorfoldCachedTokens = null;
    /** Finished-request windows of the last TENSORFOLD_PREFILL_WINDOW_MS: [{ computed, cached, sec, at }]. */
    this._tensorfoldPrefillWindow = [];
    this._tensorfoldSplitSeen = false;
    this.prefillActive = false;
    /** Previous prefill counters by kind; null until first labeled sample. */
    this.lastPrefillKinds = null;
    /** Previous by-source computed prompt tokens; null until first labeled sample. */
    this.lastPromptCompute = null;
    /** Previous per-request prefill totals (count / seconds / computed / cached). */
    this._lastPrefillTotals = null;
    /** When the last per-request prefill completion was seen (hold expires after 20 s). */
    this._vllmPrefillCompletedAt = null;
    /** Seconds the oldest running request has been open; null when idle. */
    this.inFlightSeconds = null;
    this._runningSince = null;
    /** Previous vLLM TTFT histogram `_sum` (seconds). null until first sample. */
    this.lastTtftSum = null;
    /** Previous vLLM TTFT histogram `_count` (requests). null until first sample. */
    this.lastTtftCount = null;
    /** Previous `vllm:iteration_tokens_total_sum` (engine-step tokens). */
    this.lastIterSum = null;
    this.lastRadianceSteps = null;
    this.lastProbeTime = 0;

    // Cumulative total output tokens (generation) as reported by the LLM server
    this.totalOutputTokens = 0;
    /** Cumulative total prompt (prefill) tokens as reported by the LLM server. */
    this.totalPromptTokens = null;
    /**
     * Cumulative cached (prefix-cache served) prompt tokens, when the backend
     * reports the split. Subset of totalPromptTokens (for ds4/q27 the raw
     * prefill counter is computed-only, so prompt = computed + cached).
     */
    this.totalCachedTokens = null;
    /**
     * Which counter totalCachedTokens was read from, when a backend can switch
     * between counters of different scale (SGLang: "sglang:request",
     * "sglang:realtime", "sglang:server-info"). The token ledger re-baselines
     * the cached counter instead of crediting the jump when it changes (#448).
     * null for backends with a single cached counter.
     */
    this.totalCachedTokensSource = null;
    /**
     * TensorFold live prompt-position gauge (`tensorfold:prefill_progress_tokens`):
     * tokens of the prompt currently being prefilled. null when the build does not
     * publish it or the last full /metrics scrape failed.
     */
    this.prefillProgressTokens = null;
    /**
     * TensorFold live generation position: `generation_tokens_total` plus the
     * nonnegative `generation_tokens_running`. null when unavailable.
     */
    this.generationProgressTokens = null;

    // vLLM inference metrics from /metrics (null when not vLLM / missing series)
    // Metric names follow stock vLLM Prometheus exposition (versions may differ).
    this.kvCacheUsage = null; // 0–1 fraction
    this.kvPoolUsage = null;
    /**
     * What `kvCacheUsage` is a share of, for the backends that also report `kvCacheTokens`:
     * "pool" when it is the used fraction of that pool (vLLM, FreeToken, Basalt), so ratio × pool is
     * the pool's used tokens; "stream" for TensorFold, whose ratio is one stream's cache over
     * that stream's own context window (#348). null for every other backend.
     */
    this.kvCacheUsageBasis = null;
    /**
     * TensorFold's own cache observation (`/health.live.cache`), kept as a distinct group:
     * { status, pool, promptState, ... }. Null when the endpoint is not a TensorFold engine,
     * `status: "unavailable"` when a TensorFold engine does not publish the group (old build).
     * The per-stream `kvCacheUsage` above is never used to fill it.
     * @type {object | null}
     */
    this.cache = null;
    /** TensorFold multi-rank topology, per-node disk tiers and pair health. @type {object | null} */
    this.cluster = null;
    /** TensorFold TTFT/latency histogram buckets for window quantiles. @type {object | null} */
    this.cacheHistograms = null;
    /**
     * Allocated KV-cache pool, tokens. vLLM `cache_config_info`; TensorFold
     * `kv_shard_parts × kv_shard_part_rows` (the engine's own shard math, #348).
     */
    this.kvCacheTokens = null;
    /**
     * Free tokens in that pool. vLLM derives it from the pool usage; TensorFold
     * sums `kv_shard_part_free` (rows nothing holds, kept prompt states
     * included — the per-stream usage ratio never derives a pool figure).
     */
    this.kvCacheTokensAvailable = null;
    /** Allocated KV-cache pool, bytes. */
    this.kvCacheMemoryBytes = null;
    /** Engine KV cache pool size in GB (SGLang only). null when not reported. */
    this.kvCacheGb = null;
    /** Engine model weights resident in GPU memory, GB (SGLang only). null when not reported. */
    this.weightsGb = null;
    this.requestsRunning = null;
    this.requestsWaiting = null;
    this.ttftP95Seconds = null;
    /** Live recent-window mean TTFT (seconds) from histogram sum/count deltas. null when unavailable. */
    this.ttftSeconds = null;
    this.preemptionsTotal = null; // cumulative counter
    /** Prefix cache hit rate 0–1 (hits/queries). */
    this.prefixCacheHitRate = null;
    /** End-to-end request latency p95 (seconds). */
    this.e2eP95Seconds = null;
    /** Inter-token latency p95 (seconds). */
    this.itlP95Seconds = null;
    /** Speculative/MTP acceptance rate 0–1 (accepted/drafted). */
    this.mtpAcceptanceRate = null;

    /** Finished requests/s and 24 h ok/failed counts (requestWindow.js); null when the engine has no request counter. */
    this._requestWindow = createRequestWindow();
    // Raw cumulative counters; the history sampler differences them per bucket.
    this.prefillSecondsTotal = null;
    this.prefillCountTotal = null;
    this.decodeSecondsTotal = null;
    this.decodeCountTotal = null;
    this.ttftSecondsTotal = null;
    this.ttftCountTotal = null;
    this.latencySecondsTotal = null;
    this.latencyCountTotal = null;
    this.tpotSecondsTotal = null;
    this.tpotCountTotal = null;
    this.requestStats = null;
    this.decodeRoundsTotal = null;
    this.prefixCacheQueriesTotal = null;
    this.prefixCacheHitsTotal = null;
    this.mtpDraftedTotal = null;
    this.mtpAcceptedTotal = null;
    this.deviceMemoryBytes = null;
    this.deviceMemoryPeakBytes = null;
    this.clientDisconnectionsTotal = null;
    /** Mean request latency from the cumulative latency histogram. */
    this.requestLatencySeconds = null;
    /** P95 prefill/decode request time from the same histograms. */
    this.prefillP95Seconds = null;
    this.decodeP95Seconds = null;
    /**
     * False when the engine answered but this poll's stats could not be read (an error status, or a body with no
     * counters). The rates are then unknown, not zero: history, Prometheus and the UI leave them out.
     */
    this.measurementValid = true;
    /** Why the last poll's stats were unreadable; null while they are readable. */
    this.measurementError = null;
    /** The next stats sample only re-seeds the counter baselines (set when a read failed). */
    this._seedNext = false;
    /** Locals: the last sample's per-engine counters; null until one is read. */
    this._localsBase = null;
    /** Splash: the last scrape's decode and prefill counters; null until one is read. */
    this._splashBase = null;
    /** ignis: the last scrape's emitted-token counter; null until one is read. */
    this._ignisBase = null;
    /** ds41-fast: the last scrape's counters, and the prefill groups not yet expired. */
    this._ds41Base = null;
    this._ds41Prefill = null;
    /** Previous `infernix_prefill_tokens_total`, the baseline for the windowed prefill rate. */
    this.lastComputedPrefill = null;

    this._consecutiveFailures = 0;
    this._lastDetectAt = 0;
    /** @type {{ value: number, liveUntil: number } | null} */
    this._sglangStickyTps = null;
    /** Latest gen_throughput from /v1/loads, if that payload carried one. */
    this._sglangLoadGenTps = null;
    /** Whether this poll's /server_info carried total_input/output_tokens. */
    this._sglangTotalsPolled = false;
    /**
     * Series that seeded `lastTokenCounts` — "server_info" or "prometheus".
     * They count the same work under different names, so a hand-off re-seeds
     * the baseline instead of differencing across the two.
     * @type {"server_info" | "prometheus" | null}
     */
    this._sglangTokenSource = null;
    this._sglangModelInfoCache = null;
    this._sglangServerInfoCache = null;
  }

  /**
   * Prefill is a short burst; decode then runs with Δprompt=0.
   * Keep the last real prefill rate while the engine is still in-flight, then 0.
   * @param {number} rate
   * @param {boolean} inflight
   */
  _setPrefillTps(rate, inflight) {
    const rounded = Math.max(0, Math.round(rate * 100) / 100);
    if (rounded > 0) this.prefillTps = rounded;
    else if (!inflight) this.prefillTps = 0;
  }

  /**
   * Live cached vs computed prefill tok/s from cumulative counters.
   * First sample seeds the baseline (0 tok/s). Missing either side clears the split.
   * @param {number|null|undefined} cachedCount
   * @param {number|null|undefined} computedCount
   * @param {number} dtSec
   */
  _setPrefillSplitRates(cachedCount, computedCount, dtSec) {
    if (cachedCount == null || computedCount == null || !Number.isFinite(cachedCount) || !Number.isFinite(computedCount)) {
      this.cachedPrefillTps = null;
      this.uncachedPrefillTps = null;
      this.lastPrefillKinds = null;
      return;
    }
    const total = cachedCount + computedCount;
    this.prefixCacheHitRate =
      total > 0 ? Math.round((cachedCount / total) * 10000) / 10000 : null;
    if (this.lastPrefillKinds == null) {
      this.lastPrefillKinds = { cached: cachedCount, computed: computedCount };
      this.cachedPrefillTps = 0;
      this.uncachedPrefillTps = 0;
      return;
    }
    if (dtSec > 0 && dtSec < 10) {
      const dCached = cachedCount - this.lastPrefillKinds.cached;
      const dComputed = computedCount - this.lastPrefillKinds.computed;
      this.cachedPrefillTps = Math.max(0, Math.round((dCached / dtSec) * 100) / 100);
      this.uncachedPrefillTps = Math.max(0, Math.round((dComputed / dtSec) * 100) / 100);
    }
    this.lastPrefillKinds = { cached: cachedCount, computed: computedCount };
  }

  /**
   * Cumulative token counters only become a rate once a previous poll has seeded them.
   * The first read after start/reset — or the first one after a failed `/metrics` read,
   * which advances the probe clock without applying anything — must seed instead of
   * dividing a lifetime total by one interval (#326). Returns whether the baseline
   * predates this poll; call it exactly where a sample writes `lastTokenCounts`.
   */
  _seedTokenCounts() {
    const seeded = this._tokenCountsSeeded === true;
    this._tokenCountsSeeded = true;
    return seeded;
  }

  /** Update probe port (and host from spark). Resets detection when the target changes. */
  setPort(port) {
    const next = Number(port);
    const prevUrl = this._directBase;
    if (Number.isInteger(next) && next >= 1 && next <= 65535) {
      this.port = next;
    }
    this._directBase = `http://${llmProbeHost(this.spark)}:${this.port}`;
    if (this._directBase !== prevUrl) {
      this._closeTunnel();
      this._tunnelRetryAt = 0;
      this._tunnelBackoffMs = TUNNEL_RETRY_MIN_MS;
      this.baseUrl = this._directBase;
      this._resetDetection();
      this._lastDetectAt = 0;
      this._consecutiveFailures = 0;
    }
  }

  /** Probe the LLM server and return a snapshot. */
  async probe() {
    const snap = await this._probeOnce();
    // Only SSH may reach the engine (its port is not exposed): after repeated direct
    // failures, forward a local port through the unit's SSH login and probe that.
    if (!snap.available && (await this._maybeOpenTunnel())) return this._probeOnce();
    this._maybeDropTunnel();
    return snap;
  }

  async _probeOnce() {
    this.completedDecodeTps = null;
    this.completedPrefillTps = null;
    this.measurementValid = true;
    this.measurementError = null;
    this.decodeActive = false;
    this.generationTpsSource = null;
    this.prefillActive = false;
    if (this.backendType === "strata") this._clearStrataRates();
    try {
      const redetectTtl =
        this.serverIsOpenAI !== null &&
        this.backendType != null &&
        this.backendType !== "vllm" &&
        this._lastDetectAt > 0 &&
        this._consecutiveFailures === 0
          ? ENGINE_VERSION_TTL_MS
          : REDETECT_INTERVAL_MS;
      const shouldDetect =
        this.serverIsOpenAI === null ||
        Date.now() - this._lastDetectAt > redetectTtl;

      if (shouldDetect) {
        await this._detectServerType();
        this._lastDetectAt = Date.now();
      }

      if (this.backendType === "llama-swap") {
        const snap = await this._probeLlamaSwap();
        this._noteSuccess();
        return snap;
      } else if (this.serverIsOpenAI === false) {
        const snap = await this._probeLlamaCpp();
        this._noteSuccess();
        return snap;
      } else if (this.serverIsOpenAI === true) {
        const snap = await this._probeOpenAICompatible();
        this._noteSuccess();
        return snap;
      } else {
        this._noteFailure("LLM server not reachable");
        return this._defaultLlm();
      }
    } catch (err) {
      this._basaltWindows.clear();
      this._noteFailure(err.message);
      return this._defaultLlm();
    }
  }

  /** True when this unit can be reached over SSH but the engine's own address may not be. */
  _canTunnel() {
    const spark = this.spark;
    return Boolean(
      spark &&
        !spark.isLocal &&
        !spark.llmHost && // a pinned llmHost is a different machine: never tunnel to the SSH host's loopback
        spark.platform !== "windows" &&
        spark.ssh?.host &&
        !this._tunnel &&
        !this._tunnelOpening
    );
  }

  async _maybeOpenTunnel() {
    if (this._consecutiveFailures < TUNNEL_AFTER_FAILURES) return false;
    if (!this._canTunnel() || Date.now() < this._tunnelRetryAt) return false;
    this._tunnelOpening = true;
    try {
      const tunnel = await this._openTunnel(this.spark, this.port);
      this._tunnel = tunnel;
      this.baseUrl = `http://127.0.0.1:${tunnel.port}`;
      this._resetDetection();
      this._lastDetectAt = 0;
      this._consecutiveFailures = 0;
      return true;
    } catch {
      this._scheduleTunnelRetry();
      return false;
    } finally {
      this._tunnelOpening = false;
    }
  }

  /** Through the tunnel and still failing (engine down, or the tunnel died): fall back to direct. */
  _maybeDropTunnel() {
    if (this._tunnel && this._consecutiveFailures >= TUNNEL_DROP_AFTER_FAILURES) {
      this._closeTunnel();
      this._scheduleTunnelRetry();
      this.baseUrl = this._directBase;
      this._resetDetection();
      this._lastDetectAt = 0;
      this._consecutiveFailures = 0;
    }
  }

  _scheduleTunnelRetry() {
    this._tunnelRetryAt = Date.now() + this._tunnelBackoffMs;
    this._tunnelBackoffMs = Math.min(this._tunnelBackoffMs * 2, TUNNEL_RETRY_MAX_MS);
  }

  _closeTunnel() {
    const tunnel = this._tunnel;
    this._tunnel = null;
    try {
      tunnel?.close();
    } catch {
      /* already gone */
    }
  }

  /** Release the SSH forward (monitor stopped, port removed). */
  dispose() {
    this._closeTunnel();
    this._dropEngineProbe();
    this.baseUrl = this._directBase;
  }

  _noteSuccess() {
    this._consecutiveFailures = 0;
    if (this._tunnel) this._tunnelBackoffMs = TUNNEL_RETRY_MIN_MS;
    this.error = null;
  }

  _noteFailure(message) {
    this._mlxServeLive = null;
    this.models = [];
    this.installedModels = null;
    this.error = message;
    this._consecutiveFailures += 1;
    if (this._consecutiveFailures >= FAIL_RESET_THRESHOLD) {
      this._resetDetection();
    }
    // Whatever the engine counted while it could not be reached must not read as one interval's rate.
    this._seedNext = true;
  }

  /**
   * Clear the cumulative counters that only a full /metrics scrape refreshes.
   * A scrape that answers without one of them must report unknown, not repeat
   * the previous poll's value.
   */
  _clearCumulativeCounters() {
    this.prefillSecondsTotal = null;
    this.prefillCountTotal = null;
    this.decodeSecondsTotal = null;
    this.decodeCountTotal = null;
    this.ttftSecondsTotal = null;
    this.ttftCountTotal = null;
    this.latencySecondsTotal = null;
    this.latencyCountTotal = null;
    this.tpotSecondsTotal = null;
    this.tpotCountTotal = null;
    this.requestStats = null;
    this.decodeRoundsTotal = null;
    this.prefixCacheQueriesTotal = null;
    this.prefixCacheHitsTotal = null;
    this.mtpDraftedTotal = null;
    this.mtpAcceptedTotal = null;
    this.deviceMemoryBytes = null;
    this.deviceMemoryPeakBytes = null;
    this.clientDisconnectionsTotal = null;
    this.requestLatencySeconds = null;
    this.prefillP95Seconds = null;
    this.decodeP95Seconds = null;
  }

  _resetDetection() {
    this._dropEngineProbe();
    this.serverIsOpenAI = null;
    this.backendType = null;
    this.authOpen = null;
    this.modelId = null;
    this.modelPath = null;
    this.models = [];
    this.installedModels = null;
    this.engineVersion = null;
    this._engineVersionAt = 0;
    this.generationTps = 0;
    this.prefillTps = 0;
    this.decodeActive = false;
    this.generationTpsSource = null;
    this.cachedPrefillTps = null;
    this.uncachedPrefillTps = null;
    this.contextLength = null;
    this.gpuMemoryUtilization = null;
    this.slotsActive = 0;
    this.slotsTotal = 0;
    this.totalOutputTokens = 0;
    this.totalPromptTokens = null;
    this.totalCachedTokens = null;
    this.totalCachedTokensSource = null;
    this.prefillProgressTokens = null;
    this.generationProgressTokens = null;
    this.kvCacheUsage = null;
    this.kvPoolUsage = null;
    this.cache = null;
    this.cluster = null;
    this.cacheHistograms = null;
    this._clearEngineMemory();
    this.requestsRunning = null;
    this.requestsWaiting = null;
    this.ttftP95Seconds = null;
    this.ttftSeconds = null;
    this.preemptionsTotal = null;
    this.prefixCacheHitRate = null;
    this.e2eP95Seconds = null;
    this.itlP95Seconds = null;
    this.mtpAcceptanceRate = null;
    this.prefillSecondsTotal = null;
    this.prefillCountTotal = null;
    this.decodeSecondsTotal = null;
    this.decodeCountTotal = null;
    this.ttftSecondsTotal = null;
    this.ttftCountTotal = null;
    this.latencySecondsTotal = null;
    this.latencyCountTotal = null;
    this.tpotSecondsTotal = null;
    this.tpotCountTotal = null;
    this.requestStats = null;
    this.decodeRoundsTotal = null;
    this.prefixCacheQueriesTotal = null;
    this.prefixCacheHitsTotal = null;
    this.mtpDraftedTotal = null;
    this.mtpAcceptedTotal = null;
    this.deviceMemoryBytes = null;
    this.deviceMemoryPeakBytes = null;
    this.clientDisconnectionsTotal = null;
    this.requestLatencySeconds = null;
    this.prefillP95Seconds = null;
    this.decodeP95Seconds = null;
    this.measurementValid = true;
    this.measurementError = null;
    this._seedNext = false;
    this._localsBase = null;
    this._splashBase = null;
    this._ignisBase = null;
    this._ds41Base = null;
    this._ds41Prefill = null;
    /** Previous `infernix_prefill_tokens_total`, the baseline for the windowed prefill rate. */
    this.lastComputedPrefill = null;
    this.slotState.clear();
    this._mlxServeLive = null;
    this.lastTokenCounts = { input: 0, output: 0 };
    this._llamaCppSeconds = null;
    this._llamaCppRouter = false;
    this._llamaCppLastGenTps = 0;
    this._llamaCppLastPrefillTps = 0;
    this._llamaCppLastSplit = { cached: 0, uncached: 0 };
    this._llamaCppRateAgeSec = Number.POSITIVE_INFINITY;
    // The counters restart from zero, so the next poll may only seed them. The
    // per-backend `dtSec < 10` guards cover the poll whose clock is still zero;
    // `_tokenCountsSeeded` covers the poll after a failed read, which advances the
    // clock without applying anything — that is how lifetime totals used to be
    // reported as one interval's worth of tokens (#326).
    this.lastProbeTime = 0;
    this._tokenCountsSeeded = false;
    this._tensorfoldSeeded = false;
    this._tensorfoldPrefillSeconds = null;
    this._tensorfoldPrevCached = null;
    this._tensorfoldLastPrefill = null;
    this._tensorfoldPromProduced = null;
    this._ninferPrevGen = null;
    this._ninferPrevPrefillSum = null;
    this._ninferPrevPrefillCount = null;
    this._ninferPrevPrompt = null;
    this._ninferPrevCached = null;
    this._ninferPrevComputed = null;
    this._basaltWindows = new Map();
    this.completedDecodeTps = null;
    this.completedPrefillTps = null;
    this._rexl3PrevGen = null;
    this._rexl3PrevCached = null;
    this._rexl3PrevComputed = null;
    this._lemonadePrev = new Map();
    this._lemonadeTotals = { output: 0, prompt: 0, computed: 0, cached: 0 };
    this._lemonadeSeeded = false;
    this._sglangModelInfoCache = null;
    this._sglangServerInfoCache = null;
    this.perStreamTps = null;
    this._tensorfoldTpotCount = null;
    this._tensorfoldTpotSum = null;
    this.perStreamPrefillTps = null;
    this._tensorfoldPrefillMeasuredAt = null;
    this.prefillTpsSource = null;
    this._tensorfoldPromptTokens = null;
    this._tensorfoldPrefillSum = null;
    this._tensorfoldPrefillCount = null;
    this._tensorfoldCachedTokens = null;
    this._tensorfoldPrefillWindow = [];
    this._tensorfoldSplitSeen = false;
    this.prefillActive = false;
    this.lastPrefillKinds = null;
    this.lastPromptCompute = null;
    this._lastPrefillTotals = null;
    this.inFlightSeconds = null;
    this._runningSince = null;
    this.lastTtftSum = null;
    this.lastTtftCount = null;
    this.lastIterSum = null;
    this.lastRadianceSteps = null;
    this._sglangStickyTps = null;
    this._sglangLoadGenTps = null;
  }

  /** Note auth from an HTTP status on an unauthenticated probe request. */
  _noteAuthStatus(status) {
    if (status >= 200 && status < 300) {
      this.authOpen = true;
      return "ok";
    }
    if (status === 401 || status === 403) {
      this.authOpen = false;
      return "auth";
    }
    return "other";
  }

  // ─── Server type detection ───────────────────────────────
  async _detectServerType() {
    // Strata deliberately provides llama.cpp-shaped /slots, but those slots
    // omit its live decode counters. Check the explicit fingerprint first.
    // Include "vllm" so a transient /health failure cannot strand a Strata or
    // Maya server behind a stale vLLM label.
    if (this.backendType == null || this.backendType === "llama.cpp" || this.backendType === "strata" || this.backendType === "vllm") {
      let otherServer = false;
      try {
        const healthRes = await this._fetch(`${this.baseUrl}/health`);
        if (healthRes.ok) {
          let health = await healthRes.json();
          const isPlain = (v) => v != null && typeof v === "object" && !Array.isArray(v);
          let mayaShape = false;
          let fingerprintRead = false;
          if (isPlain(health) && health.service === undefined &&
            health.status === "ok" && health.max_context != null) {
            mayaShape = true;
            try {
              const statusRes = await this._fetch(`${this.baseUrl}/v1/status`);
              if (statusRes.ok) {
                const st = await statusRes.json();
                fingerprintRead = isPlain(st);
                if (isPlain(st) && st.service) health = st;
              }
            } catch {}
          }
          if (health?.service === "strata" || health?.service === "maya") {
            this.serverIsOpenAI = true;
            this.backendType = "strata";
            const serving = health?.concurrency?.serving;
            this._strataStatusCapacity =
              typeof serving === "number" && Number.isFinite(serving) && serving > 0
                ? Math.round(serving)
                : null;
            return;
          }
          // Basalt (serve.server) names itself on its /health card, which stays open
          // while /v1/models and /slots are key-protected: the fingerprint is the
          // only detection signal when no API key is configured for the port.
          if (health?.service === "basalt") {
            this.serverIsOpenAI = true;
            this.backendType = "basalt";
            return;
          }
          otherServer = isPlain(health) &&
            !(mayaShape && !fingerprintRead && health.service === undefined);
        }
      } catch { /* continue with the other backend signatures */ }
      // A transient health failure must not demote a known Strata to its
      // compatibility shim. Repeated actual probe failures reset detection.
      if (this.backendType === "strata") {
        if (!otherServer) return;
        this.backendType = null;
        this._strataStatusCapacity = null;
      }
    }
    // Skip the llama.cpp /slots probe once we've positively identified an
    // OpenAI-compatible backend. vLLM / sglang / ds4-server have no /slots,
    // so re-probing it on every re-detect cycle just spams 404s in the
    // backend's access log (#15). Still probe /slots on first contact, when
    // the type is unknown, or when the backend was previously llama.cpp.
    if (
      this.backendType !== "vllm" &&
      this.backendType !== "sglang" &&
      this.backendType !== "lmstudio" &&
      this.backendType !== "ollama" &&
      this.backendType !== "ds4" &&
      this.backendType !== "ds41" &&
      this.backendType !== "exl3" &&
      this.backendType !== "rexl3" &&
      this.backendType !== "q27" &&
      this.backendType !== "locals" &&
      this.backendType !== "splash" &&
      this.backendType !== "tensorfold" &&
      this.backendType !== "freetoken" &&
      this.backendType !== "radiance" &&
      this.backendType !== "flare" &&
      this.backendType !== "pico" &&
      this.backendType !== "ignis" &&
      this.backendType !== "infernix" &&
      this.backendType !== "basalt" &&
      this.backendType !== "dgpp" &&
      this.backendType !== "llama-swap" &&
      this.backendType !== "lemonade"
    ) {
      const slotUrl = `${this.baseUrl}/slots`;
      try {
        const slotRes = await this._fetch(slotUrl);
        const auth = this._noteAuthStatus(slotRes.status);
        if (auth === "ok") {
          const slots = await slotRes.json();
          if (Array.isArray(slots)) {
            this.serverIsOpenAI = false;
            this.backendType = "llama.cpp";
            return;
          }
        } else if (auth === "auth") {
          // Authenticated llama.cpp — treat as protected OpenAI-style for posture
          this.serverIsOpenAI = false;
          this.backendType = "llama.cpp";
          return;
        }
      } catch {}
    }

    // Try OpenAI-compatible (vLLM, SGLang, or ds4-server)
    try {
      const modelRes = await this._fetch(`${this.baseUrl}/v1/models`);
      const auth = this._noteAuthStatus(modelRes.status);
      if (auth === "ok" || auth === "auth") {
        this.serverIsOpenAI = true;
        let owned = null;
        let flareCard = false;
        let llamaRouter = false;
        if (auth === "ok") {
          try {
            const modelsData = await modelRes.json();
            const records = Array.isArray(modelsData?.data) ? modelsData.data : [];
            owned = records.find((model) => typeof model?.id === "string" && model.id.trim().length > 0)?.owned_by;
            flareCard = LlmProbe._modelsLookLikeFlare(records);
            llamaRouter = records.some((model) => typeof model?.status?.value === "string");
          } catch {
            /* body optional for detection */
          }
        }
        // llama-server's OpenAI card says owned_by "llamacpp"; its tok/s lives in /slots,
        // so don't let a first contact that missed /slots lock it in as vLLM.
        if (typeof owned === "string" && /^llama\.?cpp$/i.test(owned)) {
          this.serverIsOpenAI = false;
          this.backendType = "llama.cpp";
          if (llamaRouter) this._llamaCppRouter = true;
          return;
        }
        this.backendType = await this._classifyOpenAIBackend(owned, flareCard);
        return;
      }
    } catch {}

    this.serverIsOpenAI = null;
    this.backendType = null;
  }

  /**
   * Classify an OpenAI-compatible server: LM Studio, Ollama, ds4, SGLang,
   * EXL3, rexl3, q27, TensorFold, FreeToken, Flare, Pico, or vLLM (default).
   * @param {unknown} ownedBy
   * @param {boolean} [flareCard] `/v1/models` carried Flare's `flare` object (its
   *   `owned_by` is the generic "local", so the card shape is the signal)
   * @returns {Promise<"lmstudio" | "ollama" | "ds4" | "sglang" | "exl3" | "rexl3" | "q27" | "tensorfold" | "freetoken" | "radiance" | "flare" | "pico" | "basalt" | "vllm">}
   */
  async _classifyOpenAIBackend(ownedBy, flareCard = false) {
    // An owned_by that is exactly an engine's own name is classified from the card alone: detection
    // re-runs every minute, and probing LM Studio's or Ollama's paths on it logs a 404 each time.
    // Substrings stay behind the probes below (Ollama's owned_by is a model namespace).
    if (typeof ownedBy === "string" && OWNED_BY_ENGINES.has(ownedBy.toLowerCase())) {
      return /** @type {any} */ (ownedBy.toLowerCase());
    }
    // Exactly "mlx-serve" is an engine naming itself, so it belongs with OWNED_BY_ENGINES above
    // and ahead of every probe — it cannot go in that set, which returns the name as the backend,
    // because mlx-serve serves vLLM-format /metrics and is read by the vLLM reader. Behind the
    // LM Studio probe it would both log a 404 a minute and, on the compatibility proxy this is
    // about (200 + JSON on every path), be misclassified as LM Studio before ever being reached.
    if (typeof ownedBy === "string" && /^mlx-serve$/i.test(ownedBy)) return "vllm";
    // Pico names its model namespace rather than itself: the DeepSeek-on-GB10 card reads
    // owned_by "dsgb10". Like mlx-serve above it cannot ride OWNED_BY_ENGINES (which returns
    // the name as the backend), and it must not reach the LM Studio/Ollama probes: detection
    // re-runs every minute and a Pico would log a 404 each time. The match is exact — a
    // substring would reach into other engines' namespaces.
    if (typeof ownedBy === "string" && /^dsgb10$/i.test(ownedBy)) return "pico";
    // LM Studio first: it answers 200 + JSON on every path, so the heuristic
    // probes below (notably SGLang's /server_info) would misfire on it.
    if (await this._probeIsLmStudio()) return "lmstudio";
    // Ollama second: its native /api/tags contract is unique among engines. Locals
    // (Generated-Computers/Locals) also answers /api/tags, so it must not reach this
    // probe; its exact `owned_by: "locals"` is in OWNED_BY_ENGINES above.
    if (await this._probeIsOllama()) return "ollama";
    if (flareCard) return "flare";
    if (typeof ownedBy === "string") {
      if (/ds4/i.test(ownedBy)) return "ds4";
      if (/sglang/i.test(ownedBy)) return "sglang";
      if (/exl3/i.test(ownedBy)) return "exl3";
      // q27's /v1/models reports owned_by: "q27" (signalnine/q27 engine).
      if (/q27/i.test(ownedBy)) return "q27";
      // Splash (incoai/splash) reports owned_by: "splash" and serves its own splash_* /metrics.
      if (/splash/i.test(ownedBy)) return "splash";
      // TensorFold (ashhart/TensorFold) reports owned_by: "tensorfold" on both MLX and CUDA servers.
      if (/tensorfold/i.test(ownedBy)) return "tensorfold";
      // ninfer reports owned_by: "ninfer" and serves ninfer_* Prometheus series on /metrics.
      if (/ninfer/i.test(ownedBy)) return "ninfer";
      // ignis (gpillon/ignis) reports owned_by: "ignis" and serves ignis_* series on /ui/metrics.
      if (/^ignis$/i.test(ownedBy)) return "ignis";
      // infernix reports owned_by: "infernix" and serves its own infernix_* series on /metrics.
      if (/^infernix$/i.test(ownedBy)) return "infernix";
      // basalt (serve.server) reports owned_by: "basalt" on every model card.
      if (/^basalt$/i.test(ownedBy)) return "basalt";
      // DGPP (HawkBearPig/dgpp) reports owned_by: "dgpp" and serves dgpp_* series on /metrics/prometheus.
      if (/^dgpp$/i.test(ownedBy)) return "dgpp";
      // FreeToken reports owned_by: "FreeToken".
      if (/freetoken/i.test(ownedBy)) return "freetoken";
      // Radiance (native RDNA engine) reports owned_by: "radiance" and serves vLLM-format /metrics.
      if (/radiance/i.test(ownedBy)) return "radiance";
      // Ollama's OpenAI-compat /v1/models may report its own name.
      if (/^ollama$/i.test(ownedBy)) return "ollama";
    }
    if (await this._probeIsDs4()) return "ds4";
    if (await this._probeIsSglang()) return "sglang";
    if (await this._probeIsExl3()) return "exl3";
    if (await this._probeIsQ27()) return "q27";
    if (await this._probeIsFlare()) return "flare";
    if (await this._probeIsFreeToken()) return "freetoken";
    return "vllm";
  }

  /**
   * True when `/v1/stats` matches FreeToken's throughput + lifetime token contract.
   * A bare JSON object is not enough.
   */
  async _probeIsFreeToken() {
    try {
      const res = await this._fetch(`${this.baseUrl}/v1/stats`);
      if (!res.ok) return false;
      const data = await res.json().catch(() => null);
      return LlmProbe._statsLookLikeFreeToken(data);
    } catch {
      return false;
    }
  }

  /** @param {unknown} data */
  static _statsLookLikeFreeToken(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return false;
    const throughput = data.throughput;
    const requests = data.requests;
    if (!throughput || typeof throughput !== "object" || Array.isArray(throughput)) return false;
    if (!requests || typeof requests !== "object" || Array.isArray(requests)) return false;
    return (
      Number.isFinite(Number(throughput.decode_tps)) &&
      Number.isFinite(Number(throughput.prefill_tps)) &&
      Number.isFinite(Number(requests.prompt_tokens_total)) &&
      Number.isFinite(Number(requests.completion_tokens_total))
    );
  }

  /**
   * True when EXL3 `tools/serve_openai.py` /health exposes backend + token totals.
   * Distinguishes from vLLM's /health (no `busy` + `completion_tokens_total`).
   */
  async _probeIsExl3() {
    try {
      const res = await this._fetch(`${this.baseUrl}/health`);
      if (!res.ok) return false;
      const data = await res.json().catch(() => null);
      return LlmProbe._healthLooksLikeExl3(data);
    } catch {
      return false;
    }
  }

  /** @param {unknown} data */
  static _healthLooksLikeExl3(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return false;
    if (data.backend === "exl3") return true;
    // tools/serve_openai.py: { ok, busy } even before token counters existed.
    return data.ok === true && typeof data.busy === "boolean";
  }

  /**
   * First successful SGLang JSON from `paths` (current name, then deprecated alias).
   * @param {string[]} paths
   * @returns {Promise<object|null>}
   */
  async _fetchSglangJson(paths) {
    for (const path of paths) {
      try {
        const res = await this._fetch(`${this.baseUrl}${path}`);
        if (!res.ok) continue;
        const data = await res.json().catch(() => null);
        if (data && typeof data === "object" && !Array.isArray(data)) return data;
      } catch {
        /* try next */
      }
    }
    return null;
  }

  /** True when SGLang native server-info endpoints respond. */
  async _probeIsSglang() {
    const sgData = await this._fetchSglangJson(SGLANG_SERVER_INFO_PATHS);
    if (sgData == null) return false;
    // Some catch-all servers (LM Studio) answer 200 + {"error": ...} on every
    // path. A real SGLang server-info payload carries SGLang-shaped fields.
    return SGLANG_INFO_FIELDS.some((f) => f in sgData);
  }

  /**
   * True when `/api/v0/models` matches LM Studio's REST contract — model
   * entries with a load `state` (plus publisher/arch/quantization metadata).
   * No other OpenAI-compatible server exposes this shape.
   */
  async _probeIsLmStudio() {
    // LM Studio is a single-threaded server on the probed machine; while it is busy
    // (generating) responses can exceed the normal probe timeout, and a miss silently
    // downgrades the backend label to "vllm", so detection gets a longer budget. One
    // attempt only: a port that hangs on this path must not stall the poll for twice that.
    try {
      const res = await this._fetch(`${this.baseUrl}${LMSTUDIO_MODELS_PATH}`, LMSTUDIO_PROBE_TIMEOUT_MS);
      if (!res.ok) return false;
      const data = await res.json().catch(() => null);
      if (!data || typeof data !== "object" || !Array.isArray(data.data) || data.data.length === 0) {
        return false;
      }
      return data.data.every((m) => m && typeof m === "object" && typeof m.id === "string" && "state" in m);
    } catch {
      return false;
    }
  }

  /**
   * True when `/api/tags` matches Ollama's native contract — a top-level
   * `models` array (even empty). No other engine serves this shape; Ollama
   * 404s unknown paths so the catch-all hazards don't apply, but without a
   * positive probe it would fall through to the "vllm" default label.
   */
  async _probeIsOllama() {
    try {
      const res = await this._fetch(`${this.baseUrl}${OLLAMA_TAGS_PATH}`);
      if (!res.ok) return false;
      const data = await res.json().catch(() => null);
      if (!data || typeof data !== "object" || !Array.isArray(data.models)) return false;
      return data.models.every((m) => m == null || typeof m === "object");
    } catch {
      return false;
    }
  }

  /** True when Prometheus /metrics exposes ds4-server series (ds4-on-spark). */
  async _probeIsDs4() {
    try {
      const res = await this._fetch(`${this.baseUrl}/metrics`);
      if (!res.ok) return false;
      const txt = await res.text();
      return LlmProbe._metricsLookLikeDs4(txt);
    } catch {
      return false;
    }
  }

  /** @param {string} body */
  static _metricsLookLikeDs4(body) {
    return /(?:^|\n)ds4_tokens_decoded_total(?:\{|\s)/m.test(String(body || ""));
  }

  /** True when Prometheus /metrics exposes q27-series (signalnine/q27 engine). */
  async _probeIsQ27() {
    try {
      const res = await this._fetch(`${this.baseUrl}/metrics`);
      if (!res.ok) return false;
      const txt = await res.text();
      return LlmProbe._metricsLookLikeQ27(txt);
    } catch {
      return false;
    }
  }

  /** @param {string} body */
  static _metricsLookLikeQ27(body) {
    return /(?:^|\n)q27_(?:decode_tokens_(?:processed_)?total|requests_total)(?:\{|\s)/m.test(
      String(body || "")
    );
  }

  /**
   * True when a `/v1/models` list carries NVIDIA Flare's model card. Helios
   * reports `owned_by: "local"` and adds a `flare` object with its serving limits.
   * @param {unknown} records
   */
  static _modelsLookLikeFlare(records) {
    if (!Array.isArray(records)) return false;
    return records.some((m) => {
      const f = m?.flare;
      return !!f && typeof f === "object" && !Array.isArray(f) && "max_concurrency" in f && "prefill_chunk_size" in f;
    });
  }

  /** True when Prometheus /metrics exposes Flare (Helios) series. */
  async _probeIsFlare() {
    try {
      const res = await this._fetch(`${this.baseUrl}/metrics`);
      if (!res.ok) return false;
      const txt = await res.text();
      return LlmProbe._metricsLookLikeFlare(txt);
    } catch {
      return false;
    }
  }

  /** @param {string} body */
  static _metricsLookLikeFlare(body) {
    return /(?:^|\n)flare_generated_tokens_total(?:\{|\s)/m.test(String(body || ""));
  }

  /** @param {string} body */
  static _metricsLookLikeSplash(body) {
    return /(?:^|\n)splash_(?:decode_output_tokens_total|requests_submitted_total)(?:\{|\s)/m.test(
      String(body || "")
    );
  }

  /** True when Prometheus /metrics exposes infernix series (the infernix engine). */
  static _metricsLookLikeInfernix(body) {
    return /(?:^|\n)infernix_(?:generation_tokens_total|prompt_tokens_total|requests_running)(?:\{|\s)/m.test(
      String(body || "")
    );
  }

  // ─── llama-swap (mostlygeek/llama-swap) ──────────────────
  /**
   * llama-swap lists every configured model on /v1/models and loads one on demand. Its
   * `/running` names the loaded model and the engine's own address; that engine is probed
   * there by a probe of its own, so its reader (TensorFold, vLLM, …) fills the card. Nothing
   * goes through llama-swap's proxy (`/upstream/<model>/…`), where every poll would reset the
   * model's TTL and could start a model that is not loaded.
   *
   * llama-swap answering is enough for an available card: while nothing is loaded, a model is
   * starting, or its engine is not reachable yet, the card names what llama-swap reports and
   * marks the rates unmeasured. Only the first `/running` entry is shown.
   */
  async _probeLlamaSwap() {
    const res = await this._fetch(`${this.baseUrl}/running`);
    if (this._noteAuthStatus(res.status) === "auth") {
      this._dropEngineProbe();
      return this._getSnapshot();
    }
    if (!res.ok) throw new Error(`llama-swap /running answered ${res.status}`);
    const body = await res.json();
    const run = Array.isArray(body?.running) ? body.running[0] : null;
    const model = typeof run?.model === "string" && run.model.trim() ? run.model.trim() : null;
    if (!model) return this._llamaSwapNameOnly(null, null);
    if (run.state !== "ready") return this._llamaSwapNameOnly(model, `llama-swap: ${model} is ${run.state || "not ready"}`);
    const enginePort = llamaSwapEnginePort(run.proxy);
    if (enginePort == null || enginePort === this.port) {
      return this._llamaSwapNameOnly(model, "llama-swap: the engine is not on this unit's loopback");
    }
    if (this._nestedEngine) {
      return this._llamaSwapNameOnly(model, "llama-swap: an engine behind another llama-swap is not followed");
    }
    if (this._engineProbe?.port !== enginePort) {
      this._dropEngineProbe();
      this._engineProbe = this._newEngineProbe(enginePort);
    }
    // SparkMonitor swaps in an edited spark object without rebuilding its probes.
    this._engineProbe.spark = this.spark;
    this._engineProbe.setPort(enginePort);
    const snap = await this._engineProbe.probe();
    if (!snap.available) {
      return this._llamaSwapNameOnly(model, `llama-swap: the engine of ${model} (port ${enginePort}) is not answering`, false);
    }
    // llama-swap's id is the one clients request; the engine may serve under another name.
    return { ...snap, port: this.port, modelId: model, posture: this._buildPosture() };
  }

  /**
   * Snapshot from llama-swap alone. `unmeasured` names why there are no rates; null means
   * nothing is loaded, which is a measured idle state.
   * @param {string | null} model
   * @param {string | null} unmeasured
   * @param {boolean} [dropEngine=true] keep the engine probe while its tunnel comes up
   */
  _llamaSwapNameOnly(model, unmeasured, dropEngine = true) {
    if (dropEngine) this._dropEngineProbe();
    this.modelId = model;
    this.models = model ? [model] : [];
    if (unmeasured) this._markUnmeasured(unmeasured);
    return this._getSnapshot();
  }

  _dropEngineProbe() {
    this._engineProbe?.dispose();
    this._engineProbe = null;
  }

  // ─── OpenAI-compatible path (vLLM/sglang/ds4) ────────────
  async _probeOpenAICompatible() {
    const now = Date.now();
    const dtSec = (now - this.lastProbeTime) / 1000;
    this.lastProbeTime = now;

    // Model info from /v1/models — 401/403 means protected; other failure = down
    let modelsOk = false;
    let owned = null;
    let flareCard = false;
    let flareInfo = null;
    let servedModelId = null;
    let decodeLanes = null;
    this.models = [];
    this.installedModels = null;
    try {
      const modelsRes = await this._fetch(`${this.baseUrl}/v1/models`);
      const auth = this._noteAuthStatus(modelsRes.status);
      if (auth === "auth") {
        this._basaltWindows.clear();
        return this._getSnapshot();
      }
      if (auth === "ok") {
        modelsOk = true;
        const modelsData = await modelsRes.json();
        const records = Array.isArray(modelsData?.data) ? modelsData.data : [];
        const validModels = records.filter((model) =>
          typeof model?.id === "string" && model.id.trim().length > 0
        );
        this.models = [...new Set(validModels.map((model) => model.id))];
        const model = validModels[0];
        servedModelId = this.models.length > 1
          ? model.id
          : normalizeModelId(model?.id || null);
        this.modelId = servedModelId;
        // Only native enrichment owns modelPath, never the served ID list.
        this.modelPath = null;
        // ds4-server uses context_length; vLLM uses max_model_len
        this.contextLength =
          model?.max_model_len ?? model?.context_length ?? null;
        owned = model?.owned_by;
        if (owned === "basalt" || this.backendType === "basalt") {
          this.slotsTotal = LlmProbe._positiveNumber(model?.basalt?.slots) ?? 0;
        }
        // ignis: concurrent decode lanes of the loaded model (its request slots).
        decodeLanes = LlmProbe._positiveNumber(model?.decode_lanes);
        flareCard = LlmProbe._modelsLookLikeFlare(validModels);
        flareInfo = flareCard ? model.flare : null;
      }
    } catch {}

    if (!modelsOk) {
      throw new Error("OpenAI-compatible /v1/models unreachable");
    }

    // Self-heal backend from owned_by before branching (cheap, no extra HTTP)
    if (flareCard && this.backendType !== "ds4") {
      this.backendType = "flare";
    } else if (typeof owned === "string") {
      // Exact match first: "ds41" contains the substring "ds4" and must not ride that branch.
      if (/^ds41$/i.test(owned)) this.backendType = "ds41";
      else if (/ds4/i.test(owned)) this.backendType = "ds4";
      else if (/sglang/i.test(owned) && this.backendType !== "ds4") {
        this.backendType = "sglang";
      } else if (/^rexl3$/i.test(owned) && this.backendType !== "ds4") {
        // Exact match: "rexl3" contains the substring "exl3" and must not ride that branch.
        this.backendType = "rexl3";
      } else if (/exl3/i.test(owned) && this.backendType !== "ds4") {
        this.backendType = "exl3";
      } else if (/tensorfold/i.test(owned) && this.backendType !== "ds4") {
        this.backendType = "tensorfold";
      } else if (/^dsgb10$/i.test(owned) && this.backendType !== "ds4") {
        this.backendType = "pico";
      } else if (/ninfer/i.test(owned) && this.backendType !== "ds4") {
        this.backendType = "ninfer";
      } else if (/^ignis$/i.test(owned) && this.backendType !== "ds4") {
        this.backendType = "ignis";
      } else if (/^infernix$/i.test(owned) && this.backendType !== "ds4") {
        this.backendType = "infernix";
      } else if (/^basalt$/i.test(owned) && this.backendType !== "ds4") {
        this.backendType = "basalt";
      } else if (/^strata$/i.test(owned) && this.backendType !== "ds4") {
        this.backendType = "strata";
      } else if (/^lemonade$/i.test(owned) && this.backendType !== "ds4") {
        this.backendType = "lemonade";
      } else if (/^dgpp$/i.test(owned) && this.backendType !== "ds4") {
        this.backendType = "dgpp";
      } else if (/freetoken/i.test(owned) && this.backendType !== "ds4") {
        this.backendType = "freetoken";
      } else if (/radiance/i.test(owned) && this.backendType !== "ds4") {
        this.backendType = "radiance";
      }
    }

    if (this.backendType === "strata") {
      const res = await this._fetch(`${this.baseUrl}/metrics`, LLM_PROBE_TIMEOUT_MS, {
        headers: { Accept: "application/json" },
      });
      const auth = this._noteAuthStatus(res.status);
      if (auth === "auth") return this._getSnapshot();
      if (!res.ok) throw new Error("Strata /metrics unreachable");
      const data = await res.json();
      this._applyStrataMetrics(data);
      if (data.live.state === "unloaded") return this._defaultLlm();
      return this._getSnapshot();
    }

    if (this.backendType === "freetoken") {
      // FreeToken reports no engine memory split; never keep another engine's.
      this._clearEngineMemory();
      try {
        const statsRes = await this._fetch(`${this.baseUrl}/v1/stats`);
        // A protected /v1/stats is "needs a key", not "no data".
        this._noteAuthStatus(statsRes.status);
        if (!statsRes.ok) {
          this._clearFreeTokenRates();
        } else {
          const stats = await statsRes.json().catch(() => null);
          this._applyFreeTokenStats(stats);
        }
      } catch {
        this._clearFreeTokenRates();
      }
      return this._getSnapshot();
    }

    // Re-read engine pool sizes every poll so a size never outlives its payload.
    this._clearEngineMemory();

    // ninfer: Prometheus-only engine. /metrics carries cumulative generation tokens,
    // per-pool KV-cache ratios and spec-decode draft/accepted counters per position.
    if (this.backendType === "ninfer") {
      await this._applyNinferMetrics(dtSec);
      return this._getSnapshot();
    }

    // basalt: /metrics answers JSON by default; asked for the openmetrics-text
    // format it serves Prometheus text of its basalt_* series (serve/prometheus.py).
    if (this.backendType === "basalt") {
      try {
        const res = await this._fetch(`${this.baseUrl}/metrics`, LLM_PROBE_TIMEOUT_MS, {
          headers: { Accept: "application/openmetrics-text" },
        });
        this._noteAuthStatus(res.status);
        if (res.ok) this._applyBasaltMetrics(await res.text(), dtSec);
        else this._markUnmeasured(`metrics endpoint answered ${res.status}`);
      } catch {
        this._markUnmeasured("metrics request failed");
      }
      if (this.measurementValid) await this._refreshBasaltVersion();
      return this._getSnapshot();
    }

    // Lemonade (AMD Lemonade Server): implements /api/tags like Ollama, but exposes
    // owned_by "lemonade" and Prometheus lemonade_model_* counters on /metrics (#444, #480).
    if (this.backendType === "lemonade") {
      this.installedModels = [...this.models];
      try {
        const res = await this._fetch(`${this.baseUrl}/metrics`);
        if (res.ok) {
          if (!this._applyLemonadeMetrics(await res.text(), dtSec)) {
            this._markUnmeasured("metrics had no lemonade token counters");
            if (!this._lemonadeSeeded) this.totalOutputTokens = null;
          }
        } else {
          this._markUnmeasured(`metrics endpoint answered ${res.status}`);
          if (!this._lemonadeSeeded) this.totalOutputTokens = null;
        }
      } catch {
        this._markUnmeasured("metrics request failed");
        if (!this._lemonadeSeeded) this.totalOutputTokens = null;
      }
      return this._getSnapshot();
    }

    // Ollama: /v1/models lists every installed model on disk; /api/ps reports only
    // models currently resident in memory. Live token rates are not exposed (#470).
    if (this.backendType === "ollama") {
      this.installedModels = [...this.models];
      try {
        const psRes = await this._fetch(`${this.baseUrl}/api/ps`);
        if (psRes.ok) {
          const psData = await psRes.json().catch(() => null);
          const rows = Array.isArray(psData?.models) ? psData.models : [];
          const resident = [];
          const seen = new Set();
          for (const row of rows) {
            const name = typeof row?.name === "string" && row.name.trim()
              ? row.name.trim()
              : typeof row?.model === "string" && row.model.trim()
                ? row.model.trim()
                : "";
            if (name && !seen.has(name)) {
              seen.add(name);
              resident.push(name);
            }
          }
          this.models = resident;
          this.modelId = resident[0] ?? null;
          if (rows.length === 1 && Number(rows[0]?.context_length) > 0) {
            this.contextLength = Math.round(Number(rows[0].context_length));
          } else if (resident.length !== 1) {
            this.contextLength = 0;
          }
        } else {
          this.models = [];
          this.modelId = null;
          this.contextLength = 0;
        }
      } catch {
        this.models = [];
        this.modelId = null;
        this.contextLength = 0;
      }
      this._markUnmeasured("Ollama does not expose live token rates");
      this.totalOutputTokens = null;
      return this._getSnapshot();
    }

    // rexl3: Prometheus-only engine (REXL3 runtime). /health is only {"status":"ok"};
    // every live number is a rexl3_* series on /metrics.
    if (this.backendType === "rexl3") {
      try {
        const res = await this._fetch(`${this.baseUrl}/metrics`);
        if (res.ok) {
          if (!this._applyRexl3Metrics(await res.text(), dtSec)) {
            this._markUnmeasured("metrics had no rexl3 series");
          }
        } else {
          this._markUnmeasured(`metrics endpoint answered ${res.status}`);
        }
      } catch {
        this._markUnmeasured("metrics request failed");
      }
      return this._getSnapshot();
    }

    // ignis: its Prometheus text is at /ui/metrics on the API port (the engine's own /metrics
    // listener is a separate loopback port). The model card names the decode lanes.
    if (this.backendType === "ignis") {
      try {
        const res = await this._fetch(`${this.baseUrl}/ui/metrics`);
        if (res.ok) this._applyIgnisMetrics(await res.text(), dtSec);
        else this._markUnmeasured(`metrics endpoint answered ${res.status}`);
      } catch {
        this._markUnmeasured("metrics request failed");
      }
      this.slotsTotal = decodeLanes != null ? Math.round(decodeLanes) : 0;
      this.slotsActive = this.requestsRunning != null ? Math.round(this.requestsRunning) : 0;
      return this._getSnapshot();
    }

    // DGPP (HawkBearPig/dgpp): /metrics returns JSON; Prometheus exposition is at /metrics/prometheus.
    if (this.backendType === "dgpp") {
      try {
        const res = await this._fetch(`${this.baseUrl}/metrics/prometheus`);
        if (res.ok) this._applyDgppMetrics(await res.text(), dtSec);
        else this._markUnmeasured(`metrics endpoint answered ${res.status}`);
      } catch {
        this._markUnmeasured("metrics request failed");
      }
      return this._getSnapshot();
    }

    // TensorFold: no Prometheus. /health carries cumulative token totals when the
    // server publishes them; without them tok/s stays 0 rather than guessing.
    if (this.backendType === "tensorfold") {
      // The live position gauges describe this poll only: a failed /health or a
      // queue-only scrape must not leave an earlier position looking current.
      this.prefillProgressTokens = null;
      this.generationProgressTokens = null;
      try {
        const healthRes = await this._fetch(`${this.baseUrl}/health`);
        if (healthRes.ok) {
          const health = await healthRes.json().catch(() => null);
          this.prefillTpsSource = null;
          this._applyTensorFoldHealth(health, dtSec);
          this._applyTensorFoldCache(health?.live?.cache);
          this._applyTensorFoldLive(health);
          // TensorFold's open /health names the release when the build carries one
          // (zig/src/server/identity.zig; status_routes.zig's openHealth). Older builds
          // omit the field, so it stays null rather than being inferred from a model name.
          const version = typeof health?.version === "string" ? health.version.trim() : "";
          if (version) this.engineVersion = version;
          // Newer builds report live rates in /health but cumulative totals only on Prometheus /metrics.
          const totalRaw = health?.completion_tokens_total;
          if (totalRaw == null || !Number.isFinite(Number(totalRaw))) {
            // A decode rate the server reports itself wins over the /metrics counter diff.
            const liveDecode = health?.live?.decode_tokens_per_second;
            const hasLiveDecode = liveDecode != null && Number.isFinite(Number(liveDecode));
            await this._applyTensorFoldMetrics(dtSec, false, hasLiveDecode);
          } else if (this.requestsWaiting == null) {
            // A /health with token totals but no waiting count (TensorFold's Python engine) keeps
            // its queue gauge in /metrics alone: poll it queue-only, so /health stays the authority
            // for totals, rates, drafts and slots, and only the waiting gauge refreshes. A
            // `live.waiting` the server reports itself is not overwritten.
            await this._applyTensorFoldMetrics(undefined, true);
          }
        } else {
          this._applyTensorFoldHealth(null, dtSec);
        }
      } catch {
        this._applyTensorFoldHealth(null, dtSec);
      }
      return this._getSnapshot();
    }

    // Flare (NVIDIA Helios): Prometheus counters on /metrics, limits on the model card.
    if (this.backendType === "flare") {
      this._clearEngineMemory();
      try {
        const metricsRes = await this._fetch(`${this.baseUrl}/metrics`);
        this._noteAuthStatus(metricsRes.status);
        if (metricsRes.ok) {
          this._applyFlareMetrics(await metricsRes.text(), dtSec, flareInfo);
        } else {
          this._clearFlareRates();
        }
      } catch {
        this._clearFlareRates();
      }
      return this._getSnapshot();
    }

    // EXL3 serve_openai.py: live tok/s from /health cumulative counters (no Prometheus).
    if (this.backendType === "exl3" || this.backendType == null) {
      try {
        const healthRes = await this._fetch(`${this.baseUrl}/health`);
        if (healthRes.ok) {
          const health = await healthRes.json().catch(() => null);
          if (LlmProbe._healthLooksLikeExl3(health)) {
            this.backendType = "exl3";
            this._applyExl3Health(health, dtSec);
            return this._getSnapshot();
          }
        }
      } catch {
        /* health optional unless already classified exl3 */
      }
      if (this.backendType === "exl3") return this._getSnapshot();
    }

    // SGLang: native info endpoints. Skip on known non-SGLang backends to avoid 404 spam.
    // On known SGLang with Prometheus --enable-metrics, scrape /metrics first and reuse
    // cached static /server_info and /model_info (skipping /v1/loads when /metrics already
    // supplies running, queued and throughput) so steady-state polling takes 2 GETs instead of 5 (#454).
    if (this.backendType === "sglang") {
      this._sglangTotalsPolled = false;
      this.kvCacheUsage = null;
      let metricsTxt = null;
      try {
        const metricsRes = await this._fetch(`${this.baseUrl}/metrics`);
        if (metricsRes.ok) metricsTxt = await metricsRes.text();
      } catch {
        /* metrics optional */
      }

      const nowMs = Date.now();
      const siCache = this._sglangServerInfoCache;
      const canReuseServerInfo =
        metricsTxt != null &&
        siCache != null &&
        siCache.modelKey === (servedModelId || null) &&
        !siCache.hasLegacyTotals &&
        nowMs - siCache.at < ENGINE_VERSION_TTL_MS;

      if (canReuseServerInfo) {
        if (siCache.weightsGb != null) this.weightsGb = siCache.weightsGb;
        if (siCache.kvCacheGb != null) this.kvCacheGb = siCache.kvCacheGb;
        if (siCache.contextLength) this.contextLength = siCache.contextLength;
        if (siCache.slotsTotal) this.slotsTotal = siCache.slotsTotal;
        if (siCache.modelPath) this.modelPath = siCache.modelPath;
        if (this.gpuMemoryUtilization == null) this.gpuMemoryUtilization = 1;
        this._applySglangKvMetrics(metricsTxt);
        const prom = this._applySglangMetrics(metricsTxt, dtSec);
        if (!(prom.hasRunning && prom.hasWaiting && (prom.hasCounters || prom.hasGenGauge))) {
          await this._probeSglangLoad();
        }
      } else {
        const sgData = await this._fetchSglangJson(SGLANG_SERVER_INFO_PATHS);
        if (sgData && SGLANG_INFO_FIELDS.some((f) => f in sgData)) {
          const hasLegacyTotals =
            sgData.total_input_tokens != null &&
            sgData.total_output_tokens != null &&
            Number.isFinite(Number(sgData.total_input_tokens)) &&
            Number.isFinite(Number(sgData.total_output_tokens));
          const prom = metricsTxt != null && !hasLegacyTotals ? this._applySglangMetrics(metricsTxt, dtSec) : null;
          if (!prom || !(prom.hasRunning && prom.hasWaiting && (prom.hasCounters || prom.hasGenGauge))) {
            await this._probeSglangLoad();
          }
          if (prom && (prom.hasCounters || prom.hasGenGauge)) {
            this._applySglangServerInfoStatic(sgData);
          } else {
            this._applySglangServerInfo(sgData, dtSec);
          }
          if (this.gpuMemoryUtilization == null) this.gpuMemoryUtilization = 1;
          this._sglangServerInfoCache = {
            modelKey: servedModelId || null,
            weightsGb: this.weightsGb,
            kvCacheGb: this.kvCacheGb,
            contextLength: this.contextLength,
            slotsTotal: this.slotsTotal,
            modelPath: this.modelPath,
            hasLegacyTotals,
            at: nowMs,
          };
        } else if (metricsTxt != null) {
          this._applySglangMetrics(metricsTxt, dtSec);
        }
        if (metricsTxt != null) {
          this._applySglangKvMetrics(metricsTxt);
          if (this._sglangTotalsPolled) this._applySglangPrefillSplit(metricsTxt, dtSec);
        }
      }

      await this._enrichSglangModelInfo(servedModelId);
      // Native SGLang endpoints expose the storage path (often just `/model`).
      // Keep that as modelPath, but show/use the client-facing served model ID.
      if (servedModelId) this.modelId = servedModelId;
      return this._getSnapshot();
    }

    if (this.backendType == null) {
      this._sglangTotalsPolled = false;
      const sgData = await this._fetchSglangJson(SGLANG_SERVER_INFO_PATHS);
      // Catch-all servers (LM Studio) answer 200 + {"error": …} on every path;
      // only latch sglang when the payload actually looks like SGLang.
      if (sgData && SGLANG_INFO_FIELDS.some((f) => f in sgData)) {
        this.backendType = "sglang";
        // Load before last_gen_throughput so inflight can keep a steady rate live.
        await this._probeSglangLoad();
        this._applySglangServerInfo(sgData, dtSec);
        if (this.gpuMemoryUtilization == null) this.gpuMemoryUtilization = 1;
        this.kvCacheUsage = null;
        try {
          const metricsRes = await this._fetch(`${this.baseUrl}/metrics`);
          if (metricsRes.ok) {
            const txt = await metricsRes.text();
            this._applySglangKvMetrics(txt);
            if (this._sglangTotalsPolled) this._applySglangPrefillSplit(txt, dtSec);
            else this._applySglangMetrics(txt, dtSec);
          }
        } catch {
          /* metrics optional */
        }
        await this._enrichSglangModelInfo(servedModelId);
        if (servedModelId) this.modelId = servedModelId;
        return this._getSnapshot();
      }
    }

    if (this.backendType === "locals") {
      const res = await this._fetch(`${this.baseUrl}/stats`, LLM_PROBE_TIMEOUT_MS, {
        headers: { Accept: "application/json" },
      });
      if (res.ok) this._applyLocalsStats(await res.json().catch(() => null), dtSec);
      else this._markUnmeasured(`stats endpoint answered ${res.status}`);
      return this._getSnapshot();
    }

    // Single /metrics fetch: ds4-server or vLLM Prometheus exposition.
    // Skip it for backends that never serve Prometheus — LM Studio answers
    // 200 + JSON on every path, and each fetch just spams its access log.
    const wantsPrometheus =
      this.backendType == null ||
      this.backendType === "vllm" ||
      this.backendType === "radiance" ||
      this.backendType === "ds4" ||
      this.backendType === "ds41" ||
      this.backendType === "q27" ||
      this.backendType === "splash" ||
      this.backendType === "infernix" ||
      this.backendType === "sglang";
    if (wantsPrometheus) {
      this.prefillProgressTokens = null;
      this.generationProgressTokens = null;
      try {
        const metricsRes = await this._fetch(`${this.baseUrl}/metrics`);
        if (metricsRes.ok) {
          const txt = await metricsRes.text();
          if (
            this.backendType === "ds41" ||
            LlmProbe._metricsLookLikeDs41(txt)
          ) {
            this.backendType = "ds41";
            // After a fatal engine error the process keeps answering /metrics with frozen counters,
            // which would read as idle. Only /health (503) tells the two apart.
            if (await this._ds41Faulted()) this._dropDs41Sample("engine reports a fault on /health");
            else this._applyDs41Metrics(txt, dtSec);
          } else if (
            this.backendType === "ds4" ||
            LlmProbe._metricsLookLikeDs4(txt)
          ) {
            this.backendType = "ds4";
            this._applyDs4Metrics(txt, dtSec);
          } else if (
            this.backendType === "q27" ||
            LlmProbe._metricsLookLikeQ27(txt)
          ) {
            this.backendType = "q27";
            this._applyQ27Metrics(txt, dtSec);
          } else if (
            this.backendType === "splash" ||
            LlmProbe._metricsLookLikeSplash(txt)
          ) {
            this.backendType = "splash";
            this._applySplashMetrics(txt, dtSec);
          } else if (
            this.backendType === "infernix" ||
            LlmProbe._metricsLookLikeInfernix(txt)
          ) {
            this.backendType = "infernix";
            this._applyInfernixMetrics(txt, dtSec);
          } else {
            // Only claim vLLM when the backend is still unclassified — a
            // positively-identified backend (LM Studio, tensorfold, …) must not
            // be downgraded just because its /metrics body isn't Prometheus text
            // (LM Studio answers 200 + JSON on every path).
            if (this.backendType === "radiance") {
              // Radiance exports the vLLM series names (prompt/generation totals, TTFT histogram).
              this._applyVllmMetrics(txt, dtSec);
              this._applyRadianceLiveRates(txt);
            } else if (this.backendType == null || this.backendType === "vllm") {
              this.backendType = "vllm";
              this._applyVllmMetrics(txt, dtSec);
              // Only mlx-serve publishes these live gauges; a plain vLLM (or a
              // compatibility proxy) must keep the stock counter rates.
              if (LlmProbe._metricsLookLikeMlxServe(txt)) {
                this._applyMlxServeLiveRates(txt, dtSec);
              }
            }
          }
        } else if (this.backendType === "splash" || this.backendType === "infernix" || this.backendType === "ds41") {
          this._markUnmeasured(`metrics endpoint answered ${metricsRes.status}`);
        } else if (
          (this.backendType == null || this.backendType === "vllm") &&
          this.backendType !== "ds4" &&
          this.backendType !== "exl3" &&
          this.backendType !== "q27"
        ) {
          this.backendType = "vllm";
        }
      } catch {
        if (this.backendType === "splash" || this.backendType === "infernix" || this.backendType === "ds41") {
          this._markUnmeasured("metrics request failed");
        } else if (
          (this.backendType == null || this.backendType === "vllm") &&
          this.backendType !== "ds4" &&
          this.backendType !== "exl3" &&
          this.backendType !== "q27"
        ) {
          this.backendType = "vllm";
        }
      }
    }

    if (this.backendType === "vllm") await this._refreshEngineVersion();

    // Pico has no live counters of its own… unless the front end is a build that
    // publishes them: pico-dgx-ds4 >= f36af01 serves `GET /metrics` with
    // tensorfold:-prefixed counters (Picom-code/pico-dgx-ds4#12), which is the series
    // set the TensorFold reader below already parses. An older dsfront answers 404
    // and the branch below behaves exactly as before.
    if (this.backendType === "pico") {
      // Clear first: a rate left by the previous poll's sample must not be mistaken
      // for a counter-derived one, and a failed scrape must not keep a stale figure.
      this.generationTps = 0;
      this.generationTpsSource = null;
      this.decodeActive = false;
      this._tensorfoldScrapedCounters = false;
      await this._applyTensorFoldMetrics(dtSec);
      // Only this scrape counts: counters seen on an earlier poll say nothing about a failed one.
      const hadCounters = this._tensorfoldScrapedCounters === true;
      if (this.generationTps > 0) {
        // Counter-diff window: real tokens, but it only advances when a request
        // finishes (this engine publishes no in-flight generation counter), so the
        // figure is honest and lumpy rather than a smooth live rate.
        this.generationTpsSource = "window";
        this.decodeActive = true;
      } else if (hadCounters) {
        // The engine publishes counters and produced nothing this window: a measured
        // zero, not a missing figure. Labelling it "dashboard-stream" would claim a
        // source that did not measure it.
        this.generationTpsSource = "window";
        this.decodeActive = false;
      } else {
        // A sample belongs only to the poll that measured it; replaying it on later
        // polls makes an idle engine look busy forever.
        this.generationTps = 0;
        const liveTps = this._liveDecodeTps?.(this.port);
        if (Number.isFinite(liveTps) && liveTps >= 0) {
          this.generationTps = liveTps;
          this.generationTpsSource = "dashboard-stream";
          this.decodeActive = liveTps > 0;
        } else {
          await this._maybeStreamSample();
          if (this._liveDecodeTps && this.generationTpsSource == null) {
            this.generationTpsSource = "dashboard-stream";
          }
        }
      }
    }

    return this._getSnapshot();
  }

  /** Run at most one sample per minimum interval; never two at once; never while blocked. */
  async _maybeStreamSample() {
    if (!this._streamSampleEnabled || !this._streamSampleEnabled()) return;
    this.generationTpsSource = "probe-sample";
    if (this._streamSampleBusy) return;
    if (this._streamSampleBlocked && this._streamSampleBlocked()) return;
    const now = this._streamSampleNow();
    if (now - this._streamSampleLastAt < this._streamSampleMinIntervalMs) return;
    this._streamSampleLastAt = now;
    this._streamSampleBusy = true;
    try {
      const sample = await this._streamSampleDecode();
      // Never fall back to an old rate when the current sample cannot be measured.
      if (sample && sample.tps > 0) {
        this.generationTps = sample.tps;
        this.generationTpsSource = "probe-sample";
      } else {
        this._markUnmeasured("stream sample has no measurable token window");
      }
    } catch {
      this._markUnmeasured("stream sample failed");
    } finally {
      this._streamSampleBusy = false;
    }
  }

  /**
   * One tiny streamed chat completion, measured the way the decode bench measures:
   * first visible token → last visible token, token count from the usage chunk when
   * the engine sends one (visible-chunk count as fallback). Thinking is explicitly
   * off so the window measures decode, not reasoning.
   */
  async _streamSampleDecode() {
    const body = {
      model: this.modelId || undefined,
      messages: [{ role: "user", content: STREAM_SAMPLE_PROMPT }],
      max_tokens: this._streamSampleMaxTokens,
      temperature: 0,
      top_p: 1,
      stream: true,
      stream_options: { include_usage: true },
    };
    applyThinkingFlags(body, this.modelId, false);
    const started = this._streamSampleNow();
    const res = await this._fetch(`${this.baseUrl}/v1/chat/completions`, STREAM_SAMPLE_TIMEOUT_MS, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
      body: JSON.stringify(body),
    });
    if (!res.ok || !res.body) return null;
    let firstTokAt = null;
    let lastTokAt = null;
    let visibleChunks = 0;
    let usageTokens = null;
    for await (const line of LlmProbe._sseLines(res.body)) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let chunk = null;
      try {
        chunk = JSON.parse(payload);
      } catch {
        continue;
      }
      const delta = chunk?.choices?.[0]?.delta;
      const content = typeof delta?.content === "string" ? delta.content : "";
      const reasoning = typeof delta?.reasoning_content === "string" ? delta.reasoning_content : "";
      if (content || reasoning) {
        visibleChunks += 1;
        const t = this._streamSampleNow();
        if (firstTokAt == null) firstTokAt = t;
        lastTokAt = t;
      }
      if (chunk?.usage?.completion_tokens != null) {
        const n = Number(chunk.usage.completion_tokens);
        if (Number.isFinite(n) && n > 0) usageTokens = n;
      }
    }
    if (firstTokAt == null || lastTokAt == null || lastTokAt <= firstTokAt) return null;
    const tokens = usageTokens != null ? usageTokens : visibleChunks;
    if (!(tokens >= 2)) return null;
    const windowSec = (lastTokAt - firstTokAt) / 1000;
    // N tokens span N−1 decode intervals.
    const tps = Math.round((tokens - 1) / windowSec * 100) / 100;
    return { tps, at: started };
  }

  /** Yield non-empty SSE lines from a response body (web ReadableStream or async-iterable). */
  static async *_sseLines(body) {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const piece of body) {
      buffer += decoder.decode(piece, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, "");
        buffer = buffer.slice(idx + 1);
        if (line) yield line;
      }
    }
    buffer += decoder.decode();
    const rest = buffer.trim();
    if (rest) yield rest;
  }

  /**
   * Apply ds4-server Prometheus /metrics (Entrpi/ds4-on-spark).
   * Live tok/s from counter diffs (same as vLLM) so idle → 0. The engine's
   * `ds4_decode_tok_s` / `ds4_prefill_tok_s` gauges are ~60s windows and stay
   * non-zero long after requests finish — do not use them for the live panel.
   * @param {string} txt
   * @param {number} dtSec
   */
  _applyDs4Metrics(txt, dtSec) {
    const decoded = this._getPromMetric(txt, "ds4_tokens_decoded_total");
    const computedPrefill = this._getPromMetricLabeled(
      txt,
      "ds4_tokens_prefilled_total",
      "kind",
      "computed"
    );
    const prefilled =
      computedPrefill ?? this._getPromMetric(txt, "ds4_tokens_prefilled_total");
    const inflightHint = this._getPromMetric(txt, "ds4_requests_inflight");
    const inflight = inflightHint != null && inflightHint > 0;
    // Cumulative cached prefill for the token ledger (kind="cached" label).
    const cachedTotal = this._getPromMetricLabeled(
      txt,
      "ds4_tokens_prefilled_total",
      "kind",
      "cached"
    );

    if (decoded != null) {
      const seeded = this._seedTokenCounts();
      if (prefilled != null && seeded && dtSec > 0 && dtSec < 10) {
        const deltaIn = prefilled - this.lastTokenCounts.input;
        const deltaOut = decoded - this.lastTokenCounts.output;
        this.generationTps = Math.max(0, Math.round((deltaOut / dtSec) * 100) / 100);
        this.prefillTps = Math.max(0, Math.round((deltaIn / dtSec) * 100) / 100);
      } else if (seeded && dtSec > 0 && dtSec < 10) {
        const deltaOut = decoded - this.lastTokenCounts.output;
        this.generationTps = Math.max(0, Math.round((deltaOut / dtSec) * 100) / 100);
        if (!inflight && deltaOut <= 0) this.prefillTps = 0;
      }
      if (prefilled != null) this.lastTokenCounts.input = prefilled;
      this.lastTokenCounts.output = decoded;
      this.totalOutputTokens = decoded;
      // ds4's prefill counter is COMPUTED-only when the kind labels exist;
      // the token ledger wants the full prompt, so add the cached share.
      if (prefilled != null) {
        this.totalPromptTokens =
          cachedTotal != null && computedPrefill != null
            ? prefilled + cachedTotal
            : prefilled;
      }
      if (cachedTotal != null) this.totalCachedTokens = cachedTotal;
    } else {
      // No counters — fall back to window gauges only while something is in flight
      const gaugeGen = this._getPromMetric(txt, "ds4_decode_tok_s");
      const gaugePrefill = this._getPromMetric(txt, "ds4_prefill_tok_s");
      if (inflight) {
        if (gaugeGen != null) {
          this.generationTps = Math.max(0, Math.round(gaugeGen * 100) / 100);
        }
        if (gaugePrefill != null) {
          this.prefillTps = Math.max(0, Math.round(gaugePrefill * 100) / 100);
        }
      } else {
        this.generationTps = 0;
        this.prefillTps = 0;
      }
    }

    const inflightCount = this._getPromMetric(txt, "ds4_requests_inflight");
    this.requestsRunning = inflightCount;
    if (inflightCount != null) this.slotsActive = Math.round(inflightCount);

    const banksTotal = this._getPromMetric(txt, "ds4_banks_total");
    if (banksTotal != null) this.slotsTotal = Math.round(banksTotal);

    const specAccept = this._getPromMetric(txt, "ds4_spec_accept_ratio");
    this.mtpAcceptanceRate =
      specAccept != null ? Math.round(specAccept * 10000) / 10000 : null;

    // Prefix-cache hit rate + live tok/s from prefill kind labels
    const cached = this._getPromMetricLabeled(
      txt,
      "ds4_tokens_prefilled_total",
      "kind",
      "cached"
    );
    const computed = this._getPromMetricLabeled(
      txt,
      "ds4_tokens_prefilled_total",
      "kind",
      "computed"
    );
    this._setPrefillSplitRates(cached, computed, dtSec);

    // Clear tiles that are vLLM-histogram-specific (no ds4 equivalent yet)
    this.kvCacheUsage = null;
    this._clearKvPool();
    this.requestsWaiting = null;
    this.ttftP95Seconds = null;
    this.ttftSeconds = null;
    this.preemptionsTotal = null;
    this.e2eP95Seconds = null;
    this.itlP95Seconds = null;
  }

  /**
   * Apply q27 (signalnine/q27 engine) Prometheus /metrics.
   *
   * The engine exposes the [req]-universe telemetry that was previously only
   * in stderr logs, under q27_* series with an api= label (chat / completions /
   * messages / responses). The probe sums across label sets, exactly like the
   * ds4/vLLM paths: live tok/s from counter deltas so idle → 0.
   *
   * Semantics vs the vLLM path: prefill accounting is EXACT (per-request
   * token counts, not vLLM's estimates) and the prefix split (computed/cached)
   * doubles as the prefix-cache hit rate; the main prefill tile follows the
   * ds4 convention and counts COMPUTED tokens only. The waiting tile stays
   * null → the panel shows "—" (q27 FIFO-queues, no scheduler wait), while
   * preemptions are exposed as a constant-0 counter so Preempts reads 0.
   * @param {string} txt
   * @param {number} dtSec
   */
  _applyQ27Metrics(txt, dtSec) {
    // Live processed counters first (move during generation -> real-time
    // tok/s); fall back to the completion-based per-api totals for older
    // q27 binaries (step function: 0 during generation, jump at completion).
    const decoded =
      this._getPromMetric(txt, "q27_decode_tokens_processed_total") ??
      this._getPromMetric(txt, "q27_decode_tokens_total");
    // Exact prefill (not estimated like vLLM). Follow the ds4 convention:
    // the main prefill tile counts COMPUTED tokens only -- cache-served
    // tokens go to the cached/uncached split below, so a cache hit does not
    // inflate the "real work" rate.
    const computed =
      this._getPromMetric(txt, "q27_prefill_computed_tokens_processed_total") ??
      this._getPromMetric(txt, "q27_prefill_computed_tokens_total");
    if (decoded != null) {
      const seeded = this._seedTokenCounts();
      if (seeded && dtSec > 0 && dtSec < 10) {
        const deltaOut = decoded - this.lastTokenCounts.output;
        this.generationTps = Math.max(0, Math.round((deltaOut / dtSec) * 100) / 100);
        if (computed != null) {
          const deltaIn = computed - this.lastTokenCounts.input;
          this.prefillTps = Math.max(0, Math.round((deltaIn / dtSec) * 100) / 100);
        }
      }
      if (computed != null) this.lastTokenCounts.input = computed;
      this.lastTokenCounts.output = decoded;
      this.totalOutputTokens = decoded;
      // q27's prefill counter is computed-only; the token ledger wants the
      // full prompt (computed + cached).
      const cachedTok =
        this._getPromMetric(txt, "q27_prefill_cached_tokens_processed_total") ??
        this._getPromMetric(txt, "q27_prefill_cached_tokens_total");
      if (computed != null) {
        this.totalPromptTokens = cachedTok != null ? computed + cachedTok : computed;
      }
      if (cachedTok != null) this.totalCachedTokens = cachedTok;
    }

    const inflight = this._getPromMetric(txt, "q27_requests_inflight");
    this.requestsRunning = inflight;
    if (inflight != null) this.slotsActive = Math.round(inflight);

    const slotsTotal = this._getPromMetric(txt, "q27_slots_total");
    if (slotsTotal != null) this.slotsTotal = Math.round(slotsTotal);

    this.kvCacheUsage = this._getPromMetric(txt, "q27_kv_usage_perc");
    this._clearKvPool();
    this.requestsWaiting = null; // not exposed: q27 FIFO-queues, no wait gauge
    // q27 never preempts (FIFO admission) — the server exposes a constant-0
    // counter, so the Preempts tile reads 0 instead of "—".
    this.preemptionsTotal = this._getPromMetric(txt, "q27_preemptions_total");
    // Engine state: q27 keeps weights resident and is ready whenever the
    // server is up (no sleep state / memory release), so report Active like
    // the SGLang path does.
    if (this.gpuMemoryUtilization == null) this.gpuMemoryUtilization = 1;

    // Histograms (cumulative buckets, +Inf == _count by construction).
    const ttftHist = this._parseHistogram(
      txt,
      "q27_ttft_seconds",
      "q27_ttft_seconds_count"
    );
    const ttftP95 = this._histogramQuantile(ttftHist.buckets, ttftHist.total, 0.95);
    this.ttftP95Seconds = ttftP95 == null ? null : Math.round(ttftP95 * 1000) / 1000;

    const e2eHist = this._parseHistogram(
      txt,
      "q27_e2e_seconds",
      "q27_e2e_seconds_count"
    );
    const e2eP95 = this._histogramQuantile(e2eHist.buckets, e2eHist.total, 0.95);
    this.e2eP95Seconds = e2eP95 == null ? null : Math.round(e2eP95 * 1000) / 1000;

    const itlHist = this._parseHistogram(
      txt,
      "q27_itl_seconds",
      "q27_itl_seconds_count"
    );
    const itlP95 = this._histogramQuantile(itlHist.buckets, itlHist.total, 0.95);
    this.itlP95Seconds = itlP95 == null ? null : Math.round(itlP95 * 1000) / 1000;

    // Prefix-cache hit rate + live cached/uncached prefill split (live
    // processed counters, with completion-based fallback).
    const cachedSplit =
      this._getPromMetric(txt, "q27_prefill_cached_tokens_processed_total") ??
      this._getPromMetric(txt, "q27_prefill_cached_tokens_total");
    const computedSplit =
      this._getPromMetric(txt, "q27_prefill_computed_tokens_processed_total") ??
      this._getPromMetric(txt, "q27_prefill_computed_tokens_total");
    this._setPrefillSplitRates(cachedSplit, computedSplit, dtSec);

    const specAccept = this._getPromMetric(txt, "q27_spec_accept_ratio");
    this.mtpAcceptanceRate =
      specAccept != null ? Math.round(specAccept * 10000) / 10000 : null;
  }

  /**
   * Apply NVIDIA Flare (Helios) Prometheus /metrics.
   *
   * Live tok/s from counter deltas so idle → 0. `flare_prefill_tokens_total`
   * counts computed prompt tokens only (prefix reuse excluded), so it is the
   * uncached side of the split; `flare_cache_reused_tokens_total` is the cached
   * side. The KV pool is reported in logical tokens. Flare has no waiting-queue
   * histograms or sleep state; the Preempts tile reads the preemption counter.
   * @param {string} txt
   * @param {number} dtSec
   * @param {Record<string, unknown> | null} [card] the model card's `flare` object
   */
  _applyFlareMetrics(txt, dtSec, card = null) {
    const generated = this._getPromMetric(txt, "flare_generated_tokens_total");
    const computed = this._getPromMetric(txt, "flare_prefill_tokens_total");
    const cached = this._getPromMetric(txt, "flare_cache_reused_tokens_total");
    if (generated != null) {
      const seeded = this._seedTokenCounts();
      if (seeded && dtSec > 0 && dtSec < 10) {
        const deltaOut = generated - this.lastTokenCounts.output;
        this.generationTps = Math.max(0, Math.round((deltaOut / dtSec) * 100) / 100);
        if (computed != null) {
          const deltaIn = computed - this.lastTokenCounts.input;
          this.prefillTps = Math.max(0, Math.round((deltaIn / dtSec) * 100) / 100);
        }
      }
      if (computed != null) this.lastTokenCounts.input = computed;
      this.lastTokenCounts.output = generated;
      this.totalOutputTokens = generated;
      if (computed != null) {
        this.totalPromptTokens = cached != null ? computed + cached : computed;
      }
      if (cached != null) this.totalCachedTokens = cached;
    }
    this._setPrefillSplitRates(cached, computed, dtSec);

    const active = this._getPromMetric(txt, "flare_active_requests");
    const freeSlots = this._getPromMetric(txt, "flare_free_request_slots");
    const cardSlots = Number(card?.max_concurrency);
    this.requestsRunning = active;
    if (active != null) this.slotsActive = Math.round(active);
    if (Number.isFinite(cardSlots) && cardSlots > 0) this.slotsTotal = Math.round(cardSlots);
    else if (active != null && freeSlots != null) this.slotsTotal = Math.round(active + freeSlots);
    this.requestsWaiting = this._getPromMetric(txt, "flare_pending_requests");
    this.preemptionsTotal = this._getPromMetric(txt, "flare_preemptions_total");

    const totalKv = this._getPromMetric(txt, "flare_total_kv_tokens");
    const freeKv = this._getPromMetric(txt, "flare_free_kv_tokens");
    if (totalKv != null && totalKv > 0 && freeKv != null) {
      const free = Math.min(totalKv, Math.max(0, freeKv));
      this.kvCacheTokens = Math.round(totalKv);
      this.kvCacheTokensAvailable = Math.round(free);
      this.kvCacheUsage = Math.round((1 - free / totalKv) * 10000) / 10000;
    } else {
      this._clearKvPool();
      this.kvCacheUsage = null;
    }
    this.ttftP95Seconds = null;
    this.ttftSeconds = null;
    this.e2eP95Seconds = null;
    this.itlP95Seconds = null;
    this.mtpAcceptanceRate = null;
    // Weights stay resident whenever the server is up (no sleep state).
    if (this.gpuMemoryUtilization == null) this.gpuMemoryUtilization = 1;
  }

  /** Drop live Flare rates after a failed `/metrics`. Totals stay. */
  _clearFlareRates() {
    this.generationTps = 0;
    this.prefillTps = 0;
    this.cachedPrefillTps = null;
    this.uncachedPrefillTps = null;
    this.lastPrefillKinds = null;
  }

  /**
   * This poll's stats could not be read although the endpoint answered: say so instead of showing zero
   * throughput. Rates read 0 for consumers that ignore the flag, the fields that need a measurement are
   * cleared, and the next good sample only re-seeds the counter baselines, so tokens generated while the
   * stats were unreadable are not read as one interval's rate.
   * @param {string} reason
   */
  _markUnmeasured(reason, { reseed = true } = {}) {
    if (this.backendType === "basalt") {
      this._basaltWindows.clear();
      this.completedDecodeTps = null;
      this.completedPrefillTps = null;
      this.kvCacheUsage = null;
      this._clearKvPool();
      this.gpuMemoryUtilization = null;
      this.ttftSeconds = null;
      this.lastTtftSum = null;
      this.lastTtftCount = null;
      this.prefillTpsSource = null;
    }
    this._mlxServeLive = null;
    this.prefillProgressTokens = null;
    this.generationProgressTokens = null;
    this.measurementValid = false;
    this.measurementError = reason;
    this.generationTps = 0;
    this.prefillTps = 0;
    this.cachedPrefillTps = null;
    this.uncachedPrefillTps = null;
    this.lastPrefillKinds = null;
    this.prefixCacheHitRate = null;
    this.requestsRunning = null;
    this.requestsWaiting = null;
    this.ttftP95Seconds = null;
    this.itlP95Seconds = null;
    this.e2eP95Seconds = null;
    this.mtpAcceptanceRate = null;
    this._seedNext = reseed;
  }

  /**
   * Apply Locals (Generated-Computers/Locals) `GET /stats`: JSON counters per engine.
   *
   * Live tok/s are counter deltas, so idle → 0. `tokens_out` moves with every decode step (an engine
   * without it falls back to its completion-based `completion_tokens`). Prompt tokens are counted when
   * their prefill finishes, so a long prompt reads 0 and then lands in one poll; its rate is then taken
   * over the engine's own `prefill_s`, not the poll interval, which would overstate it. `cached_tokens`
   * are prompt-cache hits.
   *
   * Counters are read strictly (a number, finite, not negative: `null` and `""` are not 0) and kept per
   * engine. A poll has no rate, and says so, when there is no earlier sample within 10 s to measure
   * against, when the set of reporting engines changed, or when a counter went backwards (the engine
   * restarted): the baselines are replaced and the next poll measures.
   * @param {Record<string, any> | null} data
   * @param {number} dtSec
   */
  _applyLocalsStats(data, dtSec) {
    const counter = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
    /** @type {Record<string, {out: number, prefill: number|null, prefillSec: number|null, prompt: number|null, cached: number|null}>} */
    const now = {};
    for (const [name, e] of Object.entries(data?.engines ?? {})) {
      if (!e || typeof e !== "object" || Array.isArray(e)) continue;
      const out = counter(e.tokens_out) ?? counter(e.completion_tokens);
      if (out == null) continue; // this engine publishes no decode counter
      now[name] = { out, prefill: counter(e.prefill_tokens), prefillSec: counter(e.prefill_s), prompt: counter(e.prompt_tokens), cached: counter(e.cached_tokens) };
    }
    const names = Object.keys(now);
    if (!names.length) {
      this._markUnmeasured("stats had no token counters");
      return;
    }
    const before = this._localsBase;
    let why = null;
    if (this._seedNext) why = "re-seeding counters after an interruption";
    else if (!before) why = "no earlier sample to measure against";
    else if (!(dtSec > 0 && dtSec < 10)) why = "no earlier sample within 10 s to measure against";
    else if (names.length !== Object.keys(before).length || names.some((n) => !before[n])) why = "the set of reporting engines changed";
    else if (names.some((n) => now[n].out < before[n].out || (now[n].prefill != null && before[n].prefill != null && now[n].prefill < before[n].prefill))) {
      why = "engine counters restarted";
    }
    this._seedNext = false;
    this._localsBase = now;
    const round2 = (v) => Math.max(0, Math.round(v * 100) / 100);
    // Engines with a batched-prefill counter, in both this sample and the last one.
    const pairs = why ? [] : names.filter((n) => now[n].prefill != null && before[n].prefill != null);
    if (why) {
      this._markUnmeasured(why, { reseed: false });
    } else {
      this.measurementValid = true;
      this.measurementError = null;
      this.generationTps = round2(names.reduce((a, n) => a + (now[n].out - before[n].out), 0) / dtSec);
      if (pairs.length) {
        const deltaIn = pairs.reduce((a, n) => a + (now[n].prefill - before[n].prefill), 0);
        const timed = pairs.every((n) => now[n].prefillSec != null && before[n].prefillSec != null);
        const deltaSec = timed ? pairs.reduce((a, n) => a + (now[n].prefillSec - before[n].prefillSec), 0) : 0;
        this.prefillTps = round2(deltaIn / (deltaIn > 0 && deltaSec > 0 ? deltaSec : dtSec));
      }
    }
    this.totalOutputTokens = names.reduce((a, n) => a + now[n].out, 0);

    const total = (key, list = names) => {
      const vals = list.map((n) => now[n][key]);
      return vals.length && vals.every((v) => v != null) ? vals.reduce((a, b) => a + b, 0) : null;
    };
    const promptTotal = total("prompt");
    const cached = total("cached");
    if (promptTotal != null) this.totalPromptTokens = promptTotal;
    if (cached != null) this.totalCachedTokens = cached;
    const batched = names.filter((n) => now[n].prefill != null);
    this._setPrefillSplitRates(total("cached", batched), total("prefill", batched), dtSec);
    if (this.uncachedPrefillTps != null) this.uncachedPrefillTps = this.prefillTps;

    this.requestsRunning = Array.isArray(data?.active) ? data.active.length : null;
    this.requestsWaiting = null; // Locals has no scheduler queue to report
  }

  /**
   * Apply Splash (incoai/splash) Prometheus /metrics.
   *
   * Live tok/s are counter deltas like the ds4/q27 paths, so idle → 0. The
   * engine's own `splash_*_tokens_per_second` gauges are lifetime averages and
   * stay non-zero when idle, so they are not used. Prefill counts the tokens
   * actually computed; prefix-cache hits are the separate reused counter.
   * @param {string} txt
   * @param {number} dtSec
   */
  _applySplashMetrics(txt, dtSec) {
    // A counter is a finite, non-negative number; a series that is absent or malformed is not 0.
    const counter = (name) => {
      const v = this._getPromMetric(txt, name);
      return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
    };
    const decoded = counter("splash_decode_output_tokens_total");
    const computed = counter("splash_prefill_input_tokens_total");
    if (decoded == null) {
      this._markUnmeasured("metrics had no splash token counters");
      return;
    }
    const before = this._splashBase;
    let why = null;
    if (this._seedNext) why = "re-seeding counters after an interruption";
    else if (!before) why = "no earlier sample to measure against";
    else if (!(dtSec > 0 && dtSec < 10)) why = "no earlier sample within 10 s to measure against";
    else if (decoded < before.out || (computed != null && before.in != null && computed < before.in)) why = "engine counters restarted";
    this._seedNext = false;
    this._splashBase = { out: decoded, in: computed };
    if (why) {
      // No rate on this poll, and it says so; the next one measures against these counters.
      this._markUnmeasured(why, { reseed: false });
    } else {
      this.measurementValid = true;
      this.measurementError = null;
      this.generationTps = Math.round(((decoded - before.out) / dtSec) * 100) / 100;
      if (computed != null && before.in != null) this.prefillTps = Math.round(((computed - before.in) / dtSec) * 100) / 100;
    }
    this.totalOutputTokens = decoded;

    const reused = this._getPromMetric(txt, "splash_cache_reused_tokens_total");
    // The token ledger wants the full prompt: computed plus cache-served.
    if (computed != null) this.totalPromptTokens = reused != null ? computed + reused : computed;
    if (reused != null) this.totalCachedTokens = reused;
    this._setPrefillSplitRates(reused, computed, dtSec);

    const prefilling = this._getPromMetric(txt, "splash_scheduler_prefilling");
    const decoding = this._getPromMetric(txt, "splash_scheduler_decoding");
    this.requestsRunning = prefilling != null || decoding != null ? (prefilling ?? 0) + (decoding ?? 0) : null;
    this.requestsWaiting = this._getPromMetric(txt, "splash_scheduler_queued");

    // p95 gauges are milliseconds in Splash's exposition.
    const ttftMs = this._getPromMetric(txt, "splash_ttft_p95_milliseconds");
    this.ttftP95Seconds = ttftMs == null ? null : Math.round(ttftMs) / 1000;
    const itlMs = this._getPromMetric(txt, "splash_itl_p95_milliseconds");
    this.itlP95Seconds = itlMs == null ? null : Math.round(itlMs) / 1000;

    const accept = this._getPromMetric(txt, "splash_draft_acceptance_ratio");
    this.mtpAcceptanceRate = accept == null ? null : Math.round(accept * 10000) / 10000;
    if (this._getPromMetric(txt, "splash_ready") === 1) this.gpuMemoryUtilization = 1;
  }

  /**
   * Apply ignis (gpillon/ignis) Prometheus text, served at /ui/metrics on the API port.
   *
   * Decode tok/s is the delta of `ignis_decoded_tokens_total`, which counts each token as it
   * is emitted, so it moves during a long generation; `ignis_generated_tokens_total` only
   * moves when a request completes and would read 0 until then. ignis publishes no prompt
   * or prefill token counters, so prefill tok/s and the input side of the token ledger stay
   * unreported rather than guessed. Samples up to IGNIS_MAX_SAMPLE_GAP_SEC apart are measured.
   * @param {string} txt
   * @param {number} dtSec
   */
  _applyIgnisMetrics(txt, dtSec) {
    // A counter is a finite, non-negative number; a series that is absent or malformed is not 0.
    const counter = (name) => {
      const v = this._getPromMetric(txt, name);
      return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
    };
    const version = /^ignis_build_info\{[^}]*\bversion="([^"]+)"[^}]*\}/m.exec(String(txt || ""));
    if (version) this.engineVersion = version[1].trim() || this.engineVersion;

    const decoded = counter("ignis_decoded_tokens_total");
    if (decoded == null) {
      this._markUnmeasured("metrics had no ignis token counters");
      return;
    }
    const before = this._ignisBase;
    let why = null;
    if (this._seedNext) why = "re-seeding counters after an interruption";
    else if (!before) why = "no earlier sample to measure against";
    else if (!(dtSec > 0 && dtSec < IGNIS_MAX_SAMPLE_GAP_SEC)) why = "no earlier sample within 30 s to measure against";
    else if (decoded < before.out) why = "engine counters restarted";
    this._seedNext = false;
    this._ignisBase = { out: decoded };
    if (why) {
      // No rate on this poll, and it says so; the next one measures against these counters.
      this._markUnmeasured(why, { reseed: false });
    } else {
      this.measurementValid = true;
      this.measurementError = null;
      this.generationTps = Math.round(((decoded - before.out) / dtSec) * 100) / 100;
    }
    this.totalOutputTokens = decoded;

    // Scheduler gauges are labelled by state.
    const running = this._getPromMetricLabeled(txt, "ignis_scheduler_requests", "state", "running");
    const waiting = this._getPromMetricLabeled(txt, "ignis_scheduler_requests", "state", "waiting");
    this.requestsRunning = running == null ? null : Math.round(running);
    this.requestsWaiting = waiting == null ? null : Math.round(waiting);

    // KV pool: pages reserved by running requests and retained (cached) conversations.
    const poolPages = counter("ignis_kv_pool_pages");
    const usedPages = counter("ignis_kv_pool_used_pages");
    const pageBytes = counter("ignis_kv_page_bytes");
    this.kvCacheUsage = poolPages && usedPages != null ? Math.min(1, Math.max(0, usedPages / poolPages)) : null;
    this.kvCacheMemoryBytes = poolPages && pageBytes ? Math.round(poolPages * pageBytes) : null;
    const weightBytes = this._getPromMetricLabeled(txt, "ignis_vram_reserved_bytes", "line", "weights");
    this.weightsGb = weightBytes ? Math.round((weightBytes / 1e9) * 100) / 100 : null;

    const drafted = counter("ignis_speculative_drafted_tokens_total");
    const accepted = counter("ignis_speculative_accepted_tokens_total");
    this.mtpAcceptanceRate =
      drafted && accepted != null ? Math.round((accepted / drafted) * 10000) / 10000 : null;

    const ttftHist = this._parseHistogram(txt, "ignis_request_ttft_seconds", "ignis_request_ttft_seconds_count");
    const ttftP95 = this._histogramQuantile(ttftHist.buckets, ttftHist.total, 0.95);
    this.ttftP95Seconds = ttftP95 == null ? null : Math.round(ttftP95 * 1000) / 1000;
    const e2eHist = this._parseHistogram(txt, "ignis_request_duration_seconds", "ignis_request_duration_seconds_count");
    const e2eP95 = this._histogramQuantile(e2eHist.buckets, e2eHist.total, 0.95);
    this.e2eP95Seconds = e2eP95 == null ? null : Math.round(e2eP95 * 1000) / 1000;
  }

  // ─── infernix (the infernix engine) ────────────────────────────
  /**
   * Apply infernix's Prometheus /metrics text. infernix answers owned_by
   * "infernix" on /v1/models and publishes its own infernix_* series: committed
   * token totals, scheduler gauges, KV pages, native-MTP acceptance and TTFT /
   * request-duration histograms. A series that is absent stays unreported, never 0.
   * @param {string} txt
   * @param {number} dtSec
   */
  _applyInfernixMetrics(txt, dtSec) {
    // A counter is a finite, non-negative number; a series that is absent or malformed is not 0.
    const counter = (name) => {
      const v = this._getPromMetric(txt, name);
      return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
    };

    // Scheduler gauges are plain series; the lane ceiling is the engine's own
    // max-concurrency gauge, so the Requests tile reads "N run" against it.
    // They are read even when the token counters are missing: a partial scrape
    // still says how busy the scheduler is.
    const running = counter("infernix_requests_running");
    this.requestsRunning = running;
    if (running != null) this.slotsActive = Math.round(running);
    const lanes = counter("infernix_max_concurrency");
    if (lanes != null) this.slotsTotal = Math.round(lanes);
    if (Number.isFinite(running) && running > 0) {
      if (this._runningSince == null) this._runningSince = Date.now();
    } else {
      this._runningSince = null;
    }
    this.inFlightSeconds =
      this._runningSince == null
        ? null
        : Math.round((Date.now() - this._runningSince) / 100) / 10;

    const prompt = counter("infernix_prompt_tokens_total");
    const generated = counter("infernix_generation_tokens_total");
    if (prompt == null || generated == null) {
      this._markUnmeasured("metrics had no infernix token counters");
      return;
    }

    if (prompt != null && generated != null) {
      // Cumulative totals become a rate only once a previous poll has seeded them (#326).
      // A poll the metrics endpoint could not be reached for sets `_seedNext` (as the
      // Locals, Splash and ignis readers do): this sample may only re-seed every
      // baseline, it must not report the unreachable window as one interval's work.
      const reseed = this._seedNext === true;
      this._seedNext = false;
      if (reseed) {
        this.lastPrefillKinds = null;
        this.lastComputedPrefill = null;
        this.lastTtftSum = null;
        this.lastTtftCount = null;
      }
      const seeded = this._seedTokenCounts();
      const deltaOut = generated - this.lastTokenCounts.output;
      this.lastTokenCounts.input = prompt;
      this.lastTokenCounts.output = generated;
      this.totalOutputTokens = generated;
      this.totalPromptTokens = prompt;
      // infernix counts the prefill it actually computed apart from the input
      // supplied by exact checkpoints: that pair is the honest cached / computed
      // split, and their ratio is the prefix-cache hit share of the prompt.
      const cached = counter("infernix_prompt_tokens_cached_total");
      const computed = counter("infernix_prefill_tokens_total");
      if (cached != null) this.totalCachedTokens = cached;
      if (cached != null && computed != null) {
        this._setPrefillSplitRates(cached, computed, dtSec);
      } else {
        this.cachedPrefillTps = null;
        this.uncachedPrefillTps = null;
        this.lastPrefillKinds = null;
      }
      if (seeded && !reseed && dtSec > 0 && dtSec < 10) {
        this.generationTps = Math.max(0, Math.round((deltaOut / dtSec) * 100) / 100);
        // The computed-prefill counter advances only for prefill that ran; over the
        // poll window that is the prefill rate, checkpoint hits excluded by name.
        if (computed != null && this.lastComputedPrefill != null) {
          const dComputed = Math.max(0, computed - this.lastComputedPrefill);
          this._setPrefillTps(dComputed / dtSec, dComputed > 0);
        } else {
          this._setPrefillTps(0, false);
        }
      } else {
        // Seeding or re-seeding: a measured idle, not an unknown rate.
        this.generationTps = 0;
        this._setPrefillTps(0, false);
      }
      this.lastComputedPrefill = computed;
      // Live mean TTFT over the last poll window from the histogram's sum/count deltas.
      const ttftSum = counter("infernix_time_to_first_token_seconds_sum");
      const ttftCount = counter("infernix_time_to_first_token_seconds_count");
      if (ttftCount != null) {
        const deltaSum =
          ttftSum != null && this.lastTtftSum != null ? ttftSum - this.lastTtftSum : null;
        const deltaCount =
          this.lastTtftCount != null ? ttftCount - this.lastTtftCount : null;
        this.ttftSeconds =
          deltaSum != null && deltaCount != null && deltaCount > 0 && deltaSum >= 0
            ? Math.round((deltaSum / deltaCount) * 1000) / 1000
            : null;
        this.lastTtftCount = ttftCount;
      } else {
        this.ttftSeconds = null;
      }
      if (ttftSum != null) this.lastTtftSum = ttftSum;
      // An admitted request that has not emitted its first token yet is in prefill;
      // the card shows "prefilling" instead of a zero rate.
      this.prefillActive =
        Number.isFinite(running) && running > 0 && deltaOut <= 0;
    }

    this.requestsWaiting = counter("infernix_requests_waiting");

    // KV occupancy is page-granular: used / capacity pages, and infernix publishes
    // no page size, so the byte pool stays unreported rather than guessed.
    const kvUsed = counter("infernix_device_kv_used_pages");
    const kvCapacity = counter("infernix_device_kv_capacity_pages");
    this.kvCacheUsage =
      kvUsed != null && kvCapacity != null && kvCapacity > 0
        ? Math.min(1, Math.max(0, kvUsed / kvCapacity))
        : null;
    this._clearKvPool();

    this.preemptionsTotal = counter("infernix_preemptions_total");

    // Native speculative (MTP) acceptance over the engine lifetime.
    const drafted = counter("infernix_spec_decode_draft_tokens_total");
    const accepted = counter("infernix_spec_decode_accepted_tokens_total");
    this.mtpAcceptanceRate =
      drafted != null && accepted != null && drafted > 0
        ? Math.round((accepted / drafted) * 10000) / 10000
        : null;

    const ttftHist = this._parseHistogram(
      txt,
      "infernix_time_to_first_token_seconds",
      "infernix_time_to_first_token_seconds_count"
    );
    const ttftP95 = this._histogramQuantile(ttftHist.buckets, ttftHist.total, 0.95);
    this.ttftP95Seconds = ttftP95 == null ? null : Math.round(ttftP95 * 1000) / 1000;
    const e2eHist = this._parseHistogram(
      txt,
      "infernix_request_duration_seconds",
      "infernix_request_duration_seconds_count"
    );
    const e2eP95 = this._histogramQuantile(e2eHist.buckets, e2eHist.total, 0.95);
    this.e2eP95Seconds = e2eP95 == null ? null : Math.round(e2eP95 * 1000) / 1000;
    // infernix publishes no per-token latency series: ITL stays unreported, not 0.
    this.itlP95Seconds = null;
  }

  // ─── ds41-fast ───────────────────────────────────────────────
  /** True when Prometheus /metrics exposes ds41-fast series (never ds4-server's `ds4_*`). */
  static _metricsLookLikeDs41(body) {
    return /(?:^|\n)ds41_(?:emitted_tokens_total|active_slots)(?:\{|\s)/m.test(String(body || ""));
  }

  async _ds41Faulted() {
    try {
      return (await this._fetch(`${this.baseUrl}/health`)).status === 503;
    } catch {
      return false; // /metrics just answered: a slow /health is not a fault
    }
  }

  /** This poll has no usable ds41-fast reading: nothing measured, nothing left over from the last one. */
  _dropDs41Sample(reason) {
    this._ds41Base = null;
    this._ds41Prefill = null;
    this.prefillTpsSource = null;
    this.ttftSeconds = null;
    this.perStreamTps = null;
    this.prefillP95Seconds = null;
    this.kvCacheUsage = null;
    this._clearKvPool();
    this.slotsActive = 0;
    this._markUnmeasured(reason);
  }

  /**
   * Apply ds41-fast's Prometheus /metrics (`owned_by: "ds41"`, ds41_* series).
   *
   * Decode tok/s is the delta of `ds41_emitted_tokens_total`, which moves on every engine step.
   * The prefix counters move when a request is ADMITTED, with its whole prompt, so their delta
   * over a poll is not a prefill rate; see _applyDs41Prefill.
   * @param {string} txt
   * @param {number} dtSec
   */
  _applyDs41Metrics(txt, dtSec) {
    // A counter is a finite, non-negative number; a series that is absent or malformed is not 0.
    const valid = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
    const counter = (name) => valid(this._getPromMetric(txt, name));
    const outcome = (value) =>
      valid(this._getPromMetricLabeled(txt, "ds41_requests_completed_total", "outcome", value));
    this._clearCumulativeCounters();

    const version = /^ds41_build_info\{[^}]*\bversion="([^"]+)"[^}]*\}/m.exec(String(txt || ""));
    this.engineVersion = version ? version[1] : null;

    const decoded = counter("ds41_emitted_tokens_total");
    if (decoded == null) {
      this._dropDs41Sample("metrics had no ds41 token counters");
      return;
    }
    const cancelled = outcome("cancelled");
    const errored = outcome("error");
    const cur = {
      out: decoded,
      admitted: counter("ds41_prefix_requests_total"),
      cached: counter("ds41_prefix_reused_tokens_total"),
      computed: counter("ds41_prefix_prefilled_tokens_total"),
      ttftSum: counter("ds41_time_to_first_token_seconds_sum"),
      ttftCount: counter("ds41_time_to_first_token_seconds_count"),
      steps: counter("ds41_steps_total"),
      lost: cancelled != null && errored != null ? cancelled + errored : null,
      // Newer builds count both halves of the rate at the same event, the first token.
      pairCount: counter("ds41_request_prefill_time_seconds_count"),
      pairSec: counter("ds41_request_prefill_time_seconds_sum"),
      pairComputed: valid(this._getPromMetricLabeled(txt, "ds41_request_prefill_tokens_total", "kind", "computed")),
      pairCached: valid(this._getPromMetricLabeled(txt, "ds41_request_prefill_tokens_total", "kind", "cached")),
    };
    const before = this._ds41Base;
    let why = null;
    if (this._seedNext) why = "re-seeding counters after an interruption";
    else if (!before) why = "no earlier sample to measure against";
    else if (!(dtSec > 0 && dtSec < DS41_MAX_SAMPLE_GAP_SEC)) why = "no earlier sample within 30 s to measure against";
    else if (Object.keys(cur).some((k) => cur[k] != null && before[k] != null && cur[k] < before[k])) why = "engine counters restarted";
    this._seedNext = false;
    this._ds41Base = cur;
    const running = counter("ds41_active_slots");
    this.ttftSeconds = null;
    if (why) {
      // No rate on this poll, and it says so; the next one measures against these counters.
      this._markUnmeasured(why, { reseed: false });
      this._ds41Prefill = null;
      this.prefillTpsSource = null;
      this.perStreamTps = null;
    } else {
      this.measurementValid = true;
      this.measurementError = null;
      const deltaOut = decoded - before.out;
      this.generationTps = Math.round((deltaOut / dtSec) * 100) / 100;
      // ds41-fast has no per-token latency histogram. Estimate one stream's decode rate from
      // the aggregate emitted-token rate over active slots (the same fallback TensorFold uses
      // when its TPOT histogram is absent); keep the last measured value across prefill-only
      // polls and clear it once the engine is idle.
      if (Number.isFinite(running) && running > 0 && this.generationTps > 0) {
        this.perStreamTps = Math.max(0, Math.round((this.generationTps / running) * 100) / 100);
      } else if ((Number.isFinite(running) ? running : 0) <= 0 && this.generationTps <= 0) {
        this.perStreamTps = null;
      }
      const firstTokens = cur.ttftCount != null && before.ttftCount != null ? cur.ttftCount - before.ttftCount : 0;
      if (firstTokens > 0 && cur.ttftSum != null && before.ttftSum != null) {
        this.ttftSeconds = Math.round(((cur.ttftSum - before.ttftSum) / firstTokens) * 1000) / 1000;
      }
      const waitingFirst = this._applyDs41Prefill(cur, before);
      this.decodeActive = running > 0 && deltaOut > 0;
      this.prefillActive = running > 0 && (waitingFirst || deltaOut === 0);
    }

    this.totalOutputTokens = decoded;
    const prompt = counter("ds41_prompt_tokens_total");
    this.totalPromptTokens = prompt;
    this.totalCachedTokens = cur.cached != null && prompt != null ? Math.min(cur.cached, prompt) : cur.cached;
    const queried = cur.cached != null && cur.computed != null ? cur.cached + cur.computed : null;
    this.prefixCacheQueriesTotal = queried;
    this.prefixCacheHitsTotal = cur.cached;
    this.prefixCacheHitRate = queried > 0 ? Math.round((cur.cached / queried) * 10000) / 10000 : null;

    const lanes = counter("ds41_slots_total");
    this.requestsRunning = running;
    this.requestsWaiting = counter("ds41_queue_depth");
    this.slotsActive = running != null ? Math.round(running) : 0;
    this.slotsTotal = lanes != null ? Math.round(lanes) : 0;
    if (running > 0) this._runningSince ??= Date.now();
    else this._runningSince = null;
    this.inFlightSeconds =
      this._runningSince == null ? null : Math.round((Date.now() - this._runningSince) / 100) / 10;

    // The used gauge counts running requests only; parked (reusable) conversations hold pool rows it
    // does not report. So the share is of the pool, but no "free" figure may be derived from it.
    const pool = counter("ds41_kv_pool_tokens");
    const used = counter("ds41_kv_used_tokens");
    this._clearKvPool();
    this.kvCacheTokens = pool > 0 ? pool : null;
    this.kvCacheUsage = pool > 0 && used != null ? Math.min(1, used / pool) : null;

    // Accepted counts draft tokens only, without the verifier's own token.
    const drafted = counter("ds41_draft_tokens_total");
    const accepted = counter("ds41_accepted_tokens_total");
    this.mtpDraftedTotal = drafted;
    this.mtpAcceptedTotal = accepted;
    this.mtpAcceptanceRate =
      drafted > 0 && accepted != null ? Math.round((accepted / drafted) * 10000) / 10000 : null;

    // Same rule as vLLM's "abort"/"error": a cancelled request did not finish ok.
    this.requestStats = this._requestWindow.record(outcome("ok"), cur.lost, Date.now());
    this.clientDisconnectionsTotal = cancelled;

    const p95 = (name) => {
      const hist = this._parseHistogram(txt, name, `${name}_count`);
      const value = this._histogramQuantile(hist.buckets, hist.total, 0.95);
      return value == null ? null : Math.round(value * 1000) / 1000;
    };
    this.ttftP95Seconds = p95("ds41_time_to_first_token_seconds");
    this.e2eP95Seconds = p95("ds41_request_duration_seconds");
    this.prefillP95Seconds = p95("ds41_request_prefill_time_seconds");
    this.itlP95Seconds = p95("ds41_request_time_per_output_token_seconds");
    this.ttftSecondsTotal = cur.ttftSum;
    this.ttftCountTotal = cur.ttftCount;
    this.prefillSecondsTotal = cur.pairSec;
    this.prefillCountTotal = cur.pairCount;
    // ds41-fast publishes no separate decode-time series: decode is the request duration
    // beyond TTFT (the engine leaves decode out of its phase histograms).
    const latencySum = counter("ds41_request_duration_seconds_sum");
    const latencyCount = counter("ds41_request_duration_seconds_count");
    this.decodeSecondsTotal = latencySum != null && cur.ttftSum != null
      ? Math.max(0, latencySum - cur.ttftSum) : null;
    this.decodeCountTotal = latencySum != null && cur.ttftSum != null ? cur.ttftCount : null;
    this.latencySecondsTotal = latencySum;
    this.latencyCountTotal = latencyCount;
    this.requestLatencySeconds = latencyCount > 0 && latencySum != null
      ? Math.round((latencySum / latencyCount) * 1000) / 1000 : null;
    // One engine step is one speculative decode round; emitted/steps gives tokens per round.
    this.decodeRoundsTotal = cur.steps;
    this.tpotSecondsTotal = counter("ds41_request_time_per_output_token_seconds_sum");
    this.tpotCountTotal = counter("ds41_request_time_per_output_token_seconds_count");
  }

  /**
   * ds41-fast prefill rate over the requests that got their first token in the last minute.
   *
   * Tokens are counted at admission and seconds (TTFT, queue wait included) at the first token, so
   * the two only describe the same requests once nobody admitted is still waiting for one. Deltas are
   * therefore collected until first tokens catch up with admissions. A group in which a request was
   * cancelled or failed cannot be paired and is dropped, not guessed.
   * @returns {boolean} whether an admitted request still waits for its first token
   */
  _applyDs41Prefill(cur, before) {
    const now = Date.now();
    const state = (this._ds41Prefill ??= { open: null, window: [] });
    const keys = ["admitted", "ttftCount", "ttftSum", "computed", "cached", "lost"];
    if (keys.some((k) => cur[k] == null || before[k] == null)) {
      this._ds41Prefill = null;
      this.prefillTps = 0;
      this.prefillTpsSource = null;
      this.cachedPrefillTps = null;
      this.uncachedPrefillTps = null;
      return false;
    }
    const open = (state.open ??= Object.fromEntries(keys.map((k) => [k, 0])));
    for (const k of keys) open[k] += cur[k] - before[k];
    const waiting = open.ttftCount + open.lost < open.admitted;
    const paired = ["pairCount", "pairSec", "pairComputed", "pairCached"].every((k) => cur[k] != null && before[k] != null);
    if (paired && cur.pairCount > before.pairCount) {
      state.window.push({
        computed: cur.pairComputed - before.pairComputed,
        cached: cur.pairCached - before.pairCached,
        sec: cur.pairSec - before.pairSec,
        at: now,
      });
    }
    if (!waiting) {
      if (!paired && open.lost === 0 && open.admitted > 0 && open.ttftCount === open.admitted && open.ttftSum > 0) {
        state.window.push({ computed: open.computed, cached: open.cached, sec: open.ttftSum, at: now });
      }
      state.open = null;
    }
    state.window = state.window.filter((w) => now - w.at < DS41_PREFILL_WINDOW_MS);
    const sum = (k) => state.window.reduce((n, w) => n + w[k], 0);
    const sec = sum("sec");
    const rate = (tokens) => (sec > 0 ? Math.round((tokens / sec) * 100) / 100 : null);
    this.uncachedPrefillTps = rate(sum("computed"));
    this.cachedPrefillTps = rate(sum("cached"));
    this.prefillTps = this.uncachedPrefillTps ?? 0;
    this.prefillTpsSource = sec > 0 ? "completed-split" : null;
    return waiting;
  }

  // ─── DGPP (HawkBearPig/dgpp) ───────────────────────────────────
  /**
   * Apply DGPP's Prometheus /metrics/prometheus text. DGPP answers owned_by
   * "dgpp" on /v1/models and publishes dgpp_* series (plus spec_decode_*
   * aliases): cumulative prompt/computed/cached/generation token counters,
   * scheduler gauges, KV pool capacity & fill ratio, speculative-decoding
   * draft acceptance, and TTFT/TPOT/E2E histograms.
   * @param {string} txt
   * @param {number} dtSec
   */
  _applyDgppMetrics(txt, dtSec) {
    const counter = (name) => {
      const v = this._getPromMetric(txt, name);
      return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
    };

    const version = /^dgpp_build_info\{[^}]*\bversion="([^"]+)"[^}]*\}/m.exec(String(txt || ""));
    this.engineVersion = version ? version[1] : null;

    const running = counter("dgpp_num_requests_running");
    const waiting = counter("dgpp_num_requests_waiting");
    const prefilling = counter("dgpp_num_requests_prefilling");
    const lanes = counter("dgpp_max_concurrent_requests");
    this.requestsRunning = running;
    this.requestsWaiting = waiting;
    if (running != null) this.slotsActive = Math.round(running);
    if (lanes != null) this.slotsTotal = Math.round(lanes);
    if (Number.isFinite(running) && running > 0) {
      if (this._runningSince == null) this._runningSince = Date.now();
    } else {
      this._runningSince = null;
    }
    this.inFlightSeconds =
      this._runningSince == null
        ? null
        : Math.round((Date.now() - this._runningSince) / 100) / 10;

    const prompt = counter("dgpp_prompt_tokens_total");
    const generated = counter("dgpp_generation_tokens_total");
    if (prompt == null || generated == null) {
      this._markUnmeasured("metrics had no dgpp token counters");
      return;
    }

    const reseed = this._seedNext === true;
    this._seedNext = false;
    if (reseed) {
      this.lastPrefillKinds = null;
      this.lastComputedPrefill = null;
      this.lastTtftSum = null;
      this.lastTtftCount = null;
    }
    const seeded = this._seedTokenCounts();
    const deltaOut = generated - this.lastTokenCounts.output;
    this.lastTokenCounts.input = prompt;
    this.lastTokenCounts.output = generated;
    this.totalOutputTokens = generated;
    this.totalPromptTokens = prompt;

    const cached = counter("dgpp_prompt_tokens_cached_total");
    const computed = counter("dgpp_prompt_tokens_computed_total");
    if (cached != null) this.totalCachedTokens = cached;
    if (cached != null && computed != null) {
      this._setPrefillSplitRates(cached, computed, dtSec);
    } else {
      this.cachedPrefillTps = null;
      this.uncachedPrefillTps = null;
      this.lastPrefillKinds = null;
    }

    if (seeded && !reseed && dtSec > 0 && dtSec < 10) {
      this.generationTps = Math.max(0, Math.round((deltaOut / dtSec) * 100) / 100);
      if (computed != null && this.lastComputedPrefill != null) {
        const dComputed = Math.max(0, computed - this.lastComputedPrefill);
        this._setPrefillTps(dComputed / dtSec, dComputed > 0);
      } else {
        this._setPrefillTps(0, false);
      }
    } else {
      this.generationTps = 0;
      this._setPrefillTps(0, false);
    }
    this.lastComputedPrefill = computed;

    // Live mean TTFT over the last poll window (summed across prefix_cache hit/miss labels).
    const ttftSum = counter("dgpp_time_to_first_token_seconds_sum");
    const ttftCount = counter("dgpp_time_to_first_token_seconds_count");
    if (ttftCount != null) {
      const deltaSum =
        ttftSum != null && this.lastTtftSum != null ? ttftSum - this.lastTtftSum : null;
      const deltaCount =
        this.lastTtftCount != null ? ttftCount - this.lastTtftCount : null;
      this.ttftSeconds =
        deltaSum != null && deltaCount != null && deltaCount > 0 && deltaSum >= 0
          ? Math.round((deltaSum / deltaCount) * 1000) / 1000
          : null;
      this.lastTtftCount = ttftCount;
    } else {
      this.ttftSeconds = null;
    }
    if (ttftSum != null) this.lastTtftSum = ttftSum;

    this.prefillActive =
      (prefilling != null && prefilling > 0) ||
      (Number.isFinite(running) && running > 0 && deltaOut <= 0);
    this.decodeActive =
      Number.isFinite(running) && running > 0 && (deltaOut > 0 || !this.prefillActive);

    // KV pool: DGPP exposes both fill ratio (0-1) and total token capacity.
    const kvUsageGauge = counter("dgpp_kv_cache_usage_perc");
    const kvBlocksUsed = counter("dgpp_kv_pool_blocks_in_use");
    const kvBlocksTotal = counter("dgpp_kv_pool_blocks_total");
    const kvUsage =
      kvUsageGauge != null
        ? Math.min(1, Math.max(0, kvUsageGauge))
        : kvBlocksUsed != null && kvBlocksTotal != null && kvBlocksTotal > 0
          ? Math.min(1, Math.max(0, kvBlocksUsed / kvBlocksTotal))
          : null;
    this.kvCacheUsage = kvUsage;

    const kvPoolTokens = counter("dgpp_kv_pool_tokens");
    this.kvCacheTokens = kvPoolTokens;
    this.kvCacheMemoryBytes = null;
    this.kvCacheUsageBasis = kvPoolTokens != null ? "pool" : null;
    if (kvPoolTokens != null && kvUsage != null) {
      this.kvCacheTokensAvailable = Math.max(0, Math.round(kvPoolTokens * (1 - kvUsage)));
    } else {
      this.kvCacheTokensAvailable = null;
    }

    this.preemptionsTotal = counter("dgpp_requests_shed_pool_total");

    // Speculative decoding (DFlash2 / MTP) draft acceptance over engine lifetime.
    const drafted =
      counter("dgpp_spec_decode_num_draft_tokens_total") ??
      counter("spec_decode_num_draft_tokens_total");
    const accepted =
      counter("dgpp_spec_decode_num_accepted_tokens_total") ??
      counter("spec_decode_num_accepted_tokens_total");
    this.mtpDraftedTotal = drafted;
    this.mtpAcceptedTotal = accepted;
    this.mtpAcceptanceRate =
      drafted != null && accepted != null && drafted > 0
        ? Math.round((accepted / drafted) * 10000) / 10000
        : null;

    const ttftHist = this._parseHistogram(
      txt,
      "dgpp_time_to_first_token_seconds",
      "dgpp_time_to_first_token_seconds_count"
    );
    const ttftP95 = this._histogramQuantile(ttftHist.buckets, ttftHist.total, 0.95);
    this.ttftP95Seconds = ttftP95 == null ? null : Math.round(ttftP95 * 1000) / 1000;

    const e2eHist = this._parseHistogram(
      txt,
      "dgpp_e2e_request_latency_seconds",
      "dgpp_e2e_request_latency_seconds_count"
    );
    const e2eP95 = this._histogramQuantile(e2eHist.buckets, e2eHist.total, 0.95);
    this.e2eP95Seconds = e2eP95 == null ? null : Math.round(e2eP95 * 1000) / 1000;

    const tpotHist = this._parseHistogram(
      txt,
      "dgpp_request_time_per_output_token_seconds",
      "dgpp_request_time_per_output_token_seconds_count"
    );
    const tpotP95 = this._histogramQuantile(tpotHist.buckets, tpotHist.total, 0.95);
    if (tpotP95 != null) {
      this.itlP95Seconds = Math.round(tpotP95 * 1000) / 1000;
    } else {
      const itlHist = this._parseHistogram(
        txt,
        "dgpp_inter_token_latency_seconds",
        "dgpp_inter_token_latency_seconds_count"
      );
      const itlP95 = this._histogramQuantile(itlHist.buckets, itlHist.total, 0.95);
      this.itlP95Seconds = itlP95 == null ? null : Math.round(itlP95 * 1000) / 1000;
    }
  }

  /**
   * Apply EXL3 tools/serve_openai.py GET /health.
   * Live tok/s from cumulative counter diffs so idle → 0.
   * @param {Record<string, unknown>} data
   * @param {number} dtSec
   */
  _applyExl3Health(data, dtSec) {
    const prompt = Number(data?.prompt_tokens_total);
    const completion = Number(data?.completion_tokens_total);
    const busy = data?.busy === true;
    const ctx = Number(data?.context_length);
    if (Number.isFinite(ctx) && ctx > 0) this.contextLength = Math.round(ctx);

    this.requestsRunning = busy ? 1 : 0;
    this.slotsActive = busy ? 1 : 0;
    this.slotsTotal = 1;
    this.kvCacheUsage = null;
    this._clearKvPool();
    this.requestsWaiting = null;
    this.ttftP95Seconds = null;
    this.ttftSeconds = null;
    this.preemptionsTotal = null;
    this.prefixCacheHitRate = null;
    this.e2eP95Seconds = null;
    this.itlP95Seconds = null;
    this.mtpAcceptanceRate = null;
    this.cachedPrefillTps = null;
    this.uncachedPrefillTps = null;

    if (!Number.isFinite(completion)) {
      this.generationTps = busy ? this.generationTps : 0;
      if (!busy) this.prefillTps = 0;
      return;
    }

    const seeded = this._seedTokenCounts();
    if (seeded && dtSec > 0 && dtSec < 10) {
      const deltaOut = completion - this.lastTokenCounts.output;
      this.generationTps = Math.max(0, Math.round((deltaOut / dtSec) * 100) / 100);
      if (Number.isFinite(prompt)) {
        const deltaIn = prompt - this.lastTokenCounts.input;
        this.prefillTps = Math.max(0, Math.round((deltaIn / dtSec) * 100) / 100);
      } else if (!busy && this.generationTps <= 0) {
        this.prefillTps = 0;
      }
    } else if (!busy) {
      this.generationTps = 0;
      this.prefillTps = 0;
    }

    if (Number.isFinite(prompt)) this.lastTokenCounts.input = prompt;
    this.lastTokenCounts.output = completion;
    this.totalOutputTokens = completion;
    if (Number.isFinite(prompt)) this.totalPromptTokens = prompt;
  }

  /** Drop live FreeToken rates after a failed or empty `/v1/stats`. Totals stay. */
  _clearFreeTokenRates() {
    this.generationTps = 0;
    this.prefillTps = 0;
    this.kvCacheUsage = null;
    this.kvCacheUsageBasis = null;
    this.kvCacheTokens = null;
    this.kvCacheTokensAvailable = null;
    this.kvCacheMemoryBytes = null;
    this.ttftSeconds = null;
    this.ttftP95Seconds = null;
    this.e2eP95Seconds = null;
    this.requestsWaiting = null;
    this.preemptionsTotal = null;
  }

  /**
   * Apply FreeToken GET /v1/stats.
   * `throughput.*_tps` is already a 5s sliding window (0 when idle), so it is
   * not differenced. `requests.ttft_mean_ms` is a mean. `requests.p95_ms` is
   * end-to-end request latency, not TTFT p95. Queue length, slot capacity, and
   * preemptions are not in the payload and stay unset.
   * @param {unknown} data
   */
  _applyFreeTokenStats(data) {
    if (!LlmProbe._statsLookLikeFreeToken(data)) {
      this._clearFreeTokenRates();
      return;
    }
    const stats = /** @type {Record<string, any>} */ (data);
    // Rates come from FreeToken's window, not from differencing these totals,
    // so a restart (new instance_id, or counters that went backwards) cannot
    // spike tok/s. The new totals are adopted as-is.

    const decode = Number(stats.throughput.decode_tps);
    const prefill = Number(stats.throughput.prefill_tps);
    this.generationTps = Math.max(0, Math.round(decode * 100) / 100);
    this.prefillTps = Math.max(0, Math.round(prefill * 100) / 100);

    const requests = stats.requests;
    const active = Number(requests.active);
    this.requestsRunning = Number.isFinite(active) && active >= 0 ? Math.round(active) : null;
    // No concurrency capacity in /v1/stats. Do not invent a slot total from `active`.
    this.slotsActive = 0;
    this.slotsTotal = 0;
    this.requestsWaiting = null;
    this.preemptionsTotal = null;
    this.ttftP95Seconds = null;

    const prompt = Number(requests.prompt_tokens_total);
    const completion = Number(requests.completion_tokens_total);
    if (Number.isFinite(prompt) && prompt >= 0) this.totalPromptTokens = prompt;
    if (Number.isFinite(completion) && completion >= 0) this.totalOutputTokens = completion;

    const ttftMeanMs = Number(requests.ttft_mean_ms);
    this.ttftSeconds =
      Number.isFinite(ttftMeanMs) && ttftMeanMs >= 0
        ? Math.round((ttftMeanMs / 1000) * 1000) / 1000
        : null;
    const p95Ms = Number(requests.p95_ms);
    this.e2eP95Seconds =
      Number.isFinite(p95Ms) && p95Ms >= 0 ? Math.round((p95Ms / 1000) * 1000) / 1000 : null;

    const kv = stats.kv;
    if (
      kv &&
      typeof kv === "object" &&
      Number(kv.total_pages) > 0 &&
      Number.isFinite(Number(kv.used_pages))
    ) {
      const total = Number(kv.total_pages);
      const used = Math.max(0, Number(kv.used_pages));
      this.kvCacheUsage = Math.round((Math.min(used, total) / total) * 1000) / 1000;
      const page = Number(kv.page_size);
      if (Number.isFinite(page) && page > 0) {
        this.kvCacheTokens = Math.round(total * page);
        this.kvCacheTokensAvailable = Math.max(0, Math.round((total - used) * page));
        // The page gauge is the used fraction of this pool.
        this.kvCacheUsageBasis = "pool";
      } else {
        this.kvCacheTokens = null;
        this.kvCacheTokensAvailable = null;
        this.kvCacheUsageBasis = null;
      }
    } else {
      this.kvCacheUsage = null;
      this.kvCacheUsageBasis = null;
      this.kvCacheTokens = null;
      this.kvCacheTokensAvailable = null;
    }

    const ctx = Number(stats.model?.ctx);
    if (Number.isFinite(ctx) && ctx > 0) this.contextLength = Math.round(ctx);
    if (stats.model?.id) applyModelRef(this, stats.model.id);
  }

  _clearStrataRates() {
    this.generationTps = 0;
    this.prefillTps = 0;
    this.decodeActive = false;
    this.prefillActive = false;
    this.generationTpsSource = null;
    this.slotsActive = 0;
    this.requestsRunning = null;
    this.requestsWaiting = null;
  }

  /**
   * Strata v0.1.45 JSON /metrics. Totals advance only at completion, so never
   * difference them for live TPS. Slot states can differ from live.state,
   * which describes only the newest active request in batch mode.
   */
  _applyStrataMetrics(data) {
    this._clearStrataRates();
    const live = data?.live;
    if (!data?.engine || typeof data.engine !== "object" || Array.isArray(data.engine) ||
      !live || !["idle", "unloaded", "reading", "generating"].includes(live.state)) {
      throw new Error("Invalid Strata /metrics payload");
    }
    const nonnegative = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
    const rate = (value) => Math.round(value * 100) / 100;
    // Solo mode omits slots. A malformed/missing batch list must not be
    // mistaken for solo mode and authorize a rate from the selected request.
    if ((Object.hasOwn(live, "slots") && !Array.isArray(live.slots)) ||
      (nonnegative(live.parallel) > 0 && !Array.isArray(live.slots))) {
      throw new Error("Invalid Strata slot metrics");
    }
    const slots = Array.isArray(live.slots) ? live.slots : [];
    const reading = slots.filter((s) => s?.state === "reading");
    const decoding = slots.filter((s) => s?.state === "decoding");
    const occupied = reading.length + decoding.length;
    const capacity = nonnegative(live.parallel);
    this.slotsTotal = capacity > 0 ? capacity : (Math.max(slots.length, this._strataStatusCapacity || 0) || 1);
    const active = Number.isInteger(live.active) && live.active > 0 ? live.active : null;
    this.slotsActive = slots.length > 0 ? occupied : (live.state === "reading" || live.state === "generating" ? (active ?? 1) : 0);
    this.requestsRunning = nonnegative(live.running) ?? this.slotsActive;
    // FIFO queued, engine waiting and admitting are different/overlapping
    // populations; adding them would double-count waiting requests.
    this.requestsWaiting = nonnegative(live.queued);
    if (live.state !== "unloaded") {
      this.decodeActive = decoding.length > 0 || live.state === "generating";
      this.prefillActive = reading.length > 0 || live.state === "reading";
    }

    const windowRate = nonnegative(live.tok_s);
    if (this.decodeActive && live.state === "generating" && windowRate != null) {
      this.generationTps = rate(windowRate);
      this.generationTpsSource = "window";
    } else if (this.decodeActive && decoding.length > 0 &&
      (!Object.hasOwn(live, "outside_slots") || nonnegative(live.outside_slots) === 0) &&
      decoding.every((s) => nonnegative(s.tok_s) != null)) {
      // The newest request may be reading, hiding the aggregate window rate.
      // Slot TPS is generated/(now-first_token), so label this decode mean
      // explicitly. Never publish a partial sum when any slot rate is missing.
      this.generationTps = rate(decoding.reduce((sum, s) => sum + s.tok_s, 0));
      this.generationTpsSource = "slot-mean";
    }
    // PP progress is engine-global and can survive an earlier batch request.
    // The UI labels this as the last reported mean, never aggregate prefill.
    // Oversized prompts can take Strata's solo path even with batch enabled.
    // Confirm unfinished engine progress before showing its mean while every
    // batch slot is idle; queued requests alone are not prefill evidence.
    const promptRead = nonnegative(live.prompt_read);
    const promptTotal = nonnegative(live.prompt_total);
    const outsidePrefill = nonnegative(live.outside_slots) > 0 &&
      promptRead > 0 && promptTotal > promptRead;
    if (this.prefillActive && live.state === "reading" &&
      (slots.length === 0 || reading.length > 0 || outsidePrefill)) {
      this.prefillTps = rate(nonnegative(live.prefill_tok_s_mean) ?? 0);
    }

    const totals = data.totals ?? {};
    this.totalPromptTokens = nonnegative(totals.prompt_tokens);
    this.totalOutputTokens = nonnegative(totals.output_tokens) ?? 0;
    this.totalCachedTokens = nonnegative(totals.reused);
    // Keep the /v1/models value when this payload carries no usable limit.
    const maxContext = nonnegative(data.engine.max_context);
    if (maxContext > 0) this.contextLength = maxContext;
    this.gpuMemoryUtilization = null;
    this.kvCacheUsage = null;
    this._clearEngineMemory();
    this.cachedPrefillTps = null;
    this.uncachedPrefillTps = null;
    this.ttftSeconds = null;
    this.ttftP95Seconds = null;
    this.e2eP95Seconds = null;
    this.itlP95Seconds = null;
    this.preemptionsTotal = null;
    this.prefixCacheHitRate = null;
    this.mtpAcceptanceRate = null;
  }

  /**
   * Apply TensorFold GET /health.
   * Live decode tok/s is the completion-counter diff (idle → 0). The first sample
   * only seeds the baseline. Prefill tok/s uses `prefill_seconds_total` when the
   * server sends it (prompt tokens ÷ actual prefill time), otherwise the EXL3
   * poll-window diff. `{ok: true}` with no counters stays at 0.
   * CUDA 0.6.0 sizes the slot tile from `streams.max`; MLX uses `max_batch_size`.
   * @param {Record<string, unknown> | null} data
   * @param {number} dtSec
   */
  _applyTensorFoldHealth(data, dtSec) {
    const health = data && typeof data === "object" && !Array.isArray(data) ? data : {};
    // A failed or empty read is "no observation now", not the previous pool still being true.
    if (!data || typeof data !== "object" || Array.isArray(data)) this.cache = null;
    // A prompt is being processed right now (no live rate exists for it, see below).
    this.prefillActive = Number(health.streams?.prefilling ?? health.streams?.filling) > 0;
    // Number(null) is 0: a null counter means "absent", not "zero".
    const prompt = health.prompt_tokens_total == null ? NaN : Number(health.prompt_tokens_total);
    const completion = health.completion_tokens_total == null ? NaN : Number(health.completion_tokens_total);
    const prefillSec = Number(health.prefill_seconds_total);
    if (Number.isFinite(completion) && !this._tensorfoldSeeded) {
      if (Number.isFinite(prompt)) this.lastTokenCounts.input = prompt;
      this.lastTokenCounts.output = completion;
      if (Number.isFinite(prefillSec)) this._tensorfoldPrefillSeconds = prefillSec;
      this._tensorfoldSeeded = true;
      this._tokenCountsSeeded = true;
      this.generationTps = 0;
      this.prefillTps = 0;
    }
    const prevIn = this.lastTokenCounts.input;
    const prevPrefillSec = this._tensorfoldPrefillSeconds;
    const prevCached = this._tensorfoldPrevCached ?? null;
    this._applyExl3Health(health, dtSec);
    // The single slot _applyExl3Health sets belongs to an EXL3 server. A TensorFold build serves
    // several streams at once and says how many only as `streams.max` or `max_batch_size` below;
    // one that says neither (its /health is just {"status": "ok"}, /metrics and /v1/models carry no
    // stream count either) has an unknown capacity, so no total is shown rather than a made-up 1.
    this.slotsTotal = 0;
    // TensorFold 0.5.0 (cuda/health.py) publishes cumulative cached prompt tokens
    // alongside the EXL3-style counters; older builds omit it (stays null).
    const cached = health.cached_tokens_total == null ? NaN : Number(health.cached_tokens_total);
    if (Number.isFinite(cached) && cached >= 0) this.totalCachedTokens = cached;
    this._tensorfoldPrevCached = Number.isFinite(cached) && cached >= 0 ? cached : null;
    const batch = Number(health.max_batch_size);
    if (Number.isFinite(batch) && batch > 0) this.slotsTotal = Math.round(batch);
    // CUDA health.requests_running counts open generate calls, including waiting
    // work. Prefer occupied streams over that legacy fallback; streams.max is
    // capacity, not a cap to hide a request/slot semantic mismatch.
    const streams =
      health.streams && typeof health.streams === "object" && !Array.isArray(health.streams)
        ? health.streams
        : {};
    const max = Number(streams.max);
    if (Number.isFinite(max) && max > 0) this.slotsTotal = Math.round(max);
    // null must not read as 0 busy streams (Number(null) === 0).
    const count = (v) => (v == null ? NaN : Number(v));
    const decoding = count(streams.decoding);
    // prefilling/filling describe the same lanes; never add both.
    const prefilling = count(streams.prefilling ?? streams.filling);
    const paused = count(streams.paused);
    const laneCounts = [decoding, prefilling, paused];
    const hasStreams = health.streams && typeof health.streams === "object" && !Array.isArray(health.streams);
    const running = hasStreams
      ? laneCounts.some((n) => Number.isFinite(n) && n >= 0)
        ? laneCounts.reduce((sum, n) => sum + (Number.isFinite(n) && n >= 0 ? n : 0), 0)
        : NaN
      : count(health.requests_running); // Older health shapes have no stream breakdown.
    // EXL3's busy flag is not a measurement of TensorFold's concurrency.
    this.requestsRunning = Number.isFinite(running) && running >= 0 ? Math.round(running) : null;
    this.slotsActive = this.requestsRunning;
    // 0.6.0 CUDA sizes its KV pool in tokens: `pool_tokens` in all,
    // `pool_free_tokens` not held by a request (kept prompts count as held).
    const pool = count(health.pool_tokens);
    const poolFree = count(health.pool_free_tokens);
    if (Number.isFinite(pool) && pool > 0 && Number.isFinite(poolFree) && poolFree >= 0) {
      const used = 1 - Math.min(poolFree, pool) / pool;
      this.kvCacheUsage = Math.round(used * 10000) / 10000;
    }
    if (!Number.isFinite(prefillSec) || !Number.isFinite(prompt)) return;
    if (prevPrefillSec == null) {
      this._tensorfoldPrefillSeconds = prefillSec;
      return;
    }
    if (!(dtSec > 0 && dtSec < 10)) return;
    const dSec = prefillSec - prevPrefillSec;
    const dIn = prompt - prevIn;
    // `prompt_tokens_total` counts every prompt token, including those served from the prefix
    // cache (an agent re-sending a growing 50k-token conversation is ~95% cache hits), while
    // `prefill_seconds_total` is only the time spent computing. Dividing one by the other gave
    // 100k+ tok/s. Use computed (uncached) tokens when the build reports the cached total.
    const dCached =
      Number.isFinite(cached) && prevCached != null ? Math.max(0, cached - prevCached) : null;
    const dComputed = dCached == null ? dIn : Math.max(0, dIn - dCached);
    if (dSec > 0 && dComputed > 0) {
      // A request just finished: its average prefill rate. TensorFold publishes token and time
      // totals only for finished requests, so nothing is measurable while a long prefill runs;
      // keep the last finished rate on screen for a while instead of flashing to 0.
      this._tensorfoldLastPrefill = { tps: Math.max(0, Math.round((dComputed / dSec) * 100) / 100), at: Date.now() };
      this.prefillTps = this._tensorfoldLastPrefill.tps;
    } else if (this._tensorfoldLastPrefill && Date.now() - this._tensorfoldLastPrefill.at < 20_000) {
      this.prefillTps = this._tensorfoldLastPrefill.tps;
    } else {
      this.prefillTps = 0;
    }
    this._tensorfoldPrefillSeconds = prefillSec;
  }

  /**
   * Newer TensorFold builds put the server's own live rates in /health:
   * `live: { decode_tokens_per_second, prefill_tokens_per_second, connections, waiting }`.
   * Those are used as-is (no counter diff needed). Older builds have no `live` block.
   * @param {Record<string, unknown> | null} data
   */
  _applyTensorFoldLive(data) {
    const live = data && typeof data === "object" ? data.live : null;
    if (!live || typeof live !== "object" || Array.isArray(live)) return;
    const rate = (v) => {
      const n = v == null ? NaN : Number(v);
      return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
    };
    const decode = rate(live.decode_tokens_per_second);
    const prefill = rate(live.prefill_tokens_per_second);
    if (decode != null) {
      this.generationTps = decode;
      // The live rate is the /health decode state; the counter scrape below
      // must preserve it when the engine reports one.
      this.decodeActive = decode > 0;
      if (decode > 0) this.prefillActive = false;
    }
    if (prefill != null) this.prefillTps = prefill;
    if (prefill > 0) this.prefillTpsSource = "live";
    const waiting = live.waiting == null ? NaN : Number(live.waiting);
    if (Number.isFinite(waiting) && waiting >= 0) this.requestsWaiting = Math.round(waiting);
    const conns = live.connections == null ? NaN : Number(live.connections);
    if (Number.isFinite(conns) && conns >= 0 && this.requestsRunning == null) {
      this.requestsRunning = Math.round(conns);
      this.slotsActive = Math.round(conns);
    }
    // A build that publishes `live` and no `streams` block (this engine) leaves prefillActive to
    // the streams field, so a long prompt pass reads as "not measured live" for minutes while the
    // GPU is pegged. An open connection that is decoding nothing is a prompt pass; the vLLM path
    // already marks prefill the same way (running > 0 and no new output). An idle but still-open
    // connection reads the same way: it shows as a prompt pass until the connection closes.
    if (data.streams == null && Number.isFinite(conns) && conns > 0 && decode === 0) {
      this.prefillActive = true;
    }
  }

  /**
   * Apply Basalt's openmetrics-text /metrics body (basalt_* series, serve/prometheus.py).
   * Cumulative counters are differenced per poll window; the live gauges name the
   * phase (0 when idle), so a zero decode rate between two polls is a measured zero.
   * @param {string} txt
   * @param {number} dtSec
   */
  _applyBasaltMetrics(txt, dtSec) {
    const gen = this._getPromMetric(txt, "basalt_generation_tokens_total");
    const prompt = this._getPromMetric(txt, "basalt_prompt_tokens_total");
    const liveDecode = this._getPromMetric(txt, "basalt_decode_tokens_per_second");
    // Basalt 0.8 retains the prefill mean throughout generation. Match each
    // gauge to its own model before adding rates across a shared endpoint.
    const models = new Map();
    for (const line of txt.split("\n")) {
      if (!/^basalt_(?:model_state|(?:prefill|decode)_tokens_per_second|generation_tokens_total|decode_seconds_total|prompt_(?:tokens|seconds)_total|prefix_cache_hit_tokens_total|kv_cache_(?:used|capacity)_tokens)[{ \t]/.test(line)) continue;
      const model = line.match(/[{,]model_name="((?:\\.|[^"\\])*)"/)?.[1] ?? "";
      if (!models.has(model)) models.set(model, []);
      models.get(model).push(line);
    }
    let livePrefill = null;
    let used = 0;
    let capacity = 0;
    let completePool = true;
    const windows = new Map();
    let outputTokens = 0;
    let decodeSeconds = 0;
    let readTokens = 0;
    let readSeconds = 0;
    for (const [model, lines] of models) {
      const body = lines.join("\n");
      const previous = this._basaltWindows.get(model);
      const window = {};
      windows.set(model, window);

      // Basalt sums request decode times. Across several completions this
      // gives a time-weighted stream rate, never a live aggregate throughput.
      const written = this._getPromMetric(body, "basalt_generation_tokens_total");
      const duration = this._getPromMetric(body, "basalt_decode_seconds_total");
      const decode = this._getPromMetric(body, "basalt_decode_tokens_per_second");
      if (written != null && written >= 0 && duration != null && duration >= 0 && decode != null && decode >= 0) {
        const prev = previous?.decode;
        let seen = decode > 0;
        if (prev && dtSec > 0) {
          const delta = written - prev.written;
          const elapsed = duration - prev.duration;
          if (delta === 0 && elapsed === 0) seen ||= prev.seen;
          if (!prev.seen && delta > 0 && elapsed > 0) {
            outputTokens += delta;
            decodeSeconds += elapsed;
          }
        }
        window.decode = { written, duration, seen };
      }

      const rate = this._getPromMetric(body, "basalt_prefill_tokens_per_second");
      let observed = false;
      if (rate != null && rate >= 0) {
        const reading = this._getPromMetricLabeled(body, "basalt_model_state", "state", "reading");
        const hasState = this._getPromMetric(body, "basalt_model_state") > 0;
        observed = rate > 0 && (!hasState || reading > 0);
        livePrefill = (livePrefill ?? 0) + (observed ? rate : 0);
      }

      // Basalt accounts for a prompt at completion, possibly many decode polls
      // after reading it. Keep the live observation until those counters move.
      const tokens = this._getPromMetric(body, "basalt_prompt_tokens_total");
      const hits = this._getPromMetric(body, "basalt_prefix_cache_hit_tokens_total");
      const seconds = this._getPromMetric(body, "basalt_prompt_seconds_total");
      if (tokens != null && hits != null && hits >= 0 && tokens >= hits && seconds != null && seconds >= 0) {
        const prev = previous?.prompt;
        if (prev && dtSec > 0) {
          const elapsed = seconds - prev.seconds;
          const cached = hits - prev.hits;
          const read = tokens - prev.tokens - cached;
          if (!elapsed && tokens === prev.tokens && cached === 0) observed ||= prev.observed;
          // Match Basalt's BEST_MAX_READ_TOK_S guard against mismatched multi-run timings.
          if (!prev.observed && cached >= 0 && read > 0 && elapsed > 0 && read / elapsed <= 200_000) {
            readTokens += read;
            readSeconds += elapsed;
          }
        }
        window.prompt = { tokens, hits, seconds, observed };
      }

      // Elastic KV capacity can change between polls. Only combine matched pairs.
      const held = this._getPromMetric(body, "basalt_kv_cache_used_tokens");
      const limit = this._getPromMetric(body, "basalt_kv_cache_capacity_tokens");
      if (held == null || held < 0 || !(limit > 0) || held > limit) completePool = false;
      else {
        used += held;
        capacity += limit;
      }
    }
    this.kvCacheUsage = null;
    this._clearKvPool();
    if (![gen, prompt, liveDecode, livePrefill].every(v => Number.isFinite(v) && v >= 0)) {
      this._markUnmeasured("metrics missing Basalt token counters or rates");
      return;
    }

    this._basaltWindows = windows;
    // History only. A finished request must not turn either live gauge on.
    this.completedDecodeTps = liveDecode === 0 && decodeSeconds > 0
      ? Math.round((outputTokens / decodeSeconds) * 100) / 100 : null;
    this.completedPrefillTps = livePrefill === 0 && readSeconds > 0
      ? Math.round((readTokens / readSeconds) * 100) / 100 : null;

    if (completePool && capacity > 0) {
      this.kvCacheTokens = capacity;
      this.kvCacheTokensAvailable = capacity - used;
      this.kvCacheUsage = used / capacity;
      this.kvCacheUsageBasis = "pool";
    }

    const liveDecoding = liveDecode > 0;
    this.generationTps = Math.round(liveDecode * 100) / 100;
    this.totalOutputTokens = gen;
    this.lastTokenCounts.output = gen;
    this.totalPromptTokens = prompt;
    this.lastTokenCounts.input = prompt;

    const cached = this._getPromMetric(txt, "basalt_prefix_cache_hit_tokens_total");
    const queries = this._getPromMetric(txt, "basalt_prefix_cache_query_tokens_total");
    this.totalCachedTokens = cached != null && cached >= 0 ? Math.min(cached, prompt) : null;
    this.prefixCacheQueriesTotal = queries;
    this.prefixCacheHitRate =
      Number.isFinite(queries) && queries > 0 && Number.isFinite(cached)
        ? Math.round((cached / queries) * 10000) / 10000
        : null;

    // Spec decode acceptance: accepted over drafted.
    const drafted = this._getPromMetric(txt, "basalt_draft_tokens_total");
    const accepted = this._getPromMetric(txt, "basalt_draft_tokens_accepted_total");
    this.mtpDraftedTotal = drafted;
    this.mtpAcceptedTotal = accepted;
    this.mtpAcceptanceRate =
      Number.isFinite(drafted) && drafted > 0 && Number.isFinite(accepted)
        ? Math.round((accepted / drafted) * 10000) / 10000
        : null;

    // Queue gauges: running requests are the engine's active decode slots.
    const running = this._getPromMetric(txt, "basalt_requests_running");
    const waiting = this._getPromMetric(txt, "basalt_requests_waiting");
    this.requestsRunning = running;
    this.slotsActive = running;
    this.requestsWaiting = waiting;
    this.decodeActive = liveDecoding;
    this.prefillActive = livePrefill > 0;
    this.prefillTps = Math.round(livePrefill * 100) / 100;
    this.prefillTpsSource = this.prefillActive ? "live" : null;

    // Engine state for the panel's Engine tile: basalt_model_state names the
    // active state (idle/reading/generating/loading/asleep/unloaded); the sleep
    // pair reads as Sleeping, a working state as Active, none of them unknown.
    const asleep = this._getPromMetricLabeled(txt, "basalt_model_state", "state", "asleep");
    const unloaded = this._getPromMetricLabeled(txt, "basalt_model_state", "state", "unloaded");
    const working = ["idle", "reading", "generating", "loading"].some((state) => {
      const v = this._getPromMetricLabeled(txt, "basalt_model_state", "state", state);
      return Number.isFinite(v) && v > 0;
    });
    // A parked model can share the endpoint with a loaded one.
    if (working) this.gpuMemoryUtilization = 1;
    else if (asleep > 0 || unloaded > 0) this.gpuMemoryUtilization = 0;
    else this.gpuMemoryUtilization = null;

    // TTFT histogram: live mean over the window, plus the cumulative totals.
    const ttftSum = this._getPromMetric(txt, "basalt_time_to_first_token_seconds_sum");
    const ttftCount = this._getPromMetric(txt, "basalt_time_to_first_token_seconds_count");
    this.ttftSeconds = null;
    if (dtSec > 0 && Number.isFinite(ttftSum) && this.lastTtftSum != null && this.lastTtftCount != null) {
      const dSum = ttftSum - this.lastTtftSum;
      const dCount = Number.isFinite(ttftCount) ? ttftCount - (this.lastTtftCount ?? 0) : null;
      if (dCount != null && dCount > 0 && dSum >= 0) {
        this.ttftSeconds = Math.round((dSum / dCount) * 1000) / 1000;
      }
    }
    if (Number.isFinite(ttftSum)) this.ttftSecondsTotal = ttftSum;
    if (Number.isFinite(ttftCount)) this.ttftCountTotal = ttftCount;
    this.lastTtftSum = Number.isFinite(ttftSum) ? ttftSum : null;
    this.lastTtftCount = Number.isFinite(ttftCount) ? ttftCount : null;

    // Inter-token latency p95 from the TPOT histogram.
    const itlHist = this._parseHistogram(
      txt,
      "basalt_time_per_output_token_seconds",
      "basalt_time_per_output_token_seconds_count"
    );
    const itlP95 = this._histogramQuantile(itlHist.buckets, itlHist.total, 0.95);
    this.itlP95Seconds = itlP95 == null ? null : Math.round(itlP95 * 1000) / 1000;

    // TTFT and end-to-end latency p95 from their histograms.
    const ttftHist = this._parseHistogram(
      txt,
      "basalt_time_to_first_token_seconds",
      "basalt_time_to_first_token_seconds_count"
    );
    const ttftP95 = this._histogramQuantile(ttftHist.buckets, ttftHist.total, 0.95);
    this.ttftP95Seconds = ttftP95 == null ? null : Math.round(ttftP95 * 1000) / 1000;
    const e2eHist = this._parseHistogram(
      txt,
      "basalt_request_duration_seconds",
      "basalt_request_duration_seconds_count"
    );
    const e2eP95 = this._histogramQuantile(e2eHist.buckets, e2eHist.total, 0.95);
    this.e2eP95Seconds = e2eP95 == null ? null : Math.round(e2eP95 * 100) / 100;

    // Basalt exports device-wide usage once per GPU, including other processes.
    const memUsed = this._getPromMetric(txt, "basalt_gpu_memory_used_bytes");
    if (Number.isFinite(memUsed) && memUsed >= 0) this.deviceMemoryBytes = memUsed;

    // A multi-model endpoint has one context limit per model. Never sum them.
    const ctx = this._getPromMetricMax(txt, "basalt_max_context_tokens");
    if (Number.isFinite(ctx) && ctx > 0) this.contextLength = ctx;
  }

  /**
   * Basalt serves no open /version card: the engine's release lives on its JSON
   * /metrics (engine.version). Read it on the same TTL vLLM's /version uses; a
   * missed read is not a failure — the rates are what the poll is for.
   */
  async _refreshBasaltVersion() {
    if (this._engineVersionAt !== 0 && Date.now() - this._engineVersionAt < ENGINE_VERSION_TTL_MS) return;
    try {
      const res = await this._fetch(`${this.baseUrl}/metrics`, LLM_PROBE_TIMEOUT_MS);
      this._engineVersionAt = Date.now();
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      const version = typeof data?.engine?.version === "string" ? data.engine.version.trim() : "";
      if (version) this.engineVersion = version;
    } catch {
      this._engineVersionAt = Date.now();
    }
  }

  /**
   * ninfer: Prometheus-only engine (/metrics). Reads cumulative output tokens for the
   * live tok/s rate, per-pool KV-cache usage, spec-decode acceptance per position, and
   * the inter-token-latency histogram when the build exports buckets.
   * @param {number} dtSec seconds since the previous poll
   */
  async _applyNinferMetrics(dtSec) {
    let txt;
    try {
      const res = await this._fetch(`${this.baseUrl}/metrics`);
      if (!res.ok) return;
      txt = await res.text();
    } catch {
      return;
    }
    if (typeof txt !== "string" || !txt.includes("ninfer_")) return;

    // Cumulative output tokens → total + live rate (counter diff).
    const gen = this._getPromMetric(txt, "ninfer_generation_tokens_total");
    if (Number.isFinite(gen) && gen >= 0) {
      this.totalOutputTokens = gen;
      this.lastTokenCounts.output = gen;
      const prev = this._ninferPrevGen;
      if (dtSec > 0 && prev != null && gen >= prev) {
        this.generationTps = Math.round(((gen - prev) / dtSec) * 100) / 100;
      } else {
        this.generationTps = 0;
      }
      this._ninferPrevGen = gen;
    }

    // KV-cache usage is reported per pool; the text pool is the one that reflects
    // the served sequence cache, mtp is the spec-decode draft cache.
    const kvText = this._getPromMetricLabeled(txt, "ninfer_kv_cache_usage_ratio", "pool", "text");
    const kvMtp = this._getPromMetricLabeled(txt, "ninfer_kv_cache_usage_ratio", "pool", "mtp");
    if (Number.isFinite(kvText)) this.kvCacheUsage = Math.min(1, Math.max(0, kvText));
    else if (Number.isFinite(kvMtp)) this.kvCacheUsage = Math.min(1, Math.max(0, kvMtp));

    // Spec-decode acceptance: accepted / drafted across every reported position.
    let drafted = 0;
    let accepted = 0;
    let anyPosition = false;
    for (let pos = 1; pos <= 16; pos += 1) {
      const d = this._getPromMetricLabeled(
        txt,
        "ninfer_spec_decode_draft_tokens_per_pos_total",
        "position",
        String(pos)
      );
      const a = this._getPromMetricLabeled(
        txt,
        "ninfer_spec_decode_accepted_tokens_per_pos_total",
        "position",
        String(pos)
      );
      if (Number.isFinite(d)) {
        drafted += d;
        anyPosition = true;
      }
      if (Number.isFinite(a)) accepted += a;
    }
    this.mtpAcceptanceRate =
      anyPosition && drafted > 0 ? Math.round((accepted / drafted) * 10000) / 10000 : null;

    // Inter-token latency p95 when the build exports histogram buckets.
    const itlHist = this._parseHistogram(txt, "ninfer_inter_token_latency_seconds", "ninfer_inter_token_latency_seconds_count");
    const itlP95 = this._histogramQuantile(itlHist.buckets, itlHist.total, 0.95);
    this.itlP95Seconds = itlP95 == null ? null : Math.round(itlP95 * 1000) / 1000;

    // Prompt accounting: all input tokens (including prefix-cache hits), the cached
    // share, and the computed (uncached) prefill tokens the engine actually processed.
    const prompt = this._getPromMetric(txt, "ninfer_prompt_tokens_total");
    const cached = this._getPromMetric(txt, "ninfer_prompt_tokens_cached_total");
    const computedPrefill = this._getPromMetric(txt, "ninfer_prefill_tokens_total");
    if (Number.isFinite(prompt) && prompt >= 0) {
      this.totalPromptTokens = prompt;
      this.lastTokenCounts.input = prompt;
    }
    if (Number.isFinite(cached) && cached >= 0) {
      this.totalCachedTokens = Number.isFinite(prompt) ? Math.min(cached, prompt) : cached;
    }

    // Prefill rate uses the per-request prefill-time histogram as the denominator:
    // prompt tokens include prefix-cache hits, so a computed-only numerator can look
    // flat while prefill traffic is heavy. Split cached vs computed over that window.
    const pfSum = this._getPromMetric(txt, "ninfer_request_prefill_time_seconds_sum");
    const pfCount = this._getPromMetric(txt, "ninfer_request_prefill_time_seconds_count");
    if (dtSec > 0 && Number.isFinite(pfSum) && this._ninferPrevPrefillSum != null) {
      const dPrefillSeconds = pfSum - this._ninferPrevPrefillSum;
      const dPrompt = Number.isFinite(prompt) && this._ninferPrevPrompt != null ? prompt - this._ninferPrevPrompt : null;
      const dCached = Number.isFinite(cached) && this._ninferPrevCached != null ? cached - this._ninferPrevCached : null;
      const dComputed =
        Number.isFinite(computedPrefill) && this._ninferPrevComputed != null
          ? computedPrefill - this._ninferPrevComputed
          : null;
      if (dPrefillSeconds > 0) {
        const perSecond = (n) => Math.max(0, Math.round((n / dPrefillSeconds) * 100) / 100);
        // Headline is the COMPUTED prefill rate: prompt tokens are mostly prefix-cache
        // hits (83-98% on this fleet), so dividing all input by prefill time reports a
        // cache-ingestion rate that swings with hit ratio and reads absurd on a 5090.
        // The cached share stays visible as its own series.
        if (dComputed != null && dComputed >= 0) {
          this.prefillTps = perSecond(dComputed);
          this.uncachedPrefillTps = this.prefillTps;
        } else if (dPrompt != null && dPrompt >= 0) {
          this.prefillTps = perSecond(dPrompt);
        }
        if (dCached != null && dCached >= 0) this.cachedPrefillTps = perSecond(dCached);
        this.prefillActive = true;
      } else {
        // No prefill work finished in this window: idle, not a zero rate to display.
        this.prefillTps = 0;
        this.cachedPrefillTps = 0;
        this.uncachedPrefillTps = 0;
        this.prefillActive = false;
      }
    }
    if (Number.isFinite(pfSum)) this._ninferPrevPrefillSum = pfSum;
    if (Number.isFinite(pfCount)) this._ninferPrevPrefillCount = pfCount;
    if (Number.isFinite(prompt)) this._ninferPrevPrompt = prompt;
    if (Number.isFinite(cached)) this._ninferPrevCached = cached;
    if (Number.isFinite(computedPrefill)) this._ninferPrevComputed = computedPrefill;

    // Time to first token p95 (same histogram shape as the inter-token latency).
    const ttftHist = this._parseHistogram(
      txt,
      "ninfer_time_to_first_token_seconds",
      "ninfer_time_to_first_token_seconds_count"
    );
    const ttftP95 = this._histogramQuantile(ttftHist.buckets, ttftHist.total, 0.95);
    this.ttftP95Seconds = ttftP95 == null ? null : Math.round(ttftP95 * 1000) / 1000;
  }

  /**
   * rexl3: Prometheus-only engine (REXL3 runtime, sealed bundle). Its /health is only
   * {"status":"ok"}; every live number is a rexl3_* series on /metrics: cumulative token
   * totals, sequence/slot gauges, the KV pool, prefix cache, TTFT/E2E/ITL histograms and
   * MTP spec-decode counters. Best effort: text without rexl3_* series changes nothing.
   * @param {string} txt `GET /metrics` body
   * @param {number} dtSec seconds since the previous poll
   */
  _applyRexl3Metrics(txt, dtSec) {
    if (typeof txt !== "string" || !txt.includes("rexl3_")) return false;

    // Engine identity and state. The version rides on rexl3_build_info's labels
    // (the ignis_build_info shape); the one-hot rexl3_engine_state marks the
    // current state, and only "ok" — resident and serving — reads as Active on
    // the Engine tile. loading/draining/degraded/failed clear a previous Active
    // rather than keep it; a build without the series leaves the tile unreported.
    const version = /^rexl3_build_info\{[^}]*\bversion="([^"]+)"[^}]*\}/m.exec(txt);
    if (version) this.engineVersion = version[1].trim() || this.engineVersion;
    const engineState = this._getPromMetricLabeled(txt, "rexl3_engine_state", "state", "ok");
    if (engineState === 1) this.gpuMemoryUtilization = 1;
    else if (engineState === 0) this.gpuMemoryUtilization = null;

    // Occupancy this poll: active sequences fill slots, the queue waits, and the
    // engine's own prefilling gauge splits a busy engine between prefill and decode.
    const active = this._getPromMetric(txt, "rexl3_active_sequences");
    const prefilling = this._getPromMetric(txt, "rexl3_prefilling_sequences");
    const queue = this._getPromMetric(txt, "rexl3_queue_depth");
    const slots = this._getPromMetric(txt, "rexl3_slots_total");
    if (Number.isFinite(active)) {
      this.requestsRunning = active;
      this.slotsActive = active;
    }
    if (Number.isFinite(slots)) this.slotsTotal = slots;
    if (Number.isFinite(queue)) this.requestsWaiting = queue;
    if (Number.isFinite(prefilling)) this.prefillActive = prefilling > 0;
    if (Number.isFinite(active) && Number.isFinite(prefilling)) {
      this.decodeActive = active > 0 && active > prefilling;
    }

    // Cumulative output tokens → total + live decode rate (counter diff). The first
    // sample seeds the baseline; a lifetime total is not a rate (#326).
    const completion = this._getPromMetric(txt, "rexl3_completion_tokens_total");
    if (Number.isFinite(completion) && completion >= 0) {
      this.totalOutputTokens = completion;
      this.lastTokenCounts.output = completion;
      const prev = this._rexl3PrevGen;
      if (dtSec > 0 && prev != null && completion >= prev) {
        this.generationTps = Math.round(((completion - prev) / dtSec) * 100) / 100;
        this.generationTpsSource = "window";
      } else {
        this.generationTps = 0;
      }
      this._rexl3PrevGen = completion;
    }

    // Prompt accounting: all input tokens (including prefix-cache hits), the cached
    // share, and the computed prefill tokens the engine actually processed.
    const prompt = this._getPromMetric(txt, "rexl3_prompt_tokens_total");
    const cached = this._getPromMetric(txt, "rexl3_prefill_tokens_cached_total");
    const computed = this._getPromMetric(txt, "rexl3_prefill_tokens_processed_total");
    if (Number.isFinite(prompt) && prompt >= 0) {
      this.totalPromptTokens = prompt;
      this.lastTokenCounts.input = prompt;
    }
    if (Number.isFinite(cached) && cached >= 0) {
      this.totalCachedTokens = Number.isFinite(prompt) ? Math.min(cached, prompt) : cached;
    }

    // Prefill rate is the computed-token window diff: prompt tokens are mostly
    // prefix-cache hits, so the cached share gets its own series and never inflates
    // the headline rate (the v2.32.0 TensorFold lesson).
    if (dtSec > 0) {
      const perSecond = (n) => Math.max(0, Math.round((n / dtSec) * 100) / 100);
      if (Number.isFinite(computed) && this._rexl3PrevComputed != null) {
        if (computed >= this._rexl3PrevComputed) {
          this.prefillTps = perSecond(computed - this._rexl3PrevComputed);
          this.uncachedPrefillTps = this.prefillTps;
        } else {
          this.prefillTps = 0;
          this.uncachedPrefillTps = 0;
        }
      }
      if (Number.isFinite(cached) && this._rexl3PrevCached != null) {
        this.cachedPrefillTps = cached >= this._rexl3PrevCached ? perSecond(cached - this._rexl3PrevCached) : 0;
      }
    } else {
      this.prefillTps = 0;
      this.uncachedPrefillTps = 0;
      this.cachedPrefillTps = 0;
    }
    if (Number.isFinite(cached)) this._rexl3PrevCached = cached;
    if (Number.isFinite(computed)) this._rexl3PrevComputed = computed;

    // KV pool: total pool capacity + free tokens; the usage % alone when the pool
    // size is absent (the vLLM / TensorFold / Basalt convention).
    const kvUsed = this._getPromMetric(txt, "rexl3_kv_pool_tokens_used");
    const kvPool = this._getPromMetric(txt, "rexl3_kv_pool_tokens");
    const kvRatio = this._getPromMetric(txt, "rexl3_kv_cache_usage_ratio");
    if (Number.isFinite(kvUsed) && Number.isFinite(kvPool) && kvPool > 0) {
      this.kvCacheTokens = kvPool;
      this.kvCacheTokensAvailable = Math.max(0, kvPool - kvUsed);
      this.kvCacheUsage = Math.min(1, Math.max(0, kvUsed / kvPool));
      this.kvCacheUsageBasis = "pool";
    } else if (Number.isFinite(kvRatio)) {
      this.kvCacheUsage = Math.min(1, Math.max(0, kvRatio));
    }

    // Prefix cache: the engine's own hit ratio plus its cumulative counters.
    const hitRatio = this._getPromMetric(txt, "rexl3_prefix_cache_hit_ratio");
    if (Number.isFinite(hitRatio)) this.prefixCacheHitRate = hitRatio;
    const lookups = this._getPromMetric(txt, "rexl3_prefix_cache_lookups_total");
    const hits = this._getPromMetric(txt, "rexl3_prefix_cache_hits_total");
    if (Number.isFinite(lookups)) this.prefixCacheQueriesTotal = lookups;
    if (Number.isFinite(hits)) this.prefixCacheHitsTotal = hits;

    // MTP spec-decode acceptance: accepted / drafted, engine-wide.
    const drafted = this._getPromMetric(txt, "rexl3_spec_drafted_total");
    const accepted = this._getPromMetric(txt, "rexl3_spec_accepted_total");
    if (Number.isFinite(drafted) && drafted >= 0) this.mtpDraftedTotal = drafted;
    if (Number.isFinite(accepted) && accepted >= 0) this.mtpAcceptedTotal = accepted;
    if (Number.isFinite(drafted) && drafted > 0 && Number.isFinite(accepted)) {
      this.mtpAcceptanceRate = Math.round((accepted / drafted) * 10000) / 10000;
    }

    // Latency p95s from the engine's own histograms.
    const ttftHist = this._parseHistogram(txt, "rexl3_request_ttft_seconds", "rexl3_request_ttft_seconds_count");
    const ttftP95 = this._histogramQuantile(ttftHist.buckets, ttftHist.total, 0.95);
    this.ttftP95Seconds = ttftP95 == null ? null : Math.round(ttftP95 * 1000) / 1000;
    const e2eHist = this._parseHistogram(txt, "rexl3_request_e2e_seconds", "rexl3_request_e2e_seconds_count");
    const e2eP95 = this._histogramQuantile(e2eHist.buckets, e2eHist.total, 0.95);
    this.e2eP95Seconds = e2eP95 == null ? null : Math.round(e2eP95 * 1000) / 1000;
    const itlHist = this._parseHistogram(txt, "rexl3_token_batch_itl_seconds", "rexl3_token_batch_itl_seconds_count");
    const itlP95 = this._histogramQuantile(itlHist.buckets, itlHist.total, 0.95);
    this.itlP95Seconds = itlP95 == null ? null : Math.round(itlP95 * 1000) / 1000;
    return true;
  }

  /**
   * Lemonade Prometheus /metrics (`lemonade_model_*` per-model series, #444/#480).
   *
   * Per live captures, `lemonade_model_prompt_tokens_total` = total prompt (computed + cached),
   * `lemonade_model_input_tokens_total` = computed (uncached) prompt, and
   * `lemonade_model_cache_tokens_total` = prefix-cache-served prompt. Tracking deltas per
   * `model_name` keeps cumulative totals monotonic when a model unloads and drops from `/metrics`.
   *
   * @param {string} txt
   * @param {number} dtSec
   * @returns {boolean} whether Lemonade token counters were present
   */
  _applyLemonadeMetrics(txt, dtSec) {
    if (typeof txt !== "string" || !txt.includes("lemonade_model_")) return false;

    const readByModel = (metricName) => {
      const out = new Map();
      const esc = metricName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`^${esc}(?:\\{([^}]*)\\})?\\s+([\\d.eE+-]+)\\s*$`, "gm");
      let m;
      while ((m = re.exec(txt)) !== null) {
        const val = parseFloat(m[2]);
        if (!Number.isFinite(val)) continue;
        const labels = m[1] || "";
        const nameMatch = /\bmodel_name="([^"]*)"/.exec(labels);
        const key = nameMatch ? nameMatch[1] : "__default__";
        out.set(key, (out.get(key) || 0) + val);
      }
      return out;
    };

    const loadedMap = readByModel("lemonade_model_loaded");
    if (loadedMap.size > 0) {
      const resident = [];
      for (const [name, v] of loadedMap.entries()) {
        if (name !== "__default__" && v >= 1) resident.push(name);
      }
      this.models = resident;
      this.modelId = resident[0] ?? null;
    }

    const outMap = readByModel("lemonade_model_output_tokens_total");
    const promptMap = readByModel("lemonade_model_prompt_tokens_total");
    const inputMap = readByModel("lemonade_model_input_tokens_total");
    const cacheMap = readByModel("lemonade_model_cache_tokens_total");

    const modelKeys = new Set([...outMap.keys(), ...promptMap.keys(), ...inputMap.keys(), ...cacheMap.keys()]);
    if (modelKeys.size === 0) return false;

    let dOut = 0;
    let dPrompt = 0;
    let dComputed = 0;
    let dCached = 0;
    let sawCached = cacheMap.size > 0;
    let sawPrompt = promptMap.size > 0 || inputMap.size > 0 || cacheMap.size > 0;

    if (!this._lemonadeSeeded) {
      let sumOut = 0;
      let sumPrompt = 0;
      let sumComputed = 0;
      let sumCached = 0;
      for (const key of modelKeys) {
        const o = Math.max(0, outMap.get(key) ?? 0);
        const c = Math.max(0, cacheMap.get(key) ?? 0);
        const inp = Math.max(0, inputMap.get(key) ?? 0);
        const p = promptMap.has(key) ? Math.max(promptMap.get(key), inp + c) : inp + c;
        this._lemonadePrev.set(key, { output: o, prompt: p, computed: inp, cached: c });
        sumOut += o;
        sumPrompt += p;
        sumComputed += inp;
        sumCached += c;
      }
      this._lemonadeTotals = { output: sumOut, prompt: sumPrompt, computed: sumComputed, cached: sumCached };
      this._lemonadeSeeded = true;
      this.generationTps = 0;
      this.prefillTps = 0;
      this.uncachedPrefillTps = 0;
      this.cachedPrefillTps = 0;
      this.decodeActive = false;
      this.prefillActive = false;
      this.generationTpsSource = null;
    } else {
      for (const key of modelKeys) {
        const o = Math.max(0, outMap.get(key) ?? 0);
        const c = Math.max(0, cacheMap.get(key) ?? 0);
        const inp = Math.max(0, inputMap.get(key) ?? 0);
        const p = promptMap.has(key) ? Math.max(promptMap.get(key), inp + c) : inp + c;
        const prev = this._lemonadePrev.get(key);
        if (prev) {
          dOut += o >= prev.output ? o - prev.output : 0;
          dPrompt += p >= prev.prompt ? p - prev.prompt : 0;
          dComputed += inp >= prev.computed ? inp - prev.computed : 0;
          dCached += c >= prev.cached ? c - prev.cached : 0;
        } else {
          // Newly loaded model after initial seed: count its fresh tokens without spiking on huge counters
          dOut += o;
          dPrompt += p;
          dComputed += inp;
          dCached += c;
        }
        this._lemonadePrev.set(key, { output: o, prompt: p, computed: inp, cached: c });
      }
      this._lemonadeTotals.output += dOut;
      this._lemonadeTotals.prompt += dPrompt;
      this._lemonadeTotals.computed += dComputed;
      this._lemonadeTotals.cached += dCached;

      if (dtSec > 0 && dtSec < 10) {
        const perSec = (n) => Math.max(0, Math.round((n / dtSec) * 100) / 100);
        this.generationTps = perSec(dOut);
        this.prefillTps = perSec(inputMap.size > 0 ? dComputed : dPrompt);
        this.uncachedPrefillTps = inputMap.size > 0 ? perSec(dComputed) : null;
        this.cachedPrefillTps = sawCached ? perSec(dCached) : null;
        this.decodeActive = this.generationTps > 0;
        this.prefillActive = this.prefillTps > 0;
        this.generationTpsSource = this.decodeActive ? "window" : null;
      } else {
        this.generationTps = 0;
        this.prefillTps = 0;
        this.uncachedPrefillTps = inputMap.size > 0 ? 0 : null;
        this.cachedPrefillTps = sawCached ? 0 : null;
        this.decodeActive = false;
        this.prefillActive = false;
        this.generationTpsSource = null;
      }
    }

    this.totalOutputTokens = this._lemonadeTotals.output;
    this.lastTokenCounts.output = this._lemonadeTotals.output;
    if (sawPrompt) {
      this.totalPromptTokens = this._lemonadeTotals.prompt;
      this.lastTokenCounts.input = this._lemonadeTotals.prompt;
    }
    if (sawCached) {
      this.totalCachedTokens = Math.min(this._lemonadeTotals.cached, this._lemonadeTotals.prompt);
    }
    return true;
  }

  /**
   * TensorFold Prometheus /metrics (`tensorfold:*`): cumulative token totals (finished requests),
   * running / waiting requests and the MTP draft acceptance rate. Best effort: a miss changes nothing.
   * Builds whose /health is only `{"status": "ok"}` (tensorfold-native) report counters here alone,
   * so decode tok/s comes from this poll-window diff.
   * @param {number} [dtSec]
   * @param {boolean} [queueOnly=false] apply only the waiting gauge: for builds whose /health
   * carries the totals but no waiting count, /metrics is still the queue's only source.
   * @param {boolean} [preserveLiveDecode=false] retain /health decode while still collecting prefill timing.
   */
  /**
   * Apply TensorFold's `GET /health` → `live.cache` group (zig/src/core/lanes/cache.zig).
   *
   * The group is the engine's own accounting, so it is passed through, not derived: the four pool
   * categories are disjoint allocator spans whose sum is the capacity, the prompt-state store is a
   * separate byte budget, and `kv_cache_usage_ratio` is a per-stream ratio that never stands in for
   * any of it. A group that does not validate becomes `inconsistent`/`unsupported` with no values,
   * never a filled-in zero; a TensorFold build without the group becomes `unavailable` (an older
   * engine is not a measured idle pool).
   * @param {unknown} raw
   */
  /**
   * The engine restarted (its `engine_epoch` changed).
   *
   * The live panel's reuse share is cached tokens over prompt tokens, both cumulative since the
   * process started: carried across a restart, the two belong to different processes and the ratio
   * would describe neither — a fresh engine with 2k prompt and 100 cached tokens next to the old
   * process's 900k/1M would read as 90% reuse. The cached total is dropped until the new process
   * reports its own (the panel shows "—"), and the poll-window baselines are reseeded so the first
   * post-restart observation is not a negative delta clamped to a healthy zero.
   */
  _cacheRestarted() {
    this.totalCachedTokens = null;
    this.totalCachedTokensSource = null;
    this.prefixCacheHitRate = null;
    this._tensorfoldSeeded = false;
    this._tensorfoldPrevCached = null;
    this._tensorfoldPrefillSeconds = null;
    this.cachedPrefillTps = null;
    this.uncachedPrefillTps = null;
    this.lastPrefillKinds = null;
  }

  _applyTensorFoldCache(raw) {
    const count = (v) => {
      if (v == null) return null;
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
    };
    const bytes = (v) => {
      if (v == null) return null;
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };
    const stamp = (v) => {
      if (!(raw && typeof raw === "object" && !Array.isArray(raw))) return null;
      const epoch = raw.engine_epoch == null ? "" : String(raw.engine_epoch);
      const ns = Number(raw.observed_unix_ns);
      return {
        engineEpoch: epoch || null,
        // A u64 nanosecond stamp exceeds 2^53, so the millisecond figure is rounded here once
        // and used for ordering only; the raw epoch string stays the identity.
        observedAt: Number.isFinite(ns) && ns > 0 ? Math.round(ns / 1e6) : null,
      };
    };

    if (raw == null) {
      this.cache = { status: "unavailable", source: "health", reason: "engine reports no cache group" };
      return;
    }
    if (typeof raw !== "object" || Array.isArray(raw)) {
      this.cache = { status: "invalid", source: "health", reason: "cache group is not an object" };
      return;
    }
    const meta = stamp(raw) ?? { engineEpoch: null, observedAt: null };
    // A new engine epoch is a restarted engine: its cumulative counters began again at zero, so a
    // window that spans the restart has no reuse share to report (see _cacheRestarted). A failed read
    // never gets here, so a transient miss keeps the last epoch rather than re-baselining on nothing.
    if (meta.engineEpoch && this._cacheEpoch && meta.engineEpoch !== this._cacheEpoch) {
      this._cacheRestarted();
    }
    if (meta.engineEpoch) this._cacheEpoch = meta.engineEpoch;
    const version = Number(raw.schema_version);
    if (!Number.isFinite(version) || version !== 1) {
      this.cache = {
        status: "unsupported",
        source: "health",
        ...meta,
        schemaVersion: Number.isFinite(version) ? version : null,
        reason: "unknown cache schema version",
      };
      return;
    }
    const base = {
      source: "health",
      schemaVersion: version,
      engineEpoch: meta.engineEpoch,
      observedAt: meta.observedAt,
      // The engine's own limits: one request's positions, the streams it admits.
      contextLimitPositions: count(raw.context_limit_positions),
      streamCapacity: count(raw.stream_capacity),
    };

    if (raw.consistent !== true) {
      this.cache = { ...base, status: "inconsistent", pool: null, promptState: null, reason: "engine reports inconsistent accounting" };
      return;
    }

    let pool = null;
    let poolInvalid = false;
    const p = raw.pool;
    if (p != null && typeof p === "object" && !Array.isArray(p)) {
      const fields = {
        capacityPositions: count(p.capacity_positions),
        activeReservedPositions: count(p.active_reserved_positions),
        retainedPrefixPositions: count(p.retained_prefix_positions),
        retainedGrowthPositions: count(p.retained_growth_positions),
        unclaimedPositions: count(p.unclaimed_positions),
        validStates: count(p.valid_states),
        invalidationsTotal: count(p.invalidations_total),
        placementBlocksTotal: count(p.placement_blocks_total),
      };
      const spans = [
        fields.activeReservedPositions,
        fields.retainedPrefixPositions,
        fields.retainedGrowthPositions,
        fields.unclaimedPositions,
      ];
      const capacity = fields.capacityPositions;
      const complete = capacity != null && capacity > 0 && spans.every((v) => v != null);
      // The four categories are a partition (cache.zig's accountIvs); a report that does not add
      // up is a broken observation, not partial data to guess around.
      if (complete && spans.reduce((sum, v) => sum + v, 0) === capacity) pool = fields;
      else poolInvalid = true;
    }

    let promptState = null;
    let storeInvalid = false;
    const st = raw.prompt_state;
    if (st != null && typeof st === "object" && !Array.isArray(st)) {
      const enabled = st.enabled === true;
      const budgetBytes = bytes(st.budget_bytes);
      const heldBytes = bytes(st.held_bytes);
      const fields = {
        enabled,
        budgetBytes,
        heldBytes,
        spareBytes: bytes(st.spare_bytes),
        entries: count(st.entries),
        hitsTotal: count(st.hits_total),
        missesTotal: count(st.misses_total),
        evictionsTotal: count(st.evictions_total),
        refusalsTotal: count(st.refusals_total),
        failuresTotal: count(st.failures_total),
        failuresKeepTotal: count(st.failures_keep_total),
        failuresRestoreTotal: count(st.failures_restore_total),
        failuresPeerForgetTotal: count(st.failures_peer_forget_total),
      };
      if (enabled && (budgetBytes == null || heldBytes == null)) storeInvalid = true;
      else if (enabled && budgetBytes > 0 && heldBytes > budgetBytes) storeInvalid = true;
      else promptState = fields;
    }

    if (poolInvalid || storeInvalid) {
      this.cache = {
        ...base,
        status: "inconsistent",
        pool: poolInvalid ? null : pool,
        promptState: storeInvalid ? null : promptState,
        reason: poolInvalid
          ? "pool categories do not sum to the capacity"
          : "prompt-state storage exceeds its budget",
      };
      return;
    }

    const missing = [];
    if (!pool) missing.push("pool");
    if (!promptState || promptState.enabled !== true) missing.push("prompt_state");
    const status = missing.length === 0 ? "full" : missing.length === 2 ? "unavailable" : "partial";
    this.cache = {
      ...base,
      status,
      pool,
      promptState,
      missing,
      reason: status === "unavailable" ? "engine reports no cache values" : missing.length ? `missing: ${missing.join(", ")}` : null,
    };
  }

  /** Parse TensorFold's per-part KV rows, per-rank disk tiers, pair health and transfers. */
  _applyTensorFoldCluster(txt) {
    const gauge = (name) => this._getPromMetric(txt, `tensorfold:${name}`);
    const labeled = (name, key) => this._getPromLabeledSeries(txt, `tensorfold:${name}`, key);

    const parts = gauge("kv_shard_parts");
    const partRows = gauge("kv_shard_part_rows");
    const ranksReported = gauge("kv_shard_ranks");

    const partSeries = {
      freeRows: labeled("kv_shard_part_free", "part"),
      liveRows: labeled("kv_shard_part_live_rows", "part"),
      keptRows: labeled("kv_shard_part_kept_rows", "part"),
      twinRows: labeled("kv_shard_part_twin_rows", "part"),
      holdRows: labeled("kv_shard_part_hold_rows", "part"),
      liveStreams: labeled("kv_shard_part_live", "part"),
    };
    const partIds = new Set();
    for (const map of Object.values(partSeries)) for (const id of map.keys()) partIds.add(id);
    const partStats = [...partIds]
      .sort((a, b) => Number(a) - Number(b) || a.localeCompare(b))
      .map((id) => ({
        id,
        freeRows: partSeries.freeRows.get(id) ?? null,
        liveRows: partSeries.liveRows.get(id) ?? null,
        keptRows: partSeries.keptRows.get(id) ?? null,
        twinRows: partSeries.twinRows.get(id) ?? null,
        holdRows: partSeries.holdRows.get(id) ?? null,
        liveStreams: partSeries.liveStreams.get(id) ?? null,
      }));

    const rankSeries = {
      spillPoints: labeled("spill_points", "rank"),
      spillBlocks: labeled("spill_blocks", "rank"),
      storedBytes: labeled("spill_stored_bytes", "rank"),
      capacityBytes: labeled("spill_cap_bytes", "rank"),
      diskFreeBytes: labeled("spill_disk_free_bytes", "rank"),
      stagingBytes: labeled("spill_staging_bytes", "rank"),
      stagingPeakBytes: labeled("spill_staging_peak", "rank"),
      writesQueued: labeled("spill_writes_queued", "rank"),
      writesCommitted: labeled("spill_writes_committed", "rank"),
      writesFailed: labeled("spill_writes_failed", "rank"),
      writesPending: labeled("spill_writes_pending", "rank"),
      readBytes: labeled("spill_read_bytes", "rank"),
      readFailed: labeled("spill_read_failed", "rank"),
      dedupBlocks: labeled("spill_dedup_blocks", "rank"),
      dedupBytes: labeled("spill_dedup_bytes", "rank"),
      compatibleMisses: labeled("spill_compatible_misses", "rank"),
      crcErrors: labeled("spill_crc_errors", "rank"),
      sizeErrors: labeled("spill_size_errors", "rank"),
      evictedTurns: labeled("spill_evicted_turns", "rank"),
      evictedForks: labeled("spill_evicted_forks", "rank"),
      promptFetches: labeled("kv_shard_rank_prompt_fetches", "rank"),
      promptRows: labeled("kv_shard_rank_prompt_rows", "rank"),
      promptBytes: labeled("kv_shard_rank_prompt_bytes", "rank"),
      promptSyncs: labeled("kv_shard_rank_prompt_syncs", "rank"),
      fetchRounds: labeled("kv_shard_rank_fetch_rounds", "rank"),
      ownerRounds: labeled("kv_shard_rank_owner_rounds", "rank"),
      copies: labeled("kv_shard_rank_copies", "rank"),
      copyBytes: labeled("kv_shard_rank_copy_bytes", "rank"),
      plans: labeled("kv_shard_rank_plans", "rank"),
      checks: labeled("kv_shard_rank_checks", "rank"),
      transfersFailed: labeled("kv_shard_rank_transfers_failed", "rank"),
    };
    const rankIds = new Set();
    for (const map of Object.values(rankSeries)) for (const id of map.keys()) rankIds.add(id);
    const ranks = [...rankIds]
      .sort((a, b) => Number(a) - Number(b) || a.localeCompare(b))
      .map((id) => {
        const row = { id };
        for (const [field, map] of Object.entries(rankSeries)) row[field] = map.get(id) ?? null;
        return row;
      });

    const stalledRaw = gauge("pair_stalled");
    const brokenRaw = gauge("pair_broken");
    const pair = {
      failed: gauge("pair_failed"),
      busyMs: gauge("pair_busy_ms"),
      stallMs: gauge("pair_stall_ms"),
      stalled: stalledRaw === 1 ? true : stalledRaw === 0 ? false : null,
      broken: brokenRaw === 1 ? true : brokenRaw === 0 ? false : null,
    };

    const transfer = {
      carries: gauge("kv_shard_carries"),
      carryRescued: gauge("kv_shard_carry_rescued"),
      carryPressure: gauge("kv_shard_carry_pressure"),
      carryOthers: gauge("kv_shard_carry_others"),
      carryPaused: gauge("kv_shard_carry_paused"),
      moves: gauge("kv_shard_moves"),
      movedTokens: gauge("kv_shard_moved_tokens"),
      movedBytes: gauge("kv_shard_moved_bytes"),
      copies: gauge("kv_shard_copies"),
      copyBytes: gauge("kv_shard_copy_bytes"),
      promptFetches: gauge("kv_shard_prompt_fetches"),
      promptRows: gauge("kv_shard_prompt_rows"),
      promptBytes: gauge("kv_shard_prompt_bytes"),
      promptSyncs: gauge("kv_shard_prompt_syncs"),
      fetchRounds: gauge("kv_shard_fetch_rounds"),
      ownerRounds: gauge("kv_shard_owner_rounds"),
      transfersFailed: gauge("kv_shard_transfers_failed"),
      refusedNoTarget: gauge("kv_shard_refused_no_target"),
      noPart: gauge("kv_shard_no_part"),
      staled: gauge("kv_shard_staled"),
    };

    if (parts == null && partStats.length === 0 && ranks.length === 0) {
      this.cluster = null;
      return;
    }
    this.cluster = { parts, partRows, ranksReported, pair, partStats, ranks, transfer };
  }

  async _applyTensorFoldMetrics(dtSec, queueOnly = false, preserveLiveDecode = false) {
    // A full scrape is the only source of the live position gauges. Clear them
    // first so a failed, counterless or queue-only scrape reports unknown
    // instead of a position measured by an earlier poll.
    this.kvPoolUsage = null;
    this.prefillProgressTokens = null;
    this.generationProgressTokens = null;
    // Live free pool tokens come only from a full /metrics scrape; clear them
    // before returning early on a failed or non-TensorFold response while leaving
    // queue-only scrapes alone.
    if (!queueOnly) this.kvCacheTokensAvailable = null;
    // A failed scrape must not keep stale pair or per-rank readings.
    this.cluster = null;
    // Clear first: a scrape that answers without a counter (including a
    // queue-only poll) reports unknown, not the previous poll's value.
    this._clearCumulativeCounters();
    let txt;
    try {
      const res = await this._fetch(`${this.baseUrl}/metrics`);
      if (!res.ok) return;
      txt = await res.text();
    } catch {
      return;
    }
    if (typeof txt !== "string" || !txt.includes("tensorfold:")) return;
    this._applyTensorFoldCluster(txt);
    const m = (name) => this._getPromMetric(txt, `tensorfold:${name}`);
    const gen = queueOnly ? null : m("generation_tokens_total");
    const prompt = queueOnly ? null : m("prompt_tokens_total");
    if (Number.isFinite(gen) && gen >= 0) this.totalOutputTokens = gen;
    if (Number.isFinite(prompt) && prompt >= 0) this.totalPromptTokens = prompt;
    // Live prompt position: the tokens of the prompt being prefilled right now.
    // It advances during a long prefill while the completed counters stay frozen.
    if (!queueOnly) {
      const prefillProgress = m("prefill_progress_tokens");
      if (Number.isFinite(prefillProgress) && prefillProgress >= 0) {
        this.prefillProgressTokens = prefillProgress;
      }
    }
    // TensorFold publishes the prompt-cache split of finished requests under one of
    // several names (TENSORFOLD_CACHED_PROMPT_COUNTERS, in precedence order). Keep it
    // from this scrape's prompt total and never let a cached count exceed the prompt it
    // belongs to. Builds that publish none of them leave the previous value alone.
    let cachedTotal = null;
    if (!queueOnly) {
      for (const name of TENSORFOLD_CACHED_PROMPT_COUNTERS) {
        const value = m(name);
        if (Number.isFinite(value) && value >= 0) {
          cachedTotal = value;
          break;
        }
      }
    }
    if (cachedTotal != null) {
      this.totalCachedTokens =
        Number.isFinite(prompt) && prompt >= 0 ? Math.min(cachedTotal, prompt) : cachedTotal;
    }
    // The total moves only when a request finishes; `generation_tokens_running` counts the
    // tokens of requests still decoding. Their sum grows steadily while tokens are produced
    // (a finishing request moves its tokens from one to the other), so its diff is the live rate.
    // Prefill stays as is: prompt_tokens_total includes cached prefix tokens.
    if (Number.isFinite(gen) && gen >= 0) {
      const inFlight = m("generation_tokens_running");
      const produced = gen + (Number.isFinite(inFlight) && inFlight >= 0 ? inFlight : 0);
      // Progress evidence needs both halves of the position: a missing running
      // count would make the completed total look like a position and hide the
      // tokens of an in-flight request. The rate fallback below keeps `produced`.
      this.generationProgressTokens =
        Number.isFinite(inFlight) && inFlight >= 0 ? produced : null;
      this._tensorfoldScrapedCounters = true;
      const prev = this._tensorfoldPromProduced;
      this._tensorfoldPromProduced = produced;
      if (!preserveLiveDecode && prev != null && Number.isFinite(dtSec) && dtSec > 0) {
        this.generationTps = Math.max(0, Math.round(((produced - prev) / dtSec) * 100) / 100);
      }
    }
    // One source of truth for the concurrency count. TensorFold exports both
    // `requests_running` and the vLLM-style alias `num_requests_running` with
    // identical values (verified live); read the canonical name and fall back
    // to the alias only when the canonical series is absent. Never sum them.
    let running = queueOnly ? null : m("requests_running");
    if ((!Number.isFinite(running) || running < 0) && !queueOnly) running = m("num_requests_running");
    if (Number.isFinite(running) && running >= 0) {
      this.requestsRunning = Math.round(running);
      this.slotsActive = Math.round(running);
    }
    let waiting = m("requests_waiting");
    if (!Number.isFinite(waiting) || waiting < 0) waiting = m("num_requests_waiting");
    if (Number.isFinite(waiting) && waiting >= 0) this.requestsWaiting = Math.round(waiting);
    // Inkling and other /health-bare TensorFold builds expose capacity as
    // `tensorfold:lanes` on /metrics, not as streams.max / max_batch_size on /health.
    const lanes = m("lanes");
    if (Number.isFinite(lanes) && lanes > 0) this.slotsTotal = Math.round(lanes);

    if (!queueOnly) {
      // TensorFold exposes Prometheus histograms under the same names as its
      // vLLM-compatible aliases. A malformed/partial histogram yields null,
      // never a guessed percentile.
      // One validated read gives both the poll-time percentile and the cumulative bucket counts the
      // history sampler differences into window quantiles. A malformed histogram yields neither.
      const hist95 = (metric) => {
        const hist = this._parseHistogram(txt, `tensorfold:${metric}`, `tensorfold:${metric}_count`);
        const { buckets, total } = hist;
        if (!Number.isFinite(total) || total <= 0 || !buckets.length) return { value: null, cumulative: null };
        const last = buckets[buckets.length - 1];
        if (last.upper !== Infinity || Math.abs(last.count - total) > 1e-6) return { value: null, cumulative: null };
        let previousCount = 0;
        let previousUpper = -Infinity;
        for (const { upper, count } of buckets) {
          if (!Number.isFinite(count) || count < previousCount || count > total ||
              upper < 0 || upper <= previousUpper || (upper !== Infinity && !Number.isFinite(upper))) return { value: null, cumulative: null };
          previousCount = count;
          previousUpper = upper;
        }
        const value = this._histogramQuantile(buckets, total, 0.95);
        return {
          value: value == null ? null : Math.round(value * 1000) / 1000,
          cumulative: { edges: buckets.map((b) => b.upper), counts: buckets.map((b) => b.count) },
        };
      };
      const ttft = hist95("time_to_first_token_seconds");
      const latency = hist95("request_latency_seconds");
      const prefillHist = hist95("request_prefill_seconds");
      const decodeHist = hist95("request_decode_seconds");
      this.ttftP95Seconds = ttft.value;
      this.e2eP95Seconds = latency.value;
      this.itlP95Seconds = hist95("request_time_per_output_token_seconds").value;
      this.prefillP95Seconds = prefillHist.value;
      this.decodeP95Seconds = decodeHist.value;
      this.cacheHistograms =
        ttft.cumulative && latency.cumulative
          ? {
              ttft: ttft.cumulative,
              latency: latency.cumulative,
              ...(prefillHist.cumulative ? { prefill: prefillHist.cumulative } : {}),
              ...(decodeHist.cumulative ? { decode: decodeHist.cumulative } : {}),
            }
          : null;

      const mean = (metric) => {
        const sum = this._getPromMetric(txt, `tensorfold:${metric}_sum`);
        const count = this._getPromMetric(txt, `tensorfold:${metric}_count`);
        if (!Number.isFinite(sum) || sum < 0 || !Number.isFinite(count) || count <= 0) return null;
        return Math.round((sum / count) * 1000) / 1000;
      };
      this.ttftSeconds = mean("time_to_first_token_seconds");
      this.requestLatencySeconds = mean("request_latency_seconds");

      const pair = (primary, alias) => {
        const sum = m(`${primary}_sum`) ?? m(`${alias}_sum`);
        const count = m(`${primary}_count`) ?? m(`${alias}_count`);
        return {
          sum: Number.isFinite(sum) && sum >= 0 ? sum : null,
          count: Number.isFinite(count) && count >= 0 ? count : null,
        };
      };
      const prefillPair = pair("request_prefill_seconds", "request_prefill_time_seconds");
      this.prefillSecondsTotal = prefillPair.sum;
      this.prefillCountTotal = prefillPair.count;
      const decodePair = pair("request_decode_seconds", "request_decode_time_seconds");
      this.decodeSecondsTotal = decodePair.sum;
      this.decodeCountTotal = decodePair.count;
      const ttftPair = pair("time_to_first_token_seconds", "time_to_first_token_seconds");
      this.ttftSecondsTotal = ttftPair.sum;
      this.ttftCountTotal = ttftPair.count;
      const latencyPair = pair("request_latency_seconds", "e2e_request_latency_seconds");
      this.latencySecondsTotal = latencyPair.sum;
      this.latencyCountTotal = latencyPair.count;
      const tpotPair = pair("request_time_per_output_token_seconds", "request_time_per_output_token_seconds");
      this.tpotSecondsTotal = tpotPair.sum;
      this.tpotCountTotal = tpotPair.count;

      const decodeRounds = m("decode_rounds_total");
      if (Number.isFinite(decodeRounds) && decodeRounds >= 0) this.decodeRoundsTotal = decodeRounds;

      const queries = m("prefix_cache_queries_total");
      const hits = m("prefix_cache_hits_total");
      if (Number.isFinite(queries) && queries >= 0) this.prefixCacheQueriesTotal = queries;
      if (Number.isFinite(hits) && hits >= 0) this.prefixCacheHitsTotal = hits;
      this.prefixCacheHitRate =
        Number.isFinite(queries) && queries > 0 && Number.isFinite(hits)
          ? Math.max(0, Math.min(1, hits / queries))
          : null;

      const preemptions = m("preemptions_total");
      this.preemptionsTotal =
        Number.isFinite(preemptions) && preemptions >= 0 ? Math.round(preemptions) : null;

      const draftedTotal = m("mtp_drafted_total");
      const acceptedTotal = m("mtp_accepted_total");
      if (Number.isFinite(draftedTotal) && draftedTotal >= 0) this.mtpDraftedTotal = draftedTotal;
      if (Number.isFinite(acceptedTotal) && acceptedTotal >= 0) this.mtpAcceptedTotal = acceptedTotal;

      const deviceMemory = m("device_memory_bytes");
      const devicePeak = m("device_memory_peak_bytes");
      if (Number.isFinite(deviceMemory) && deviceMemory >= 0) this.deviceMemoryBytes = deviceMemory;
      if (Number.isFinite(devicePeak) && devicePeak >= 0) this.deviceMemoryPeakBytes = devicePeak;

      const disconnections = m("client_disconnections_total");
      if (Number.isFinite(disconnections) && disconnections >= 0) this.clientDisconnectionsTotal = disconnections;
    }

    // A multi-pool engine exports one 0–1 ratio per stream. `m()` sums every
    // matching series, so six half-empty streams would clamp at 1 and read as "full"
    // while every lane is mostly empty (#330). The worst lane is the number that
    // forecasts queueing/preemption pressure; on a single-series engine max is that
    // same value. Keep live per-stream detail separate from the headline.
    const kv = queueOnly ? null : this._getPromMetricMax(txt, "tensorfold:kv_cache_usage_ratio");
    if (Number.isFinite(kv) && kv >= 0) {
      this.kvCacheUsage = Math.min(1, kv);
      this.kvPoolUsage = this._getTensorFoldKvPools(txt);
    }
    // Absolute pool accounting from the engine's own shard math (#348): the pool
    // holds `kv_shard_parts` ownership parts of `kv_shard_part_rows` positions
    // each, and `kv_shard_part_free` sums the rows of each part nothing holds —
    // the pool's free positions (one row is one token position: three live
    // requests each reserved a multiple of 2048 rows of prompt + max tokens).
    // It is read on its own and never derived from the ratio above, which is one
    // stream's cache over its own context window, not a share of this pool: a
    // stream 2.3% into a 1M window read 0.023 while kept prompt states held a
    // third of the rows. A build without the series keeps the token counts null,
    // as before; a queue-only scrape leaves whatever the last full scrape read.
    // `Max` reads the two config gauges because a per-part export would repeat
    // the same values, and their sum would multiply the capacity.
    if (!queueOnly) {
      const parts = this._getPromMetricMax(txt, "tensorfold:kv_shard_parts");
      const partRows = this._getPromMetricMax(txt, "tensorfold:kv_shard_part_rows");
      const capacity =
        Number.isFinite(parts) && parts >= 1 && Number.isFinite(partRows) && partRows >= 1
          ? Math.round(parts) * Math.round(partRows)
          : null;
      const freeRows = this._getPromMetric(txt, "tensorfold:kv_shard_part_free");
      this.kvCacheTokens = capacity;
      this.kvCacheUsageBasis = capacity != null ? "stream" : null;
      this.kvCacheTokensAvailable =
        capacity != null && Number.isFinite(freeRows) && freeRows >= 0
          ? Math.min(capacity, Math.round(freeRows))
          : null;
    }
    const drafted = queueOnly ? null : m("mtp_drafted_total");
    const accepted = queueOnly ? null : m("mtp_accepted_total");
    if (Number.isFinite(drafted) && drafted > 0 && Number.isFinite(accepted)) {
      this.mtpAcceptanceRate = Math.max(0, Math.min(1, accepted / drafted));
    }
    // Per-stream decode rate from the server's own time-per-output-token
    // histogram: 1 / mean over the tokens finished since the last poll. The
    // histogram only moves when a request finishes, so with no finished
    // request in this window the previous value is held rather than flashed
    // to 0; with no histogram at all, fall back to aggregate / active streams.
    if (!queueOnly) {
      const tpotCount = m("request_time_per_output_token_seconds_count");
      const tpotSum = m("request_time_per_output_token_seconds_sum");
      if (Number.isFinite(tpotCount) && Number.isFinite(tpotSum) && tpotCount >= 0 && tpotSum >= 0) {
        if (
          this._tensorfoldTpotCount != null &&
          this._tensorfoldTpotSum != null &&
          tpotCount >= this._tensorfoldTpotCount
        ) {
          const dCount = tpotCount - this._tensorfoldTpotCount;
          const dSum = tpotSum - this._tensorfoldTpotSum;
          if (dCount > 0 && dSum > 0) {
            this.perStreamTps = Math.max(0, Math.round((dCount / dSum) * 100) / 100);
          }
        }
        this._tensorfoldTpotCount = tpotCount;
        this._tensorfoldTpotSum = tpotSum;
      } else {
        const running = Number(this.requestsRunning);
        const gen = Number(this.generationTps);
        if (Number.isFinite(gen) && gen > 0 && Number.isFinite(running) && running > 0) {
          this.perStreamTps = Math.max(0, Math.round((gen / running) * 100) / 100);
        } else if ((Number.isFinite(running) ? running : 0) <= 0 && (!(Number.isFinite(gen)) || gen <= 0)) {
          // Truly idle with nothing ever measured: no per-stream rate to show.
          this.perStreamTps = null;
        }
      }
    }
    // Prefill on /metrics-only builds (verified on a live server): during a
    // 35-second prefill prompt_tokens_total AND every prefill histogram stay
    // frozen — they advance only in the poll where the request finishes. So no
    // mid-prefill rate exists; derive the rate per request from the completion
    // window and HOLD it until the next finish, with a "prefilling" indicator
    // while a request is open and no tokens have been produced yet.
    // prompt_tokens_total counts the prompt tokens restored from the prompt cache too, while
    // the prefill seconds are the time spent computing the rest. With a cached counter
    // (cachedTotal above) the window is split: prefillTps and uncachedPrefillTps are the tokens
    // computed per prefill second of the last minute's finished requests, cachedPrefillTps the tokens
    // restored per prefill second (TENSORFOLD_PREFILL_WINDOW_MS says why a minute).
    // Without one the number stays an effective rate that includes cached tokens (the label says so).
    if (!queueOnly && Number.isFinite(dtSec) && dtSec > 0) {
      let prefillPrefix = null;
      if (m("request_prefill_seconds_count") != null) prefillPrefix = "request_prefill_seconds";
      else if (m("request_prefill_time_seconds_count") != null) prefillPrefix = "request_prefill_time_seconds";
      if (prefillPrefix && Number.isFinite(prompt) && prompt >= 0) {
        const pSum = m(`${prefillPrefix}_sum`);
        const pCount = m(`${prefillPrefix}_count`);
        if (Number.isFinite(pSum) && Number.isFinite(pCount) && pSum >= 0 && pCount >= 0) {
          const prevPrompt = this._tensorfoldPromptTokens;
          const livePrefill = this.prefillTpsSource === "live";
          const livePrefillRate = this.prefillTps;
          const prevSum = this._tensorfoldPrefillSum;
          const prevCount = this._tensorfoldPrefillCount;
          const prevCached = this._tensorfoldCachedTokens;
          const cachedNow = cachedTotal == null ? null : Math.min(cachedTotal, prompt);
          const split = cachedNow != null;
          let measured = false;
          if (
            prevPrompt != null && prevSum != null && prevCount != null &&
            prompt >= prevPrompt && pSum >= prevSum && pCount >= prevCount
          ) {
            const dPrompt = prompt - prevPrompt;
            const dSec = pSum - prevSum;
            // The cached tokens of the same window. When the build publishes the counter but this
            // window has no earlier value of it to subtract (first scrape with it, or it went back),
            // the window is skipped rather than counting cached tokens as computed.
            const comparable = !split || (prevCached != null && cachedNow >= prevCached);
            const dCached = split && comparable ? Math.min(dPrompt, cachedNow - prevCached) : 0;
            const dComputed = dPrompt - dCached;
            if (comparable && pCount > prevCount && dPrompt > 0) {
              if (split) {
                if (dSec > 0) this._tensorfoldPrefillWindow.push({ computed: dComputed, cached: dCached, sec: dSec, at: Date.now() });
              } else if (dSec >= 0.05 && dComputed >= 50) {
                // Sub-millisecond and tiny-prompt windows are too noisy to
                // measure reliably: require at least 50 ms and 50 tokens.
                // Effective rates include cache credit and vary by host; do not
                // cap them using one machine's cold-compute throughput.
                const rate = Math.max(0, Math.round((dComputed / dSec) * 100) / 100);
                this.perStreamPrefillTps = rate;
                this._tensorfoldPrefillMeasuredAt = Date.now();
                // Wins over the /health zeroing that ran earlier this poll.
                this.prefillTps = rate;
                measured = true;
              }
            }
          }
          if (split) {
            // The split replaces the effective per-request line: it would restate the computed
            // rate under a label that says "incl. cached tokens".
            this.perStreamPrefillTps = null;
            const cutoff = Date.now() - TENSORFOLD_PREFILL_WINDOW_MS;
            this._tensorfoldPrefillWindow = this._tensorfoldPrefillWindow.filter((w) => w.at >= cutoff);
            let computed = 0;
            let cachedTok = 0;
            let sec = 0;
            for (const w of this._tensorfoldPrefillWindow) {
              computed += w.computed;
              cachedTok += w.cached;
              sec += w.sec;
            }
            // A split needs at least one finished-request window to divide by. Until one has been
            // recorded the rates are unknown, not zero: publishing 0 here would turn an engine
            // that has simply served nothing yet into a measured "cached prefill 0 tok/s", and
            // that zero would be written to the history series as if it had been observed.
            if (this._tensorfoldPrefillWindow.length > 0) this._tensorfoldSplitSeen = true;
            if (!this._tensorfoldSplitSeen) {
              this.uncachedPrefillTps = null;
              this.cachedPrefillTps = null;
            } else {
              // Zero once a minute has passed with nothing finished, like the /health path's expiry.
              const enough = sec >= 0.05;
              const round2 = (v) => Math.max(0, Math.round(v * 100) / 100);
              this.uncachedPrefillTps = enough ? round2(computed / sec) : 0;
              this.cachedPrefillTps = enough ? round2(cachedTok / sec) : 0;
              this.prefillTps = this.uncachedPrefillTps;
            }
          } else if (!measured) {
            if (
              this.perStreamPrefillTps != null &&
              this._tensorfoldPrefillMeasuredAt != null &&
              Date.now() - this._tensorfoldPrefillMeasuredAt < 20_000
            ) {
              // Hold across polls: _applyExl3Health zeroes prefillTps from the
              // counterless /health every poll, so re-state the last real rate.
              this.prefillTps = this.perStreamPrefillTps;
            } else if (prevPrompt != null) {
              this.perStreamPrefillTps = null;
              this.prefillTps = 0;
            }
          }
          // Server restart / counter reset: re-seed, keep the held rate.
          this._tensorfoldPromptTokens = prompt;
          this._tensorfoldPrefillSum = pSum;
          this._tensorfoldPrefillCount = pCount;
          this._tensorfoldCachedTokens = cachedNow;
          // Label the measurement the UI shows: a completed-window rate (split or
          // effective), or the engine's live gauge. The re-seeding above ends the
          // completed window, so a source that survived it is re-stated explicitly.
          this.prefillTpsSource = split
            ? (this._tensorfoldSplitSeen ? "completed-split" : null)
            : this.perStreamPrefillTps != null
              ? "completed-effective"
              : null;
          if (livePrefill) {
            this.prefillTps = livePrefillRate;
            this.prefillTpsSource = "live";
          }
        }
      }
      // Without a /health live decode rate, this poll's counters are the only
      // decode signal: a request is open and tokens are moving. When /health
      // published a live rate, preserve its decode/prefill state instead.
      const openReq = Number.isFinite(this.requestsRunning) && this.requestsRunning > 0;
      const genRunning = m("generation_tokens_running");
      if (openReq && !preserveLiveDecode) {
        const decoding = Number.isFinite(this.generationTps) && this.generationTps > 0;
        this.decodeActive = decoding;
        // A lane with no generated tokens, or a live prompt position, means prefill.
        this.prefillActive =
          (Number.isFinite(genRunning) && genRunning === 0) ||
          this.prefillProgressTokens != null;
      }
    }
  }

  /**
   * Radiance only advances vllm:{prompt,generation}_tokens_total when a request
   * finishes, so counter deltas read 0 during a request and then spike on the
   * poll it completes in. It also exports live engine-rate gauges; use them
   * while the matching engine-step counters advance (the gauges decay slowly
   * after the engine goes idle, so the step counters gate them).
   * Older builds without the gauges keep the counter-derived rates.
   * @param {string} txt
   */
  _applyRadianceLiveRates(txt) {
    const decodeRate = this._getPromMetric(txt, "radiance:decode_tokens_per_second");
    const prefillRate = this._getPromMetric(txt, "radiance:prefill_tokens_per_second");
    const prefillSteps = this._getPromMetric(txt, "radiance:engine_steps_prefill_total");
    const decodeSteps = this._getPromMetric(txt, "radiance:engine_steps_decode_total");
    const mixedSteps = this._getPromMetric(txt, "radiance:engine_steps_mixed_total") ?? 0;
    if (decodeRate == null || prefillRate == null || prefillSteps == null || decodeSteps == null) {
      this.lastRadianceSteps = null;
      return;
    }
    const steps = { prefill: prefillSteps + mixedSteps, decode: decodeSteps + mixedSteps };
    const last = this.lastRadianceSteps;
    this.lastRadianceSteps = steps;
    if (last == null) return;
    const round2 = (v) => Math.max(0, Math.round(v * 100) / 100);
    const prefilling = steps.prefill > last.prefill;
    this.generationTps = steps.decode > last.decode ? round2(decodeRate) : 0;
    this.prefillTps = prefilling ? round2(prefillRate) : 0;
    this.prefillActive = prefilling && (this.requestsRunning ?? 0) > 0;
  }

  /**
   * Apply stock vLLM Prometheus /metrics (tok/s + inference tiles).
   * @param {string} txt
   * @param {number} dtSec
   */
  static _metricsLookLikeMlxServe(body) {
    return /(?:^|\n)mlx_serve:prefill_tokens_live(?:\{|\s)/m.test(String(body || ""));
  }

  /**
   * mlx-serve exports vLLM token counters but bumps them only when a request
   * finishes, so mid-request deltas are 0 and completion spikes. Its own series
   * move live: generation_tokens_live is cumulative including in-flight tokens,
   * and prefill_tokens_live is the in-flight prefill progress that
   * prefill_tokens_total absorbs at completion.
   */
  _applyMlxServeLiveRates(txt, dtSec) {
    const gen = this._getPromMetric(txt, "mlx_serve:generation_tokens_live");
    const prefillDone = this._getPromMetric(txt, "mlx_serve:prefill_tokens_total");
    const prefillLive = this._getPromMetric(txt, "mlx_serve:prefill_tokens_live");
    if (gen == null || prefillDone == null || prefillLive == null) {
      this._mlxServeLive = null;
      this.prefillProgressTokens = null;
      this.generationProgressTokens = null;
      return;
    }
    const prev = this._mlxServeLive;
    const cur = { gen, prefill: prefillDone + prefillLive };
    // Three states look the same arithmetically and are all "we do not know this interval's
    // rate" — not an engine that produced nothing. Reporting 0 would also overwrite the rates
    // _applyVllmMetrics just computed, so an unmeasured poll has to say so, as the Locals and
    // Splash readers do, and the cards, the rail and Prometheus then show "—" with the reason.
    if (!prev) {
      this._markUnmeasured("first mlx-serve sample; no earlier one to measure against", { reseed: false });
      this._mlxServeLive = cur;
      return;
    }
    if (cur.gen < prev.gen || cur.prefill < prev.prefill) {
      this._markUnmeasured("mlx-serve counters went backwards; the engine restarted");
      return; // _markUnmeasured cleared the baseline: the next poll re-seeds it.
    }
    if (!(dtSec > 0 && dtSec < 10)) {
      this._markUnmeasured("no mlx-serve sample within 10 s to measure against", { reseed: false });
      this._mlxServeLive = cur;
      return;
    }
    this._mlxServeLive = cur;
    // Publish the cumulative live positions so HealthEvaluator sees active mid-request
    // prefill/decode progress while vllm:*_tokens_total stay frozen until completion.
    this.prefillProgressTokens = cur.prefill >= 0 ? cur.prefill : null;
    this.generationProgressTokens = cur.gen >= 0 ? cur.gen : null;
    const rate = (d) => Math.max(0, Math.round((d / dtSec) * 100) / 100);
    this.generationTps = rate(cur.gen - prev.gen);
    this.prefillTps = rate(cur.prefill - prev.prefill);
  }

  _applyVllmMetrics(txt, dtSec) {
    // Optional counters are absent on some builds: clear first so a missing
    // series is unknown this poll, not the previous poll's value.
    this.prefillProgressTokens = null;
    this.generationProgressTokens = null;
    this._clearCumulativeCounters();
    const promptTokens = this._getVllmMetric(txt, "prompt_tokens_total");
    const genTokens = this._getVllmMetric(txt, "generation_tokens_total");
    const running = this._getVllmMetric(txt, "num_requests_running");
    const iterSum = this._getVllmMetric(txt, "iteration_tokens_total_sum");
    if (promptTokens != null && genTokens != null) {
      const seeded = this._seedTokenCounts();
      const deltaIn = promptTokens - this.lastTokenCounts.input;
      const deltaOut = genTokens - this.lastTokenCounts.output;
      this.lastTokenCounts.input = promptTokens;
      this.lastTokenCounts.output = genTokens;
      this.totalOutputTokens = genTokens;
      this.totalPromptTokens = promptTokens;
      // vLLM prefix-cache counters are token-granular (queries += prompt
      // tokens/request, hits += tokens served from cache), so cached_tokens
      // is directly the cumulative cached share of the prompt.
      const cachedTok =
        this._getVllmMetric(txt, "prompt_tokens_cached_total") ??
        this._getVllmMetric(txt, "prefix_cache_hits_total");
      if (cachedTok != null) this.totalCachedTokens = cachedTok;
      // prompt_tokens_total counts prefix-cache hits too; a 97%-cached agent
      // prompt would otherwise read as 100k+ tok/s "prefill". Only the
      // computed share is real prefill work.
      // vLLM splits prompt tokens by source: local_compute is the share that
      // actually ran prefill; the rest was served from prefix/external cache.
      // prompt_tokens_total counts both, so rates derived from it are inflated
      // whenever the prefix cache hits. Prefer this split when the engine
      // reports it; older builds only expose the plain cached counter.
      const srcCompute = this._getPromMetricLabeled(
        txt, "vllm:prompt_tokens_by_source_total", "source", "local_compute");
      const srcHit = this._getPromMetricLabeled(
        txt, "vllm:prompt_tokens_by_source_total", "source", "local_cache_hit");
      const srcExternal = this._getPromMetricLabeled(
        txt, "vllm:prompt_tokens_by_source_total", "source", "external_kv_transfer");
      const bySource = srcCompute != null && srcHit != null;
      // vLLM advances its prompt/compute counters when a request finishes, so a
      // delta over the poll window is a completion burst, not a rate. The engine
      // also publishes prefill seconds and computed tokens per finished request;
      // divide those to get the rate the prefill actually ran at.
      const prefillCount = this._getVllmMetric(txt, "request_prefill_time_seconds_count");
      const prefillTime = this._getVllmMetric(txt, "request_prefill_time_seconds_sum");
      const kvComputed = this._getVllmMetric(txt, "request_prefill_kv_computed_tokens_sum");
      const cacheServed = srcHit ?? cachedTok;
      const hasPrefillTiming =
        prefillCount != null && prefillTime != null && kvComputed != null && cacheServed != null;
      let completedPrefill = false;
      if (hasPrefillTiming) {
        const lastPrefill = this._lastPrefillTotals;
        if (lastPrefill != null && prefillCount > lastPrefill.count) {
          const dPrefillTime = prefillTime - lastPrefill.time;
          const dKvComputed = kvComputed - lastPrefill.kv;
          const dCacheServed = cacheServed - lastPrefill.cache;
          if (dPrefillTime > 0 && dKvComputed >= 0 && dCacheServed >= 0) {
            const prefillRate = Math.max(0, Math.round((dKvComputed / dPrefillTime) * 100) / 100);
            this.prefillTps = prefillRate;
            this.uncachedPrefillTps = prefillRate;
            this.cachedPrefillTps = Math.max(0, Math.round((dCacheServed / dPrefillTime) * 100) / 100);
            this._vllmPrefillCompletedAt = Date.now();
            completedPrefill = true;
          }
        }
        this._lastPrefillTotals = {
          count: prefillCount, time: prefillTime, kv: kvComputed, cache: cacheServed,
        };
        // The completed-window rate describes the window that ended, not the
        // engine now: hold it for the same 20 s the TensorFold window holds a
        // finished-request rate, then clear it once no new prefill has finished.
        // Without this the last rate latched forever on builds that publish the
        // per-request prefill histograms — `prefillTps > 0` re-stamped
        // lastActiveAt on every poll, so the card never went Idle (GitHub #384).
        if (
          !completedPrefill &&
          this._vllmPrefillCompletedAt != null &&
          Date.now() - this._vllmPrefillCompletedAt >= 20_000
        ) {
          this.prefillTps = 0;
          this.uncachedPrefillTps = null;
          this.cachedPrefillTps = null;
          this._vllmPrefillCompletedAt = null;
        }
      }
      const prevCached = this.lastPrefillKinds?.cached;
      const deltaCached =
        cachedTok != null && prevCached != null ? Math.max(0, cachedTok - prevCached) : 0;
      const deltaComputedIn =
        bySource && this.lastPromptCompute != null
          ? Math.max(0, srcCompute - this.lastPromptCompute)
          : Math.max(0, deltaIn - deltaCached);
      if (bySource) this.lastPromptCompute = srcCompute;
      else this.lastPromptCompute = null;
      if (!hasPrefillTiming) {
        this._setPrefillSplitRates(
          bySource ? srcHit + (srcExternal ?? 0) : cachedTok,
          bySource
            ? srcCompute
            : cachedTok != null
              ? Math.max(0, promptTokens - cachedTok)
              : null,
          dtSec
        );
      }
      const ttftSum = this._getVllmMetric(txt, "time_to_first_token_seconds_sum");
      const deltaIter =
        iterSum != null && this.lastIterSum != null ? iterSum - this.lastIterSum : 0;
      if (seeded && dtSec > 0 && dtSec < 10) {
        this.generationTps = Math.max(0, Math.round((deltaOut / dtSec) * 100) / 100);
        if (!hasPrefillTiming) {
          const deltaTtft =
            ttftSum != null && this.lastTtftSum != null ? ttftSum - this.lastTtftSum : 0;
          // Engine-step tokens include prefill+decode. Surplus over generation is
          // prefill, including the common case where a short/cached prefill lands
          // in the same poll as the first decode tokens.
          const prefillIter = Math.max(0, deltaIter - Math.max(0, deltaOut));
          const specNoise = deltaOut > 0 && prefillIter > 0 && prefillIter < deltaOut * 0.5;
          const livePrefill =
            prefillIter > 0 && !specNoise ? prefillIter / dtSec : 0;
          const finishedPrefill =
            deltaComputedIn > 0 && deltaTtft > 0
              ? deltaComputedIn / deltaTtft
              : deltaComputedIn > 0 && livePrefill <= 0
                ? deltaComputedIn / dtSec
                : 0;
          this.prefillTps = Math.max(
            0,
            Math.round((livePrefill > 0 ? livePrefill : finishedPrefill) * 100) / 100
          );
        }
      }
      // An open request that has not produced a decode token yet is in prefill;
      // the card shows "prefilling" instead of a zero rate.
      this.prefillActive =
        Number.isFinite(running) && running > 0 && deltaOut <= 0 && !completedPrefill;
      this.decodeActive = Number.isFinite(running) && running > 0 && !this.prefillActive;
      // Live mean TTFT over the last poll window from histogram sum/count deltas.
      // Computed BEFORE lastTtftSum is advanced so the delta is real, not 0.
      const ttftCount = this._getVllmMetric(txt, "time_to_first_token_seconds_count");
      if (ttftCount != null) {
        const deltaSum =
          ttftSum != null && this.lastTtftSum != null ? ttftSum - this.lastTtftSum : null;
        const deltaCount =
          this.lastTtftCount != null ? ttftCount - this.lastTtftCount : null;
        this.ttftSeconds =
          deltaSum != null && deltaCount != null && deltaCount > 0 && deltaSum >= 0
            ? Math.round((deltaSum / deltaCount) * 1000) / 1000
            : null;
        this.lastTtftCount = ttftCount;
      } else {
        this.ttftSeconds = null;
      }
      if (ttftSum != null) this.lastTtftSum = ttftSum;
    }
    if (iterSum != null) this.lastIterSum = iterSum;

    this.requestsRunning = running;
    if (running != null) this.slotsActive = Math.round(running);
    if (Number.isFinite(running) && running > 0) {
      if (this._runningSince == null) this._runningSince = Date.now();
    } else {
      this._runningSince = null;
    }
    this.inFlightSeconds =
      this._runningSince == null
        ? null
        : Math.round((Date.now() - this._runningSince) / 100) / 10;

    if (this.gpuMemoryUtilization == null) {
      const sleepState = this._getVllmMetric(txt, "engine_sleep_state");
      if (sleepState != null) this.gpuMemoryUtilization = sleepState;
    }

    this.requestsWaiting = this._getVllmMetric(txt, "num_requests_waiting");
    // Older vLLM (V0 engine) names the same gauge gpu_cache_usage_perc.
    this.kvCacheUsage =
      this._getVllmMetric(txt, "kv_cache_usage_perc") ??
      this._getVllmMetric(txt, "gpu_cache_usage_perc");
    this._applyVllmKvPool(txt);
    this.preemptionsTotal = this._getVllmMetric(txt, "num_preemptions_total");

    const ttftHist = this._parseVllmHistogram(txt, "vllm:time_to_first_token_seconds");
    const ttftP95 = this._histogramQuantile(ttftHist.buckets, ttftHist.total, 0.95);
    this.ttftP95Seconds = ttftP95 == null ? null : Math.round(ttftP95 * 1000) / 1000;

    const e2eHist = this._parseVllmHistogram(txt, "vllm:e2e_request_latency_seconds");
    const e2eP95 = this._histogramQuantile(e2eHist.buckets, e2eHist.total, 0.95);
    this.e2eP95Seconds = e2eP95 == null ? null : Math.round(e2eP95 * 1000) / 1000;

    const itlHist = this._parseVllmHistogram(txt, "vllm:inter_token_latency_seconds");
    const itlP95 = this._histogramQuantile(itlHist.buckets, itlHist.total, 0.95);
    this.itlP95Seconds = itlP95 == null ? null : Math.round(itlP95 * 1000) / 1000;

    const prefixHits = this._getVllmMetric(txt, "prefix_cache_hits_total");
    const prefixQueries = this._getVllmMetric(txt, "prefix_cache_queries_total");
    this.prefixCacheHitRate =
      prefixHits != null && prefixQueries != null && prefixQueries > 0
        ? Math.round((prefixHits / prefixQueries) * 10000) / 10000
        : null;
    if (prefixHits != null && prefixHits >= 0) this.prefixCacheHitsTotal = prefixHits;
    if (prefixQueries != null && prefixQueries >= 0) this.prefixCacheQueriesTotal = prefixQueries;

    // Optional histogram sums/counts; absent fields stay null.
    const cumulative = (field, name) => {
      const value = this._getVllmMetric(txt, name);
      if (value != null && Number.isFinite(value) && value >= 0) this[field] = value;
    };
    cumulative("ttftSecondsTotal", "time_to_first_token_seconds_sum");
    cumulative("ttftCountTotal", "time_to_first_token_seconds_count");
    cumulative("latencySecondsTotal", "e2e_request_latency_seconds_sum");
    cumulative("latencyCountTotal", "e2e_request_latency_seconds_count");
    cumulative("prefillSecondsTotal", "request_prefill_time_seconds_sum");
    cumulative("prefillCountTotal", "request_prefill_time_seconds_count");
    cumulative("decodeSecondsTotal", "request_decode_time_seconds_sum");
    cumulative("decodeCountTotal", "request_decode_time_seconds_count");
    cumulative("tpotSecondsTotal", "request_time_per_output_token_seconds_sum");
    cumulative("tpotCountTotal", "request_time_per_output_token_seconds_count");

    const requests = vllmRequestCounters(txt, this._getVllmMetric.bind(this), this._getVllmMetricLabeled.bind(this));
    this.requestStats = this._requestWindow.record(requests?.ok, requests?.failed, Date.now());

    const mtpAccepted = this._getVllmMetric(txt, "spec_decode_num_accepted_tokens_total");
    const mtpDrafted = this._getVllmMetric(txt, "spec_decode_num_draft_tokens_total");
    this.mtpAcceptanceRate =
      mtpAccepted != null && mtpDrafted != null && mtpDrafted > 0
        ? Math.round((mtpAccepted / mtpDrafted) * 10000) / 10000
        : null;
    if (mtpAccepted != null && mtpAccepted >= 0) this.mtpAcceptedTotal = mtpAccepted;
    if (mtpDrafted != null && mtpDrafted >= 0) this.mtpDraftedTotal = mtpDrafted;
  }

  /**
   * Apply SGLang /server_info (or deprecated /get_server_info).
   * Older builds expose total_input_tokens / total_output_tokens.
   * Current builds (metrics often off) expose sticky last_gen_throughput under
   * internal_states[i]. Only treat it as live after the value changes between
   * polls, then expire to 0 when it stops moving (idle leftover).
   * @param {Record<string, unknown>} sgData
   * @param {number} dtSec
   */
  /** Static metadata from SGLang /server_info (memory layout, context, model path, slots). */
  _applySglangServerInfoStatic(sgData) {
    this._clearKvPool();
    // Where the engine's memory went: model weights and the KV pool it
    // pre-allocated at start-up (GB, from the first scheduler that reports).
    const mem = LlmProbe._sglangMemoryUsage(sgData);
    this.weightsGb = LlmProbe._positiveNumber(mem?.weight);
    this.kvCacheGb = LlmProbe._positiveNumber(mem?.kvcache);

    // Prefer true max context (context_length / max_total_tokens). Do NOT use
    // max_total_num_tokens — that is the KV-cache pool budget across concurrent
    // sequences and is often ~2× the configured context (showed 2.1M for a 1M run).
    const explicitCtx =
      LlmProbe._positiveNumber(sgData.context_length) ??
      LlmProbe._positiveNumber(sgData.max_total_tokens);
    if (explicitCtx != null) {
      this.contextLength = explicitCtx;
    } else if (this.contextLength == null) {
      this.contextLength =
        LlmProbe._positiveNumber(sgData.max_req_input_len) ??
        LlmProbe._positiveNumber(sgData.max_total_num_tokens) ??
        null;
    }

    if (sgData.model_path) {
      applyModelRef(this, sgData.model_path);
    }

    const maxRunning = Number(sgData.max_running_requests);
    if (Number.isFinite(maxRunning) && maxRunning > 0) {
      this.slotsTotal = Math.round(maxRunning);
    }
  }

  _applySglangServerInfo(sgData, dtSec) {
    this._applySglangServerInfoStatic(sgData);

    const inTok = sgData.total_input_tokens;
    const outTok = sgData.total_output_tokens;
    // Newer SGLang builds expose total_cached_tokens (radix/prefix cache
    // served) next to the totals; older ones fall back to Prometheus.
    const cachedNum = Number(sgData.total_cached_tokens);
    const sgCached = Number.isFinite(cachedNum) && cachedNum >= 0 ? cachedNum : null;
    if (inTok != null && outTok != null) {
      const input = Number(inTok);
      const output = Number(outTok);
      if (Number.isFinite(input) && Number.isFinite(output)) {
        const seeded = this._seedTokenCounts();
        const deltaIn = input - this.lastTokenCounts.input;
        const deltaOut = output - this.lastTokenCounts.output;
        this.lastTokenCounts.input = input;
        this.lastTokenCounts.output = output;
        this.totalOutputTokens = output;
        this.totalPromptTokens = input;
        if (sgCached != null) {
          this.totalCachedTokens = sgCached;
          this.totalCachedTokensSource = "sglang:server-info";
        }
        this._sglangTotalsPolled = true;
        this._sglangTokenSource = "server_info";
        if (seeded && dtSec > 0 && dtSec < 10) {
          this.generationTps = Math.max(0, Math.round((deltaOut / dtSec) * 100) / 100);
          this._setPrefillTps(deltaIn / dtSec, deltaOut > 0);
        }
        return;
      }
    }

    // No cumulative counters — sticky last_gen_throughput only while it moves,
    // unless /v1/loads (or /get_load) says requests are in flight.
    const lastGen = LlmProbe._sglangLastGenThroughput(sgData);
    this.generationTps = this._sglangStickyThroughput(lastGen, this._sglangInflight());
  }

  /**
   * `internal_states[i].memory_usage` = `{ weight, kvcache, graph, … }` in GB.
   * @param {Record<string, unknown>} sgData
   * @returns {Record<string, unknown> | null}
   */
  static _sglangMemoryUsage(sgData) {
    const states = sgData?.internal_states;
    if (!Array.isArray(states)) return null;
    for (const st of states) {
      const mem = st && typeof st === "object" ? st.memory_usage : null;
      if (mem && typeof mem === "object" && !Array.isArray(mem)) return mem;
    }
    return null;
  }

  /**
   * KV pool fill (and its size, when /server_info did not give one) from
   * SGLang /metrics. `token_usage` is the share of the pool held by running
   * requests; builds without it get kv_used_tokens / max_total_num_tokens.
   * Max, not sum: tensor-parallel ranks each report the same pool.
   * @param {string} txt
   */
  _applySglangKvMetrics(txt) {
    const series = (name) =>
      this._getPromMetricMax(txt, `sglang:${name}`) ??
      this._getPromMetricMax(txt, `sglang_${name}`);
    let usage = series("token_usage");
    if (usage == null) {
      const used = series("kv_used_tokens");
      const total = series("max_total_num_tokens");
      if (used != null && total != null && total > 0) usage = used / total;
    }
    this.kvCacheUsage =
      usage != null && usage >= 0 ? Math.round(Math.min(1, usage) * 10000) / 10000 : null;
    if (this.kvCacheGb == null) {
      this.kvCacheGb = LlmProbe._positiveNumber(series("kv_cache_memory_usage_gb"));
    }
  }

  /** True when SGLang load probe reported running or waiting requests. */
  _sglangInflight() {
    return (
      this.slotsActive > 0 ||
      (this.requestsRunning != null && this.requestsRunning > 0) ||
      (this.requestsWaiting != null && this.requestsWaiting > 0)
    );
  }

  /**
   * Prefer /v1/loads (num_running_reqs). Fall back to /get_load, where
   * num_reqs is running + waiting.
   */
  async _probeSglangLoad() {
    this._sglangLoadGenTps = null;
    for (const path of ["/v1/loads", "/get_load"]) {
      try {
        const res = await this._fetch(`${this.baseUrl}${path}`);
        if (!res.ok) continue;
        const data = await res.json().catch(() => null);
        if (this._applySglangLoad(data)) return;
      } catch {
        /* try next */
      }
    }
  }

  /**
   * Apply SGLang /v1/loads or /get_load. Returns true when a row was applied.
   * @param {unknown} payload
   * @returns {boolean}
   */
  _applySglangLoad(payload) {
    const rows = LlmProbe._sglangLoadRows(payload);
    if (!rows.length) return false;
    let running = 0;
    let waiting = 0;
    let saw = false;
    let loadGen = null;
    for (const row of rows) {
      const gen = Number(row.gen_throughput);
      if (Number.isFinite(gen) && gen >= 0) {
        loadGen = loadGen == null ? gen : Math.max(loadGen, gen);
      }
      const wait = Number(row.num_waiting_reqs);
      const runDirect = Number(row.num_running_reqs);
      const total = Number(row.num_reqs);
      if (Number.isFinite(wait) && wait >= 0) {
        waiting += wait;
        saw = true;
      }
      if (Number.isFinite(runDirect) && runDirect >= 0) {
        running += runDirect;
        saw = true;
      } else if (Number.isFinite(total) && total >= 0) {
        const waitPart = Number.isFinite(wait) && wait >= 0 ? wait : 0;
        running += Math.max(0, total - waitPart);
        saw = true;
      }
    }
    if (!saw) return false;
    this._sglangLoadGenTps = loadGen;
    this.requestsRunning = running;
    this.requestsWaiting = waiting;
    this.slotsActive = Math.round(running);
    return true;
  }

  /**
   * @param {unknown} payload
   * @returns {Array<Record<string, unknown>>}
   */
  static _sglangLoadRows(payload) {
    if (payload == null) return [];
    if (Array.isArray(payload)) {
      return payload.filter((row) => row && typeof row === "object");
    }
    if (typeof payload !== "object") return [];
    if (Array.isArray(payload.loads)) {
      return payload.loads.filter((row) => row && typeof row === "object");
    }
    if (payload.num_reqs != null || payload.num_running_reqs != null) {
      return [payload];
    }
    return [];
  }

  /**
   * Map SGLang's sticky last_gen_throughput gauge to a live panel rate.
   * Returns 0 until the value changes between polls (avoids showing a stale
   * leftover after idle); stays live for a short window after each change.
   * When `inflight` is true (independent load signal), keep a positive rate
   * even if the gauge is not moving — a busy decode can report a constant value.
   * @param {number | null} raw
   * @param {boolean} [inflight]
   * @returns {number}
   */
  _sglangStickyThroughput(raw, inflight = false) {
    if (raw == null || !Number.isFinite(raw) || raw < 0) {
      this._sglangStickyTps = null;
      return 0;
    }
    const rounded = Math.round(raw * 100) / 100;
    const now = Date.now();
    const prev = this._sglangStickyTps;

    if (!prev) {
      // First sample after reset/start — seed only unless load says we are busy
      this._sglangStickyTps = {
        value: rounded,
        liveUntil: inflight && rounded > 0 ? now + SGLANG_STICKY_TPS_LIVE_MS : 0,
      };
      return inflight && rounded > 0 ? rounded : 0;
    }

    if (rounded !== prev.value) {
      this._sglangStickyTps = {
        value: rounded,
        liveUntil: now + SGLANG_STICKY_TPS_LIVE_MS,
      };
      return rounded;
    }

    if (prev.liveUntil > now) {
      return rounded;
    }
    if (inflight && rounded > 0) {
      return rounded;
    }
    return 0;
  }

  /**
   * @param {unknown} v
   * @returns {number | null}
   */
  static _positiveNumber(v) {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  /**
   * Max last_gen_throughput across internal_states (or top-level).
   * @param {Record<string, unknown>} sgData
   * @returns {number | null}
   */
  static _sglangLastGenThroughput(sgData) {
    if (!sgData || typeof sgData !== "object") return null;
    const top = Number(sgData.last_gen_throughput);
    if (Number.isFinite(top) && top >= 0) return top;

    const states = sgData.internal_states;
    if (!Array.isArray(states) || !states.length) return null;
    let best = null;
    for (const st of states) {
      if (!st || typeof st !== "object") continue;
      const v = Number(st.last_gen_throughput);
      if (!Number.isFinite(v) || v < 0) continue;
      if (best == null || v > best) best = v;
    }
    return best;
  }

  /**
   * Live decode tok/s. Current SGLang builds publish gen_throughput while a
   * request runs, and only then add the whole completion to
   * generation_tokens_total. Differencing that counter stays at 0 for the
   * whole decode and spikes once when the request ends.
   * Max, not sum: tensor-parallel ranks repeat the same gauge.
   * @param {string} txt
   * @returns {number | null}
   */
  _sglangGenGauge(txt) {
    const prom =
      this._getPromMetricMax(txt, "sglang:gen_throughput") ??
      this._getPromMetricMax(txt, "sglang_gen_throughput");
    if (prom != null) return prom;
    return this._sglangLoadGenTps;
  }

  /**
   * Cumulative prefill tokens that actually did compute (cache misses).
   * Prefers the per-mode counters; falls back to prompt − cached when only the
   * plain prompt counter exists. Kept separate from prompt_tokens_total, which
   * also counts cache-served tokens (the bulk of a warm session).
   * @param {string} txt
   * @returns {number | null}
   */
  _sglangPrefillComputeTokens(txt) {
    const direct =
      this._getPromMetricLabeled(txt, "sglang:realtime_tokens_total", "mode", "prefill_compute") ??
      this._getPromMetricLabeled(txt, "sglang_realtime_tokens_total", "mode", "prefill_compute") ??
      this._getPromMetricLabeled(txt, "sglang:prefill_effective_tokens_total", "mode", "input") ??
      this._getPromMetricLabeled(txt, "sglang_prefill_effective_tokens_total", "mode", "input");
    if (direct != null) return direct;
    const prompt =
      this._getPromMetric(txt, "sglang:prompt_tokens_total") ??
      this._getPromMetric(txt, "sglang_prompt_tokens_total");
    const cached = this._sglangCachedTokens(txt);
    if (prompt != null && cached != null) return Math.max(0, prompt - cached);
    return null;
  }

  /**
   * Apply SGLang Prometheus /metrics (--enable-metrics).
   * Supports both `sglang:` and `sglang_` prefixes.
   * @param {string} txt
   * @param {number} dtSec
   */
  _applySglangMetrics(txt, dtSec) {
    this._clearKvPool();
    const gen =
      this._getPromMetric(txt, "sglang:generation_tokens_total") ??
      this._getPromMetric(txt, "sglang_generation_tokens_total");
    const prompt =
      this._getPromMetric(txt, "sglang:prompt_tokens_total") ??
      this._getPromMetric(txt, "sglang_prompt_tokens_total");
    const running =
      this._getPromMetric(txt, "sglang:num_running_reqs") ??
      this._getPromMetric(txt, "sglang_num_running_reqs");
    const waiting =
      this._getPromMetric(txt, "sglang:num_queue_reqs") ??
      this._getPromMetric(txt, "sglang_num_queue_reqs");
    if (running != null) {
      this.requestsRunning = running;
      this.slotsActive = Math.round(running);
    }
    if (waiting != null) {
      this.requestsWaiting = waiting;
    }
    const gauge = this._sglangGenGauge(txt);
    const flags = {
      hasCounters: gen != null,
      hasRunning: running != null,
      hasWaiting: waiting != null,
      hasGenGauge: gauge != null,
    };
    if (gen == null) {
      if (gauge != null) {
        this.generationTps = Math.max(0, Math.round(gauge * 100) / 100);
      }
      return flags;
    }

    // Prefill accounting: the tile counts every prompt token taken in this
    // window — cache-served + computed — and the split rows below break it
    // down. The per-mode counters are exact; prompt_tokens_total alone cannot
    // tell the two apart (it also folds in host/storage hits), so it is the
    // fallback for builds without the realtime series.
    const prefillCompute = this._sglangPrefillComputeTokens(txt);
    const cached = this._sglangCachedTokens(txt);

    // Difference only against our own baseline; after a server-info hand-off
    // the first sample seeds instead of reporting the gap between two series.
    const seeded = this._seedTokenCounts();
    const ownsBaseline = this._sglangTokenSource !== "server_info";
    const canDiff = ownsBaseline && seeded && dtSec > 0 && dtSec < 10;
    if (canDiff) {
      const deltaOut = gen - this.lastTokenCounts.output;
      const gauge = this._sglangGenGauge(txt);
      const busy = (running != null && running > 0) || this._sglangInflight();
      if (gauge != null && busy) {
        this.generationTps = Math.max(0, Math.round(gauge * 100) / 100);
      } else if (gauge != null) {
        // Idle, or the completion just landed in the counter. The gauge already
        // carried the live rate; the counter jump is not another tok/s sample.
        this.generationTps = 0;
      } else {
        this.generationTps = Math.max(0, Math.round((deltaOut / dtSec) * 100) / 100);
      }
      if (prefillCompute == null && prompt != null) {
        // No per-mode counters: the prompt counter is the only total we have.
        const deltaIn = prompt - this.lastTokenCounts.input;
        this.prefillTps = Math.max(0, Math.round((deltaIn / dtSec) * 100) / 100);
      } else if (prefillCompute == null && deltaOut <= 0) {
        this.prefillTps = 0;
      }
    }
    // Seed outside the rate window too: on the first poll after a restart the
    // window is unusable, and a stale 0 baseline would turn the engine's
    // lifetime prompt counter into a rate on the next poll (#99).
    this.lastTokenCounts.output = gen;
    if (prompt != null) this.lastTokenCounts.input = prompt;
    this._sglangTokenSource = "prometheus";
    this.totalOutputTokens = gen;
    this.totalPromptTokens = prompt ?? null;
    // Lifetime cached share for the token ledger: the per-request counter (see
    // _sglangRequestCachedTokens), not the scheduler's per-chunk prefill_cache.
    this._setSglangCachedTotal(txt, this._sglangCachedTokens(txt));

    // The tile reads cache-served + computed; the split rows below show the
    // two parts. Poll-window rates, not latches: a window that prefilled
    // nothing reads 0 even while unrelated requests are still decoding
    // (holding the last value here kept a stale number on screen for hours).
    if (prefillCompute != null && cached != null) {
      this._setPrefillSplitRates(cached, prefillCompute, dtSec);
      if (
        canDiff &&
        this.uncachedPrefillTps != null &&
        this.cachedPrefillTps != null
      ) {
        const total = this.uncachedPrefillTps + this.cachedPrefillTps;
        this.prefillTps = Math.max(0, Math.round(total * 100) / 100);
      }
    }
    return flags;
  }

  /**
   * Cache split only — does not touch generation/prefill lastTokenCounts.
   * Rates use the scheduler's per-mode counters; the lifetime total uses the
   * per-request counter summed over its disjoint cache_source series.
   */
  _applySglangPrefillSplit(txt, dtSec) {
    const compute = this._sglangPrefillComputeTokens(txt);
    const cached = this._sglangCachedTokens(txt);
    this._setSglangCachedTotal(txt, cached);
    if (compute != null && cached != null) {
      this._setPrefillSplitRates(cached, compute, dtSec);
    }
  }

  /**
   * Lifetime cache-served prompt tokens for Token totals / Cost compare:
   * `sglang:cached_tokens_total` summed over every series. SGLang splits each
   * request's cached prefix into DISJOINT device / host / storage parts
   * (split_cached_prefix_by_tier), or writes one cache_source="total" series
   * when a build reports no breakdown, so the sum is exactly the per-request
   * `usage.prompt_tokens_details.cached_tokens` clients receive, and
   * prompt − it equals realtime_tokens_total{mode="prefill_compute"}.
   * The scheduler-side realtime{mode="prefill_cache"} counts prefix hits as
   * prefill chunks are admitted; on long agent sessions it ran ~5 % of prompt
   * tokens below the per-request count, so those cache hits were shown and
   * priced as computed prompt tokens (#448). It stays the source for the live
   * cached/uncached prefill tok/s split.
   * @param {string} txt
   * @returns {number | null}
   */
  _setSglangCachedTotal(txt, fallback) {
    const perRequest = this._sglangRequestCachedTokens(txt);
    if (perRequest != null) {
      this.totalCachedTokens = perRequest;
      this.totalCachedTokensSource = "sglang:request";
    } else if (fallback != null) {
      this.totalCachedTokens = fallback;
      this.totalCachedTokensSource = "sglang:realtime";
    }
  }

  _sglangRequestCachedTokens(txt) {
    return (
      this._getPromMetric(txt, "sglang:cached_tokens_total") ??
      this._getPromMetric(txt, "sglang_cached_tokens_total")
    );
  }

  _sglangCachedTokens(txt) {
    return (
      this._getPromMetricLabeled(txt, "sglang:realtime_tokens_total", "mode", "prefill_cache") ??
      this._getPromMetricLabeled(txt, "sglang_realtime_tokens_total", "mode", "prefill_cache") ??
      this._getPromMetricLabeled(txt, "sglang:cached_tokens_total", "cache_source", "device") ??
      this._getPromMetricLabeled(txt, "sglang_cached_tokens_total", "cache_source", "device") ??
      this._getPromMetricMax(txt, "sglang:cached_tokens_total") ??
      this._getPromMetricMax(txt, "sglang_cached_tokens_total")
    );
  }

  /** Prefer SGLang /model_info (or deprecated /get_model_info) over raw HF cache paths. Cached per model (#454). */
  async _enrichSglangModelInfo(servedModelId = null) {
    const modelKey = servedModelId || null;
    const cached = this._sglangModelInfoCache;
    if (cached && cached.modelKey === modelKey && Date.now() - cached.at < ENGINE_VERSION_TTL_MS) {
      if (cached.raw) applyModelRef(this, cached.raw);
      return;
    }
    for (const path of SGLANG_MODEL_INFO_PATHS) {
      try {
        const res = await this._fetch(`${this.baseUrl}${path}`);
        if (!res.ok) continue;
        const data = await res.json();
        const raw = data?.model_path || data?.tokenizer_path;
        if (!raw) continue;
        this._sglangModelInfoCache = { modelKey, raw, at: Date.now() };
        applyModelRef(this, raw);
        return;
      } catch {
        /* try next */
      }
    }
    this._sglangModelInfoCache = { modelKey, raw: null, at: Date.now() };
  }

  // ─── llama.cpp native path ────────────────────────────────
  /**
   * Apply llama.cpp / halogen Prometheus counters when a native `/slots` payload
   * carries no per-slot counters (halogen-flash-server only returns id/n_ctx).
   *
   * `llamacpp:prompt_tokens_total` counts computed (uncached) prompt tokens;
   * `halogen:prompt_tokens_cached_total` is the cache-served share. The token
   * ledger therefore wants their sum, while prefill tok/s follows the computed
   * share and the cached share gets its own split rate.
   *
   * @param {string} txt
   * @param {number} dtSec
   * @returns {boolean} whether token counters were present
   */
  _applyLlamaCppMetrics(txt, dtSec) {
    const predicted = this._getPromMetric(txt, "llamacpp:tokens_predicted_total");
    const computedPrompt = this._getPromMetric(txt, "llamacpp:prompt_tokens_total");
    const promptSeconds = this._getPromMetric(txt, "llamacpp:prompt_seconds_total");
    const predictedSeconds = this._getPromMetric(txt, "llamacpp:tokens_predicted_seconds_total");
    const cachedPrompt = this._getPromMetric(txt, "halogen:prompt_tokens_cached_total");
    const processing = this._getPromMetric(txt, "llamacpp:requests_processing");
    const deferred = this._getPromMetric(txt, "llamacpp:requests_deferred");
    const kvUsage = this._getPromMetric(txt, "llamacpp:kv_cache_usage_ratio");
    const kvUsed = this._getPromMetric(txt, "llamacpp:kv_cache_tokens");
    const kvPool = this._getPromMetric(txt, "halogen:kv_pool_positions");

    if (predicted == null && computedPrompt == null) return false;

    const seeded = this._seedTokenCounts();
    const dtValid = dtSec > 0 && dtSec < 10;
    const prevSeconds = this._llamaCppSeconds;
    let deltaOut = null;
    let deltaIn = null;
    let genInstant = null;
    let prefillInstant = null;

    if (seeded && dtValid) {
      if (predicted != null) {
        deltaOut = Math.max(0, predicted - this.lastTokenCounts.output);
        // llama.cpp/halogen update the token counters only when a request
        // completes, so dividing by the poll interval turns a long generation
        // into a spike. The cumulative process-time counters give the actual
        // request rate; fall back to the poll interval when they are absent.
        const dSec =
          predictedSeconds != null && prevSeconds?.predicted != null
            ? predictedSeconds - prevSeconds.predicted
            : null;
        const basis = dSec != null && dSec > 0 ? dSec : dtSec;
        genInstant = Math.max(0, Math.round((deltaOut / basis) * 100) / 100);
      }
      if (computedPrompt != null) {
        deltaIn = Math.max(0, computedPrompt - this.lastTokenCounts.input);
        const dSec =
          promptSeconds != null && prevSeconds?.prompt != null
            ? promptSeconds - prevSeconds.prompt
            : null;
        const basis = dSec != null && dSec > 0 ? dSec : dtSec;
        prefillInstant = Math.max(0, Math.round((deltaIn / basis) * 100) / 100);
      }
    }
    this._llamaCppSeconds = { prompt: promptSeconds, predicted: predictedSeconds };

    // Counters that only move on completion leave most polls with Δ=0. Hold the
    // last measured rate while the engine has work in flight, and for a short
    // grace after it goes idle, so steady load does not flicker to 0.
    const inFlight = processing != null && processing > 0;
    const stepSec = Number.isFinite(dtSec) && dtSec > 0 ? dtSec : 0;
    if ((genInstant ?? 0) > 0 || (prefillInstant ?? 0) > 0) {
      this._llamaCppRateAgeSec = 0;
    } else {
      this._llamaCppRateAgeSec = Math.min(this._llamaCppRateAgeSec + stepSec, 24 * 3600);
    }
    if ((genInstant ?? 0) > 0) this._llamaCppLastGenTps = genInstant;
    if ((prefillInstant ?? 0) > 0) this._llamaCppLastPrefillTps = prefillInstant;
    const holdRates = inFlight || this._llamaCppRateAgeSec <= LLAMA_CPP_RATE_HOLD_SEC;
    if (holdRates) {
      this.generationTps = this._llamaCppLastGenTps;
      this.prefillTps = this._llamaCppLastPrefillTps;
    } else {
      this.generationTps = 0;
      this.prefillTps = 0;
      this._llamaCppLastGenTps = 0;
      this._llamaCppLastPrefillTps = 0;
      this._llamaCppLastSplit = { cached: 0, uncached: 0 };
    }

    if (predicted != null) {
      this.lastTokenCounts.output = predicted;
      this.totalOutputTokens = predicted;
    }
    if (computedPrompt != null) {
      this.lastTokenCounts.input = computedPrompt;
      this.totalPromptTokens =
        cachedPrompt != null ? computedPrompt + cachedPrompt : computedPrompt;
    }
    if (cachedPrompt != null) this.totalCachedTokens = cachedPrompt;

    if (processing != null) {
      this.requestsRunning = processing;
      this.slotsActive = Math.max(0, Math.round(processing));
    }
    if (deferred != null) this.requestsWaiting = deferred;
    this.decodeActive = processing != null && processing > 0;

    // Cached vs computed prefill: the split helper also sets the prefix-cache
    // hit rate from the lifetime counters.
    if (cachedPrompt != null && computedPrompt != null) {
      const prevCached = this.lastPrefillKinds?.cached ?? null;
      const prevComputed = this.lastPrefillKinds?.computed ?? null;
      this._setPrefillSplitRates(cachedPrompt, computedPrompt, dtSec);
      this.prefillActive =
        prevCached != null &&
        prevComputed != null &&
        dtValid &&
        (cachedPrompt > prevCached || computedPrompt > prevComputed);
    } else {
      this._setPrefillSplitRates(null, null, dtSec);
      this.prefillActive = deltaIn != null && deltaIn > 0;
    }

    // Same completion-only counters as decode: hold the last split while work
    // is in flight, and drop it once the idle grace has passed.
    if (!holdRates) {
      this.cachedPrefillTps = 0;
      this.uncachedPrefillTps = 0;
    } else if ((this.cachedPrefillTps ?? 0) > 0 || (this.uncachedPrefillTps ?? 0) > 0) {
      this._llamaCppLastSplit = {
        cached: this.cachedPrefillTps ?? 0,
        uncached: this.uncachedPrefillTps ?? 0,
      };
    } else if (cachedPrompt != null && computedPrompt != null) {
      if ((this._llamaCppLastSplit.cached ?? 0) > 0) {
        this.cachedPrefillTps = this._llamaCppLastSplit.cached;
      }
      if ((this._llamaCppLastSplit.uncached ?? 0) > 0) {
        this.uncachedPrefillTps = this._llamaCppLastSplit.uncached;
      }
    }

    if (kvUsage != null) {
      this.kvCacheUsage = Math.min(1, Math.max(0, kvUsage));
    }
    if (kvPool != null) {
      this.kvCacheTokens = kvPool;
      if (kvUsed != null) {
        this.kvCacheTokensAvailable = Math.max(0, kvPool - kvUsed);
      }
    }

    return true;
  }

  async _probeLlamaCpp() {
    this._clearEngineMemory();
    const now = Date.now();
    const dtSec = (now - this.lastProbeTime) / 1000;
    this.lastProbeTime = now;

    // Router mode (`llama-server --models-preset ...`) requires `?model=<id>` on
    // /slots, /props and /metrics, and returns 400 for bare GET /slots (#528).
    let routerModels = null; // null = single-model server; string[] = loaded router models
    let slotsRes = null;
    if (!this._llamaCppRouter) {
      try {
        slotsRes = await this._fetch(`${this.baseUrl}/slots`);
        const auth = this._noteAuthStatus(slotsRes.status);
        if (auth === "auth") return this._getSnapshot();
        if (slotsRes.status === 400) {
          this._llamaCppRouter = true;
          slotsRes = null;
        }
      } catch {
        slotsRes = null;
      }
    }

    if (this._llamaCppRouter) {
      try {
        const modelsRes = await this._fetch(`${this.baseUrl}/v1/models`);
        const auth = this._noteAuthStatus(modelsRes.status);
        if (auth === "auth") return this._getSnapshot();
        if (auth === "ok") {
          const data = await modelsRes.json();
          const records = Array.isArray(data?.data) ? data.data : [];
          const allIds = records
            .map((m) => (typeof m?.id === "string" ? m.id.trim() : ""))
            .filter(Boolean);
          const loadedIds = records
            .filter((m) => m?.status?.value === "loaded" && typeof m?.id === "string" && m.id.trim())
            .map((m) => m.id.trim());
          this.installedModels = allIds;
          this.models = loadedIds;
          this.modelId = loadedIds[0] ?? null;
          routerModels = loadedIds;
        }
      } catch {}

      if (routerModels && routerModels.length === 0) {
        // Router is reachable and idle (no preset currently loaded); keep available
        // so benchmarks can target an installed preset and trigger on-demand loading.
        this.slotsTotal = 0;
        this.slotsActive = 0;
        this.requestsRunning = 0;
        this.requestsWaiting = null;
        this.decodeActive = false;
        this.prefillActive = false;
        this.generationTps = 0;
        this.prefillTps = 0;
        this.perStreamTps = null;
        this.generationTpsSource = null;
        this.contextLength = 0;
        this.backendType = "llama.cpp";
        return this._getSnapshot();
      }
    }

    // Slots: single-model uses bare /slots; router mode queries /slots?model=<id> per loaded model.
    const slotGroups = [];
    if (routerModels && routerModels.length > 0) {
      for (const model of routerModels) {
        try {
          const res = await this._fetch(`${this.baseUrl}/slots?model=${encodeURIComponent(model)}`);
          const auth = this._noteAuthStatus(res.status);
          if (auth === "auth") return this._getSnapshot();
          if (auth === "ok") {
            const slots = await res.json();
            if (Array.isArray(slots)) slotGroups.push({ model, slots });
          }
        } catch {}
      }
    } else if (slotsRes && this._noteAuthStatus(slotsRes.status) === "ok") {
      try {
        const slots = await slotsRes.json();
        if (Array.isArray(slots)) slotGroups.push({ model: null, slots });
      } catch {}
    }

    const slotsOk = slotGroups.length > 0;
    if (slotsOk) {
      const allSlots = slotGroups.flatMap((g) => g.slots.map((slot) => ({ model: g.model, slot })));
      this.slotsTotal = allSlots.length;
      // Some llama.cpp builds use is_processing instead of state
      this.slotsActive = allSlots.filter(({ slot: s }) => s.is_processing || (s.state && s.state !== "idle")).length;

      let totalGen = 0;
      let totalPrefill = 0;
      let totalDecoded = 0;
      let promptedSum = 0;
      let cachedSum = 0;
      let sawCache = false;
      let sawCounters = false;
      // Live decode view: busy slots that already emitted tokens, and the per-slot
      // rate of slots whose n_decoded advanced since the last poll.
      let busySlots = 0;
      let decodingSlots = 0;
      let prefillingSlots = 0;
      let streamRateSum = 0;
      let streamRateN = 0;

      for (const { model, slot } of allSlots) {
        const rawId = slot.id ?? "default";
        const slotId = model ? `${model}:${rawId}` : rawId;
        const decoded = this._getSlotDecoded(slot);
        const prompted = this._getSlotPrefilled(slot);
        const cached = this._getSlotCached(slot);
        const hasCounters =
          slot.n_decoded != null ||
          (Array.isArray(slot.next_token) && slot.next_token[0]?.n_decoded != null) ||
          slot.n_prompt_tokens_processed != null ||
          slot.n_prompt_tokens != null ||
          slot.n_prompt_tokens_cache != null;
        if (hasCounters) sawCounters = true;
        totalDecoded += decoded;
        promptedSum += prompted;
        if (cached != null) {
          sawCache = true;
          cachedSum += cached;
        }
        const prevState = this.slotState.get(slotId);
        // A slot seen for the first time (e.g. after a dashboard restart) has no baseline:
        // its whole n_decoded / n_prompt_tokens_processed is not one poll's progress.
        const lastState = prevState || { decoded, prompted };
        const dDecoded = decoded - lastState.decoded;
        const dPrompted = prompted - lastState.prompted;
        this.slotState.set(slotId, { decoded, prompted });
        if (slot.is_processing || (slot.state && slot.state !== "idle")) {
          busySlots++;
          if (decoded > 0) decodingSlots++;
          else prefillingSlots++;
        }
        if (dtSec > 0 && dtSec < 10) {
          if (prevState && dDecoded > 0) {
            streamRateSum += dDecoded / dtSec;
            streamRateN++;
          }
          // Clamp per slot: a slot that begins a new request counts down
          // (its counters restart) and must not cancel another slot's progress.
          totalGen += Math.max(0, dDecoded) / dtSec;
          totalPrefill += Math.max(0, dPrompted) / dtSec;
        }
      }

      this.totalOutputTokens = totalDecoded;
      this.totalPromptTokens = promptedSum;
      if (sawCache) this.totalCachedTokens = cachedSum;
      this.generationTps = Math.max(0, Math.round(totalGen * 100) / 100);
      this._setPrefillTps(totalPrefill, totalGen > 0);
      if (sawCache) this._setPrefillSplitRates(cachedSum, promptedSum, dtSec);
      // /slots says which slots are busy but never how many requests the
      // engine has queued. Running follows the busy slots (each busy slot
      // is one in-flight request) and the queue stays unknown rather than
      // freezing at a stale value from an earlier /metrics poll. The
      // /metrics path below overwrites these when slots carry no counters.
      this.requestsRunning = sawCounters ? busySlots : this.slotsActive;
      this.perStreamTps = streamRateN > 0 ? Math.round((streamRateSum / streamRateN) * 100) / 100 : null;
      this.decodeActive = sawCounters ? (decodingSlots > 0 || this.generationTps > 0) : this.slotsActive > 0;
      this.prefillActive = prefillingSlots > 0 || totalPrefill > 0;
      this.generationTpsSource = sawCounters && this.decodeActive ? "slots" : null;
      this.requestsWaiting = null;

      // halogen-flash-server (and some llama.cpp builds) return only
      // id/n_ctx from /slots; their counters live on /metrics.
      if (!sawCounters) {
        const metricsQuery = routerModels?.[0] ? `?model=${encodeURIComponent(routerModels[0])}` : "";
        try {
          const metricsRes = await this._fetch(`${this.baseUrl}/metrics${metricsQuery}`);
          if (metricsRes.ok) {
            const metricsTxt = await metricsRes.text();
            if (!this._applyLlamaCppMetrics(metricsTxt, dtSec)) {
              this.measurementValid = false;
              this.measurementError = "llama.cpp /metrics has no token counters";
            }
          } else {
            this.measurementValid = false;
            this.measurementError = `llama.cpp /metrics returned ${metricsRes.status}`;
          }
        } catch (err) {
          this.measurementValid = false;
          this.measurementError = `llama.cpp /metrics failed: ${err.message}`;
        }
      }
    }

    if (!slotsOk) {
      throw new Error("llama.cpp /slots unreachable");
    }

    // Props (model info)
    const propsQuery = routerModels?.[0] ? `?model=${encodeURIComponent(routerModels[0])}` : "";
    try {
      const propsRes = await this._fetch(`${this.baseUrl}/props${propsQuery}`);
      if (propsRes.ok) {
        const props = await propsRes.json();
        const raw = routerModels?.[0] ? (props.model_alias || routerModels[0]) : (props.model_alias || props.model_path || this.modelId);
        if (props.model_path && !isHfHubCachePath(props.model_path)) {
          this.modelPath = props.model_path;
        } else if (isHfHubCachePath(props.model_path) || isHfHubCachePath(props.model_alias)) {
          this.modelPath = null;
        }
        if (raw && !routerModels?.[0]) this.modelId = normalizeModelId(raw);
        this.contextLength =
          props.total_context_length ||
          props.context_length ||
          props.default_generation_settings?.n_ctx ||
          this.contextLength;
        if (typeof props.build_info === "string" && props.build_info) this.engineVersion = props.build_info;
      }
    } catch {}

    this.backendType = "llama.cpp";
    return this._getSnapshot();
  }

  // ─── Metrics helpers ─────────────────────────────────────
  /**
   * Sum all Prometheus series matching `name` (optional labels).
   * @param {string} body
   * @param {string} name Full metric name, e.g. "ds4_decode_tok_s" or "vllm:prompt_tokens_total"
   * @returns {number | null}
   */
  _getPromMetric(body, name) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^${esc}(?:\\{[^}]*\\})?\\s+([\\d.eE+-]+)\\s*$`, "gm");
    let sum = 0;
    let found = false;
    let m;
    while ((m = re.exec(body)) !== null) {
      const v = parseFloat(m[1]);
      if (Number.isFinite(v)) {
        sum += v;
        found = true;
      }
    }
    return found ? sum : null;
  }

  /** Read a bounded set of named stream ratios from the current TensorFold scrape. */
  _getTensorFoldKvPools(body) {
    const series = /^tensorfold:kv_cache_usage_ratio\{([^}]*)\}[ \t]+([\d.eE+-]+)(?:[ \t]+\d+(?:\.\d+)?)?[ \t]*\r?$/gm;
    const pools = new Map();
    for (const [, labels, value] of body.matchAll(series)) {
      const ratio = Number(value);
      if (!Number.isFinite(ratio) || ratio < 0) continue;
      // Consume whole quoted label values so an unrelated value cannot look like a pool label.
      const pool = [...labels.matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)]
        .find(([, key]) => key === "pool")?.[2];
      if (!pool || pool.length > 32) continue;
      // Ambiguous duplicate labels or an oversized vector cannot describe every stream.
      if (pools.has(pool) || pools.size === 32) return null;
      pools.set(pool, Math.min(1, ratio));
    }
    return pools.size > 1
      ? [...pools].sort(([a], [b]) => a.localeCompare(b, "en", { numeric: true }))
        .map(([pool, ratio]) => ({ pool, ratio }))
      : null;
  }

  /**
   * Max of Prometheus series matching `name` (avoids summing HiCache layers).
   * @param {string} body
   * @param {string} name
   * @returns {number | null}
   */
  _getPromMetricMax(body, name) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^${esc}(?:\\{[^}]*\\})?[ \\t]+([\\d.eE+-]+)(?:[ \\t]+\\d+(?:\\.\\d+)?)?[ \\t]*\\r?$`, "gm");
    let best = null;
    let m;
    while ((m = re.exec(body)) !== null) {
      const v = parseFloat(m[1]);
      if (Number.isFinite(v)) best = best == null ? v : Math.max(best, v);
    }
    return best;
  }

  /**
   * Sum series of `name` whose label `labelKey` equals `labelValue`.
   * @param {string} body
   * @param {string} name
   * @param {string} labelKey
   * @param {string} labelValue
   * @returns {number | null}
   */
  /** Map label value → value for one TensorFold per-part/per-rank series. */
  _getPromLabeledSeries(body, name, labelKey) {
    const escName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const escKey = labelKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^${escName}\\{([^}]*)\\}\\s+([\\d.eE+-]+)\\s*$`, "gm");
    const labelRe = new RegExp(`(?:^|,)\\s*${escKey}="([^"]*)"`);
    const out = new Map();
    let m;
    while ((m = re.exec(body)) !== null) {
      const value = parseFloat(m[2]);
      if (!Number.isFinite(value)) continue;
      const label = m[1].match(labelRe);
      if (label) out.set(label[1], value);
    }
    return out;
  }

  _getPromMetricLabeled(body, name, labelKey, labelValue) {
    const escName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const escKey = labelKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const escVal = labelValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(
      `^${escName}\\{[^}]*\\b${escKey}="${escVal}"[^}]*\\}\\s+([\\d.eE+-]+)\\s*$`,
      "gm"
    );
    let sum = 0;
    let found = false;
    let m;
    while ((m = re.exec(body)) !== null) {
      const v = parseFloat(m[1]);
      if (Number.isFinite(v)) {
        sum += v;
        found = true;
      }
    }
    return found ? sum : null;
  }

  _getVllmMetric(body, name) {
    return this._getPromMetric(body, `vllm:${name}`);
  }

  _getVllmMetricLabeled(body, name, labelKey, labelValue) {
    return this._getPromMetricLabeled(body, `vllm:${name}`, labelKey, labelValue);
  }

  /**
   * Sum a numeric Prometheus label across every series of `name`.
   * vLLM publishes the KV pool on the info series `vllm:cache_config_info`
   * (value is always 1; `kv_cache_size_tokens` / `kv_cache_memory_bytes` are labels).
   * @param {string} body
   * @param {string} name
   * @param {string} label
   * @returns {number | null}
   */
  _sumPromLabel(body, name, label) {
    const escName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const escLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^${escName}\\{([^}]*)\\}\\s+[\\d.eE+-]+\\s*$`, "gm");
    const labelRe = new RegExp(`(?:^|,)\\s*${escLabel}="([^"]*)"`);
    let sum = 0;
    let found = false;
    let m;
    while ((m = re.exec(body)) !== null) {
      const lm = labelRe.exec(m[1]);
      if (!lm) continue;
      const v = Number(lm[1]);
      if (Number.isFinite(v) && v > 0) {
        sum += v;
        found = true;
      }
    }
    return found ? sum : null;
  }

  /** Drop every engine memory figure: the KV pool and the weights/KV GB split. */
  _clearEngineMemory() {
    this._clearKvPool();
    this.kvCacheGb = null;
    this.weightsGb = null;
  }

  /** Drop a previously observed KV pool (other backends do not expose one). */
  _clearKvPool() {
    this.kvCacheTokens = null;
    this.kvCacheTokensAvailable = null;
    this.kvCacheMemoryBytes = null;
    this.kvCacheUsageBasis = null;
  }

  /**
   * vLLM KV-cache pool from `cache_config_info` plus the usage gauge.
   * Free tokens = pool × (1 − usage). Usage is clamped to 0–1 so a
   * multi-engine sum cannot drive the free count negative.
   * @param {string} txt
   */
  _applyVllmKvPool(txt) {
    // Radiance has no cache_config_info; it reports the pool as radiance:kv_cache_max_{tokens,bytes} gauges.
    const tokens =
      this._sumPromLabel(txt, "vllm:cache_config_info", "kv_cache_size_tokens") ??
      this._getPromMetric(txt, "radiance:kv_cache_max_tokens");
    const bytes =
      this._sumPromLabel(txt, "vllm:cache_config_info", "kv_cache_memory_bytes") ??
      this._getPromMetric(txt, "radiance:kv_cache_max_bytes");
    this.kvCacheTokens = tokens;
    this.kvCacheMemoryBytes = bytes;
    // The vLLM usage gauge is the used fraction of this pool, whichever way the size was
    // read; without a pool size there is no figure a consumer could derive against it.
    this.kvCacheUsageBasis = tokens != null ? "pool" : null;
    if (tokens != null && this.kvCacheUsage != null && Number.isFinite(this.kvCacheUsage)) {
      const used = Math.min(1, Math.max(0, this.kvCacheUsage));
      this.kvCacheTokensAvailable = Math.max(0, Math.round(tokens * (1 - used)));
    } else {
      this.kvCacheTokensAvailable = null;
    }
  }

  /**
   * Parse a Prometheus histogram from /metrics text.
   * Returns { buckets: [{upper, count}], total } with cumulative counts per
   * `le`, summed across label sets. `total` is the summed `_count` series
   * (or null). `countMetricName` is the full metric name (with prefix).
   */
  _parseHistogram(body, metricPrefix, countMetricName) {
    const esc = metricPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Bucket lines: <metricPrefix>_bucket{...le="X"...} VALUE
    const bucketRe = new RegExp(
      `^${esc}_bucket\\{[^}]*\\ble="([^"]+)"[^}]*\\}\\s+([\\d.eE+-]+)\\s*$`,
      "gm"
    );
    const byUpper = new Map();
    let infCount = 0;
    let m;
    while ((m = bucketRe.exec(body)) !== null) {
      const le = m[1];
      const count = parseFloat(m[2]);
      if (!Number.isFinite(count)) continue;
      const upper = le === "+Inf" ? Infinity : parseFloat(le);
      if (upper !== Infinity && !Number.isFinite(upper)) continue;
      if (upper === Infinity) infCount += count;
      byUpper.set(upper, (byUpper.get(upper) || 0) + count);
    }
    const total = this._getPromMetric(body, countMetricName);
    // Prometheus invariant: +Inf bucket count == _count. Mismatch → refuse quantile.
    if (total != null && infCount > 0 && Math.abs(infCount - total) > 1e-6) {
      return { buckets: [], total: null };
    }
    const buckets = Array.from(byUpper, ([upper, count]) => ({ upper, count }));
    buckets.sort((a, b) => a.upper - b.upper);
    return { buckets, total };
  }

  /**
   * Parse a vLLM Prometheus histogram from /metrics text (vllm: prefix).
   */
  _parseVllmHistogram(body, metricPrefix) {
    const name = metricPrefix.replace(/^vllm:/, "");
    return this._parseHistogram(body, metricPrefix, `vllm:${name}_count`);
  }

  /**
   * Prometheus-style linear interpolation for a histogram quantile.
   * Returns null when empty / invalid or target is in the +Inf tail.
   */
  _histogramQuantile(buckets, total, quantile) {
    if (!buckets || !buckets.length || total == null || total <= 0) return null;
    const target = total * quantile;
    let prevUpper = 0.0;
    let prevCount = 0.0;
    for (const { upper, count } of buckets) {
      if (count >= target) {
        if (!Number.isFinite(upper)) return null;
        if (count === prevCount) return upper;
        return prevUpper + (upper - prevUpper) * ((target - prevCount) / (count - prevCount));
      }
      prevUpper = upper;
      prevCount = count;
    }
    return null;
  }

  _getSlotDecoded(slot) {
    // Some llama.cpp builds nest n_decoded inside next_token[0]
    if (slot.n_decoded != null) {
      if (Array.isArray(slot.n_decoded)) return slot.n_decoded[0] || 0;
      return slot.n_decoded || 0;
    }
    // Fallback: next_token[0].n_decoded (newer llama.cpp)
    if (Array.isArray(slot.next_token) && slot.next_token[0]?.n_decoded != null) {
      return slot.next_token[0].n_decoded;
    }
    return 0;
  }

  _getSlotPrefilled(slot) {
    if (slot?.n_prompt_tokens_processed != null) {
      const n = Number(slot.n_prompt_tokens_processed);
      if (Number.isFinite(n)) return n;
    }
    return slot?.n_prompt_tokens || 0;
  }

  /** Cached prompt tokens on a llama.cpp slot, or null when the field is absent. */
  _getSlotCached(slot) {
    if (slot == null || slot.n_prompt_tokens_cache == null) return null;
    const n = Number(slot.n_prompt_tokens_cache);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * Observational exposure hint from probe target + unauthenticated reachability.
   * Does not claim process bind address (0.0.0.0 vs interface).
   */
  _buildPosture() {
    if (this.authOpen == null) return null;

    const host = llmProbeHost(this.spark);
    const scope = classifyHostScope(host);
    const keyed = Boolean(this._apiKey());
    /** @type {"open" | "protected" | "keyed"} */
    let auth;
    if (keyed) {
      // Key configured: success → keyed; 401/403 → protected (rejected)
      auth = this.authOpen === false ? "protected" : "keyed";
    } else {
      auth = this.authOpen ? "open" : "protected";
    }

    let level = "ok";
    if (auth === "open") {
      if (scope === "public") level = "danger";
      else if (scope === "local") level = "ok";
      else level = "warn"; // lan or unknown hostname
    } else if (keyed && auth === "protected") {
      level = "danger";
    }

    const scopeWords = {
      local: "loopback",
      lan: "LAN",
      public: "public",
      unknown: "unknown-host",
    };
    const shortScope = {
      local: "Local",
      lan: "LAN",
      public: "Public",
      unknown: "Host",
    };
    const label =
      auth === "protected"
        ? keyed
          ? "Bad API key"
          : "Auth required"
        : auth === "keyed"
          ? `API key · ${shortScope[scope]}`
          : `Open · ${shortScope[scope]}`;
    const detail =
      auth === "protected"
        ? keyed
          ? `Configured API key was rejected (401/403) · ${scopeWords[scope]} target (${host || "—"}).`
          : `API key required · ${scopeWords[scope]} target (${host || "—"}). Based on the configured probe host, not the process bind address.`
        : auth === "keyed"
          ? `Using configured API key · ${scopeWords[scope]} target (${host || "—"}). Based on the configured probe host, not the process bind address.`
          : `Unauthenticated · ${scopeWords[scope]} target (${host || "—"}). Based on the configured probe host, not the process bind address.`;

    return { level, auth, scope, label, detail };
  }

  /**
   * vLLM answers GET /version with `{ "version": "0.11.0" }`. Read it at most
   * once per ENGINE_VERSION_TTL_MS — the version cannot change between polls,
   * and an engine that does not implement the endpoint must not be asked every
   * poll either. A failed or malformed answer keeps the last known version.
   */
  async _refreshEngineVersion() {
    if (this._engineVersionAt !== 0 && Date.now() - this._engineVersionAt < ENGINE_VERSION_TTL_MS) return;
    try {
      const res = await this._fetch(`${this.baseUrl}/version`, LLM_PROBE_TIMEOUT_MS);
      this._engineVersionAt = Date.now();
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      const version = typeof data?.version === "string" ? data.version.trim() : "";
      if (version) this.engineVersion = version;
    } catch {
      /* /version is optional; keep the last value and wait out the cache window */
      this._engineVersionAt = Date.now();
    }
  }

  _getSnapshot() {
    const metricsLive = this.serverIsOpenAI !== null && this.authOpen !== false;
    return {
      port: this.port,
      available: metricsLive,
      via: this._tunnel ? "ssh-tunnel" : "direct",
      backend: this.backendType,
      modelId: this.modelId || (this.models.length > 0 ? this.models[0] : null),
      modelPath: this.modelPath || null,
      /**
       * Only vLLM, TensorFold, ignis, llama.cpp, basalt and rexl3 report a version we read today; other backends stay null.
       * A probe that is no longer measuring (the endpoint closed, or an API key was added so
       * authOpen is false) must not keep presenting the version it last read, for the same
       * reason `models` is cleared below.
       */
      engineVersion:
        metricsLive &&
        (this.backendType === "vllm" ||
          this.backendType === "tensorfold" ||
          this.backendType === "ignis" ||
          this.backendType === "llama.cpp" ||
          this.backendType === "basalt" ||
          this.backendType === "rexl3" ||
          this.backendType === "dgpp" ||
          this.backendType === "ds41")
          ? this.engineVersion
          : null,
      models: metricsLive ? [...this.models] : [],
      ...(metricsLive && Array.isArray(this.installedModels) ? { installedModels: [...this.installedModels] } : {}),
      // Strata advertises aliases for one loaded engine, sharing its native
      // context limit. Genuine multi-model routers still have no shared limit.
      contextLength: this.models.length > 1 && this.backendType !== "strata" ? null : this.contextLength,
      gpuMemoryUtilization: this.gpuMemoryUtilization,
      slotsActive: this.slotsActive,
      slotsTotal: this.slotsTotal,
      /** Normalised slot view; unknown values stay null. */
      slots: {
        total: this.slotsTotal > 0 ? this.slotsTotal : null,
        running: this.requestsRunning,
        waiting: this.requestsWaiting,
        prefilling: this.prefillActive === true,
        decoding: this.decodeActive === true,
        idle: this.requestsRunning === 0 && this.requestsWaiting === 0,
      },
      generationTps: this.generationTps,
      perStreamTps: this.perStreamTps,
      perStreamPrefillTps: this.perStreamPrefillTps,
      prefillTpsSource: this.prefillTpsSource,
      prefillTps: this.prefillTps,
      ...(this.completedDecodeTps != null ? { completedDecodeTps: this.completedDecodeTps } : {}),
      ...(this.completedPrefillTps != null ? { completedPrefillTps: this.completedPrefillTps } : {}),
      decodeActive: this.decodeActive === true,
      generationTpsSource: this.generationTpsSource,
      prefillActive: this.prefillActive === true,
      cachedPrefillTps: this.cachedPrefillTps,
      uncachedPrefillTps: this.uncachedPrefillTps,
      totalOutputTokens: this.totalOutputTokens,
      totalPromptTokens: this.totalPromptTokens ?? null,
      totalCachedTokens: this.totalCachedTokens ?? null,
      totalCachedTokensSource: this.totalCachedTokensSource ?? null,
      prefillProgressTokens:
        this.backendType === "tensorfold" || this.backendType === "vllm"
          ? this.prefillProgressTokens ?? null
          : null,
      generationProgressTokens:
        this.backendType === "tensorfold" || this.backendType === "vllm"
          ? this.generationProgressTokens ?? null
          : null,
      kvCacheUsage: this.kvCacheUsage,
      kvPoolUsage: this.backendType === "tensorfold" ? this.kvPoolUsage : null,
      kvCacheUsageBasis: this.kvCacheUsageBasis,
      cache: this.cache,
      /** TensorFold multi-rank topology and per-node readings; null for single-rank engines. */
      cluster: this.backendType === "tensorfold" ? this.cluster ?? null : null,
      cacheHistograms: this.cacheHistograms,
      kvCacheTokens: this.kvCacheTokens,
      kvCacheTokensAvailable: this.kvCacheTokensAvailable,
      kvCacheMemoryBytes: this.kvCacheMemoryBytes,
      kvCacheGb: this.kvCacheGb,
      weightsGb: this.weightsGb,
      requestsRunning: this.requestsRunning,
      requestsWaiting: this.requestsWaiting,
      ttftP95Seconds: this.ttftP95Seconds,
      inFlightSeconds: this.inFlightSeconds,
      ttftSeconds: this.ttftSeconds,
      preemptionsTotal: this.preemptionsTotal,
      prefixCacheHitRate: this.prefixCacheHitRate,
      e2eP95Seconds: this.e2eP95Seconds,
      itlP95Seconds: this.itlP95Seconds,
      mtpAcceptanceRate: this.mtpAcceptanceRate,
      prefillSecondsTotal: this.prefillSecondsTotal,
      prefillCountTotal: this.prefillCountTotal,
      decodeSecondsTotal: this.decodeSecondsTotal,
      decodeCountTotal: this.decodeCountTotal,
      ttftSecondsTotal: this.ttftSecondsTotal,
      ttftCountTotal: this.ttftCountTotal,
      latencySecondsTotal: this.latencySecondsTotal,
      latencyCountTotal: this.latencyCountTotal,
      requestsPerSec: this.requestStats?.perSec ?? null,
      requestsOk24h: this.requestStats?.ok24h ?? null,
      requestsFailed24h: this.requestStats?.failed24h ?? null,
      tpotSecondsTotal: this.tpotSecondsTotal,
      tpotCountTotal: this.tpotCountTotal,
      decodeRoundsTotal: this.decodeRoundsTotal,
      prefixCacheQueriesTotal: this.prefixCacheQueriesTotal,
      prefixCacheHitsTotal: this.prefixCacheHitsTotal,
      mtpDraftedTotal: this.mtpDraftedTotal,
      mtpAcceptedTotal: this.mtpAcceptedTotal,
      deviceMemoryBytes: this.deviceMemoryBytes,
      deviceMemoryPeakBytes: this.deviceMemoryPeakBytes,
      clientDisconnectionsTotal: this.clientDisconnectionsTotal,
      requestLatencySeconds: this.requestLatencySeconds,
      prefillP95Seconds: this.prefillP95Seconds,
      decodeP95Seconds: this.decodeP95Seconds,
      measurementValid: this.measurementValid,
      measurementError: this.measurementError,
      posture: this._buildPosture(),
      error: this.error,
    };
  }

  _defaultLlm() {
    return {
      port: this.port,
      available: false,
      backend: this.backendType,
      modelId: null,
      modelPath: null,
      engineVersion: null,
      models: [],
      contextLength: null,
      gpuMemoryUtilization: null,
      slotsActive: 0,
      slotsTotal: 0,
      slots: {
        total: null,
        running: null,
        waiting: null,
        prefilling: false,
        decoding: false,
        idle: false,
      },
      generationTps: 0,
      perStreamTps: null,
      perStreamPrefillTps: null,
      prefillTpsSource: null,
      prefillTps: 0,
      decodeActive: false,
      generationTpsSource: null,
      prefillActive: false,
      cachedPrefillTps: null,
      uncachedPrefillTps: null,
      totalOutputTokens: 0,
      totalCachedTokens: null,
      totalCachedTokensSource: null,
      prefillProgressTokens: null,
      generationProgressTokens: null,
      kvCacheUsage: null,
      kvPoolUsage: null,
      kvCacheUsageBasis: null,
      cache: null,
      cluster: null,
      cacheHistograms: null,
      kvCacheTokens: null,
      kvCacheTokensAvailable: null,
      kvCacheMemoryBytes: null,
      kvCacheGb: null,
      weightsGb: null,
      requestsRunning: null,
      requestsWaiting: null,
      ttftP95Seconds: null,
      ttftSeconds: null,
      preemptionsTotal: null,
      prefixCacheHitRate: null,
      e2eP95Seconds: null,
      itlP95Seconds: null,
      mtpAcceptanceRate: null,
      prefillSecondsTotal: null,
      prefillCountTotal: null,
      decodeSecondsTotal: null,
      decodeCountTotal: null,
      ttftSecondsTotal: null,
      ttftCountTotal: null,
      latencySecondsTotal: null,
      latencyCountTotal: null,
      requestsPerSec: null,
      requestsOk24h: null,
      requestsFailed24h: null,
      tpotSecondsTotal: null,
      tpotCountTotal: null,
      decodeRoundsTotal: null,
      prefixCacheQueriesTotal: null,
      prefixCacheHitsTotal: null,
      mtpDraftedTotal: null,
      mtpAcceptedTotal: null,
      deviceMemoryBytes: null,
      deviceMemoryPeakBytes: null,
      clientDisconnectionsTotal: null,
      requestLatencySeconds: null,
      prefillP95Seconds: null,
      decodeP95Seconds: null,
      measurementValid: true,
      measurementError: null,
      posture: this._buildPosture(),
      error: this.error,
    };
  }

  // ─── HTTP helpers ────────────────────────────────────────
  _apiKey() {
    const keys = this.spark?.llmApiKeys;
    if (!keys || typeof keys !== "object") return null;
    const raw = keys[String(this.port)] ?? keys[this.port];
    const key = raw != null ? String(raw).trim() : "";
    return key || null;
  }

  async _fetch(url, timeoutMs = LLM_PROBE_TIMEOUT_MS, init = {}) {
    const headers = { ...init.headers };
    const apiKey = this._apiKey();
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs), headers });
  }
}
