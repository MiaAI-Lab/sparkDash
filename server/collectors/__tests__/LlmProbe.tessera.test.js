import { test, mock } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";
import { readServerGenerationTokens } from "../LlmStreaming.js";

const TESSERA_METRICS = `tessera:generation_tokens_total 1200
tessera:prompt_tokens_total 5000
tessera:prompt_tokens_cached_total 4000
tessera:requests_running 2
tessera:requests_waiting 1
tessera:preemptions_total 7
tessera:spec_draft_tokens_total 500
tessera:spec_accepted_tokens_total 300
tessera:time_to_first_token_seconds_bucket{le="0.05"} 20
tessera:time_to_first_token_seconds_bucket{le="0.1"} 60
tessera:time_to_first_token_seconds_bucket{le="0.25"} 90
tessera:time_to_first_token_seconds_bucket{le="0.5"} 100
tessera:time_to_first_token_seconds_bucket{le="+Inf"} 100
tessera:time_to_first_token_seconds_sum 12.5
tessera:time_to_first_token_seconds_count 100
tessera:time_per_output_token_seconds_bucket{le="0.001"} 10
tessera:time_per_output_token_seconds_bucket{le="0.01"} 80
tessera:time_per_output_token_seconds_bucket{le="0.05"} 95
tessera:time_per_output_token_seconds_bucket{le="0.1"} 100
tessera:time_per_output_token_seconds_bucket{le="+Inf"} 100
tessera:time_per_output_token_seconds_sum 0.8
tessera:time_per_output_token_seconds_count 100
vllm:kv_cache_size_tokens 1000000
vllm:kv_active_tokens 250000
`;

const TESSERA_MODEL = {
  id: "Mistral-5-NemoChonk-Nano",
  object: "model",
  owned_by: "tessera",
  max_model_len: 1024,
};

function advance(txt, changes) {
  let out = txt;
  for (const [name, value] of Object.entries(changes)) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`^${esc} .*$`, "m"), `${name} ${value}`);
  }
  return out;
}

function tesseraServerFetch({ metrics, status = () => 200, requested = [] }) {
  return async (url) => {
    const u = String(url);
    requested.push(u);
    if (u.endsWith("/v1/models")) {
      return { ok: true, status: 200, json: async () => ({ data: [TESSERA_MODEL] }) };
    }
    if (u.endsWith("/metrics")) {
      const code = status();
      return {
        ok: code >= 200 && code < 300,
        status: code,
        text: async () => metrics(),
        json: async () => ({}),
      };
    }
    if (u.endsWith("/version")) {
      return { ok: true, status: 200, json: async () => ({ version: "0.8.10" }) };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
}

test("Tessera detection uses owned_by and skips /slots once known", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8894);
  probe._fetch = tesseraServerFetch({ metrics: () => TESSERA_METRICS });
  await probe._detectServerType();
  assert.equal(probe.backendType, "tessera");

  const known = new LlmProbe({ lanIp: "127.0.0.1" }, 8894);
  known.backendType = "tessera";
  const requested = [];
  known._fetch = tesseraServerFetch({ metrics: () => TESSERA_METRICS, requested });
  await known._detectServerType();
  assert.equal(known.backendType, "tessera");
  assert.equal(requested.some((url) => url.endsWith("/slots")), false);
});

test("Tessera metrics fingerprint rejects vLLM token names", () => {
  assert.equal(LlmProbe._metricsLookLikeTessera(TESSERA_METRICS), true);
  assert.equal(LlmProbe._metricsLookLikeTessera("vllm:generation_tokens_total 10"), false);
});

