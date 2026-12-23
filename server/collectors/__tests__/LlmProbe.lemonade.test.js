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
`;

function lemonadeFetch({
  metricsFn,
  models = [
    { id: "Catalog-A", context_length: 262144 },
    { id: "Qwen4-35B-A3B-Gufo", context_length: 524288, max_context_window: 1048576 },
  ],
  requested = [],
}) {
  return async (url) => {
    const p = new URL(String(url)).pathname;
    requested.push(p);
    if (p === "/v1/models") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: models.map((model) => (
            typeof model === "string" ? { id: model, owned_by: "lemonade" } : { owned_by: "lemonade", ...model }
          )),
        }),
      };
    }
    if (p === "/api/tags") {
      return {
        ok: true,
        status: 200,
        json: async () => ({ models: models.map((model) => ({ name: typeof model === "string" ? model : model.id })) }),
      };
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
  assert.equal(first.contextLength, 524288, "context follows the loaded model, not catalog[0]");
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
`;
  const second = await probe.probe();
  assert.equal(second.totalOutputTokens, 90);
  assert.equal(second.totalPromptTokens, 226);
  assert.equal(second.totalCachedTokens, 109);
  assert.ok(second.generationTps >= 38 && second.generationTps <= 42, `got ${second.generationTps}`);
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
`;
  const afterUnload = await probe.probe();
  assert.equal(afterUnload.modelId, "Catalog-A");
  assert.equal(afterUnload.contextLength, 262144, "context follows the newly loaded model");
  assert.equal(afterUnload.totalOutputTokens, 100);
  assert.equal(afterUnload.totalPromptTokens, 246);
  assert.equal(afterUnload.totalCachedTokens, 109);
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
