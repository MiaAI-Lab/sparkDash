/**
 * Unit tests for ds41-fast detection and metrics (`owned_by: "ds41"`, ds41_* on /metrics).
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";
import { readServerGenerationTokens } from "../LlmStreaming.js";

const MODEL = { id: "deepseek-v4.1-flash-1214", object: "model", owned_by: "ds41", max_model_len: 1048576 };

/** A /metrics body in ds41-serve's format, trimmed to the series the probe reads. */
function body(over = {}) {
  const v = {
    out: 1000, drafted: 900, accepted: 540, active: 0, slots: 64, queue: 0, kvUsed: 0, kvPool: 2097152,
    miss: 10, hit: 0, reused: 30000, computed: 10000, prompt: 40000, ok: 10, cancelled: 0, error: 0,
    ttftSum: 5, ttftCount: 10, steps: 100, ...over,
  };
  return `# TYPE ds41_draft_tokens_total counter
ds41_draft_tokens_total ${v.drafted}
ds41_accepted_tokens_total ${v.accepted}
# TYPE ds41_emitted_tokens_total counter
ds41_emitted_tokens_total ${v.out}
ds41_active_slots ${v.active}
ds41_slots_total ${v.slots}
ds41_queue_depth ${v.queue}
ds41_kv_used_tokens ${v.kvUsed}
ds41_kv_pool_tokens ${v.kvPool}
ds41_prefix_requests_total{outcome="exact"} 0
ds41_prefix_requests_total{outcome="checkpoint"} ${v.hit}
ds41_prefix_requests_total{outcome="resume"} 0
ds41_prefix_requests_total{outcome="miss"} ${v.miss}
ds41_prefix_reused_tokens_total ${v.reused}
ds41_prefix_prefilled_tokens_total ${v.computed}
ds41_prompt_tokens_total ${v.prompt}
ds41_requests_completed_total{outcome="ok"} ${v.ok}
ds41_requests_completed_total{outcome="cancelled"} ${v.cancelled}
ds41_requests_completed_total{outcome="error"} ${v.error}
ds41_time_to_first_token_seconds_bucket{le="0.5"} ${v.ttftCount / 2}
ds41_time_to_first_token_seconds_bucket{le="1"} ${v.ttftCount}
ds41_time_to_first_token_seconds_bucket{le="+Inf"} ${v.ttftCount}
ds41_time_to_first_token_seconds_sum ${v.ttftSum}
ds41_time_to_first_token_seconds_count ${v.ttftCount}
ds41_steps_total ${v.steps}
ds41_request_duration_seconds_bucket{le="10"} 10
ds41_request_duration_seconds_bucket{le="+Inf"} 10
ds41_request_duration_seconds_sum 40
ds41_request_duration_seconds_count 10
`;
}

function server({ metrics = () => body(), health = () => 200, model = MODEL, requested = [] } = {}) {
  return async (url) => {
    const path = new URL(String(url)).pathname;
    requested.push(path);
    if (path === "/v1/models") return Response.json({ object: "list", data: [model] });
    if (path === "/health") return Response.json({ status: "ok" }, { status: health() });
    if (path === "/metrics") return new Response(metrics(), { status: 200 });
    return new Response("Not Found", { status: 404 });
  };
}

const newProbe = (fetch) => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8199);
  if (fetch) probe._fetch = fetch;
  return probe;
};

/** Seed with `body(first)`, then apply each following body two seconds apart. */
function run(first, ...rest) {
  const probe = newProbe();
  probe._applyDs41Metrics(body(first), 1_700_000_000);
  for (const over of rest) probe._applyDs41Metrics(body(over), 2);
  return probe;
}

test("owned_by ds41 is ds41-fast, not ds4-server, and no other engine's path is probed", async () => {
  const requested = [];
  const probe = newProbe(server({ requested }));
  const snap = await probe.probe();
  assert.equal(snap.backend, "ds41");
  assert.equal(snap.contextLength, 1048576);
  assert.deepEqual(requested.filter((p) => p.startsWith("/api/") || p.includes("server_info")), []);
});

