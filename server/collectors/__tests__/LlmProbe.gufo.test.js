import { test } from "node:test";
import { strict as assert } from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LlmProbe } from "../LlmProbe.js";
import { readServerGenerationTokens } from "../LlmStreaming.js";
import { LlmTokenLedger, extractTokenObservations } from "../../llmtokens/LlmTokenLedger.js";

function gufoMetrics({
  computedPrompt = 19916,
  cachedDone = 76549,
  predicted = 4815,
  logicalPrompt = 96465,
  cacheQueries = 96465,
  cacheHits = 76549,
  processing = 0,
  deferred = 0,
  kvRatio = 0,
  draftTok = 3942,
  acceptTok = 2591,
  preempts = 0,
} = {}) {
  return [
    "# TYPE gufo_device_lost_total counter",
    "gufo_device_lost_total 0",
    "# TYPE llamacpp:prompt_tokens_total counter",
    `llamacpp:prompt_tokens_total ${computedPrompt}`,
    "# TYPE llamacpp:prompt_tokens_cached_total counter",
    `llamacpp:prompt_tokens_cached_total ${cachedDone}`,
    "# TYPE llamacpp:tokens_predicted_total counter",
    `llamacpp:tokens_predicted_total ${predicted}`,
    "# TYPE llamacpp:spec_decode_num_draft_tokens_total counter",
    `llamacpp:spec_decode_num_draft_tokens_total ${draftTok}`,
    "# TYPE llamacpp:spec_decode_num_accepted_tokens_total counter",
    `llamacpp:spec_decode_num_accepted_tokens_total ${acceptTok}`,
    "# TYPE gufo_spec_lookup_tokens_total counter",
    "gufo_spec_lookup_tokens_total 0",
    "# TYPE gufo_spec_lookup_accepted_tokens_total counter",
    "gufo_spec_lookup_accepted_tokens_total 0",
    "# TYPE llamacpp:prompt_tokens_seconds gauge",
    "llamacpp:prompt_tokens_seconds 165.22",
    "# TYPE llamacpp:predicted_tokens_seconds gauge",
    "llamacpp:predicted_tokens_seconds 85.68",
    "# TYPE llamacpp:requests_processing gauge",
    `llamacpp:requests_processing ${processing}`,
    "# TYPE llamacpp:requests_deferred gauge",
    `llamacpp:requests_deferred ${deferred}`,
    "# TYPE llamacpp:kv_cache_usage_ratio gauge",
    `llamacpp:kv_cache_usage_ratio ${kvRatio}`,
    "# TYPE gufo_time_to_first_token_seconds histogram",
    'gufo_time_to_first_token_seconds_bucket{le="0.1"} 3',
    'gufo_time_to_first_token_seconds_bucket{le="1"} 4',
    'gufo_time_to_first_token_seconds_bucket{le="10"} 6',
    'gufo_time_to_first_token_seconds_bucket{le="+Inf"} 6',
    "gufo_time_to_first_token_seconds_sum 8.379",
    "gufo_time_to_first_token_seconds_count 6",
    "# TYPE gufo_e2e_request_latency_seconds histogram",
    'gufo_e2e_request_latency_seconds_bucket{le="10"} 3',
    'gufo_e2e_request_latency_seconds_bucket{le="30"} 6',
    'gufo_e2e_request_latency_seconds_bucket{le="+Inf"} 6',
    "gufo_e2e_request_latency_seconds_sum 66.86",
    "gufo_e2e_request_latency_seconds_count 6",
    "# TYPE gufo_inter_token_latency_seconds histogram",
    'gufo_inter_token_latency_seconds_bucket{le="0.02"} 2585',
    'gufo_inter_token_latency_seconds_bucket{le="0.05"} 4809',
    'gufo_inter_token_latency_seconds_bucket{le="+Inf"} 4809',
    "gufo_inter_token_latency_seconds_sum 58.47",
    "gufo_inter_token_latency_seconds_count 4809",
    "# TYPE gufo_prefix_cache_queries_total counter",
    `gufo_prefix_cache_queries_total ${cacheQueries}`,
    "# TYPE gufo_prefix_cache_hits_total counter",
    `gufo_prefix_cache_hits_total ${cacheHits}`,
    "# TYPE gufo_prompt_tokens_total counter",
    `gufo_prompt_tokens_total ${logicalPrompt}`,
    "# TYPE gufo_request_preemptions_total counter",
    `gufo_request_preemptions_total ${preempts}`,
  ].join("\n");
}

function jsonRes(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

function textRes(txt, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => txt,
    json: async () => ({}),
  };
}

test("keyed Gufo endpoint classifies as gufo without probing LM Studio or Ollama paths", async () => {
  const probe = new LlmProbe(
    { lanIp: "192.168.3.91", llmApiKeys: { "8080": "sk-gufo" } },
    8080
  );
  const requested = [];
  probe._fetch = async (url) => {
    const p = new URL(String(url)).pathname;
    requested.push(p);
    if (p === "/health") return jsonRes({ status: "ok" });
    if (p === "/v1/models") {
      return jsonRes({
        object: "list",
        data: [{ id: "qwen4-35b-a3b-ud-q4_k_xl", owned_by: "gufo", context_length: 524288 }],
      });
    }
    return jsonRes({}, 404);
  };
  await probe._detectServerType();
  assert.equal(probe.backendType, "gufo");
  assert.equal(probe.serverIsOpenAI, true);
  assert.deepEqual(
    requested.filter((p) => p === "/api/v0/models" || p === "/api/tags"),
    []
  );
});

