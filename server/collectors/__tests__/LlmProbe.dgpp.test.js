/**
 * Unit tests for DGPP (HawkBearPig/dgpp) detection and metrics.
 */
import { test, mock } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";
import { readServerGenerationTokens } from "../LlmStreaming.js";

// Real `GET /metrics/prometheus` lines from dgpp-serve 0.4.12 on a DGX Spark (GB10)
// serving Muse-Glimmer-1.5-30B-NVFP4 (8 lanes, DFlash-2, 512K BF16 KV), trimmed to
// the series the probe reads.
const DGPP_METRICS = `spec_decode_num_draft_tokens_total 365918
spec_decode_num_accepted_tokens_total 143668
spec_decode_num_drafts_total 52274
dgpp_build_info{model_name="muse-glimmer-1.5-30b",version="0.4.12+g1d6f36369c65",git_sha="1d6f36369c65",world_size="1",admission="full"} 1
dgpp_max_concurrent_requests{model_name="muse-glimmer-1.5-30b"} 8
dgpp_kv_pool_tokens{model_name="muse-glimmer-1.5-30b"} 524288
dgpp_num_requests_running{model_name="muse-glimmer-1.5-30b"} 4
dgpp_num_requests_waiting{model_name="muse-glimmer-1.5-30b"} 0
dgpp_num_requests_prefilling{model_name="muse-glimmer-1.5-30b"} 0
dgpp_kv_pool_blocks_total{model_name="muse-glimmer-1.5-30b"} 8192
dgpp_kv_pool_blocks_in_use{model_name="muse-glimmer-1.5-30b"} 5137
dgpp_kv_cache_usage_perc{model_name="muse-glimmer-1.5-30b"} 0.6270751953125
dgpp_requests_shed_pool_total{model_name="muse-glimmer-1.5-30b"} 0
dgpp_prompt_tokens_total{model_name="muse-glimmer-1.5-30b"} 20875
dgpp_prompt_tokens_computed_total{model_name="muse-glimmer-1.5-30b"} 8462
dgpp_prompt_tokens_cached_total{model_name="muse-glimmer-1.5-30b"} 12413
dgpp_generation_tokens_total{model_name="muse-glimmer-1.5-30b"} 195959
dgpp_spec_decode_num_draft_tokens_total{model_name="muse-glimmer-1.5-30b"} 365918
dgpp_spec_decode_num_accepted_tokens_total{model_name="muse-glimmer-1.5-30b"} 143668
dgpp_time_to_first_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",prefix_cache="hit",le="0.1"} 0
dgpp_time_to_first_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",prefix_cache="hit",le="0.25"} 20
dgpp_time_to_first_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",prefix_cache="hit",le="0.5"} 34
dgpp_time_to_first_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",prefix_cache="hit",le="1"} 36
dgpp_time_to_first_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",prefix_cache="hit",le="2.5"} 36
dgpp_time_to_first_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",prefix_cache="hit",le="+Inf"} 36
dgpp_time_to_first_token_seconds_sum{model_name="muse-glimmer-1.5-30b",prefix_cache="hit"} 9.797937435
dgpp_time_to_first_token_seconds_count{model_name="muse-glimmer-1.5-30b",prefix_cache="hit"} 36
dgpp_time_to_first_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",prefix_cache="miss",le="0.1"} 0
dgpp_time_to_first_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",prefix_cache="miss",le="0.25"} 2
dgpp_time_to_first_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",prefix_cache="miss",le="0.5"} 5
dgpp_time_to_first_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",prefix_cache="miss",le="1"} 9
dgpp_time_to_first_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",prefix_cache="miss",le="2.5"} 11
dgpp_time_to_first_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",prefix_cache="miss",le="+Inf"} 11
dgpp_time_to_first_token_seconds_sum{model_name="muse-glimmer-1.5-30b",prefix_cache="miss"} 9.203866322
dgpp_time_to_first_token_seconds_count{model_name="muse-glimmer-1.5-30b",prefix_cache="miss"} 11
dgpp_e2e_request_latency_seconds_bucket{model_name="muse-glimmer-1.5-30b",le="10"} 5
dgpp_e2e_request_latency_seconds_bucket{model_name="muse-glimmer-1.5-30b",le="60"} 25
dgpp_e2e_request_latency_seconds_bucket{model_name="muse-glimmer-1.5-30b",le="120"} 38
dgpp_e2e_request_latency_seconds_bucket{model_name="muse-glimmer-1.5-30b",le="300"} 43
dgpp_e2e_request_latency_seconds_bucket{model_name="muse-glimmer-1.5-30b",le="+Inf"} 43
dgpp_e2e_request_latency_seconds_sum{model_name="muse-glimmer-1.5-30b"} 5782.857
dgpp_e2e_request_latency_seconds_count{model_name="muse-glimmer-1.5-30b"} 43
dgpp_request_time_per_output_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",le="0.01"} 0
dgpp_request_time_per_output_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",le="0.025"} 20
dgpp_request_time_per_output_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",le="0.05"} 42
dgpp_request_time_per_output_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",le="0.1"} 43
dgpp_request_time_per_output_token_seconds_bucket{model_name="muse-glimmer-1.5-30b",le="+Inf"} 43
dgpp_request_time_per_output_token_seconds_sum{model_name="muse-glimmer-1.5-30b"} 1.1698
dgpp_request_time_per_output_token_seconds_count{model_name="muse-glimmer-1.5-30b"} 43
`;

