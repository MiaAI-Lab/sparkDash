import { test } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";

function metrics(overrides = {}) {
  return Object.entries({
    process_start_time_seconds: 100,
    prompt_tokens_total: 1000,
    generation_tokens_total: 100,
    cached_prompt_tokens_total: 200,
    prefill_tokens_total: 800,
    decode_tokens_total: 90,
    prefill_seconds_total: 2,
    decode_seconds_total: 3,
    requests_running: 0,
    requests_waiting: 0,
    slots_total: 4,
    context_tokens: 1048576,
    ...overrides,
  }).filter(([, value]) => value != null)
    .map(([name, value]) => `relay_${name} ${value}`).join("\n");
}

function server(body, owner = "ferrite", healthStatus = 200) {
  return async (url) => {
    if (String(url).endsWith("/v1/models")) {
      return { ok: true, status: 200, json: async () => ({
        data: [{ id: "nemochonk-nano", owned_by: owner, max_model_len: 1048576 }],
      }) };
    }
    if (String(url).endsWith("/metrics")) {
      return { ok: body != null, status: body == null ? 404 : 200, text: async () => body };
    }
    if (String(url).endsWith("/health")) {
      return { ok: healthStatus === 200, status: healthStatus, json: async () => ({
        engine: "relay", engine_state: healthStatus === 200 ? "running" : "dead",
      }) };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
}

function liveMetrics(overrides = {}) {
  return metrics({
    live_generation_tokens_total: 100,
    live_prefill_tokens_total: 800,
    requests_prefilling: 0,
    requests_decoding: 0,
    ...overrides,
  });
}

test("Relay reports aggregate live prefill then decode without waiting for completed usage", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe._applyRelayMetrics(liveMetrics(), 2);
  probe._applyRelayMetrics(liveMetrics({
    requests_running: 4, requests_prefilling: 4,
    live_prefill_tokens_total: 1400,
  }), 2);
  assert.equal(probe.prefillActive, true);
  assert.equal(probe.decodeActive, false);
  assert.equal(probe.prefillTps, 300);
  assert.equal(probe.prefillTpsSource, "live");
  assert.equal(probe.totalPromptTokens, 1000);
  probe._applyRelayMetrics(liveMetrics({
    requests_running: 4, requests_decoding: 4,
    live_prefill_tokens_total: 1400, live_generation_tokens_total: 300,
  }), 2);
  assert.equal(probe.prefillActive, false);
  assert.equal(probe.decodeActive, true);
  assert.equal(probe.generationTps, 100);
  assert.equal(probe.totalOutputTokens, 100);
  assert.equal(probe.perStreamTps, null);
  probe._applyRelayMetrics(liveMetrics({
    live_prefill_tokens_total: 1400, live_generation_tokens_total: 300,
    generation_tokens_total: 300,
    decode_tokens_total: 270, decode_seconds_total: 5,
  }), 2);
  assert.equal(probe.generationTps, 0);
  assert.equal(probe.totalOutputTokens, 300);
  assert.equal(probe.perStreamTps, null);
  assert.equal(probe.lastCompletedDecodeTps, 90);
  assert.equal(probe.completedDecodeTps, null);
});

test("Relay live counter resets, engine restarts and missing phases never create rate spikes", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe._applyRelayMetrics(liveMetrics(), 2);
  probe._applyRelayMetrics(liveMetrics({ live_generation_tokens_total: 50 }), 2);
  assert.equal(probe.generationTps, 0);
  probe._applyRelayMetrics(liveMetrics({ live_generation_tokens_total: 100 }), 2);
  assert.equal(probe.generationTps, 25);
  probe._applyRelayMetrics(liveMetrics({
    process_start_time_seconds: 200, live_generation_tokens_total: 1000,
  }), 2);
  assert.equal(probe.generationTps, 0);
  probe._applyRelayMetrics(liveMetrics({ requests_decoding: null }), 2);
  assert.equal(probe.measurementValid, false);
  assert.equal(probe.decodeActive, false);
  assert.equal(probe.generationTps, 0);
});

test("Relay is identified by health on Ferrite cards even with metrics disabled", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe._fetch = server(metrics());
  assert.equal(await probe._classifyOpenAIBackend("ferrite"), "relay");
  probe._fetch = server(null);
  assert.equal(await probe._classifyOpenAIBackend("ferrite"), "relay");
  assert.equal(await probe._classifyOpenAIBackend("relay"), "relay");
});

