import { test } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";

const LEMONADE_METRICS = `
# HELP lemonade_model_loaded Whether a model is currently loaded.
# TYPE lemonade_model_loaded gauge
lemonade_model_loaded{checkpoint="a",device="gpu",model_name="Catalog-A",recipe="llamacpp",type="llm"} 0
lemonade_model_loaded{checkpoint="b",device="gpu",model_name="Qwen4-35B-A3B-Gufo",recipe="gufo",type="llm"} 1
lemonade_model_input_tokens_total{checkpoint="b",device="gpu",model_name="Qwen4-35B-A3B-Gufo",recipe="gufo",type="llm"} 17
lemonade_model_output_tokens_total{checkpoint="b",device="gpu",model_name="Qwen4-35B-A3B-Gufo",recipe="gufo",type="llm"} 10
lemonade_model_prompt_tokens_total{checkpoint="b",device="gpu",model_name="Qwen4-35B-A3B-Gufo",recipe="gufo",type="llm"} 26
lemonade_model_cache_tokens_total{checkpoint="b",device="gpu",model_name="Qwen4-35B-A3B-Gufo",recipe="gufo",type="llm"} 9
lemonade_model_output_tokens{checkpoint="b",device="gpu",model_name="Qwen4-35B-A3B-Gufo",recipe="gufo",type="llm"} 10
lemonade_model_prompt_tokens{checkpoint="b",device="gpu",model_name="Qwen4-35B-A3B-Gufo",recipe="gufo",type="llm"} 10
`;

function lemonadeFetch({ metricsFn, models = ["Catalog-A", "Qwen4-35B-A3B-Gufo"], requested = [] }) {
  return async (url) => {
    const p = new URL(String(url)).pathname;
    requested.push(p);
    if (p === "/v1/models") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: models.map((id) => ({ id, owned_by: "lemonade" })) }),
      };
    }
    if (p === "/api/tags") {
      return { ok: true, status: 200, json: async () => ({ models: models.map((name) => ({ name })) }) };
    }
    if (p === "/metrics") {
      const body = metricsFn();
      if (body == null) return { ok: false, status: 500, text: async () => "" };
      return { ok: true, status: 200, text: async () => body };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
}

test("Lemonade classifies via owned_by without latching as ollama and reads loaded model + token counters (#444, #480)", async () => {
  const requested = [];
  let metrics = LEMONADE_METRICS;
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 13305);
  probe._fetch = lemonadeFetch({ metricsFn: () => metrics, requested });

  const first = await probe.probe();
  assert.equal(first.backend, "lemonade");
  assert.equal(first.available, true);
  assert.equal(first.measurementValid, true);
  assert.equal(first.modelId, "Qwen4-35B-A3B-Gufo", "reports the actually loaded model, not catalog[0]");
  assert.deepEqual(first.models, ["Qwen4-35B-A3B-Gufo"]);
  assert.deepEqual(first.installedModels, ["Catalog-A", "Qwen4-35B-A3B-Gufo"]);
  assert.equal(first.totalOutputTokens, 10);
  assert.equal(first.totalPromptTokens, 26);
  assert.equal(first.totalCachedTokens, 9);
  assert.equal(first.generationTps, 0, "first poll seeds baseline");
  assert.ok(!requested.includes("/api/tags"), "owned_by classifies without /api/tags");

  // Second poll: counters advance over 2 s.
  probe.lastProbeTime -= 2000;
  metrics = `
lemonade_model_loaded{model_name="Catalog-A"} 0
lemonade_model_loaded{model_name="Qwen4-35B-A3B-Gufo"} 1
lemonade_model_input_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 117
lemonade_model_output_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 90
lemonade_model_prompt_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 226
lemonade_model_cache_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 109
lemonade_model_tokens_per_second{model_name="Qwen4-35B-A3B-Gufo"} 40
lemonade_model_output_tokens{model_name="Qwen4-35B-A3B-Gufo"} 32
lemonade_model_prompt_tokens{model_name="Qwen4-35B-A3B-Gufo"} 110
`;
  const second = await probe.probe();
  assert.equal(second.totalOutputTokens, 90);
  assert.equal(second.totalPromptTokens, 226);
  assert.equal(second.totalCachedTokens, 109);
  assert.equal(second.generationTps, 40, "live rate comes from the engine gauge, not the cumulative-counter delta");
  assert.equal(second.generationTpsSource, "gauge");
  assert.equal(second.decodeActive, true);
  assert.ok(second.prefillTps >= 48 && second.prefillTps <= 52, `got ${second.prefillTps}`);
  assert.ok(second.cachedPrefillTps >= 48 && second.cachedPrefillTps <= 52, `got ${second.cachedPrefillTps}`);

  // Unloading a model drops its series from /metrics; cumulative totals must NOT drop or reset.
  probe.lastProbeTime -= 2000;
  metrics = `
lemonade_model_loaded{model_name="Catalog-A"} 1
lemonade_model_input_tokens_total{model_name="Catalog-A"} 20
lemonade_model_output_tokens_total{model_name="Catalog-A"} 10
lemonade_model_prompt_tokens_total{model_name="Catalog-A"} 20
lemonade_model_cache_tokens_total{model_name="Catalog-A"} 0
lemonade_model_output_tokens{model_name="Catalog-A"} 7
`;
  const afterUnload = await probe.probe();
  assert.equal(afterUnload.modelId, "Catalog-A");
  assert.equal(afterUnload.totalOutputTokens, 100);
  assert.equal(afterUnload.totalPromptTokens, 246);
  assert.equal(afterUnload.totalCachedTokens, 109);
});