test("a known ds41 port is not re-probed for llama.cpp /slots", async () => {
  const requested = [];
  const probe = newProbe(server({ requested }));
  probe.backendType = "ds41";
  await probe._detectServerType();
  assert.equal(probe.backendType, "ds41");
  assert.equal(requested.includes("/slots"), false);
});

test("a port that moves between ds4-server and ds41-fast follows the model card", async () => {
  let model = { id: "m", owned_by: "ds4-server" };
  let metrics = () => "ds4_tokens_decoded_total 5\n";
  const probe = newProbe(async (url) => server({ model, metrics })(url));
  probe.serverIsOpenAI = true;
  probe._lastDetectAt = Date.now();
  await probe.probe();
  assert.equal(probe.backendType, "ds4");
  model = MODEL;
  metrics = () => body();
  await probe.probe();
  assert.equal(probe.backendType, "ds41");
});

test("ds41_* series identify the engine behind a proxy that rewrites owned_by", async () => {
  const probe = newProbe(server({ model: { ...MODEL, owned_by: "gateway" } }));
  assert.equal((await probe.probe()).backend, "ds41");
  assert.equal(LlmProbe._metricsLookLikeDs41("ds4_tokens_decoded_total 5"), false);
  assert.equal(LlmProbe._metricsLookLikeDs4(body()), false);
});

test("the first sample seeds: lifetime totals are reported, no rate is", () => {
  const probe = run({});
  assert.equal(probe.measurementValid, false);
  assert.equal(probe.generationTps, 0);
  assert.equal(probe.totalOutputTokens, 1000);
  assert.equal(probe.totalPromptTokens, 40000);
  assert.equal(probe.totalCachedTokens, 30000);
});

test("decode tok/s is the emitted-token delta; an idle engine is a measured 0", () => {
  const busy = run({}, { out: 1160, active: 1 });
  assert.equal(busy.generationTps, 80);
  assert.equal(busy.decodeActive, true);
  const idle = run({}, {});
  assert.equal(idle.generationTps, 0);
  assert.equal(idle.measurementValid, true);
});

test("gauges, cache share, draft acceptance and percentiles", () => {
  const probe = run({}, { active: 3, queue: 2, kvUsed: 524288 });
  assert.equal(probe.requestsRunning, 3);
  assert.equal(probe.requestsWaiting, 2);
  assert.equal(probe.slotsTotal, 64);
  assert.equal(probe.kvCacheUsage, 0.25);
  assert.equal(probe.kvCacheTokens, 2097152);
  assert.equal(probe.kvCacheTokensAvailable, null, "parked conversations are not in the used gauge");
  assert.equal(probe.prefixCacheHitRate, 0.75);
  assert.equal(probe.mtpAcceptanceRate, 0.6);
  assert.equal(probe.ttftP95Seconds, 0.95);
  assert.equal(probe.e2eP95Seconds, 9.5);
});

test("a prompt counted at admission is not a prefill rate until its first token", () => {
  const admitted = { miss: 11, computed: 50000, prompt: 80000, active: 1 };
  const waiting = run({}, admitted);
  assert.equal(waiting.prefillTps, 0, "40,000 tokens over a 2 s poll would read 20,000 tok/s");
  assert.equal(waiting.prefillActive, true);
  assert.equal(waiting.uncachedPrefillTps, null);

  const done = run({}, admitted, { ...admitted, ttftCount: 11, ttftSum: 13, out: 1001 });
  assert.equal(done.prefillTps, 5000); // 40,000 computed tokens in 8 s
  assert.equal(done.prefillTpsSource, "completed-split");
  assert.equal(done.ttftSeconds, 8);
  assert.equal(done.prefillActive, false);
});

