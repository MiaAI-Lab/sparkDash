import { test } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";
import { createRequestWindow, vllmRequestCounters } from "../requestWindow.js";

// vLLM finished-request counter, one series per finished_reason (and per engine).
const VLLM_METRICS = `# HELP vllm:request_success_total Count of successfully processed requests.
# TYPE vllm:request_success_total counter
vllm:request_success_total{engine="0",finished_reason="stop",model_name="m"} 90.0
vllm:request_success_total{engine="0",finished_reason="length",model_name="m"} 6.0
vllm:request_success_total{engine="0",finished_reason="abort",model_name="m"} 4.0
vllm:request_success_total{engine="0",finished_reason="error",model_name="m"} 2.0
vllm:prompt_tokens_total{engine="0",model_name="m"} 1000.0
vllm:generation_tokens_total{engine="0",model_name="m"} 500.0
`;

// llama.cpp series the probe reads (LlmProbe._applyLlamaCppMetrics): no request counter.
const LLAMACPP_METRICS = `# TYPE llamacpp:prompt_tokens_total counter
llamacpp:prompt_tokens_total 1200
llamacpp:prompt_seconds_total 1.5
llamacpp:tokens_predicted_total 800
llamacpp:tokens_predicted_seconds_total 20
llamacpp:requests_processing 1
llamacpp:requests_deferred 0
`;

const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 8000);
const parse = (txt) => vllmRequestCounters(txt, probe._getVllmMetric.bind(probe), probe._getVllmMetricLabeled.bind(probe));

test("vLLM /metrics: stop and length are ok, abort and error are failed", () => {
  assert.deepEqual(parse(VLLM_METRICS), { ok: 96, failed: 6 });
});

test("llama.cpp /metrics: no request counter, so the counts stay unknown", () => {
  assert.equal(parse(LLAMACPP_METRICS), null);
});

test("window: first sample seeds, then rate per poll and 24 h sums", () => {
  const w = createRequestWindow();
  const t0 = 1_000_000_000_000;
  assert.deepEqual(w.record(10, 1, t0), { perSec: null, ok24h: 0, failed24h: 0 });
  assert.deepEqual(w.record(14, 2, t0 + 2_000), { perSec: 2.5, ok24h: 4, failed24h: 1 });
  assert.deepEqual(w.record(20, 2, t0 + 4_000), { perSec: 3, ok24h: 10, failed24h: 1 });
});

test("window: a restart or a gap seeds again instead of counting", () => {
  const w = createRequestWindow();
  const t0 = 1_000_000_000_000;
  w.record(10, 0, t0);
  w.record(12, 0, t0 + 2_000);
  // Engine restarted: counters went down.
  assert.deepEqual(w.record(1, 0, t0 + 4_000), { perSec: null, ok24h: 2, failed24h: 0 });
  // Two minutes without a scrape.
  assert.deepEqual(w.record(50, 0, t0 + 124_000), { perSec: null, ok24h: 2, failed24h: 0 });
  // Missing counters are unknown, not zero.
  assert.equal(w.record(null, null, t0 + 126_000), null);
});

test("window: buckets older than 24 h drop out", () => {
  const w = createRequestWindow();
  const t0 = 1_000_000_000_000;
  w.record(0, 0, t0);
  w.record(5, 1, t0 + 2_000);
  let ok = 5;
  let at = t0 + 2_000;
  // Keep polling every 50 s with no new requests for just over 24 h.
  while (at < t0 + 24 * 3600_000 + 10 * 60_000) {
    at += 50_000;
    const r = w.record(ok, 1, at);
    assert.equal(r.perSec, 0);
  }
  ok += 3;
  assert.deepEqual(w.record(ok, 1, at + 50_000), { perSec: 0.06, ok24h: 3, failed24h: 0 });
});

test("LlmProbe vLLM scrape publishes request rate and 24 h counts", (t) => {
  let now = 1_000_000_000_000;
  t.mock.method(Date, "now", () => now);
  const p = new LlmProbe({ lanIp: "10.0.0.1" }, 8000);
  p._applyVllmMetrics(VLLM_METRICS, 2);
  now += 2_000;
  p._applyVllmMetrics(VLLM_METRICS.replace("} 90.0", "} 94.0"), 2);
  const snap = p._getSnapshot();
  assert.equal(snap.requestsPerSec, 2);
  assert.equal(snap.requestsOk24h, 4);
  assert.equal(snap.requestsFailed24h, 0);
});