test("Relay exposes returned-stat draft acceptance and clears it when metrics are disabled", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe.backendType = "relay";
  probe._applyRelayMetrics(metrics({
    drafted_tokens_total: 400, accepted_tokens_total: 300,
  }), 2);
  assert.equal(probe.mtpDraftedTotal, 400);
  assert.equal(probe.mtpAcceptedTotal, 300);
  assert.equal(probe.mtpAcceptanceRate, 0.75);
  probe._applyRelayMetrics(metrics({
    drafted_tokens_total: 0, accepted_tokens_total: 0,
  }), 2);
  assert.equal(probe.mtpAcceptanceRate, null);
  probe._fetch = server(null, "relay");
  await probe._probeOpenAICompatible();
  assert.equal(probe.measurementValid, false);
  assert.equal(probe.mtpDraftedTotal, null);
  assert.equal(probe.mtpAcceptedTotal, null);
});
test("Relay normalizes totals, slots and queue without fabricating cache occupancy", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe._applyRelayMetrics(metrics({ requests_running: 4, requests_waiting: 3 }), 2);
  assert.equal(probe.totalOutputTokens, 100);
  assert.equal(probe.totalPromptTokens, 1000);
  assert.equal(probe.totalCachedTokens, 200);
  assert.equal(probe.slotsTotal, 4);
  assert.equal(probe.slotsActive, 4);
  assert.equal(probe.requestsWaiting, 3);
  assert.equal(probe.contextLength, 1048576);
  assert.equal(probe.kvCacheUsage, null);
  assert.equal(probe.generationTps, 0);
  probe.backendType = "relay";
  probe.serverIsOpenAI = true;
  probe.models = ["nemochonk-nano", "gx10-active"];
  assert.equal(probe._getSnapshot().contextLength, 1048576);
});

test("Relay without live counters holds timed completed subtitles, never polling-window throughput", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe._applyRelayMetrics(metrics(), 2);
  probe._applyRelayMetrics(metrics({
    prompt_tokens_total: 2000, generation_tokens_total: 300,
    cached_prompt_tokens_total: 400, prefill_tokens_total: 1600,
    decode_tokens_total: 270, prefill_seconds_total: 2.2, decode_seconds_total: 5,
  }), 2);
  assert.equal(probe.generationTps, 0);
  assert.equal(probe.measurementValid, false);
  assert.equal(probe.counterMeasurementValid, true);
  assert.equal(probe.prefillTps, 0);
  assert.equal(probe.lastCompletedDecodeTps, 90);
  assert.ok(Math.abs(probe.lastCompletedPrefillTps - 4000) < 1e-8);
  assert.equal(probe.completedDecodeTps, null);
  assert.equal(probe.completedPrefillTps, null);
  assert.equal(probe.prefillTpsSource, null);
  assert.equal(probe.prefillActive, false);
});

test("Relay re-seeds on restart even when new counters are larger", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe._applyRelayMetrics(metrics(), 2);
  probe._applyRelayMetrics(metrics({
    process_start_time_seconds: 200, generation_tokens_total: 1000,
  }), 2);
  assert.equal(probe.generationTps, 0);
  assert.equal(probe.engineInstanceId, "200");
  probe._applyRelayMetrics(metrics({
    process_start_time_seconds: 200, generation_tokens_total: 1100,
  }), 2);
  assert.equal(probe.generationTps, 0);
  assert.equal(probe.measurementValid, false);
});

test("Relay missing or failed metrics clear measurements and reseed recovery", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe.backendType = "relay";
  probe._applyRelayMetrics(metrics(), 2);
  probe._fetch = server(null, "relay");
  await probe._probeOpenAICompatible();
  assert.equal(probe.measurementValid, false);
  assert.equal(probe.totalOutputTokens, null);
  assert.equal(probe.requestsRunning, null);
  probe._applyRelayMetrics(metrics({ generation_tokens_total: 300 }), 2);
  assert.equal(probe.measurementValid, false);
  assert.equal(probe.counterMeasurementValid, true);
  assert.equal(probe.generationTps, 0);
  probe._applyRelayMetrics(metrics({ generation_tokens_total: null }), 2);
  assert.equal(probe.measurementValid, false);
});

test("engine rediscovery clears Relay identity and rate baselines", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe._applyRelayMetrics(metrics(), 2);
  probe._resetDetection();
  assert.equal(probe.engineInstanceId, null);
  probe._applyRelayMetrics(metrics({ generation_tokens_total: 300 }), 2);
  assert.equal(probe.generationTps, 0);
});

test("Relay completed rates survive idle polls briefly and expire without new completions", (t) => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe._applyRelayMetrics(metrics(), 2);
  const completed = metrics({
    generation_tokens_total: 300, decode_tokens_total: 270, decode_seconds_total: 5,
    prefill_tokens_total: 1600, prefill_seconds_total: 2.2,
  });
  probe._applyRelayMetrics(completed, 2);
  now += 2000;
  probe._applyRelayMetrics(completed, 2);
  assert.equal(probe.generationTps, 0);
  assert.equal(probe.perStreamTps, null);
  assert.equal(probe.lastCompletedDecodeTps, 90);
  assert.ok(Math.abs(probe.lastCompletedPrefillTps - 4000) < 1e-8);
  now += 20_000;
  probe._applyRelayMetrics(completed, 2);
  assert.equal(probe.perStreamTps, null);
  assert.equal(probe.lastCompletedDecodeTps, null);
  assert.equal(probe.prefillTpsSource, null);
});