const DGPP_MODEL = {
  id: "muse-glimmer-1.5-30b",
  object: "model",
  owned_by: "dgpp",
  context_length: 524288,
  max_model_len: 524288,
};

function advance(txt, changes) {
  let out = txt;
  for (const [name, value] of Object.entries(changes)) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^(${esc}(?:\\{[^}]*\\})?)\\s+[^\\s]+$`, "m");
    assert.ok(re.test(out), `fixture has no series ${name}`);
    out = out.replace(re, `$1 ${value}`);
  }
  return out;
}

function dgppServerFetch({ metrics, model = DGPP_MODEL, requested = [] }) {
  return async (url) => {
    const u = String(url);
    requested.push(u);
    if (u.endsWith("/v1/models")) {
      return { ok: true, status: 200, json: async () => ({ object: "list", data: [model] }) };
    }
    if (u.endsWith("/metrics/prometheus")) {
      const body = metrics();
      if (body == null) return { ok: false, status: 503, json: async () => ({}), text: async () => "" };
      return { ok: true, status: 200, text: async () => body };
    }
    if (u.endsWith("/metrics")) {
      return { ok: true, status: 200, text: async () => '{"scheduler":{}}' };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
}

test("DGPP: detected from owned_by and scrapes /metrics/prometheus without /slots probes", async () => {
  const requested = [];
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8003);
  probe._fetch = dgppServerFetch({ metrics: () => DGPP_METRICS, requested });

  const s1 = await probe.probe();
  assert.equal(s1.backend, "dgpp");
  assert.equal(s1.modelId, "muse-glimmer-1.5-30b");
  assert.equal(s1.engineVersion, "0.4.12+g1d6f36369c65");
  assert.equal(s1.contextLength, 524288);
  assert.equal(s1.slotsActive, 4);
  assert.equal(s1.slotsTotal, 8);
  assert.equal(s1.requestsRunning, 4);
  assert.equal(s1.requestsWaiting, 0);
  assert.equal(s1.generationTps, 0); // seeded on first poll (#326)
  assert.equal(s1.totalPromptTokens, 20875);
  assert.equal(s1.totalOutputTokens, 195959);
  assert.equal(s1.totalCachedTokens, 12413);
  assert.equal(s1.kvCacheTokens, 524288);
  assert.equal(s1.kvCacheUsageBasis, "pool");
  assert.ok(s1.kvCacheUsage > 0.62 && s1.kvCacheUsage < 0.63);
  assert.ok(s1.kvCacheTokensAvailable > 195000 && s1.kvCacheTokensAvailable < 196000);
  assert.equal(s1.mtpDraftedTotal, 365918);
  assert.equal(s1.mtpAcceptedTotal, 143668);
  assert.ok(s1.mtpAcceptanceRate > 0.39 && s1.mtpAcceptanceRate < 0.40);
  assert.ok(s1.prefixCacheHitRate > 0.59 && s1.prefixCacheHitRate < 0.60);
  assert.ok(s1.ttftP95Seconds != null && s1.ttftP95Seconds > 0);
  assert.ok(s1.itlP95Seconds != null && s1.itlP95Seconds > 0);
  assert.ok(s1.e2eP95Seconds != null && s1.e2eP95Seconds > 0);
  assert.ok(requested.some((u) => u.endsWith("/metrics/prometheus")));

  // Once classified as dgpp, re-detection must not probe llama.cpp /slots.
  requested.length = 0;
  await probe._detectServerType();
  assert.equal(probe.backendType, "dgpp");
  assert.ok(!requested.some((u) => u.endsWith("/slots")));
});

test("DGPP: live decode, prefill split, and re-seeding after failed scrape", async () => {
  let body = DGPP_METRICS;
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8003);
  probe._fetch = dgppServerFetch({ metrics: () => body });

  let now = 1_700_000_000_000;
  mock.method(Date, "now", () => now);
  try {
    await probe.probe(); // seed

    now += 2000; // 2s later
    body = advance(DGPP_METRICS, {
      dgpp_generation_tokens_total: 196179, // +220 tok -> 110 tok/s
      dgpp_prompt_tokens_total: 21875, // +1000
      dgpp_prompt_tokens_computed_total: 9062, // +600 -> 300 tok/s
      dgpp_prompt_tokens_cached_total: 12813, // +400 -> 200 tok/s
    });
    const s2 = await probe.probe();
    assert.equal(s2.generationTps, 110);
    assert.equal(s2.prefillTps, 300);
    assert.equal(s2.uncachedPrefillTps, 300);
    assert.equal(s2.cachedPrefillTps, 200);
    assert.equal(s2.decodeActive, true);

    // Failed scrape sets _seedNext so the recovery poll re-seeds rather than spiking.
    now += 2000;
    body = null;
    const s3 = await probe.probe();
    assert.equal(s3.measurementValid, false);

    now += 2000;
    body = advance(DGPP_METRICS, {
      dgpp_generation_tokens_total: 200000,
    });
    const s4 = await probe.probe();
    assert.equal(s4.measurementValid, true);
    assert.equal(s4.generationTps, 0);
  } finally {
    mock.restoreAll();
  }
});

test("DGPP: counter reset on restart clamps rates to zero without spikes", async () => {
  let body = DGPP_METRICS;
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8003);
  probe._fetch = dgppServerFetch({ metrics: () => body });

  let now = 1_700_000_000_000;
  mock.method(Date, "now", () => now);
  try {
    await probe.probe(); // seed

    // Simulate dgpp-serve restart: all lifetime counters drop below previous baseline.
    now += 2000;
    body = advance(DGPP_METRICS, {
      dgpp_generation_tokens_total: 120,
      dgpp_prompt_tokens_total: 500,
      dgpp_prompt_tokens_computed_total: 400,
      dgpp_prompt_tokens_cached_total: 100,
      dgpp_time_to_first_token_seconds_sum: 0.4,
      dgpp_time_to_first_token_seconds_count: 1,
    });
    const s2 = await probe.probe();
    assert.equal(s2.measurementValid, true);
    assert.equal(s2.generationTps, 0);
    assert.equal(s2.prefillTps, 0);
    assert.equal(s2.cachedPrefillTps, 0);
    assert.equal(s2.uncachedPrefillTps, 0);
    assert.equal(s2.ttftSeconds, null);
    assert.equal(s2.totalOutputTokens, 120);
  } finally {
    mock.restoreAll();
  }
});

test("DGPP: partial metrics body without token counters marks unmeasured and clears stale rates", async () => {
  let body = DGPP_METRICS;
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8003);
  probe._fetch = dgppServerFetch({ metrics: () => body });

  let now = 1_700_000_000_000;
  mock.method(Date, "now", () => now);
  try {
    await probe.probe(); // seed

    now += 2000;
    body = advance(DGPP_METRICS, {
      dgpp_generation_tokens_total: 196179,
      dgpp_prompt_tokens_total: 21875,
      dgpp_prompt_tokens_computed_total: 9062,
      dgpp_prompt_tokens_cached_total: 12813,
    });
    const s2 = await probe.probe();
    assert.equal(s2.generationTps, 110);
    assert.equal(s2.prefillTps, 300);

    // Partial scrape missing token counters must mark unmeasured, clear stale rates, and keep backend=dgpp.
    now += 2000;
    body = 'dgpp_num_requests_running{model_name="muse-glimmer-1.5-30b"} 2\n';
    const s3 = await probe.probe();
    assert.equal(s3.backend, "dgpp");
    assert.equal(s3.measurementValid, false);
    assert.equal(s3.generationTps, 0);
    assert.equal(s3.prefillTps, 0);
  } finally {
    mock.restoreAll();
  }
});

test("DGPP: readServerGenerationTokens reads dgpp_generation_tokens_total from /metrics/prometheus", async () => {
  mock.method(globalThis, "fetch", async (url) => {
    const u = String(url);
    if (u.endsWith("/metrics/prometheus")) {
      return { ok: true, status: 200, text: async () => DGPP_METRICS };
    }
    return { ok: false, status: 404, text: async () => "", json: async () => ({}) };
  });
  try {
    const total = await readServerGenerationTokens("http://127.0.0.1:8003");
    assert.equal(total, 195959);
  } finally {
    mock.restoreAll();
  }
});
