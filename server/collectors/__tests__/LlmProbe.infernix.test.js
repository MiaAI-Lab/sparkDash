/**
 * Unit tests for infernix (Wallawalla47/Infernix) detection and metrics.
 */
import { test, mock } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";
import { readServerGenerationTokens } from "../LlmStreaming.js";

// Real `GET /metrics` lines from infernix-serve on a DGX Spark (GB10) serving
// Qwen3.8-Flash-Next (8 lanes, native MTP, int8 KV), trimmed to the series the
// probe reads.
const INFERPIX_METRICS = `infernix_max_concurrency 8
infernix_requests_running 0
infernix_requests_waiting 0
infernix_prompt_tokens_total 4999308
infernix_prompt_tokens_cached_total 4499247
infernix_prefill_tokens_total 500061
infernix_generation_tokens_total 100559
infernix_decode_tokens_total 100446
infernix_preemptions_total 0
infernix_spec_decode_draft_tokens_total 125366
infernix_spec_decode_accepted_tokens_total 68145
infernix_device_kv_used_pages 4102
infernix_device_kv_capacity_pages 4104
infernix_time_to_first_token_seconds_bucket{le="0.10000000000000001"} 2
infernix_time_to_first_token_seconds_bucket{le="0.25"} 51
infernix_time_to_first_token_seconds_bucket{le="0.5"} 68
infernix_time_to_first_token_seconds_bucket{le="1"} 85
infernix_time_to_first_token_seconds_bucket{le="2.5"} 95
infernix_time_to_first_token_seconds_bucket{le="5"} 104
infernix_time_to_first_token_seconds_bucket{le="10"} 112
infernix_time_to_first_token_seconds_bucket{le="20"} 112
infernix_time_to_first_token_seconds_bucket{le="40"} 113
infernix_time_to_first_token_seconds_bucket{le="80"} 113
infernix_time_to_first_token_seconds_bucket{le="160"} 113
infernix_time_to_first_token_seconds_bucket{le="320"} 113
infernix_time_to_first_token_seconds_bucket{le="640"} 113
infernix_time_to_first_token_seconds_bucket{le="1280"} 113
infernix_time_to_first_token_seconds_bucket{le="+Inf"} 113
infernix_time_to_first_token_seconds_sum 159.50363828599998
infernix_time_to_first_token_seconds_count 113
infernix_request_duration_seconds_bucket{le="1"} 2
infernix_request_duration_seconds_bucket{le="2.5"} 6
infernix_request_duration_seconds_bucket{le="5"} 21
infernix_request_duration_seconds_bucket{le="10"} 45
infernix_request_duration_seconds_bucket{le="20"} 79
infernix_request_duration_seconds_bucket{le="40"} 110
infernix_request_duration_seconds_bucket{le="80"} 113
infernix_request_duration_seconds_bucket{le="160"} 113
infernix_request_duration_seconds_bucket{le="320"} 113
infernix_request_duration_seconds_bucket{le="640"} 113
infernix_request_duration_seconds_bucket{le="1280"} 113
infernix_request_duration_seconds_bucket{le="+Inf"} 113
infernix_request_duration_seconds_sum 1713.0584898519992
infernix_request_duration_seconds_count 113
`;

// The model card of the same server (`GET /v1/models`), trimmed.
const INFERPIX_MODEL = {
  id: "qwen3.8-flash-next",
  object: "model",
  owned_by: "infernix",
  max_model_len: 262144,
  meta: { ftype: "nvfp4_mul", n_ctx: 262144, n_vocab: 248320, size: 75147767040 },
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

/** A fake infernix: /v1/models and /metrics answer; /slots and /ui/metrics do not exist. */
function infernixServerFetch({ metrics, model = INFERPIX_MODEL, requested = [] }) {
  return async (url) => {
    const u = String(url);
    requested.push(u);
    if (u.endsWith("/v1/models")) {
      return { ok: true, status: 200, json: async () => ({ object: "list", data: [model] }) };
    }
    if (u.endsWith("/metrics")) {
      const body = metrics();
      if (body == null) return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
      return { ok: true, status: 200, text: async () => body };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
}

test("_detectServerType: owned_by infernix → infernix, not the vLLM default", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8893);
  probe._fetch = infernixServerFetch({ metrics: () => INFERPIX_METRICS });
  await probe._detectServerType();
  assert.equal(probe.backendType, "infernix");
});

test("_detectServerType: a known infernix lane is not re-probed for llama.cpp /slots", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8893);
  probe.backendType = "infernix";
  const requested = [];
  probe._fetch = infernixServerFetch({ metrics: () => INFERPIX_METRICS, requested });
  await probe._detectServerType();
  assert.equal(probe.backendType, "infernix");
  assert.equal(requested.some((u) => u.endsWith("/slots")), false);
});

test("_metricsLookLikeInfernix: matches infernix series, rejects other engines' text", () => {
  assert.equal(LlmProbe._metricsLookLikeInfernix(INFERPIX_METRICS), true);
  assert.equal(LlmProbe._metricsLookLikeInfernix("vllm:generation_tokens_total 10"), false);
  // A same-named series from another exporter with no line start is not a match.
  assert.equal(LlmProbe._metricsLookLikeInfernix("other infernix_generation_tokens_total 1"), false);
});