test("Tessera reader populates totals, scheduler, KV, MTP and histograms", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8894);
  probe._applyTesseraMetrics(TESSERA_METRICS, 2);

  assert.equal(probe.totalOutputTokens, 1200);
  assert.equal(probe.totalPromptTokens, 5000);
  assert.equal(probe.totalCachedTokens, 4000);
  assert.equal(probe.requestsRunning, 2);
  assert.equal(probe.requestsWaiting, 1);
  assert.equal(probe.slotsActive, 2);
  assert.equal(probe.preemptionsTotal, 7);
  assert.equal(probe.mtpDraftedTotal, 500);
  assert.equal(probe.mtpAcceptedTotal, 300);
  assert.equal(probe.mtpAcceptanceRate, 0.6);
  assert.equal(probe.kvCacheTokens, 1000000);
  assert.equal(probe.kvCacheUsage, 0.25);
  assert.equal(probe.kvCacheTokensAvailable, 750000);
  assert.equal(probe.ttftP95Seconds, 0.375);
  assert.equal(probe.ttftSeconds, null);
  assert.equal(probe.ttftSecondsTotal, 12.5);
  assert.equal(probe.ttftCountTotal, 100);
  assert.equal(probe.tpotSecondsTotal, null);
  assert.equal(probe.tpotCountTotal, null);
  assert.equal(probe.itlP95Seconds, null);
  assert.equal(probe.perStreamTps, null);
  assert.equal(probe.prefillTps, null);
  assert.equal(probe.cachedPrefillTps, null);
  assert.equal(probe.uncachedPrefillTps, null);
});

test("Tessera two-poll generation rate uses emitted-token deltas, not prompt or TPOT", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8894);
  probe._applyTesseraMetrics(TESSERA_METRICS, 2);
  const next = advance(TESSERA_METRICS, {
    "tessera:generation_tokens_total": 1600,
    "tessera:prompt_tokens_total": 7000,
    "tessera:prompt_tokens_cached_total": 4200,
    "tessera:requests_running": 3,
    "tessera:requests_waiting": 2,
    "tessera:preemptions_total": 8,
    "tessera:spec_draft_tokens_total": 600,
    "tessera:spec_accepted_tokens_total": 380,
    "tessera:time_to_first_token_seconds_bucket{le=\"0.05\"}": 24,
    "tessera:time_to_first_token_seconds_bucket{le=\"0.1\"}": 64,
    "tessera:time_to_first_token_seconds_bucket{le=\"0.25\"}": 92,
    "tessera:time_to_first_token_seconds_bucket{le=\"0.5\"}": 102,
    "tessera:time_to_first_token_seconds_bucket{le=\"+Inf\"}": 102,
    "tessera:time_to_first_token_seconds_sum": 14.5,
    "tessera:time_to_first_token_seconds_count": 102,
    "tessera:time_per_output_token_seconds_bucket{le=\"0.001\"}": 12,
    "tessera:time_per_output_token_seconds_bucket{le=\"0.01\"}": 82,
    "tessera:time_per_output_token_seconds_bucket{le=\"0.05\"}": 97,
    "tessera:time_per_output_token_seconds_bucket{le=\"0.1\"}": 102,
    "tessera:time_per_output_token_seconds_bucket{le=\"+Inf\"}": 102,
    "tessera:time_per_output_token_seconds_sum": 0.82,
    "tessera:time_per_output_token_seconds_count": 102,
    "vllm:kv_active_tokens": 300000,
  });
  probe._applyTesseraMetrics(next, 2);

  assert.equal(probe.generationTps, 200);
  assert.equal(probe.totalOutputTokens, 1600);
  assert.equal(probe.totalPromptTokens, 7000);
  assert.equal(probe.totalCachedTokens, 4000 + 200);
  assert.equal(probe.requestsRunning, 3);
  assert.equal(probe.requestsWaiting, 2);
  assert.equal(probe.slotsActive, 3);
  assert.equal(probe.preemptionsTotal, 8);
  assert.equal(probe.mtpDraftedTotal, 600);
  assert.equal(probe.mtpAcceptedTotal, 380);
  assert.equal(probe.mtpAcceptanceRate, 0.6333);
  assert.equal(probe.ttftSeconds, 1);
  assert.equal(probe.tpotSecondsTotal, null);
  assert.equal(probe.tpotCountTotal, null);
  assert.equal(probe.prefillTps, null);
  assert.equal(probe.perStreamTps, null);
});