test("cached tokens never count as computed prefill", () => {
  const probe = run({}, { hit: 1, reused: 90000, computed: 11000, ttftCount: 11, ttftSum: 6, out: 1002 });
  assert.equal(probe.uncachedPrefillTps, 1000);
  assert.equal(probe.cachedPrefillTps, 60000);
  assert.equal(probe.prefillTps, 1000);
});

test("overlapping requests are paired only once every admitted one has its first token", () => {
  const two = { miss: 12, computed: 30000, active: 2 };
  const half = { ...two, ttftCount: 11, ttftSum: 7, out: 1010 };
  const probe = run({}, two, half);
  assert.equal(probe.uncachedPrefillTps, null);
  assert.equal(probe.prefillActive, true, "one stream decodes while the other still prefills");
  assert.equal(probe.decodeActive, true);
  probe._applyDs41Metrics(body({ ...half, ttftCount: 12, ttftSum: 10, out: 1020 }), 2);
  assert.equal(probe.uncachedPrefillTps, 4000); // 20,000 tokens over 2 s + 3 s
});

test("a build with paired prefill series is measured per first token, without waiting for the others", () => {
  const paired = (over, count, sum, computed, cached) => `${body(over)}ds41_request_prefill_time_seconds_sum ${sum}
ds41_request_prefill_time_seconds_count ${count}
ds41_request_prefill_tokens_total{kind="computed"} ${computed}
ds41_request_prefill_tokens_total{kind="cached"} ${cached}
`;
  const probe = newProbe();
  probe._applyDs41Metrics(paired({}, 10, 4, 10000, 30000), 1_700_000_000);
  const two = { miss: 12, computed: 30000, active: 2, ttftCount: 11, ttftSum: 7, out: 1010 };
  probe._applyDs41Metrics(paired(two, 11, 6, 20000, 30000), 2);
  assert.equal(probe.uncachedPrefillTps, 5000); // 10,000 tokens in 2 s of prefill, queue wait excluded
  assert.equal(probe.prefillActive, true, "the second prompt is still being read");
  assert.equal(probe.prefillSecondsTotal, 6);
  assert.equal(probe.prefillCountTotal, 11);
});

test("a group with a cancelled request is dropped, and the next one is measured", () => {
  const cancelled = { miss: 11, computed: 60000, cancelled: 1 };
  const probe = run({}, cancelled);
  assert.equal(probe.uncachedPrefillTps, null);
  assert.equal(probe.prefillActive, false);
  probe._applyDs41Metrics(body({ ...cancelled, miss: 12, computed: 62000, ttftCount: 11, ttftSum: 6 }), 2);
  assert.equal(probe.uncachedPrefillTps, 2000);
});

test("the completed prefill rate expires after a minute, so an idle engine goes idle", (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const after = { miss: 11, computed: 12000, ttftCount: 11, ttftSum: 6, out: 1001 };
  const probe = run({}, after);
  assert.equal(probe.prefillTps, 2000);
  now += 60_000;
  probe._applyDs41Metrics(body(after), 2);
  assert.equal(probe.prefillTps, 0);
  assert.equal(probe.prefillTpsSource, null);
});

test("request counters: cancelled and error are failures, as on vLLM", (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const probe = run({});
  now += 2000;
  probe._applyDs41Metrics(body({ ok: 12, cancelled: 1, error: 1 }), 2);
  assert.deepEqual(probe.requestStats, { perSec: 2, ok24h: 2, failed24h: 2 });
  assert.equal(probe.clientDisconnectionsTotal, 1);
});

test("a restarted engine re-seeds instead of reporting a negative or lifetime rate", () => {
  const probe = run({}, { out: 5, miss: 0, reused: 0, computed: 0, prompt: 0, ttftSum: 0, ttftCount: 0, ok: 0 });
  assert.equal(probe.measurementValid, false);
  assert.equal(probe.measurementError, "engine counters restarted");
  assert.equal(probe.generationTps, 0);
});