test("unkeyed Gufo endpoint whose /slots carries model classifies as gufo (not oscillating llama.cpp)", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe._fetch = async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === "/health") return jsonRes({ status: "ok" });
    if (p === "/slots") {
      return jsonRes([
        { id: 0, n_ctx: 524288, is_processing: false, state: 0, n_prompt_tokens: 0, model: "qwen4-35b" },
        { id: 1, n_ctx: 524288, is_processing: false, state: 0, n_prompt_tokens: 0, model: "qwen4-35b" },
      ]);
    }
    if (p === "/v1/models") {
      return jsonRes({ data: [{ id: "qwen4-35b", owned_by: "gufo", context_length: 524288 }] });
    }
    return jsonRes({}, 404);
  };
  await probe._detectServerType();
  assert.equal(probe.backendType, "gufo");
  assert.equal(probe.serverIsOpenAI, true);
  assert.equal(probe.slotsTotal, 2);
});

test("Gufo probe reports cumulative prompt/cached/output tokens and feeds LlmTokenLedger", async (t) => {
  let now = 100_000;
  t.mock.method(Date, "now", () => now);

  const probe = new LlmProbe(
    { id: "amd-max-395", lanIp: "192.168.3.91", llmApiKeys: { "8080": "sk-gufo" } },
    8080
  );
  let state = gufoMetrics();
  probe._fetch = async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === "/health") return jsonRes({ status: "ok" });
    if (p === "/v1/models") {
      return jsonRes({
        data: [{ id: "qwen4-35b-a3b-ud-q4_k_xl", owned_by: "gufo", context_length: 524288 }],
      });
    }
    if (p === "/metrics") return textRes(state);
    if (p === "/props") {
      return jsonRes({
        model: "qwen4-35b-a3b-ud-q4_k_xl",
        model_path: "/home/berserker/models/Qwen4-35B.gguf",
        total_slots: 2,
        default_generation_settings: { n_ctx: 524288 },
      });
    }
    return jsonRes({}, 404);
  };

  // First poll seeds rate baseline while exposing cumulative counters and tiles.
  const first = await probe.probe();
  assert.equal(first.available, true);
  assert.equal(first.backend, "gufo");
  assert.equal(first.modelId, "qwen4-35b-a3b-ud-q4_k_xl");
  assert.equal(first.modelPath, "/home/berserker/models/Qwen4-35B.gguf");
  assert.equal(first.contextLength, 524288);
  assert.equal(first.slotsTotal, 2);
  assert.equal(first.slotsActive, 0);
  assert.equal(first.totalOutputTokens, 4815);
  assert.equal(first.totalPromptTokens, 96465);
  assert.equal(first.totalCachedTokens, 76549);
  assert.equal(first.prefixCacheHitRate, 0.7935);
  assert.equal(first.mtpAcceptanceRate, 0.6573);
  assert.equal(first.measurementValid, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sparkdash-gufo-ledger-"));
  const ledgerPath = path.join(tmpDir, "llm-token-totals.json");
  const ledger = new LlmTokenLedger(ledgerPath);
  try {
    ledger.record(
      extractTokenObservations([{ id: "amd-max-395", llmPorts: [8080], metrics: { llm: [first] } }]),
      now
    );

    // Second poll 2 s later: +200 generated, +1000 computed prompt, +4000 cached prompt (5000 total prompt).
    now += 2_000;
    state = gufoMetrics({
      computedPrompt: 20916,
      cachedDone: 80549,
      cacheHits: 80549,
      cacheQueries: 101465,
      logicalPrompt: 101465,
      predicted: 5015,
      processing: 1,
      kvRatio: 0.125,
    });
    const second = await probe.probe();
    assert.equal(second.measurementValid, true);
    assert.equal(second.generationTps, 100); // 200 / 2 s
    assert.equal(second.prefillTps, 500); // 1000 computed / 2 s
    assert.equal(second.uncachedPrefillTps, 500);
    assert.equal(second.cachedPrefillTps, 2000); // 4000 cached / 2 s
    assert.equal(second.requestsRunning, 1);
    assert.equal(second.slotsActive, 1);
    assert.equal(second.kvCacheUsage, 0.125);

    ledger.record(
      extractTokenObservations([{ id: "amd-max-395", llmPorts: [8080], metrics: { llm: [second] } }]),
      now
    );
    const totals = ledger.snapshot("all", now).series.find((s) => s.sparkId === "amd-max-395");
    assert.ok(totals);
    assert.equal(totals.totals.promptTokens, 5000);
    assert.equal(totals.totals.cachedTokens, 4000);
    assert.equal(totals.totals.completionTokens, 200);
  } finally {
    ledger.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("readServerGenerationTokens reads llamacpp:tokens_predicted_total", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch = async () => textRes(gufoMetrics({ predicted: 7777 }));
  try {
    const n = await readServerGenerationTokens("http://127.0.0.1:8080");
    assert.equal(n, 7777);
  } finally {
    globalThis.fetch = orig;
  }
});
