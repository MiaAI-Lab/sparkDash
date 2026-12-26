/**
 * Unit tests for rexl3 (REXL3 runtime) detection and metrics.
 *
 * rexl3 is a Prometheus-only engine: /health answers only {"status":"ok"}, and every
 * live number is a rexl3_* series on /metrics. Its owned_by ("rexl3") contains the
 * substring "exl3", so classification must match it exactly, ahead of the exl3 branch.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";

// Real `GET /metrics` lines from rexl3-serve on a DGX Spark (GB10) serving
// Qwen4-35B-A3B-EXL3-5.89bpw-SAGE-REXL3, trimmed to the series the probe reads.
// The TTFT and ITL ladders are the engine's full exponential bucket set; every
// _count matches its +Inf bucket, as the Prometheus invariant requires.
const REXL3_METRICS = `rexl3_ready 1
rexl3_build_info{version="0.1.4",commit="5dc1d10c4cee1364e7a5d69066777a7d1f6afd0e",nvcc="13.0.88",cuda_arch="sm_121"} 1
rexl3_engine_state{state="loading"} 0
rexl3_engine_state{state="ok"} 1
rexl3_engine_state{state="draining"} 0
rexl3_engine_state{state="degraded"} 0
rexl3_engine_state{state="failed"} 0
rexl3_slots_total 16
rexl3_active_sequences 3
rexl3_prefilling_sequences 1
rexl3_queue_depth 2
rexl3_prompt_tokens_total 3172800
rexl3_completion_tokens_total 76944
rexl3_prefill_tokens_processed_total 1049000
rexl3_prefill_tokens_cached_total 2123800
rexl3_kv_pool_tokens_used 116221
rexl3_kv_pool_tokens 262144
rexl3_kv_cache_usage_ratio 0.443359
rexl3_prefix_cache_hit_ratio 0.720195
rexl3_prefix_cache_lookups_total 411
rexl3_prefix_cache_hits_total 296
rexl3_spec_drafted_total 91249
rexl3_spec_accepted_total 63159
rexl3_request_ttft_seconds_bucket{le="0.064"} 3
rexl3_request_ttft_seconds_bucket{le="0.128"} 26
rexl3_request_ttft_seconds_bucket{le="0.256"} 89
rexl3_request_ttft_seconds_bucket{le="0.512"} 210
rexl3_request_ttft_seconds_bucket{le="1.024"} 241
rexl3_request_ttft_seconds_bucket{le="2.048"} 295
rexl3_request_ttft_seconds_bucket{le="4.096"} 357
rexl3_request_ttft_seconds_bucket{le="8.192"} 427
rexl3_request_ttft_seconds_bucket{le="16.384"} 465
rexl3_request_ttft_seconds_bucket{le="32.768"} 468
rexl3_request_ttft_seconds_bucket{le="+Inf"} 470
rexl3_request_ttft_seconds_sum 1335.993155367
rexl3_request_ttft_seconds_count 470
rexl3_token_batch_itl_seconds_bucket{le="0.016"} 4
rexl3_token_batch_itl_seconds_bucket{le="0.032"} 42860
rexl3_token_batch_itl_seconds_bucket{le="0.064"} 63645
rexl3_token_batch_itl_seconds_bucket{le="0.128"} 64365
rexl3_token_batch_itl_seconds_bucket{le="0.256"} 64774
rexl3_token_batch_itl_seconds_bucket{le="+Inf"} 65468
rexl3_token_batch_itl_seconds_sum 1789.353542882
rexl3_token_batch_itl_seconds_count 65468
rexl3_request_e2e_seconds_bucket{le="0.512"} 25
rexl3_request_e2e_seconds_bucket{le="1.024"} 88
rexl3_request_e2e_seconds_bucket{le="2.048"} 201
rexl3_request_e2e_seconds_bucket{le="4.096"} 330
rexl3_request_e2e_seconds_bucket{le="8.192"} 410
rexl3_request_e2e_seconds_bucket{le="+Inf"} 424
rexl3_request_e2e_seconds_sum 3100.032359331
rexl3_request_e2e_seconds_count 424
`;

// The model card of the same server (`GET /v1/models`), trimmed.
const REXL3_MODEL = {
  id: "Qwen",
  object: "model",
  owned_by: "rexl3",
  max_model_len: 262144,
  pack_validated: "Qwen4-35B-A3B-EXL3-5.89bpw-SAGE-REXL3",
};

function advance(txt, changes) {
  let out = txt;
  for (const [name, value] of Object.entries(changes)) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^${esc} .*$`, "m");
    assert.ok(re.test(out), `fixture has no series ${name}`);
    out = out.replace(re, `${name} ${value}`);
  }
  return out;
}

/** A fake rexl3: /v1/models and /metrics answer; /health and everything else do not exist. */
function rexl3ServerFetch({ metrics, model = REXL3_MODEL, requested = [] }) {
  return async (url) => {
    const u = new URL(String(url));
    requested.push(u.pathname);
    if (u.pathname === "/v1/models") {
      return { ok: true, status: 200, json: async () => ({ object: "list", data: [model] }) };
    }
    if (u.pathname === "/metrics") {
      const body = metrics();
      if (body == null) return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
      return { ok: true, status: 200, text: async () => body };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
}

test("_detectServerType: owned_by rexl3 → rexl3, never the exl3 substring branch", async () => {
  const requested = [];
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._fetch = rexl3ServerFetch({ metrics: () => REXL3_METRICS, requested });
  await probe._detectServerType();
  assert.equal(probe.backendType, "rexl3");
  // Classified from the card alone: no LM Studio/Ollama probe paths (#282's 404-spam shape).
  assert.deepEqual(
    requested.filter((p) => p === "/api/v0/models" || p === "/api/tags"),
    []
  );
});

test("_detectServerType: a known rexl3 lane is not re-probed for /health or llama.cpp /slots", async () => {
  const requested = [];
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe.backendType = "rexl3";
  probe._fetch = rexl3ServerFetch({ metrics: () => REXL3_METRICS, requested });
  await probe._detectServerType();
  assert.equal(probe.backendType, "rexl3");
  assert.deepEqual(requested, ["/v1/models"]);
});

test("_detectServerType: a genuine exl3 server still classifies as exl3", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._fetch = rexl3ServerFetch({ model: { id: "m", owned_by: "exl3" }, metrics: () => REXL3_METRICS });
  await probe._detectServerType();
  assert.equal(probe.backendType, "exl3");
});

test("_detectServerType: an owned_by that merely contains exl3 still rides the exl3 branch", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._fetch = rexl3ServerFetch({ model: { id: "m", owned_by: "some-exl3-router" }, metrics: () => REXL3_METRICS });
  await probe._detectServerType();
  assert.equal(probe.backendType, "exl3");
});

