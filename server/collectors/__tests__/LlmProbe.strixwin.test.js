/**
 * Unit tests for strixwin (Windows Vulkan engine) detection and metrics.
 *
 * strixwin answers owned_by "strixwin" on /v1/models, names itself on /health,
 * and publishes strixwin_* Prometheus series on /metrics. Its token counters
 * include active requests, so live rates come from counter deltas; the
 * lifetime average Tok/s gauges are not live rates.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";

// Real `GET /metrics` lines from strixwin-vulkan on a Windows machine serving
// cyber-frost, trimmed to the series the probe reads.
const STRIXWIN_METRICS = `# HELP strixwin_info Build and model information.
# TYPE strixwin_info gauge
strixwin_info{model="cyber-frost",engine="strixwin-vulkan",supports_vision="false"} 1
strixwin_requests_total 223
strixwin_request_errors_total 0
strixwin_requests_in_flight 1
strixwin_prompt_tokens_total 762003
strixwin_completion_tokens_total 13288
strixwin_prefix_reused_tokens_total 89787
strixwin_prefill_seconds_total 787.90397
strixwin_decode_seconds_total 572.61512
strixwin_prefill_tokens_per_second 967.12674
strixwin_decode_tokens_per_second 23.205814
strixwin_active_request 1
strixwin_active_request_decoding 1
strixwin_active_request_completion_tokens 89
strixwin_context_length 131072
strixwin_model_context_length 1048576
strixwin_uptime_seconds 1465.0049
`;

const STRIXWIN_MODEL = {
  id: "cyber-frost",
  object: "model",
  created: 1798327129,
  owned_by: "strixwin",
  architecture: "Qwen4MoeForConditionalGeneration",
  context_length: 131072,
  max_model_context_length: 1048576,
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

function strixwinServerFetch({ metrics, model = STRIXWIN_MODEL, health = { status: "ok", model: "cyber-frost", engine: "strixwin-vulkan" }, requested = [] }) {
  return async (url) => {
    const p = new URL(String(url)).pathname;
    requested.push(p);
    if (p === "/health") return { ok: true, status: 200, json: async () => health, text: async () => JSON.stringify(health) };
    if (p === "/v1/models") {
      const payload = { object: "list", data: [model] };
      return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
    }
    if (p === "/metrics") {
      const body = metrics();
      if (body == null) return { ok: false, status: 500, json: async () => ({}), text: async () => "" };
      return { ok: true, status: 200, text: async () => body };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
}

test("_detectServerType: owned_by strixwin → strixwin without probing LM Studio or Ollama paths", async () => {
  const requested = [];
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8090);
  probe._fetch = strixwinServerFetch({
    metrics: () => STRIXWIN_METRICS,
    health: null,
    requested,
  });
  // No /health payload here: classify from the model card alone.
  const original = probe._fetch;
  probe._fetch = async (url) => {
    if (String(url).endsWith("/health")) return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
    return original(url);
  };
  await probe._detectServerType();
  assert.equal(probe.backendType, "strixwin");
  assert.equal(probe.serverIsOpenAI, true);
  assert.deepEqual(requested.filter((p) => p === "/api/v0/models" || p === "/api/tags"), []);
});

test("_detectServerType: a known strixwin server is not re-probed for /slots", async () => {
  const requested = [];
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8090);
  probe.backendType = "strixwin";
  probe._fetch = strixwinServerFetch({ metrics: () => STRIXWIN_METRICS, requested });
  await probe._detectServerType();
  assert.equal(probe.backendType, "strixwin");
  assert.equal(requested.some((p) => p === "/slots"), false);
});

test("_detectServerType: /health engine strixwin-vulkan classifies as strixwin", async () => {
  const requested = [];
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8090);
  probe._fetch = strixwinServerFetch({ metrics: () => STRIXWIN_METRICS, requested });
  await probe._detectServerType();
  assert.equal(probe.backendType, "strixwin");
  assert.deepEqual(requested, ["/health"]);
});

test("_metricsLookLikeStrixwin: matches strixwin series, rejects other engines' text", () => {
  assert.equal(LlmProbe._metricsLookLikeStrixwin(STRIXWIN_METRICS), true);
  assert.equal(LlmProbe._metricsLookLikeStrixwin("vllm:generation_tokens_total 10"), false);
  assert.equal(LlmProbe._metricsLookLikeStrixwin("other strixwin_prompt_tokens_total 1"), false);
});

test("probe: strixwin /metrics yields live decode and prefill tok/s from counter deltas", async () => {
  let metrics = STRIXWIN_METRICS;
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8090);
  probe._fetch = strixwinServerFetch({ metrics: () => metrics });

  const first = await probe.probe();
  assert.equal(first.backend, "strixwin");
  assert.equal(first.available, true);
  assert.equal(first.measurementValid, true);
  assert.equal(first.modelId, "cyber-frost");
  assert.equal(first.contextLength, 131072);
  assert.equal(first.totalOutputTokens, 13288);
  assert.equal(first.totalPromptTokens, 762003);
  assert.equal(first.totalCachedTokens, 89787);
  assert.equal(first.requestsRunning, 1);
  assert.equal(first.decodeActive, true);
  assert.equal(first.prefillActive, false);
  assert.equal(first.generationTps, 0, "first poll seeds the baseline; lifetime totals are not one interval's work");
  assert.equal(first.prefillTps, 0, "lifetime average gauges are not used as live rates");

  // 2 s later: 2000 prompt tokens (1000 reused by the prefix cache), 100 decode tokens.
  metrics = advance(STRIXWIN_METRICS, {
    strixwin_prompt_tokens_total: 764003,
    strixwin_completion_tokens_total: 13388,
    strixwin_prefix_reused_tokens_total: 90787,
  });
  probe.lastProbeTime = Date.now() - 2000;
  const second = await probe.probe();
  assert.ok(Math.abs(second.generationTps - 50) < 1, `decode ${second.generationTps}`);
  assert.ok(Math.abs(second.prefillTps - 500) < 5, `prefill ${second.prefillTps}`);
  assert.ok(Math.abs(second.cachedPrefillTps - 500) < 5, `cached ${second.cachedPrefillTps}`);
  assert.ok(Math.abs(second.uncachedPrefillTps - 500) < 5, `uncached ${second.uncachedPrefillTps}`);
  assert.equal(second.totalOutputTokens, 13388);
  assert.equal(second.totalPromptTokens, 764003);
  assert.equal(second.totalCachedTokens, 90787);
  assert.ok(Math.abs(second.prefixCacheHitRate - 90787 / 764003) < 1e-4, String(second.prefixCacheHitRate));
  assert.equal(second.decodeActive, true);
});

test("probe: strixwin reports prefilling before the first token, decoding after, and idle when done", async () => {
  let metrics = advance(STRIXWIN_METRICS, { strixwin_active_request_decoding: 0 });
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8090);
  probe._fetch = strixwinServerFetch({ metrics: () => metrics });
  await probe.probe(); // seed

  metrics = advance(metrics, {
    strixwin_prompt_tokens_total: 763003,
    strixwin_active_request: 1,
    strixwin_active_request_decoding: 0,
  });
  probe.lastProbeTime = Date.now() - 2000;
  const prefilling = await probe.probe();
  assert.equal(prefilling.prefillActive, true);
  assert.equal(prefilling.decodeActive, false);
  assert.equal(prefilling.generationTps, 0);
  assert.ok(prefilling.prefillTps > 0, "prefill rate advances during prefill");

  metrics = advance(metrics, {
    strixwin_completion_tokens_total: 13338,
    strixwin_active_request: 1,
    strixwin_active_request_decoding: 1,
  });
  probe.lastProbeTime = Date.now() - 2000;
  const decoding = await probe.probe();
  assert.equal(decoding.decodeActive, true);
  assert.equal(decoding.prefillActive, false);
  assert.ok(Math.abs(decoding.generationTps - 25) < 1, `decode ${decoding.generationTps}`);

  metrics = advance(metrics, {
    strixwin_requests_in_flight: 0,
    strixwin_active_request: 0,
    strixwin_active_request_decoding: 0,
  });
  probe.lastProbeTime = Date.now() - 2000;
  const idle = await probe.probe();
  assert.equal(idle.decodeActive, false);
  assert.equal(idle.prefillActive, false);
  assert.equal(idle.requestsRunning, 0);
  assert.equal(idle.generationTps, 0);
  assert.equal(idle.prefillTps, 0);
  assert.equal(idle.measurementValid, true);
});

test("probe: a failed strixwin /metrics poll is unmeasured and the next good poll reseeds", async () => {
  let metrics = STRIXWIN_METRICS;
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8090);
  probe._fetch = strixwinServerFetch({ metrics: () => metrics });
  await probe.probe();

  metrics = null;
  probe.lastProbeTime = Date.now() - 2000;
  const failed = await probe.probe();
  assert.equal(failed.available, true);
  assert.equal(failed.measurementValid, false);
  assert.equal(failed.generationTps, 0);
  assert.equal(failed.prefillTps, 0);

  metrics = advance(STRIXWIN_METRICS, { strixwin_completion_tokens_total: 13388 });
  probe.lastProbeTime = Date.now() - 2000;
  const reseeded = await probe.probe();
  assert.equal(reseeded.measurementValid, true);
  assert.equal(reseeded.generationTps, 0, "tokens missed during the failed poll are not one interval's rate");
  assert.equal(reseeded.totalOutputTokens, 13388);

  metrics = advance(metrics, { strixwin_completion_tokens_total: 13488 });
  probe.lastProbeTime = Date.now() - 2000;
  const measured = await probe.probe();
  assert.ok(Math.abs(measured.generationTps - 50) < 1, `decode ${measured.generationTps}`);
});

test("probe: strixwin counters going backwards after a restart reseed instead of reporting a spike", async () => {
  let metrics = STRIXWIN_METRICS;
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8090);
  probe._fetch = strixwinServerFetch({ metrics: () => metrics });
  await probe.probe();

  metrics = advance(STRIXWIN_METRICS, {
    strixwin_prompt_tokens_total: 10,
    strixwin_completion_tokens_total: 2,
    strixwin_prefix_reused_tokens_total: 0,
  });
  probe.lastProbeTime = Date.now() - 2000;
  const restarted = await probe.probe();
  assert.equal(restarted.measurementValid, true);
  assert.equal(restarted.generationTps, 0);
  assert.equal(restarted.prefillTps, 0);
  assert.equal(restarted.totalOutputTokens, 2);

  metrics = advance(metrics, {
    strixwin_prompt_tokens_total: 1010,
    strixwin_completion_tokens_total: 102,
  });
  probe.lastProbeTime = Date.now() - 2000;
  const next = await probe.probe();
  assert.ok(Math.abs(next.generationTps - 50) < 1, `decode ${next.generationTps}`);
  assert.ok(Math.abs(next.prefillTps - 500) < 5, `prefill ${next.prefillTps}`);
});