test("Lemonade reports 0.0 tok/s during a long request and no burst on completion (#live-rate)", async () => {
  // A long-running streaming request: cumulative counters stay flat while the
  // engine's per-request gauge reports the live rate.
  let metrics = `
lemonade_model_loaded{model_name="Qwen4-35B-A3B-Gufo"} 1
lemonade_model_input_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 100
lemonade_model_output_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 50
lemonade_model_prompt_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 150
lemonade_model_cache_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 10
lemonade_model_output_tokens{model_name="Qwen4-35B-A3B-Gufo"} 50
lemonade_model_input_tokens{model_name="Qwen4-35B-A3B-Gufo"} 100
lemonade_model_tokens_per_second{model_name="Qwen4-35B-A3B-Gufo"} 72.5
`;
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 13305);
  probe._fetch = lemonadeFetch({ metricsFn: () => metrics });

  const first = await probe.probe();
  assert.equal(first.generationTps, 0, "first poll seeds baseline");

  // 20 s of active generation: counters flat but per-request gauges move
  // and the engine's own gauge reports the live rate.
  probe.lastProbeTime -= 20_000;
  metrics = `
lemonade_model_loaded{model_name="Qwen4-35B-A3B-Gufo"} 1
lemonade_model_input_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 100
lemonade_model_output_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 50
lemonade_model_prompt_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 150
lemonade_model_cache_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 10
lemonade_model_output_tokens{model_name="Qwen4-35B-A3B-Gufo"} 150
lemonade_model_input_tokens{model_name="Qwen4-35B-A3B-Gufo"} 130
lemonade_model_prompt_tokens{model_name="Qwen4-35B-A3B-Gufo"} 200
lemonade_model_tokens_per_second{model_name="Qwen4-35B-A3B-Gufo"} 72.5
`;
  const active = await probe.probe();
  assert.equal(active.generationTps, 72.5, "engine gauge reflects active use");
  assert.equal(active.generationTpsSource, "gauge");
  assert.equal(active.decodeActive, true);

  // Request completes between polls: the counter credits the batch at once,
  // the per-request gauges freeze, and the engine's live gauge goes stale.
  // The panel must not show a one-shot burst nor the stale rate — idle is 0.
  probe.lastProbeTime -= 1000;
  metrics = `
lemonade_model_loaded{model_name="Qwen4-35B-A3B-Gufo"} 1
lemonade_model_input_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 100
lemonade_model_output_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 1050
lemonade_model_prompt_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 1050
lemonade_model_cache_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 10
lemonade_model_output_tokens{model_name="Qwen4-35B-A3B-Gufo"} 150
lemonade_model_input_tokens{model_name="Qwen4-35B-A3B-Gufo"} 130
lemonade_model_tokens_per_second{model_name="Qwen4-35B-A3B-Gufo"} 72.5
`;
  const done = await probe.probe();
  assert.equal(done.generationTps, 0, "stale gauge must not read as live: idle is 0");
  assert.equal(done.generationTpsSource, null);
  assert.equal(done.decodeActive, false);
  assert.equal(done.totalOutputTokens, 1050, "lifetime totals still credit the completion");
});

test("Lemonade treats a stale live-gauge with nothing moving between polls as idle", async () => {
  // A completed request leaves the live gauge stale; with nothing moving between polls, the panel must read idle.
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 13305);
  let metrics = `
lemonade_model_loaded{model_name="Qwen4-35B-A3B-Gufo"} 1
lemonade_model_output_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 50
lemonade_model_prompt_tokens_total{model_name="Qwen4-35B-A3B-Gufo"} 150
lemonade_model_output_tokens{model_name="Qwen4-35B-A3B-Gufo"} 90
lemonade_model_tokens_per_second{model_name="Qwen4-35B-A3B-Gufo"} 61
`;
  probe._fetch = lemonadeFetch({ metricsFn: () => metrics });

  await probe.probe();
  probe.lastProbeTime -= 1000;
  // Idle forever after: nothing changes between polls.
  const snap = await probe.probe();
  assert.equal(snap.generationTps, 0, "stale gauge with no moving request is idle");
  assert.equal(snap.generationTpsSource, null);
  assert.equal(snap.decodeActive, false);
});

test("Lemonade marks poll unmeasured and leaves totalOutputTokens null when /metrics fails (#444)", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 13305);
  probe._fetch = lemonadeFetch({ metricsFn: () => null });
  const snap = await probe.probe();
  assert.equal(snap.backend, "lemonade");
  assert.equal(snap.available, true);
  assert.equal(snap.measurementValid, false);
  assert.equal(snap.totalOutputTokens, null);
});