test("a faulted engine is unmeasured, not idle", async () => {
  let status = 200;
  const probe = newProbe(server({ health: () => status }));
  await probe.probe();
  status = 503;
  const snap = await probe.probe();
  assert.equal(snap.available, true);
  assert.equal(snap.measurementValid, false);
  assert.equal(snap.measurementError, "engine reports a fault on /health");
  assert.equal(snap.requestsRunning, null);
  assert.equal(snap.kvCacheUsage, null);
});

test("an engine library without prefix counters still reports decode, and no prefill rate", () => {
  const old = (over) => body(over).split("\n").filter((l) => !l.startsWith("ds41_prefix_")).join("\n");
  const probe = newProbe();
  probe._applyDs41Metrics(old({}), 1_700_000_000);
  probe._applyDs41Metrics(old({ out: 1100, ttftCount: 11, ttftSum: 6, active: 1 }), 2);
  assert.equal(probe.generationTps, 50);
  assert.equal(probe.uncachedPrefillTps, null);
  assert.equal(probe.prefixCacheHitRate, null);
});

test("ds41_build_info names the engine version when the build publishes it", async () => {
  const withInfo = () => `ds41_build_info{version="0.16.0"} 1\n${body()}`;
  assert.equal((await newProbe(server({ metrics: withInfo })).probe()).engineVersion, "0.16.0");
  assert.equal((await newProbe(server()).probe()).engineVersion, null);
});

test("per-stream decode, prefill p95, latency mean and tokens per round come from ds41 counters", () => {
  const probe = newProbe();
  const withPrefillHist = `${body()}ds41_request_prefill_time_seconds_bucket{le="1"} 5
ds41_request_prefill_time_seconds_bucket{le="2"} 10
ds41_request_prefill_time_seconds_bucket{le="+Inf"} 10
ds41_request_prefill_time_seconds_sum 12
ds41_request_prefill_time_seconds_count 10
`;
  probe._applyDs41Metrics(withPrefillHist, 1_700_000_000);
  assert.equal(probe.requestLatencySeconds, 4); // duration sum 40 / count 10
  assert.equal(probe.decodeRoundsTotal, 100);
  assert.ok(probe.prefillP95Seconds > 1 && probe.prefillP95Seconds <= 2, `p95=${probe.prefillP95Seconds}`);

  const busy = run({}, { out: 1160, active: 4, steps: 120, ttftCount: 11, ttftSum: 6, ok: 11 });
  assert.equal(busy.generationTps, 80);
  assert.equal(busy.perStreamTps, 20); // 80 tok/s aggregate over 4 active streams
  assert.equal(busy.decodeRoundsTotal, 120);
  const idle = newProbe();
  idle._applyDs41Metrics(body({}), 1_700_000_000);
  idle._applyDs41Metrics(body({}), 2);
  assert.equal(idle.perStreamTps, null);
});

test("readServerGenerationTokens reads ds41_emitted_tokens_total", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(body({ out: 4242 }), { status: 200 }));
  assert.equal(await readServerGenerationTokens("http://127.0.0.1:8199"), 4242);
});

test("maps the phase timings and derives decode from duration minus TTFT", () => {
  const probe = newProbe();
  const extra = `${body()}ds41_request_prefill_time_seconds_sum 6
ds41_request_prefill_time_seconds_count 10
`;
  probe._applyDs41Metrics(extra, 1_700_000_000);
  assert.equal(probe.prefillSecondsTotal, 6);
  assert.equal(probe.prefillCountTotal, 10);
  // body(): latency sum 40, TTFT sum 5, TTFT count 10 -> decode 35.
  assert.equal(probe.decodeSecondsTotal, 35);
  assert.equal(probe.decodeCountTotal, 10);
  assert.equal(probe.latencySecondsTotal, 40);
  assert.equal(probe.latencyCountTotal, 10);
});