test("_applyRexl3Metrics: the first sample seeds the baseline, lifetime totals are not a rate", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._applyRexl3Metrics(REXL3_METRICS, 1_700_000_000);
  assert.equal(probe.totalOutputTokens, 76944);
  assert.equal(probe.totalPromptTokens, 3172800);
  assert.equal(probe.totalCachedTokens, 2123800);
  assert.equal(probe.generationTps, 0);
});

test("_applyRexl3Metrics: decode tok/s is the completion-token delta over the interval, idle reads 0", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._applyRexl3Metrics(REXL3_METRICS, 1_700_000_000);

  probe._applyRexl3Metrics(advance(REXL3_METRICS, { rexl3_completion_tokens_total: 77944 }), 2);
  assert.equal(probe.generationTps, 500); // (77944-76944)/2
  assert.equal(probe.totalOutputTokens, 77944);

  probe._applyRexl3Metrics(advance(REXL3_METRICS, { rexl3_completion_tokens_total: 77944 }), 2);
  assert.equal(probe.generationTps, 0); // a measured zero, not an unknown
});

test("_applyRexl3Metrics: the prefill rate counts computed tokens; cache hits are their own series", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._applyRexl3Metrics(REXL3_METRICS, 1_700_000_000);
  // 3600 tokens came from the prefix cache, 4000 ran as prefill, over 2 s.
  const busy = advance(REXL3_METRICS, {
    rexl3_prompt_tokens_total: 3180400,
    rexl3_prefill_tokens_cached_total: 2127400,
    rexl3_prefill_tokens_processed_total: 1053000,
    rexl3_completion_tokens_total: 77944,
  });
  probe._applyRexl3Metrics(busy, 2);
  assert.equal(probe.prefillTps, 2000); // 4000 computed / 2 s
  assert.equal(probe.uncachedPrefillTps, 2000);
  assert.equal(probe.cachedPrefillTps, 1800); // 3600 cache hits / 2 s

  // Idle poll: both sides of the split and the windowed rate fall back to a measured 0.
  probe._applyRexl3Metrics(busy, 2);
  assert.equal(probe.prefillTps, 0);
  assert.equal(probe.cachedPrefillTps, 0);
});

test("_applyRexl3Metrics: slots, KV pool, prefix cache, MTP acceptance and latency p95s", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._applyRexl3Metrics(REXL3_METRICS, 1_700_000_000);
  assert.equal(probe.requestsRunning, 3);
  assert.equal(probe.slotsActive, 3);
  assert.equal(probe.slotsTotal, 16); // from the engine's own slot gauge
  assert.equal(probe.requestsWaiting, 2);
  assert.equal(probe.prefillActive, true); // the engine's prefilling gauge
  assert.equal(probe.decodeActive, true); // 3 active, 1 of them prefilling
  assert.equal(probe.kvCacheTokens, 262144);
  assert.equal(probe.kvCacheTokensAvailable, 262144 - 116221);
  assert.equal(probe.kvCacheUsage, 116221 / 262144);
  assert.equal(probe.kvCacheUsageBasis, "pool");
  assert.equal(probe.prefixCacheHitRate, 0.720195);
  assert.equal(probe.prefixCacheQueriesTotal, 411);
  assert.equal(probe.prefixCacheHitsTotal, 296);
  assert.equal(probe.mtpDraftedTotal, 91249);
  assert.equal(probe.mtpAcceptedTotal, 63159);
  assert.equal(probe.mtpAcceptanceRate, 0.6922); // 63159 / 91249
  // 95% of 470 TTFT samples falls in the (8.192, 16.384] s bucket.
  assert.ok(probe.ttftP95Seconds > 8.192 && probe.ttftP95Seconds <= 16.384, `ttft p95 ${probe.ttftP95Seconds}`);
  // 95% of 65468 ITL samples falls in the (0.032, 0.064] s bucket.
  assert.ok(probe.itlP95Seconds > 0.032 && probe.itlP95Seconds <= 0.064, `itl p95 ${probe.itlP95Seconds}`);
  // 95% of 424 settled requests falls in the (4.096, 8.192] s e2e bucket.
  assert.ok(probe.e2eP95Seconds > 4.096 && probe.e2eP95Seconds <= 8.192, `e2e p95 ${probe.e2eP95Seconds}`);
});

