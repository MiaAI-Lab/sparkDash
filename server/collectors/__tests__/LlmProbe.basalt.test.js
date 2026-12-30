/**
 * Basalt (serve.server) names itself in two places: `owned_by: "basalt"` on
 * every /v1/models card, and `service: "basalt"` on its /health card. /health
 * stays open while /v1/models and /slots are key-protected, so the fingerprint
 * must classify the engine even when no API key is configured for the port —
 * and must not probe /slots or /v1/models to get there.
 *
 * Metrics: /metrics answers JSON by default; the probe asks for the
 * openmetrics-text format and reads the basalt_* series (serve/prometheus.py).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { LlmProbe } from "../LlmProbe.js";

const response = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

test("Basalt's open /health fingerprint classifies without probing /slots or /v1/models", async () => {
  const requested = [];
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe._fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    requested.push(path);
    if (path === "/health") {
      return response({ status: "ok", max_context: 1048576, model: "m", service: "basalt", loaded: true });
    }
    return response({}, 404);
  };
  await probe._detectServerType();
  assert.equal(probe.backendType, "basalt");
  assert.equal(probe.serverIsOpenAI, true);
  assert.deepEqual(requested, ["/health"]);
});

test("a keyed Basalt keeps its classification through owned_by self-heal", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe._fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/health") return response({ status: "ok", max_context: 1048576, service: "basalt" });
    if (path === "/v1/models") {
      return response({ data: [{ id: "Swift-Qwen4-35B-A3B NVFP4", owned_by: "basalt", context_length: 1048576 }] });
    }
    return response({}, 404);
  };
  const snap = await probe.probe();
  assert.equal(snap.backend, "basalt");
  assert.equal(probe.backendType, "basalt");
  assert.equal(probe.modelId, "Swift-Qwen4-35B-A3B NVFP4");
  assert.equal(probe.contextLength, 1048576);
});

// Real `GET /metrics` lines with `Accept: application/openmetrics-text` from
// Basalt serve (serve/prometheus.py), trimmed to the series the probe reads.
// The decode gauge is positive: a request is in flight (running 1).
const BASALT_METRICS = `basalt_requests_running{model_name="m"} 1
basalt_requests_waiting{model_name="m"} 0
basalt_prompt_tokens_total{model_name="m"} 1000
basalt_generation_tokens_total{model_name="m"} 500
basalt_prefix_cache_hit_tokens_total{model_name="m"} 400
basalt_prefix_cache_query_tokens_total{model_name="m"} 1000
basalt_draft_tokens_total{model_name="m"} 200
basalt_draft_tokens_accepted_total{model_name="m"} 150
basalt_decode_tokens_per_second{model_name="m"} 591.6
basalt_prefill_tokens_per_second{model_name="m"} 0
basalt_max_context_tokens{model_name="m"} 1048576
basalt_model_state{model_name="m",state="generating"} 1
basalt_model_state{model_name="m",state="asleep"} 0
basalt_gpu_memory_used_bytes{gpu="0",name="gpu0"} 24974262272
basalt_time_to_first_token_seconds_bucket{le="0.1"} 5
basalt_time_to_first_token_seconds_bucket{le="0.2"} 8
basalt_time_to_first_token_seconds_bucket{le="0.5"} 9
basalt_time_to_first_token_seconds_bucket{le="0.6"} 10
basalt_time_to_first_token_seconds_bucket{le="+Inf"} 10
basalt_time_to_first_token_seconds_count 10
basalt_request_duration_seconds_bucket{le="2"} 8
basalt_request_duration_seconds_bucket{le="3"} 10
basalt_request_duration_seconds_bucket{le="+Inf"} 10
basalt_request_duration_seconds_count 10
`;

// Same scrape with the engine idle: zero live gauges, no running request.
const BASALT_IDLE = BASALT_METRICS
  .replace('basalt_requests_running{model_name="m"} 1', 'basalt_requests_running{model_name="m"} 0')
  .replace('basalt_decode_tokens_per_second{model_name="m"} 591.6', 'basalt_decode_tokens_per_second{model_name="m"} 0')
  .replace('basalt_model_state{model_name="m",state="generating"} 1', 'basalt_model_state{model_name="m",state="idle"} 1');

// Same scrape with the engine parked asleep.
const BASALT_ASLEEP = BASALT_METRICS
  .replace('basalt_requests_running{model_name="m"} 1', 'basalt_requests_running{model_name="m"} 0')
  .replace('basalt_decode_tokens_per_second{model_name="m"} 591.6', 'basalt_decode_tokens_per_second{model_name="m"} 0')
  .replace('basalt_model_state{model_name="m",state="generating"} 1', 'basalt_model_state{model_name="m",state="generating"} 0')
  .replace('basalt_model_state{model_name="m",state="asleep"} 0', 'basalt_model_state{model_name="m",state="asleep"} 1');

function advance(txt, changes) {
  let out = txt;
  for (const [name, value] of Object.entries(changes)) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^${esc}\\{[^}]*\\} .*$`, "m");
    assert.ok(re.test(out), `fixture has no series ${name}`);
    out = out.replace(re, `${name}{model_name="m"} ${value}`);
  }
  return out;
}

test("_applyBasaltMetrics: the first sample seeds the baseline, lifetime totals are not one interval's work", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe._applyBasaltMetrics(BASALT_IDLE, 1_700_000_000);
  assert.equal(probe.totalOutputTokens, 500);
  assert.equal(probe.totalPromptTokens, 1000);
  assert.equal(probe.totalCachedTokens, 400);
  assert.equal(probe.generationTps ?? 0, 0);
});

test("_applyBasaltMetrics: missing decode time cannot turn completed tokens into a live rate", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe._applyBasaltMetrics(BASALT_IDLE, 1_700_000_000);

  probe._applyBasaltMetrics(advance(BASALT_IDLE, { basalt_generation_tokens_total: 900 }), 2);
  assert.equal(probe.generationTps, 0);
  assert.equal(probe.completedDecodeTps, null);
  assert.equal(probe.totalOutputTokens, 900);

  probe._applyBasaltMetrics(advance(BASALT_IDLE, { basalt_generation_tokens_total: 900 }), 2);
  assert.equal(probe.generationTps, 0); // a measured zero, not an unknown
});

test("_applyBasaltMetrics: while decoding the live gauge wins over the stalled counter", () => {
  // Basalt's generation counter only advances when a request finishes: mid-decode
  // it is frozen, so the gauge is the live truth.
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe._applyBasaltMetrics(BASALT_IDLE, 1_700_000_000);
  probe._applyBasaltMetrics(advance(BASALT_METRICS, {}), 2);
  assert.equal(probe.generationTps, 591.6);
  assert.equal(probe.decodeActive, true);
  assert.equal(probe.requestsRunning, 1);
  assert.equal(probe.slotsActive, 1);
  assert.equal(probe.prefillActive, false);
});

test("_applyBasaltMetrics: cache, spec acceptance and context come from the scrape", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe._applyBasaltMetrics(BASALT_METRICS, 1_700_000_000);
  assert.equal(probe.requestsWaiting, 0);
  assert.equal(probe.mtpAcceptanceRate, 0.75); // 150/200
  assert.equal(probe.prefixCacheHitRate, 0.4); // 400/1000
  assert.equal(probe.contextLength, 1048576);
  assert.equal(probe.deviceMemoryBytes, 24974262272);
  // p95 interpolates between the 9th and 10th of ten samples: 0.5 + 0.5*0.1.
  assert.equal(probe.ttftP95Seconds, 0.55);
  assert.equal(probe.e2eP95Seconds, 2.75); // 2 + (9.5-8)/(10-8)*(3-2)
});

test("_applyBasaltMetrics: the Engine tile state comes from basalt_model_state", () => {
  const working = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  working._applyBasaltMetrics(BASALT_METRICS, 1_700_000_000);
  assert.equal(working.gpuMemoryUtilization, 1); // a working state reads Active

  const idle = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  idle._applyBasaltMetrics(BASALT_IDLE, 1_700_000_000);
  assert.equal(idle.gpuMemoryUtilization, 1);

  const asleep = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  asleep._applyBasaltMetrics(BASALT_ASLEEP, 1_700_000_000);
  assert.equal(asleep.gpuMemoryUtilization, 0); // the sleep pair reads Sleeping

  const silent = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  silent._applyBasaltMetrics(BASALT_METRICS.replace(/^basalt_model_state.*$/gm, ""), 1_700_000_000);
  assert.equal(silent.gpuMemoryUtilization, null); // no state named: unknown, not a guess
});

test("probe(): Basalt /metrics is asked for the openmetrics-text format", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  const headers = [];
  probe._fetch = async (url, timeout, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/health") return response({ status: "ok", max_context: 1048576, service: "basalt" });
    if (path === "/v1/models") {
      return response({
        data: [{ id: "m", owned_by: "basalt", context_length: 1048576, basalt: { slots: 8 } }],
      });
    }
    if (path === "/metrics") {
      headers.push(init?.headers?.Accept);
      return { ok: true, status: 200, json: async () => ({}), text: async () => BASALT_METRICS };
    }
    return response({}, 404);
  };
  const snap = await probe.probe();
  assert.equal(snap.backend, "basalt");
  assert.equal(probe.totalOutputTokens, 500);
  assert.equal(probe.slotsTotal, 8); // the model card names the engine slots
  // The rates scrape asks for the Prometheus text; the version read that follows
  // takes the default JSON card (no Accept header).
  assert.equal(headers[0], "application/openmetrics-text");
  assert.equal(headers.length, 2);
});

test("probe(): the engine version is read from Basalt's JSON /metrics card", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe._fetch = async (url, timeout, init) => {
    const path = new URL(String(url)).pathname;
    if (path === "/health") return response({ status: "ok", max_context: 1048576, service: "basalt" });
    if (path === "/v1/models") {
      return response({ data: [{ id: "m", owned_by: "basalt", context_length: 1048576 }] });
    }
    if (path === "/metrics") {
      // No Accept header (or JSON): Basalt answers its JSON card, engine.version inside.
      if (init?.headers?.Accept === "application/openmetrics-text") {
        return { ok: true, status: 200, json: async () => ({}), text: async () => BASALT_METRICS };
      }
      return response({ engine: { version: "0.7.3", model: "m" } });
    }
    return response({}, 404);
  };
  const snap = await probe.probe();
  assert.equal(probe.engineVersion, "0.7.3");
  // The snapshot must publish it for basalt, like vllm/tensorfold/ignis.
  assert.equal(snap.engineVersion, "0.7.3");
});

test("Basalt clears prefill on idle and avoids a completion spike after live decode", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  const reading = BASALT_METRICS.replace('state="generating"', 'state="reading"');
  probe._applyBasaltMetrics(advance(reading, {
    basalt_decode_tokens_per_second: 0,
    basalt_prefill_tokens_per_second: 1200,
  }), 1);
  assert.equal(probe.decodeActive, false);
  assert.equal(probe.prefillTps, 1200);
  probe._applyBasaltMetrics(BASALT_METRICS, 1);
  assert.equal(probe.prefillTps, 0);
  assert.equal(probe.prefillTpsSource, null);
  probe._applyBasaltMetrics(advance(BASALT_IDLE, { basalt_generation_tokens_total: 5000 }), 1);
  assert.equal(probe.generationTps, 0);
  assert.equal(probe.totalOutputTokens, 5000);
});

test("incomplete Basalt scrapes invalidate the measurement and reset the rate baseline", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe.backendType = "basalt";
  probe._applyBasaltMetrics(BASALT_IDLE, 1);
  probe._applyBasaltMetrics("basalt_requests_running 0", 1);
  assert.equal(probe.measurementValid, false);
  assert.equal(probe.requestsRunning, null);
  assert.equal(probe.gpuMemoryUtilization, null);
  probe._applyBasaltMetrics(advance(BASALT_IDLE, { basalt_generation_tokens_total: 900 }), 1);
  assert.equal(probe.generationTps, 0);
});

test("Basalt keeps a loaded model active alongside an unloaded model and never sums context limits", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe._applyBasaltMetrics(BASALT_IDLE + `basalt_max_context_tokens{model_name="other"} 8192
basalt_model_state{model_name="other",state="unloaded"} 1
`, 1);
  assert.equal(probe.contextLength, 1048576);
  assert.equal(probe.gpuMemoryUtilization, 1);
});

test("Basalt 0.8 clears the retained prefill mean even before decode has a rate", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  const stale = advance(BASALT_METRICS, { basalt_prefill_tokens_per_second: 7684.3 });
  for (const rate of [0, 105.4]) {
    probe._applyBasaltMetrics(advance(stale, { basalt_decode_tokens_per_second: rate }), 1);
    assert.equal(probe.prefillActive, false);
    assert.equal(probe.prefillTps, 0);
    assert.equal(probe.prefillTpsSource, null);
    assert.equal(probe.generationTps, rate);
  }
  probe._applyBasaltMetrics(stale.replace(/^basalt_model_state.*$/gm, ""), 1);
  assert.equal(probe.prefillTps, 7684.3);
});

test("Basalt only includes prefill from the model still reading", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  const stale = advance(BASALT_METRICS, { basalt_prefill_tokens_per_second: 7684.3 });
  probe._applyBasaltMetrics(stale + `basalt_model_state{model_name="other",state="reading"} 1
basalt_prefill_tokens_per_second{model_name="other"} 900
`, 1);
  assert.equal(probe.prefillTps, 900);
  assert.equal(probe.prefillActive, true);
  assert.equal(probe.decodeActive, true);
});

test("Basalt KV pool uses paired measurements and clears incomplete or invalid data", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  const used = 'basalt_kv_cache_used_tokens{model_name="m"} 1572864\n';
  const capacity = 'basalt_kv_cache_capacity_tokens{model_name="m"} 6291456\n';
  probe._applyBasaltMetrics(BASALT_IDLE + used + capacity, 1);
  assert.equal(probe.kvCacheUsage, 0.25);
  assert.equal(probe.kvCacheTokens, 6291456);
  assert.equal(probe.kvCacheTokensAvailable, 4718592);
  assert.equal(probe.kvCacheUsageBasis, "pool");
  for (const extra of ["", used, capacity, used + capacity.replace("6291456", "0"),
    used + capacity.replace('"m"', '"other"')]) {
    probe._applyBasaltMetrics(BASALT_IDLE + extra, 1);
    assert.equal(probe.kvCacheUsage, null);
    assert.equal(probe.kvCacheTokens, null);
    assert.equal(probe.kvCacheTokensAvailable, null);
  }
});

function promptSample(tokens, hits, seconds, body = BASALT_IDLE) {
  return advance(body, {
    basalt_prompt_tokens_total: tokens,
    basalt_prefix_cache_hit_tokens_total: hits,
  }) + `basalt_prompt_seconds_total{model_name="m"} ${seconds}\n`;
}

test("Basalt recovers missed prompt work once, excluding cache hits and leaving live rates idle", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe._applyBasaltMetrics(promptSample(1000, 400, 10), 1);
  assert.equal(probe.completedPrefillTps, null);
  const completed = promptSample(6000, 1400, 10.1);
  probe._applyBasaltMetrics(completed, 1);
  const snap = probe._getSnapshot();
  assert.equal(snap.completedPrefillTps, 40000);
  assert.equal(snap.prefillTps, 0);
  assert.equal(snap.prefillActive, false);
  assert.equal(snap.prefillTpsSource, null);
  probe._applyBasaltMetrics(completed, 1);
  assert.equal(probe._getSnapshot().completedPrefillTps, undefined);
});

test("Basalt never repeats live prefill at completion after several decode polls", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  const reading = advance(BASALT_IDLE.replace('state="idle"', 'state="reading"'), {
    basalt_prefill_tokens_per_second: 32000,
  });
  for (const body of [reading, BASALT_METRICS, BASALT_METRICS]) {
    probe._applyBasaltMetrics(promptSample(1000, 400, 10, body), 1);
  }
  probe._applyBasaltMetrics(promptSample(5000, 400, 10.125), 1);
  assert.equal(probe.completedPrefillTps, null);
  probe._applyBasaltMetrics(promptSample(8000, 400, 10.25), 1);
  assert.equal(probe.completedPrefillTps, 24000);
});

test("Basalt skips counter resets, missing timings, cached-only and implausible rates", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  for (const body of [
    promptSample(1000, 400, 10), promptSample(100, 0, 1),
    promptSample(200, 100, 2), promptSample(300, 100, 2),
    promptSample(5000, 100, 2.001), BASALT_IDLE, promptSample(6000, 100, 3),
  ]) {
    probe._applyBasaltMetrics(body, 1);
    assert.equal(probe.completedPrefillTps, null);
  }
});

function decodeSample(tokens, seconds, body = BASALT_IDLE) {
  return advance(body, { basalt_generation_tokens_total: tokens }) +
    `basalt_decode_seconds_total{model_name="m"} ${seconds}\n`;
}

test("Basalt recovers missed decode once using engine seconds regardless of polling interval", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe._applyBasaltMetrics(decodeSample(500, 10), 1);
  assert.equal(probe.completedDecodeTps, null);
  probe._applyBasaltMetrics(decodeSample(600, 10.25), 2);
  const snap = probe._getSnapshot();
  assert.equal(snap.completedDecodeTps, 400);
  assert.equal(snap.generationTps, 0);
  assert.equal(snap.decodeActive, false);
  probe._applyBasaltMetrics(decodeSample(600, 10.25), 1);
  assert.equal(probe._getSnapshot().completedDecodeTps, undefined);
});

test("Basalt skips observed streams even across a pause, resets and timing gaps", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe.backendType = "basalt";
  for (const body of [
    decodeSample(500, 10, BASALT_METRICS), decodeSample(500, 10),
    decodeSample(600, 10.25), decodeSample(10, 1), decodeSample(20, 1),
    BASALT_IDLE, decodeSample(700, 11), "invalid", decodeSample(800, 12),
  ]) {
    probe._applyBasaltMetrics(body, 1);
    assert.equal(probe.completedDecodeTps, null);
  }
});

test("Basalt weights missed model rates by decode time and prioritizes live throughput", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  const other = (tokens, seconds) => decodeSample(tokens, seconds).replaceAll('model_name="m"', 'model_name="b"');
  probe._applyBasaltMetrics(decodeSample(100, 1) + other(200, 2), 1);
  probe._applyBasaltMetrics(decodeSample(200, 1.25) + other(350, 2.75), 1);
  assert.equal(probe.completedDecodeTps, 250);
  probe._applyBasaltMetrics(decodeSample(200, 1.25, BASALT_METRICS) + other(450, 3), 1);
  assert.equal(probe.generationTps, 591.6);
  assert.equal(probe.completedDecodeTps, null);
});

// Real `GET /v1/models` shape from Basalt serve: every preset carries
// status.value loaded|unloaded and an asleep flag; only the loaded preset is resident.
const BASALT_MODELS = {
  object: "list",
  data: [
    { id: "qwen4-35b-a3b", object: "model", owned_by: "basalt", source: "preset", status: { value: "loaded" }, asleep: true, meta: { n_ctx: 1048576 }, context_length: 1048576 },
    { id: "mistral-5-nano", object: "model", owned_by: "basalt", source: "preset", status: { value: "unloaded" }, asleep: false, meta: { n_ctx: 131072 }, context_length: 131072 },
    { id: "muse-glimmer-1.5", object: "model", owned_by: "basalt", source: "preset", status: { value: "unloaded" }, asleep: false, meta: { n_ctx: 131072 }, context_length: 131072 },
  ],
};

function basaltProbe(models, metrics = BASALT_ASLEEP) {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe._fetch = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/health") return response({ status: "ok", max_context: 1048576, service: "basalt", loaded: true });
    if (path === "/v1/models") return response(models);
    if (path === "/metrics") return { ok: true, status: 200, json: async () => ({}), text: async () => metrics };
    return response({}, 404);
  };
  return probe;
}

test("Basalt /v1/models marks only status loaded presets as loaded, asleep included", async () => {
  const snap = await basaltProbe(BASALT_MODELS).probe();
  assert.equal(snap.backend, "basalt");
  assert.equal(snap.available, true);
  assert.equal(snap.modelId, "qwen4-35b-a3b");
  assert.deepEqual(snap.models, ["qwen4-35b-a3b"]);
  assert.deepEqual(snap.installedModels, ["qwen4-35b-a3b", "mistral-5-nano", "muse-glimmer-1.5"]);
  assert.equal(snap.contextLength, 1048576);
  assert.equal(snap.gpuMemoryUtilization, 0); // asleep model still reports Sleeping
});

test("Basalt picks the loaded preset when an unloaded one is listed first", async () => {
  const noContextMetrics = BASALT_ASLEEP.replace(/^basalt_max_context_tokens.*$/gm, "");
  const snap = await basaltProbe({
    data: [
      BASALT_MODELS.data[1],
      { ...BASALT_MODELS.data[0], context_length: 262144 },
      BASALT_MODELS.data[2],
    ],
  }, noContextMetrics).probe();
  assert.equal(snap.modelId, "qwen4-35b-a3b");
  assert.deepEqual(snap.models, ["qwen4-35b-a3b"]);
  assert.equal(snap.contextLength, 262144);
});

test("Basalt with every preset unloaded reports no loaded model but keeps installed presets", async () => {
  const unloaded = BASALT_MODELS.data.map((m) => ({ ...m, status: { value: "unloaded" }, asleep: false }));
  const snap = await basaltProbe({ data: unloaded }).probe();
  assert.equal(snap.available, true);
  assert.equal(snap.modelId, null);
  assert.deepEqual(snap.models, []);
  assert.deepEqual(snap.installedModels, ["qwen4-35b-a3b", "mistral-5-nano", "muse-glimmer-1.5"]);
});

test("older Basalt cards without status keep listing every preset as loaded", async () => {
  const legacy = BASALT_MODELS.data.map(({ status, asleep, ...rest }) => rest);
  const snap = await basaltProbe({ data: legacy }).probe();
  assert.equal(snap.modelId, "qwen4-35b-a3b");
  assert.deepEqual(snap.models, ["qwen4-35b-a3b", "mistral-5-nano", "muse-glimmer-1.5"]);
  assert.equal(snap.installedModels, undefined);
});
