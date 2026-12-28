/**
 * NemoChonk (MiaAI-Lab/NemoChonk-Engine) serves vLLM-named /metrics plus nemochonk_* series.
 * Its model card carries the base model's owned_by, so it is classified as vLLM; the extras
 * replace what the vLLM names get wrong: request-granular prefix-cache counters, a missing
 * slot total and missing MTP counters. Fixture values are a real scrape from the engine.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";

const M = 'model_name="NemoChonk-Flash-422B-FITQ2-3.5bpw"';
function metrics({ prompt = 782991, gen = 10504, cached = 344711, hits = 20, queries = 40, running = 1, drafted = 5419, accepted = 3724, slots = 4 } = {}) {
  return [
    "# HELP nemochonk_up Engine health status (1=up).",
    "# TYPE nemochonk_up gauge",
    "nemochonk_up 1",
    `vllm:num_requests_running{${M}} ${running}`,
    `vllm:num_requests_waiting{${M}} 0`,
    `vllm:gpu_cache_usage_perc{${M}} 0.063281`,
    `vllm:prompt_tokens_total{${M}} ${prompt}`,
    `vllm:generation_tokens_total{${M}} ${gen}`,
    `vllm:prefix_cache_hits_total{${M}} ${hits}`,
    `vllm:prefix_cache_queries_total{${M}} ${queries}`,
    `nemochonk_prompt_tokens_cached_total{${M}} ${cached}`,
    `nemochonk_mtp_drafted_total{${M}} ${drafted}`,
    `nemochonk_mtp_accepted_total{${M}} ${accepted}`,
    `nemochonk_max_slots{${M}} ${slots}`,
    "",
  ].join("\n");
}

test("NemoChonk is recognised from nemochonk_up only", () => {
  assert.equal(LlmProbe._metricsLookLikeNemoChonk(metrics()), true);
  assert.equal(LlmProbe._metricsLookLikeNemoChonk("vllm:prompt_tokens_total 1\n"), false);
  assert.equal(LlmProbe._metricsLookLikeNemoChonk("xnemochonk_up 1\n"), false);
});

test("NemoChonk reports token-granular cache, slot total and MTP acceptance", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 8888);
  probe._applyVllmMetrics(metrics(), 1);
  assert.equal(probe.totalCachedTokens, 344711);
  assert.equal(probe.totalPromptTokens, 782991);
  assert.equal(probe.prefixCacheHitsTotal, 344711);
  assert.equal(probe.prefixCacheQueriesTotal, 782991);
  assert.equal(probe.prefixCacheHitRate, Math.round((344711 / 782991) * 10000) / 10000);
  assert.equal(probe.slotsTotal, 4);
  assert.equal(probe.slotsActive, 1);
  assert.equal(probe.mtpDraftedTotal, 5419);
  assert.equal(probe.mtpAcceptedTotal, 3724);
  assert.equal(probe.mtpAcceptanceRate, Math.round((3724 / 5419) * 10000) / 10000);
});

test("a plain vLLM scrape is untouched by the NemoChonk branch", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 8000);
  probe._applyVllmMetrics(
    "vllm:prompt_tokens_total 1000\nvllm:generation_tokens_total 10\nvllm:prefix_cache_hits_total 400\nvllm:prefix_cache_queries_total 1000\nvllm:num_requests_running 1\n",
    1
  );
  assert.equal(probe.totalCachedTokens, 400);
  assert.equal(probe.prefixCacheHitRate, 0.4);
  assert.equal(probe.slotsTotal, 0);
  assert.equal(probe.mtpAcceptanceRate, null);
});

test("cached counter beyond prompt total (restart skew) does not produce a >100 % hit rate", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 8888);
  probe._applyVllmMetrics(metrics({ prompt: 100, cached: 500 }), 1);
  assert.ok(probe.prefixCacheHitRate == null || probe.prefixCacheHitRate <= 1);
});

test("the NemoChonk cached counter feeds the cached/uncached prefill split", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 8888);
  probe._applyVllmMetrics(metrics({ prompt: 1000, cached: 400 }), 1);
  probe._applyVllmMetrics(metrics({ prompt: 3000, cached: 1400, gen: 11000 }), 1);
  assert.equal(probe.cachedPrefillTps, 1000);
  assert.equal(probe.uncachedPrefillTps, 1000);
});