test("Tessera missing generation counter is unmeasured; missing optional counters stay null", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8894);
  probe._applyTesseraMetrics(TESSERA_METRICS, 2);
  const withoutGeneration = TESSERA_METRICS.replace(/^tessera:generation_tokens_total .*$/m, "");
  probe._applyTesseraMetrics(withoutGeneration, 2);
  assert.equal(probe.measurementValid, false);
  assert.equal(probe.generationTps, 0);
  assert.equal(probe._seedNext, true);

  const optional = new LlmProbe({ lanIp: "127.0.0.1" }, 8894);
  const withoutOptional = TESSERA_METRICS.split("\n").filter((line) =>
    !/^(?:tessera:(?:prompt_tokens_total|prompt_tokens_cached_total|requests_running|requests_waiting|preemptions_total|spec_draft_tokens_total|spec_accepted_tokens_total)|vllm:kv_cache_(?:size|active)_tokens)/.test(line)
  ).join("\n");
  optional._applyTesseraMetrics(withoutOptional, 2);
  assert.equal(optional.totalPromptTokens, null);
  assert.equal(optional.totalCachedTokens, null);
  assert.equal(optional.requestsRunning, null);
  assert.equal(optional.requestsWaiting, null);
  assert.equal(optional.slotsActive, null);
  assert.equal(optional.preemptionsTotal, null);
  assert.equal(optional.mtpDraftedTotal, null);
  assert.equal(optional.mtpAcceptedTotal, null);
  assert.equal(optional.mtpAcceptanceRate, null);
  assert.equal(optional.kvCacheUsage, null);
  assert.equal(optional.kvCacheTokens, null);
  assert.equal(optional.kvCacheTokensAvailable, null);
});

test("Tessera probe keeps the backend on failed scrapes, re-seeds, and reads /version", async () => {
  mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  try {
    let metrics = TESSERA_METRICS;
    let metricsStatus = 200;
    const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8894);
    probe._fetch = tesseraServerFetch({
      metrics: () => metrics,
      status: () => metricsStatus,
      requested: [],
    });

    const first = await probe.probe();
    assert.equal(first.backend, "tessera");
    assert.equal(first.measurementValid, false);
    assert.equal(first.prefillTps, null);
    assert.equal(first.modelId, "Mistral-5-NemoChonk-Nano");
    assert.equal(first.contextLength, 1024);
    assert.equal(first.engineVersion, "0.8.10");
    assert.equal(first.generationTps, 0);

    mock.timers.tick(2000);
    metrics = advance(metrics, { "tessera:generation_tokens_total": 1600 });
    const second = await probe.probe();
    assert.equal(second.generationTps, 200);
    assert.equal(second.measurementValid, true);

    mock.timers.tick(2000);
    metricsStatus = 503;
    const failed = await probe.probe();
    assert.equal(failed.backend, "tessera");
    assert.equal(failed.measurementValid, false);
    assert.equal(failed.generationTps, 0);
    assert.equal(failed.prefillTps, null);
    assert.equal(failed.slotsActive, null);
    assert.equal(failed.requestsRunning, null);
    assert.equal(failed.requestsWaiting, null);
    assert.equal(failed.inFlightSeconds, null);

    mock.timers.tick(2000);
    metricsStatus = 200;
    metrics = advance(metrics, { "tessera:generation_tokens_total": 2000 });
    const reseeded = await probe.probe();
    assert.equal(reseeded.generationTps, 0);
    assert.equal(reseeded.measurementValid, false);

    mock.timers.tick(2000);
    metrics = advance(metrics, { "tessera:generation_tokens_total": 2400 });
    const recovered = await probe.probe();
    assert.equal(recovered.generationTps, 200);
    assert.equal(recovered.measurementValid, true);
  } finally {
    mock.timers.reset();
  }
});

test("readServerGenerationTokens reads tessera:generation_tokens_total", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/metrics")) {
      return { ok: true, status: 200, text: async () => TESSERA_METRICS };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
  try {
    assert.equal(await readServerGenerationTokens("http://127.0.0.1:8894"), 1200);
  } finally {
    globalThis.fetch = realFetch;
  }
});