test("_applyInfernixMetrics: the first sample seeds the baseline, lifetime totals are not one interval's work", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8893);
  probe._applyInfernixMetrics(INFERPIX_METRICS, 1_700_000_000);
  assert.equal(probe.totalOutputTokens, 100559);
  assert.equal(probe.totalPromptTokens, 4999308);
  assert.equal(probe.totalCachedTokens, 4499247);
  assert.equal(probe.generationTps ?? 0, 0);
});

test("_applyInfernixMetrics: decode tok/s is the committed-token delta over the interval, idle reads 0", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8893);
  probe._applyInfernixMetrics(INFERPIX_METRICS, 1_700_000_000);

  probe._applyInfernixMetrics(advance(INFERPIX_METRICS, { infernix_generation_tokens_total: 100959 }), 2);
  assert.equal(probe.generationTps, 200); // (100959-100559)/2
  assert.equal(probe.totalOutputTokens, 100959);

  probe._applyInfernixMetrics(advance(INFERPIX_METRICS, { infernix_generation_tokens_total: 100959 }), 2);
  assert.equal(probe.generationTps, 0); // a measured zero, not an unknown
});

test("_applyInfernixMetrics: the prefill split uses the computed counter, checkpoint hits are not prefill work", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8893);
  probe._applyInfernixMetrics(INFERPIX_METRICS, 1_700_000_000);
  // 3600 tokens came from exact checkpoints, 4000 ran as prefill, over 2 s.
  probe._applyInfernixMetrics(
    advance(INFERPIX_METRICS, {
      infernix_prompt_tokens_total: 5002908,
      infernix_prompt_tokens_cached_total: 4502847,
      infernix_prefill_tokens_total: 504061,
      infernix_generation_tokens_total: 100959,
    }),
    2
  );
  assert.equal(probe.cachedPrefillTps, 1800); // 3600/2
  assert.equal(probe.uncachedPrefillTps, 2000); // 4000/2
  assert.equal(probe.prefillTps, 2000); // the windowed rate is the computed share alone
  // The hit share of the prompt: 4502847 / (4502847 + 504061).
  assert.ok(Math.abs(probe.prefixCacheHitRate - 4502847 / 5006908) < 1e-4, String(probe.prefixCacheHitRate));

  // Idle poll: both sides of the split and the windowed rate fall back to a measured 0.
  probe._applyInfernixMetrics(
    advance(INFERPIX_METRICS, {
      infernix_prompt_tokens_total: 5002908,
      infernix_prompt_tokens_cached_total: 4502847,
      infernix_prefill_tokens_total: 504061,
      infernix_generation_tokens_total: 100959,
    }),
    2
  );
  assert.equal(probe.cachedPrefillTps, 0);
  assert.equal(probe.uncachedPrefillTps, 0);
  assert.equal(probe.prefillTps, 0);
});

test("_applyInfernixMetrics: a resident request without its first token yet reads as prefilling", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8893);
  probe._applyInfernixMetrics(
    advance(INFERPIX_METRICS, {
      infernix_requests_running: 1,
      infernix_requests_waiting: 2,
    }),
    1_700_000_000
  );
  assert.equal(probe.requestsRunning, 1);
  assert.equal(probe.requestsWaiting, 2);
  assert.equal(probe.slotsActive, 1);
  probe._applyInfernixMetrics(
    advance(INFERPIX_METRICS, {
      infernix_requests_running: 1,
      infernix_requests_waiting: 2,
    }),
    2
  );
  assert.equal(probe.prefillActive, true); // running > 0 and no decode delta yet
});

test("_applyInfernixMetrics: scheduler lanes, KV pages, preemptions and MTP acceptance", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8893);
  probe._applyInfernixMetrics(INFERPIX_METRICS, 1_700_000_000);
  assert.equal(probe.slotsTotal, 8); // from the engine's own max-concurrency gauge
  assert.equal(probe.kvCacheUsage, 4102 / 4104);
  assert.equal(probe.preemptionsTotal, 0);
  assert.equal(probe.mtpAcceptanceRate, 0.5436); // 68145 / 125366
  // 95% of 113 requests falls in the (5, 10] s TTFT bucket.
  assert.ok(probe.ttftP95Seconds > 5 && probe.ttftP95Seconds <= 10, `ttft p95 ${probe.ttftP95Seconds}`);
  // 95% of 113 settled requests falls in the (20, 40] s duration bucket.
  assert.ok(probe.e2eP95Seconds > 20 && probe.e2eP95Seconds <= 40, `e2e p95 ${probe.e2eP95Seconds}`);
  // No per-token latency series exists on infernix: ITL stays unreported, not 0.
  assert.equal(probe.itlP95Seconds, null);
});

test("_applyInfernixMetrics: a missing capacity gauge leaves KV use unmeasured, not 0%", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8893);
  const body = INFERPIX_METRICS.split("\n")
    .filter((line) => !line.startsWith("infernix_device_kv_capacity_pages"))
    .join("\n");
  probe._applyInfernixMetrics(body, 1_700_000_000);
  assert.equal(probe.kvCacheUsage, null);
});