test("_applyRexl3Metrics: build info gives the version, and the ok state reads as Active", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._applyRexl3Metrics(REXL3_METRICS, 1_700_000_000);
  assert.equal(probe.engineVersion, "0.1.4");
  assert.equal(probe.gpuMemoryUtilization, 1); // rexl3_engine_state{state="ok"} → Active
});

test("_applyRexl3Metrics: a non-ok engine state clears Active instead of keeping it", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._applyRexl3Metrics(REXL3_METRICS, 1_700_000_000);
  assert.equal(probe.gpuMemoryUtilization, 1);
  const loading = REXL3_METRICS
    .replace('rexl3_engine_state{state="ok"} 1', 'rexl3_engine_state{state="ok"} 0')
    .replace('rexl3_engine_state{state="loading"} 0', 'rexl3_engine_state{state="loading"} 1');
  probe._applyRexl3Metrics(loading, 2);
  assert.equal(probe.gpuMemoryUtilization, null);
});

test("_getSnapshot: rexl3 is on the version allowlist, so the read version reaches the card", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe.backendType = "rexl3";
  probe.serverIsOpenAI = true;
  probe._applyRexl3Metrics(REXL3_METRICS, 1_700_000_000);
  const snap = probe._getSnapshot();
  assert.equal(snap.engineVersion, "0.1.4");
  assert.equal(snap.gpuMemoryUtilization, 1);
});

test("_applyRexl3Metrics: a build without build_info or state series leaves both unreported", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  const trimmed = REXL3_METRICS.split("\n")
    .filter((l) => !l.startsWith("rexl3_build_info") && !l.startsWith("rexl3_engine_state"))
    .join("\n");
  probe._applyRexl3Metrics(trimmed, 1_700_000_000);
  assert.equal(probe.engineVersion, null);
  assert.equal(probe.gpuMemoryUtilization, null);
});

test("_applyRexl3Metrics: a fully prefilling batch reads as prefilling, not decoding", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._applyRexl3Metrics(
    advance(REXL3_METRICS, { rexl3_active_sequences: 4, rexl3_prefilling_sequences: 4 }),
    1_700_000_000
  );
  assert.equal(probe.prefillActive, true);
  assert.equal(probe.decodeActive, false);
});

test("_applyRexl3Metrics: text without rexl3_* series changes nothing", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  const before = probe.totalOutputTokens;
  probe._applyRexl3Metrics("vllm:generation_tokens_total 10\n", 2);
  assert.equal(probe.totalOutputTokens, before);
  assert.equal(probe._rexl3PrevGen, null);
});

test("_applyRexl3Metrics: an engine restart (counters back to zero) reseeds instead of reporting a negative rate", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._applyRexl3Metrics(REXL3_METRICS, 1_700_000_000);
  probe._applyRexl3Metrics(advance(REXL3_METRICS, {
    rexl3_completion_tokens_total: 77944,
    rexl3_prefill_tokens_processed_total: 1053000,
    rexl3_prefill_tokens_cached_total: 2127400,
  }), 2);
  assert.equal(probe.generationTps, 500);
  assert.equal(probe.prefillTps, 2000);
  assert.equal(probe.cachedPrefillTps, 1800);
  probe._applyRexl3Metrics(advance(REXL3_METRICS, {
    rexl3_completion_tokens_total: 12,
    rexl3_prefill_tokens_processed_total: 40,
    rexl3_prefill_tokens_cached_total: 10,
  }), 2);
  assert.equal(probe.generationTps, 0);
  assert.equal(probe.prefillTps, 0);
  assert.equal(probe.uncachedPrefillTps, 0);
  assert.equal(probe.cachedPrefillTps, 0);
  assert.equal(probe.totalOutputTokens, 12);
});

test("rexl3 poll marks metrics unmeasured when /metrics fails or lacks rexl3_* series", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  let body = null;
  probe._fetch = rexl3ServerFetch({ metrics: () => body });
  const snap404 = await probe.probe();
  assert.equal(snap404.backend, "rexl3");
  assert.equal(snap404.available, true);
  assert.equal(snap404.measurementValid, false);

  body = "vllm:generation_tokens_total 10\n";
  const snapForeign = await probe.probe();
  assert.equal(snapForeign.measurementValid, false);
});