test("Relay live windows are unmeasured on seeding, restart, interruption and reset", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  const sample = (overrides = {}) => probe._applyRelayMetrics(liveMetrics({
    requests_decoding: 4, ...overrides,
  }), 2);
  sample();
  assert.equal(probe.measurementValid, false);
  assert.equal(probe.counterMeasurementValid, true);
  sample({ live_generation_tokens_total: 300 });
  assert.equal(probe.measurementValid, true);
  assert.equal(probe.generationTps, 100);
  sample({ live_generation_tokens_total: 10 });
  assert.equal(probe.measurementValid, false);
  sample({ process_start_time_seconds: 200, live_generation_tokens_total: 500 });
  assert.equal(probe.measurementValid, false);
  probe._clearRelayMetrics("failed scrape");
  sample({ process_start_time_seconds: 200, live_generation_tokens_total: 700 });
  assert.equal(probe.measurementValid, false);
  assert.equal(probe.counterMeasurementValid, true);
});

test("Relay allows configured 10 and 60 second polls but reseeds a genuine gap", () => {
  for (const interval of [10, 60]) {
    const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
    probe.pollIntervalMs = interval * 1000;
    probe._applyRelayMetrics(liveMetrics(), interval);
    probe._applyRelayMetrics(liveMetrics({
      live_generation_tokens_total: 500,
      generation_tokens_total: 300, decode_tokens_total: 270, decode_seconds_total: 5,
    }), interval + 0.1);
    assert.equal(probe.measurementValid, true);
    assert.equal(probe.generationTps, 400 / (interval + 0.1));
    assert.equal(probe.lastCompletedDecodeTps, 90);
    probe._applyRelayMetrics(liveMetrics({ live_generation_tokens_total: 900 }), interval * 3);
    assert.equal(probe.measurementValid, false);
  }
});

test("a dead Relay worker is unavailable even when models and metrics answer 200", async () => {
  for (const backend of ["relay", "vllm"]) {
    const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
    probe.serverIsOpenAI = true;
    probe.backendType = backend;
    probe._fetch = server(liveMetrics(), "ferrite", 503);
    const snapshot = await probe._probeOpenAICompatible();
    assert.equal(snapshot.backend, "relay");
    assert.equal(snapshot.available, false);
    assert.equal(snapshot.measurementValid, false);
    assert.equal(snapshot.counterMeasurementValid, false);
    assert.equal(snapshot.totalOutputTokens, null);
    assert.equal(probe._relayWindow, null);
  }
});

test("successful vLLM metrics can replace a known Relay during Ferrite rediscovery", async () => {
  for (const healthFails of [false, true]) {
    const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
    probe.backendType = "relay";
    probe._fetch = async (url) => {
      if (String(url).endsWith("/health")) {
        if (healthFails) throw new Error("health endpoint unavailable");
        return { ok: true, status: 200, json: async () => ({ engine: "vllm" }) };
      }
      return { ok: true, status: 200, text: async () => "vllm:generation_tokens_total 1000\n" };
    };
    assert.equal(await probe._classifyOpenAIBackend("Ferrite"), "vllm");
  }
});

test("failed rediscovery preserves known Relay and recovered metrics re-seed", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe.backendType = "relay";
  probe._fetch = async () => { throw new Error("connection unavailable"); };
  assert.equal(await probe._classifyOpenAIBackend("ferrite"), "relay");
  probe._applyRelayMetrics(liveMetrics(), 2);
  await probe._probeRelayMetrics(2);
  assert.equal(probe.counterMeasurementValid, false);
  probe._fetch = server(liveMetrics({ live_generation_tokens_total: 1000 }));
  await probe._probeRelayMetrics(2);
  assert.equal(probe.measurementValid, false);
  assert.equal(probe.counterMeasurementValid, true);
});

test("Relay clears another backend's unsupported latencies and history overrides", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  Object.assign(probe, {
    ttftP95Seconds: 1, e2eP95Seconds: 2, itlP95Seconds: 3, preemptionsTotal: 10,
    latencySecondsTotal: 20, completedDecodeTps: 90, completedPrefillTps: 3000,
  });
  probe._applyRelayMetrics(liveMetrics(), 2);
  probe._applyRelayMetrics(liveMetrics({
    live_generation_tokens_total: 900, generation_tokens_total: 300,
    decode_tokens_total: 270, decode_seconds_total: 5,
  }), 2);
  assert.equal(probe.generationTps, 400);
  assert.equal(probe.lastCompletedDecodeTps, 90);
  for (const field of [
    "ttftP95Seconds", "e2eP95Seconds", "itlP95Seconds", "preemptionsTotal",
    "latencySecondsTotal", "completedDecodeTps", "completedPrefillTps", "perStreamTps",
  ]) assert.equal(probe[field], null, field);
  probe._applyRelayMetrics(liveMetrics({
    live_generation_tokens_total: 900, generation_tokens_total: 300,
    decode_tokens_total: 270, decode_seconds_total: 5,
  }), 2);
  assert.equal(probe.generationTps, 0);
  assert.equal(probe.completedDecodeTps, null);
});