test("_applyInfernixMetrics: a body without the token counters is unmeasured, not zero", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8893);
  probe._applyInfernixMetrics('infernix_max_concurrency 8\n', 2);
  assert.equal(probe.measurementValid, false);
  assert.equal(probe.measurementError, "metrics had no infernix token counters");
  assert.equal(probe.slotsTotal, 8); // the gauges the body carries are still read
});

test("_applyInfernixMetrics: live TTFT mean comes from the histogram sum/count deltas", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8893);
  probe._applyInfernixMetrics(INFERPIX_METRICS, 1_700_000_000);
  // Two more requests entered prefill in this window, adding 6 s of first-token time.
  probe._applyInfernixMetrics(
    advance(INFERPIX_METRICS, {
      infernix_time_to_first_token_seconds_sum: 165.50363828599998,
      infernix_time_to_first_token_seconds_count: 115,
    }),
    2
  );
  assert.equal(probe.ttftSeconds, 3); // 6 s / 2 requests
});

test("probe(): an infernix server reports its engine, lanes, queue and live decode", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  try {
    let metrics = INFERPIX_METRICS;
    const requested = [];
    const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8893);
    probe._fetch = infernixServerFetch({ metrics: () => metrics, requested });

    const first = await probe.probe();
    assert.equal(first.backend, "infernix");
    assert.equal(first.modelId, "qwen3.8-flash-next");
    assert.equal(first.contextLength, 262144);
    assert.equal(first.slotsTotal, 8);
    assert.equal(first.slotsActive, 0);
    assert.equal(first.generationTps ?? 0, 0); // seeds the baseline

    mock.timers.tick(2000);
    metrics = advance(INFERPIX_METRICS, {
      infernix_generation_tokens_total: 100959,
      infernix_requests_running: 3,
      infernix_requests_waiting: 2,
    });
    const second = await probe.probe();
    assert.equal(second.backend, "infernix");
    assert.equal(second.generationTps, 200);
    assert.equal(second.slotsActive, 3);
    assert.equal(second.slotsTotal, 8);
    assert.equal(second.requestsRunning, 3);
    assert.equal(second.requestsWaiting, 2);
    assert.equal(second.totalOutputTokens, 100959);
    assert.equal(second.totalPromptTokens, 4999308);
  } finally {
    mock.timers.reset();
  }
});

test("probe(): a failed /metrics read is unmeasured and the server stays infernix", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  try {
    let metrics = INFERPIX_METRICS;
    const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8893);
    probe._fetch = infernixServerFetch({ metrics: () => metrics });
    await probe.probe();
    mock.timers.tick(2000);
    metrics = null; // the metrics endpoint is off
    const failed = await probe.probe();
    assert.equal(failed.backend, "infernix");
    assert.equal(failed.measurementValid, false);
    assert.equal(failed.slotsTotal, 8); // the lanes were read while the metrics were up

    // The next good scrape re-seeds; the one after measures.
    mock.timers.tick(2000);
    metrics = advance(INFERPIX_METRICS, { infernix_generation_tokens_total: 100959 });
    assert.equal((await probe.probe()).generationTps, 0);
    mock.timers.tick(2000);
    metrics = advance(INFERPIX_METRICS, { infernix_generation_tokens_total: 101359 });
    assert.equal((await probe.probe()).generationTps, 200);
  } finally {
    mock.timers.reset();
  }
});

test("readServerGenerationTokens: infernix committed-token counter from /metrics", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/metrics")) return { ok: true, status: 200, text: async () => INFERPIX_METRICS };
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
  try {
    assert.equal(await readServerGenerationTokens("http://127.0.0.1:8893"), 100559);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("infernix: partial token counters mark unmeasured and missing prefill counter clears stale rate", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe.backendType = "infernix";
  probe._applyInfernixMetrics(INFERPIX_METRICS, 2);
  probe._applyInfernixMetrics(
    advance(INFERPIX_METRICS, {
      infernix_generation_tokens_total: 100759,
      infernix_prefill_tokens_total: 504061,
    }),
    2
  );
  assert.equal(probe.measurementValid, true);
  assert.equal(probe.generationTps, 100);
  assert.ok(probe.prefillTps > 0);

  // Missing computed prefill counter clears stale prefillTps and baseline instead of sticking.
  const withoutPrefill = INFERPIX_METRICS.replace(/^infernix_prefill_tokens_total .*$/m, "");
  probe._applyInfernixMetrics(
    advance(withoutPrefill, { infernix_generation_tokens_total: 100859 }),
    2
  );
  assert.equal(probe.prefillTps, 0);
  assert.equal(probe.lastComputedPrefill, null);

  // Missing one of prompt/generation marks the sample unmeasured instead of keeping stale rates.
  const withoutGen = INFERPIX_METRICS.replace(/^infernix_generation_tokens_total .*$/m, "");
  probe._applyInfernixMetrics(withoutGen, 2);
  assert.equal(probe.measurementValid, false);
});
