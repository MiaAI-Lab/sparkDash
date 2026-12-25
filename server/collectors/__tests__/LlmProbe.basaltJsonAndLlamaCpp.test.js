import test from "node:test";
import assert from "node:assert/strict";
import { LlmProbe } from "../LlmProbe.js";

function jsonRes(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function textRes(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}

test("Basalt JSON /metrics (0.6.x) populates context, version, totals, cache hit rate, MTP acceptance, and sleep state", async () => {
  const probe = new LlmProbe({ lanIp: "192.168.3.90" }, 8080);
  probe.backendType = "basalt";
  probe.serverIsOpenAI = true;

  const basaltMetrics = {
    engine: { model: "Qwen3.8-Flash-Next", max_context: 262144, context: 262144, version: "0.6.2" },
    live: {
      state: "unloaded",
      queued: 0,
      slots: { total: 1, active: 0, queue_depth: 0 },
      tok_s: null,
      prefill_tok_s_mean: null,
      phase: null,
    },
    totals: { prompt: 100000, reused: 78000, written: 5000 },
    requests: [
      { duration_s: 3.6, ttft_s: 0.74, drafts_offered: 200, drafts_accepted: 170 },
      { duration_s: 4.3, ttft_s: 0.95, drafts_offered: 300, drafts_accepted: 255 },
    ],
  };

  probe._fetch = async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/models") {
      return jsonRes({
        object: "list",
        data: [{ id: "Qwen3.8-Flash-Next", owned_by: "basalt", meta: { n_ctx: 262144 } }],
      });
    }
    if (p === "/metrics") return textRes(JSON.stringify(basaltMetrics));
    return jsonRes({}, 404);
  };

  const snap = await probe._probeOpenAICompatible();
  assert.equal(snap.measurementValid, true);
  assert.equal(snap.engineVersion, "0.6.2");
  assert.equal(snap.contextLength, 262144);
  assert.equal(snap.gpuMemoryUtilization, 0);
  assert.equal(snap.slotsTotal, 1);
  assert.equal(snap.totalPromptTokens, 100000);
  assert.equal(snap.totalCachedTokens, 78000);
  assert.equal(snap.totalOutputTokens, 5000);
  assert.equal(snap.prefixCacheHitRate, 0.78);
  assert.equal(snap.mtpAcceptanceRate, 0.85);
});

test("llama.cpp enriches cumulative totals, cached prompt, DFlash spec acceptance, and is_sleeping from /metrics and /props even when idle /slots reset n_decoded to 0", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8082);
  probe.backendType = "llama.cpp";
  probe.serverIsOpenAI = false;

  const prom = [
    "llamacpp:prompt_tokens_total 200",
    "llamacpp:prompt_tokens_cached_total 100",
    "llamacpp:tokens_predicted_total 150",
    "llamacpp:requests_deferred 0",
    "llamacpp:spec_decode_num_draft_tokens_total 400",
    "llamacpp:spec_decode_num_accepted_tokens_total 120",
  ].join("\n");

  probe._fetch = async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === "/slots") {
      return jsonRes([
        {
          id: 0,
          n_ctx: 1048576,
          is_processing: false,
          n_prompt_tokens_processed: 0,
          n_prompt_tokens_cache: 0,
          next_token: [{ n_decoded: 0 }],
        },
      ]);
    }
    if (p === "/metrics") return textRes(prom);
    if (p === "/props") {
      return jsonRes({
        model_alias: "muse-glimmer-1.5-30b",
        total_slots: 1,
        is_sleeping: false,
        build_info: "b1-59b7165",
        default_generation_settings: { n_ctx: 1048576 },
      });
    }
    return jsonRes({}, 404);
  };

  const snap = await probe._probeLlamaCpp();
  assert.equal(snap.contextLength, 1048576);
  assert.equal(snap.gpuMemoryUtilization, 1);
  assert.equal(snap.totalPromptTokens, 300);
  assert.equal(snap.totalCachedTokens, 100);
  assert.equal(snap.totalOutputTokens, 150);
  assert.equal(snap.prefixCacheHitRate, 0.3333);
  assert.equal(snap.mtpAcceptanceRate, 0.3);
  assert.equal(snap.requestsWaiting, 0);
  assert.deepEqual(snap.models, ["muse-glimmer-1.5-30b"]);
});
