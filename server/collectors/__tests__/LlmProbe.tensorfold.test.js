/**
 * Unit tests for TensorFold (ashhart/TensorFold) detection and /health tok/s.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";

function jsonRes(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function notFound() {
  return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
}

/** Shape captured from a CUDA `tensorfold serve` on a Spark. */
const CUDA_MODELS = {
  object: "list",
  data: [{ id: "Qwen3.8-Flash-Next-MLX-4bit-MTP", object: "model", owned_by: "tensorfold" }],
};

test("_detectServerType: owned_by tensorfold → tensorfold (not vllm)", async () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/v1/models")) return jsonRes(CUDA_MODELS);
    return notFound();
  };
  await probe._detectServerType();
  assert.equal(probe.serverIsOpenAI, true);
  assert.equal(probe.backendType, "tensorfold");
});

test("_detectServerType: known tensorfold skips the /slots probe", async () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  probe.backendType = "tensorfold";
  const seen = [];
  probe._fetch = async (url) => {
    seen.push(String(url));
    if (String(url).endsWith("/v1/models")) return jsonRes(CUDA_MODELS);
    return notFound();
  };
  await probe._detectServerType();
  assert.equal(seen.some((u) => u.endsWith("/slots")), false);
  assert.equal(probe.backendType, "tensorfold");
});

test("probe: tensorfold CUDA {ok:true} health → labeled, 0 tok/s, no crash", async () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/slots")) return notFound();
    if (u.endsWith("/v1/models")) return jsonRes(CUDA_MODELS);
    if (u.endsWith("/health")) return jsonRes({ ok: true });
    return notFound();
  };
  const snap = await probe.probe();
  assert.equal(snap.backend, "tensorfold");
  assert.equal(snap.modelId, "Qwen3.8-Flash-Next-MLX-4bit-MTP");
  assert.equal(snap.generationTps, 0);
  assert.equal(snap.prefillTps, 0);
});

test("_applyTensorFoldHealth: open requests do not count queued work as occupied slots", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe._applyTensorFoldHealth({
    ok: true, busy: true, requests_running: 10,
    streams: { decoding: 8, prefilling: 0, max: 8, filling: 0, paused: 0 },
  }, 2);
  assert.equal(probe.slotsActive, 8);
  assert.equal(probe.slotsTotal, 8);
  assert.equal(probe.requestsRunning, 8);
  assert.equal(probe.requestsWaiting, null); // Not an inferred queue of 10 - 8.
});

test("_applyTensorFoldHealth: paused lanes occupy slots and filling aliases prefilling", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  for (const prefill of [{ prefilling: 2, filling: 2 }, { filling: 2 }, { prefilling: null, filling: 2 }]) {
    probe._applyTensorFoldHealth({ requests_running: 10,
      streams: { decoding: 3, paused: 1, max: 8, ...prefill } }, 2);
    assert.equal(probe.slotsActive, 6);
    assert.equal(probe.requestsRunning, 6);
    assert.equal(probe.prefillActive, true);
  }
});

test("_applyTensorFoldHealth: missing counts remain unknown, measured idle stays zero", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  for (const health of [null, {}, { requests_running: null },
    { requests_running: 10, streams: { max: 8, decoding: null, prefilling: null, filling: null, paused: null } }]) {
    probe._applyTensorFoldHealth(health, 2);
    assert.equal(probe.requestsRunning, null);
    assert.equal(probe.slotsActive, null);
    assert.equal(probe.requestsWaiting, null);
  }
  probe._applyTensorFoldHealth({ requests_running: 10,
    streams: { max: 8, decoding: 0, prefilling: 0, filling: 2, paused: 0 } }, 2);
  assert.equal(probe.slotsActive, 0); // Measured prefilling=0 wins over its alias.
  assert.equal(probe.requestsRunning, 0);
});

test("_applyTensorFoldLive: connections do not overwrite measured idle streams", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe._applyTensorFoldHealth({ streams: { max: 8, decoding: 0, prefilling: 0 } }, 2);
  probe._applyTensorFoldLive({ live: { connections: 10, waiting: 2 } });
  assert.equal(probe.requestsRunning, 0);
  assert.equal(probe.slotsActive, 0);
  assert.equal(probe.requestsWaiting, 2);
});

test("_applyTensorFoldLive: missing queue stays unknown, explicit queue values survive", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  for (const waiting of [undefined, null, 0, 2]) {
    probe._applyTensorFoldHealth({}, 2);
    probe._applyTensorFoldLive({ live: { connections: 1, waiting } });
    assert.equal(probe.requestsWaiting, waiting == null ? null : waiting);
    assert.equal(probe.requestsRunning, 1);
  }
});

test("_applyTensorFoldMetrics: scheduler gauges override health/live without inferring queue", async () => {
  for (const waiting of [0, 2]) {
    const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
    probe._applyTensorFoldHealth({ requests_running: 10, streams: { decoding: 8, max: 8 } }, 2);
    probe._applyTensorFoldLive({ live: { connections: 10, waiting: 3 } });
    probe._fetch = async () => ({ ok: true, text: async () =>
      `tensorfold:requests_running 7\ntensorfold:requests_waiting ${waiting}` });
    await probe._applyTensorFoldMetrics();
    assert.equal(probe.requestsRunning, 7);
    assert.equal(probe.slotsActive, 7);
    assert.equal(probe.slotsTotal, 8);
    assert.equal(probe.requestsWaiting, waiting);
  }
});

test("_applyTensorFoldHealth: counter diffs → tok/s; idle → 0", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe._applyTensorFoldHealth(
    { ok: true, busy: true, backend: "tensorfold", prompt_tokens_total: 100, completion_tokens_total: 50 },
    2
  );
  assert.equal(probe.generationTps, 0);
  probe._applyTensorFoldHealth(
    { ok: true, busy: true, backend: "tensorfold", prompt_tokens_total: 100, completion_tokens_total: 150 },
    2
  );
  assert.equal(probe.generationTps, 50);
  probe._applyTensorFoldHealth(
    { ok: true, busy: false, backend: "tensorfold", prompt_tokens_total: 100, completion_tokens_total: 150 },
    2
  );
  assert.equal(probe.generationTps, 0);
  // No cached_tokens_total → the cached counter stays null (pre-0.5.0 build).
  assert.equal(probe.totalCachedTokens, null);
});

test("_applyTensorFoldHealth: 0.5.0 health maps cached_tokens_total", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe._applyTensorFoldHealth(
    {
      ok: true, busy: true, backend: "tensorfold",
      prompt_tokens_total: 1000, completion_tokens_total: 200, cached_tokens_total: 640,
      context_length: 262144,
    },
    2
  );
  assert.equal(probe.totalPromptTokens, 1000);
  assert.equal(probe.totalCachedTokens, 640);
  assert.equal(probe.contextLength, 262144);
  // Cumulative counters are sticky across cycles: a health body without the
  // fields (e.g. the MLX shape, or a transient gap) leaves them untouched.
  probe._applyTensorFoldHealth({ ok: true }, 2);
  assert.equal(probe.totalCachedTokens, 640);
  assert.equal(probe.totalPromptTokens, 1000);
});

test("_applyTensorFoldHealth: prefill tok/s uses prefill time, not the poll window", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  const base = {
    ok: true,
    busy: true,
    backend: "tensorfold",
    prompt_tokens_total: 0,
    completion_tokens_total: 0,
    prefill_seconds_total: 0,
    requests_running: 0,
  };
  probe._applyTensorFoldHealth(base, 2);
  probe._applyTensorFoldHealth(
    {
      ...base,
      prompt_tokens_total: 1000,
      completion_tokens_total: 10,
      prefill_seconds_total: 0.25,
      requests_running: 2,
    },
    2
  );
  assert.equal(probe.prefillTps, 4000);
  assert.equal(probe.generationTps, 5);
  assert.equal(probe.requestsRunning, 2);
  assert.equal(probe.slotsActive, 2);
});

test("_applyTensorFoldHealth: prefix-cache hits do not inflate prefill tok/s (real totals from a CUDA unit)", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  const health = (over) => ({
    ok: true,
    busy: false,
    backend: "tensorfold",
    requests_running: 0,
    prompt_tokens_total: 2_684_155,
    completion_tokens_total: 58_903,
    prefill_seconds_total: 450.1822,
    cached_tokens_total: 1_560_000,
    ...over,
  });
  probe._applyTensorFoldHealth(health(), 2); // baseline
  // An agent turn: 56,180 prompt tokens in, 53,504 of them cache hits, 1.1455 s of prefill.
  probe._applyTensorFoldHealth(
    health({ prompt_tokens_total: 2_740_335, prefill_seconds_total: 451.3277, cached_tokens_total: 1_613_504 }),
    2
  );
  // Computed tokens only: (56,180 - 53,504) / 1.1455 s, not 56,180 / 1.1455 s = 49,000.
  assert.ok(Math.abs(probe.prefillTps - 2336.1) < 1, `prefillTps ${probe.prefillTps}`);

  // A fully cached prompt computes nothing: no absurd rate, the last real one is held.
  probe._applyTensorFoldHealth(
    health({ prompt_tokens_total: 2_800_000, prefill_seconds_total: 451.4, cached_tokens_total: 1_673_169 }),
    2
  );
  assert.ok(probe.prefillTps < 3000, `prefillTps ${probe.prefillTps}`);
});

test("_applyTensorFoldHealth: without a cached total (older builds) the whole prompt is the best available basis", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  const base = { ok: true, backend: "tensorfold", prompt_tokens_total: 0, completion_tokens_total: 0, prefill_seconds_total: 0, requests_running: 0 };
  probe._applyTensorFoldHealth(base, 2);
  probe._applyTensorFoldHealth({ ...base, prompt_tokens_total: 1000, prefill_seconds_total: 0.5 }, 2);
  assert.equal(probe.prefillTps, 2000);
});

test("_applyTensorFoldHealth: MLX health sizes the slot tile; null health is safe", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe._applyTensorFoldHealth({ status: "ok", model: "m", max_batch_size: 8, warming: false }, 2);
  assert.equal(probe.slotsTotal, 8);
  assert.doesNotThrow(() => probe._applyTensorFoldHealth(null, 2));
  assert.equal(probe.generationTps, 0);
});

test("_applyTensorFoldHealth: CUDA 0.6.0 streams size the slot tile and count busy slots", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  // Shape captured from TensorFold 0.6.0 CUDA (GLM-5.3-Flash-EXL3, TP=2), 3 of 4 streams busy.
  probe._applyTensorFoldHealth(
    {
      ok: true,
      backend: "tensorfold",
      busy: true,
      requests_running: 3,
      prompt_tokens_total: 398995528,
      completion_tokens_total: 3872412,
      cached_tokens_total: 384257664,
      streams: { decoding: 3, prefilling: 0, max: 4, filling: 0, paused: 0 },
      context_length: 1048576,
    },
    2
  );
  assert.equal(probe.slotsTotal, 4);
  assert.equal(probe.slotsActive, 3);
  assert.equal(probe.requestsRunning, 3);

  // Without requests_running, fall back to decoding + prefilling.
  probe._applyTensorFoldHealth(
    { ok: true, busy: true, streams: { decoding: 1, prefilling: 1, max: 4 } },
    2
  );
  assert.equal(probe.slotsTotal, 4);
  assert.equal(probe.slotsActive, 2);

  // A null requests_running is missing, not 0 busy.
  probe._applyTensorFoldHealth(
    { ok: true, busy: true, requests_running: null, streams: { decoding: 2, max: 4 } },
    2
  );
  assert.equal(probe.slotsActive, 2);

  // Idle server: 0 of 4, not 0 of 1.
  probe._applyTensorFoldHealth(
    {
      ok: true,
      busy: false,
      requests_running: 0,
      streams: { decoding: 0, prefilling: 0, max: 4 },
    },
    2
  );
  assert.equal(probe.slotsTotal, 4);
  assert.equal(probe.slotsActive, 0);
});

test("probe: newer TensorFold (live rates in /health, totals on /metrics) → real tok/s and totals", async () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  const health = {
    status: "ok",
    max_batch_size: 4,
    live: { connections: 1, waiting: 0, decode_tokens_per_second: 33.5, prefill_tokens_per_second: 410.25 },
  };
  const metrics = [
    "# TYPE tensorfold:requests_running gauge",
    "tensorfold:requests_running 1",
    "tensorfold:requests_waiting 0",
    "tensorfold:prompt_tokens_total 2412",
    "tensorfold:generation_tokens_total 7077",
    "tensorfold:mtp_drafted_total 5000",
    "tensorfold:mtp_accepted_total 3500",
  ].join("\n");
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/slots")) return notFound();
    if (u.endsWith("/v1/models")) return jsonRes(CUDA_MODELS);
    if (u.endsWith("/health")) return jsonRes(health);
    if (u.endsWith("/metrics")) return { ok: true, status: 200, text: async () => metrics, json: async () => ({}) };
    return notFound();
  };
  const snap = await probe.probe();
  assert.equal(snap.backend, "tensorfold");
  assert.equal(snap.generationTps, 33.5);
  assert.equal(snap.prefillTps, 410.25);
  assert.equal(snap.totalOutputTokens, 7077);
  assert.equal(snap.totalPromptTokens, 2412);
  assert.equal(snap.requestsRunning, 1);
  assert.equal(snap.requestsWaiting, 0);
  assert.equal(snap.mtpAcceptanceRate, 0.7);
});

test("probe: a decode rate reported in /health is not replaced by the /metrics counter diff", async () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  const health = { status: "ok", max_batch_size: 4, live: { connections: 1, waiting: 0, decode_tokens_per_second: 33.5 } };
  let total = 1000;
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/slots")) return notFound();
    if (u.endsWith("/v1/models")) return jsonRes(CUDA_MODELS);
    if (u.endsWith("/health")) return jsonRes(health);
    if (u.endsWith("/metrics")) {
      const txt = `tensorfold:generation_tokens_total ${total}\ntensorfold:generation_tokens_running 0\ntensorfold:prompt_tokens_total 10`;
      return { ok: true, status: 200, text: async () => txt, json: async () => ({}) };
    }
    return notFound();
  };
  await probe.probe();
  total = 5000;
  probe.lastProbeTime = Date.now() - 2000;
  const snap = await probe.probe();
  assert.equal(snap.totalOutputTokens, 5000);
  assert.equal(snap.generationTps, 33.5);
  // /health's live decode is authoritative; the counterless /metrics scrape
  // must not turn the same poll into a prefill.
  assert.equal(probe.decodeActive, true);
  assert.equal(probe.prefillActive, false);
});

test("_applyTensorFoldMetrics clears cumulative counters a scrape omits", async () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  const fields = {
    prefillSecondsTotal: 1,
    prefillCountTotal: 2,
    decodeSecondsTotal: 3,
    decodeCountTotal: 4,
    ttftSecondsTotal: 5,
    ttftCountTotal: 6,
    latencySecondsTotal: 7,
    latencyCountTotal: 8,
    tpotSecondsTotal: 9,
    tpotCountTotal: 10,
    decodeRoundsTotal: 11,
    prefixCacheQueriesTotal: 12,
    prefixCacheHitsTotal: 13,
    mtpDraftedTotal: 14,
    mtpAcceptedTotal: 15,
    deviceMemoryBytes: 16,
    deviceMemoryPeakBytes: 17,
    clientDisconnectionsTotal: 18,
    requestLatencySeconds: 19,
    prefillP95Seconds: 20,
    decodeP95Seconds: 21,
  };
  Object.assign(probe, fields);
  probe._fetch = async (url) => {
    if (String(url).endsWith("/metrics")) {
      const txt = "tensorfold:requests_running 1\ntensorfold:requests_waiting 0\n";
      return { ok: true, status: 200, text: async () => txt, json: async () => ({}) };
    }
    return notFound();
  };
  await probe._applyTensorFoldMetrics(2);
  for (const name of Object.keys(fields)) {
    assert.equal(probe[name], null, `${name} must be unknown, not the previous scrape`);
  }

  // A queue-only poll does not read them either: unknown, not stale.
  Object.assign(probe, fields);
  await probe._applyTensorFoldMetrics(undefined, true);
  assert.equal(probe.prefillSecondsTotal, null);
});

test("probe: TensorFold with cumulative counters in /health reads only the queue from /metrics", async () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  const seen = [];
  probe._fetch = async (url) => {
    const u = String(url);
    seen.push(u);
    if (u.endsWith("/slots")) return notFound();
    if (u.endsWith("/v1/models")) return jsonRes(CUDA_MODELS);
    if (u.endsWith("/health")) return jsonRes({ prompt_tokens_total: 10, completion_tokens_total: 20, busy: false });
    if (u.endsWith("/metrics")) {
      const txt = [
        "tensorfold:requests_running 9",
        "tensorfold:requests_waiting 2",
        "tensorfold:generation_tokens_total 999",
        "tensorfold:mtp_drafted_total 9",
        "tensorfold:mtp_accepted_total 9",
        "",
      ].join("\n");
      return { ok: true, status: 200, text: async () => txt, json: async () => ({}) };
    }
    return notFound();
  };
  const snap = await probe.probe();
  assert.equal(seen.some((u) => u.endsWith("/metrics")), true); // the queue needs this poll
  assert.equal(snap.requestsWaiting, 2); // the queue is /metrics-only for this /health shape
  assert.equal(snap.totalOutputTokens, 20); // /health totals stay authoritative (999 not applied)
});

test("_applyTensorFoldHealth: CUDA 0.6.0 KV pool tokens give the KV fill", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  // spark-1, TensorFold 0.6.0 CUDA, idle with 32 kept prompts.
  probe._applyTensorFoldHealth(
    {
      ok: true,
      backend: "tensorfold",
      busy: false,
      requests_running: 0,
      streams: { decoding: 0, prefilling: 0, max: 4, filling: 0, paused: 0 },
      pool_tokens: 2387968,
      pool_free_tokens: 2256896,
      kept_prompts: 32,
    },
    2
  );
  assert.equal(probe.kvCacheUsage, 0.0549); // 1 − 2256896 / 2387968
  assert.equal(probe.kvCacheGb, null); // no GB split from TensorFold
  assert.equal(probe.weightsGb, null);

  // No pool fields (MLX / older CUDA): unknown, not 0 %.
  probe._applyTensorFoldHealth({ ok: true, busy: false }, 2);
  assert.equal(probe.kvCacheUsage, null);
  // A null pool_free_tokens is missing, not a full pool.
  probe._applyTensorFoldHealth({ ok: true, pool_tokens: 1000, pool_free_tokens: null }, 2);
  assert.equal(probe.kvCacheUsage, null);
});

test("probe: tensorfold snapshot carries kvCacheUsage and null pool sizes", async () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/v1/models")) return jsonRes(CUDA_MODELS);
    if (u.endsWith("/health")) {
      return jsonRes({ ok: true, pool_tokens: 2387968, pool_free_tokens: 2256896 });
    }
    return notFound();
  };
  const snap = await probe.probe();
  assert.equal(snap.backend, "tensorfold");
  assert.equal(snap.kvCacheUsage, 0.0549);
  assert.equal(snap.kvCacheGb, null);
  assert.equal(snap.weightsGb, null);
});

test("_applyTensorFoldHealth: prefillActive follows streams.prefilling and the last finished rate is held", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  const h = (prompt, sec, prefilling) => ({
    prompt_tokens_total: prompt,
    completion_tokens_total: 10,
    prefill_seconds_total: sec,
    streams: { prefilling, decoding: 0, max: 8 },
  });
  probe._applyTensorFoldHealth(h(1000, 10, 0), 2); // seeds
  probe._applyTensorFoldHealth(h(3000, 12, 0), 2); // 2000 tokens in 2 s
  assert.equal(probe.prefillTps, 1000);
  assert.equal(probe.prefillActive, false);
  probe._applyTensorFoldHealth(h(3000, 12, 1), 2); // a new long prefill: totals do not move
  assert.equal(probe.prefillActive, true);
  assert.equal(probe.prefillTps, 1000); // held, not 0
  probe._tensorfoldLastPrefill.at -= 60_000;
  probe._applyTensorFoldHealth(h(3000, 12, 1), 2);
  assert.equal(probe.prefillTps, 0);
});

test("_applyTensorFoldMetrics: /metrics-only builds get decode tok/s from total + running tokens", async () => {
  // tensorfold-native (Zig engine): /health is only {"status": "ok"}, every counter is on /metrics.
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  let sample = { total: 1000, running: 0 };
  probe._fetch = async (url) => {
    if (!String(url).endsWith("/metrics")) return notFound();
    const txt = [
      `tensorfold:generation_tokens_total ${sample.total}`,
      `tensorfold:generation_tokens_running ${sample.running}`,
      "tensorfold:prompt_tokens_total 5000",
      `tensorfold:requests_running ${sample.running > 0 ? 1 : 0}`,
    ].join("\n");
    return { ok: true, status: 200, text: async () => txt };
  };

  // First sample seeds the baseline: a lifetime total is not a rate.
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.generationTps, 0);
  assert.equal(probe.totalOutputTokens, 1000);

  // A request is decoding; the finished total has not moved yet.
  sample = { total: 1000, running: 100 };
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.generationTps, 50);
  assert.equal(probe.slotsActive, 1);

  // It finishes: its 150 tokens move into the total, no spike from the handover.
  sample = { total: 1150, running: 0 };
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.generationTps, 25);
  assert.equal(probe.totalOutputTokens, 1150);

  // Idle again.
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.generationTps, 0);
});

test("_applyTensorFoldMetrics reads latency histograms and cache counters", async () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  const metrics = [
    'tensorfold:time_to_first_token_seconds_bucket{le="0.1"} 5',
    'tensorfold:time_to_first_token_seconds_bucket{le="0.2"} 10',
    'tensorfold:time_to_first_token_seconds_bucket{le="+Inf"} 10',
    "tensorfold:time_to_first_token_seconds_sum 1.5",
    "tensorfold:time_to_first_token_seconds_count 10",
    'tensorfold:request_latency_seconds_bucket{le="0.5"} 8',
    'tensorfold:request_latency_seconds_bucket{le="1"} 10',
    'tensorfold:request_latency_seconds_bucket{le="+Inf"} 10',
    "tensorfold:request_latency_seconds_count 10",
    'tensorfold:request_time_per_output_token_seconds_bucket{le="0.01"} 10',
    'tensorfold:request_time_per_output_token_seconds_bucket{le="+Inf"} 10',
    "tensorfold:request_time_per_output_token_seconds_count 10",
    "tensorfold:prefix_cache_queries_total 100",
    "tensorfold:prefix_cache_hits_total 25",
    "tensorfold:preemptions_total 3",
  ].join("\n");
  probe._fetch = async () => ({ ok: true, status: 200, text: async () => metrics });
  await probe._applyTensorFoldMetrics(2);

  assert.equal(probe.ttftP95Seconds, 0.19);
  assert.equal(probe.ttftSeconds, 0.15);
  assert.equal(probe.e2eP95Seconds, 0.875);
  assert.equal(probe.itlP95Seconds, 0.01);
  assert.equal(probe.prefixCacheHitRate, 0.25);
  assert.equal(probe.preemptionsTotal, 3);
});

test("_applyTensorFoldMetrics: prompt_tokens_cached_total feeds the token ledger", async () => {
  const lines = (extra) =>
    [
      "tensorfold:prompt_tokens_total 1000",
      "tensorfold:generation_tokens_total 100",
      ...extra,
    ].join("\n");

  const direct = metricsProbe(() => lines(["tensorfold:prompt_tokens_cached_total 640"]));
  await direct._applyTensorFoldMetrics(2);
  assert.equal(direct.totalPromptTokens, 1000);
  assert.equal(direct.totalCachedTokens, 640);

  // vLLM's hit counter carries the same split on builds that do not publish the
  // TensorFold name; use it only when the dedicated counter is absent.
  const fallback = metricsProbe(() =>
    lines([
      "tensorfold:prefix_cache_queries_total 1000",
      "tensorfold:prefix_cache_hits_total 250",
    ])
  );
  await fallback._applyTensorFoldMetrics(2);
  assert.equal(fallback.totalCachedTokens, 250);

  // The cached count belongs to this scrape's prompt total and cannot exceed it.
  const clamped = metricsProbe(() =>
    [
      "tensorfold:prompt_tokens_total 100",
      "tensorfold:generation_tokens_total 10",
      "tensorfold:prompt_tokens_cached_total 150",
    ].join("\n")
  );
  await clamped._applyTensorFoldMetrics(2);
  assert.equal(clamped.totalCachedTokens, 100);

  // No cached counter at all: keep whatever /health or an earlier scrape reported.
  const absent = metricsProbe(() => lines([]));
  await absent._applyTensorFoldMetrics(2);
  assert.equal(absent.totalCachedTokens, null);

  const kept = metricsProbe(() => lines([]));
  kept.totalCachedTokens = 321;
  await kept._applyTensorFoldMetrics(2);
  assert.equal(kept.totalCachedTokens, 321);

  // A queue-only poll reads no totals, so it must not clear the cached counter.
  const queueOnly = metricsProbe(() =>
    lines(["tensorfold:prompt_tokens_cached_total 640"])
  );
  queueOnly.totalCachedTokens = 42;
  await queueOnly._applyTensorFoldMetrics(undefined, true);
  assert.equal(queueOnly.totalCachedTokens, 42);
});

test("_applyTensorFoldMetrics: a prompt-cache-tier build reports its cached split", async () => {
  // A build whose prompt-cache tier comes from a recipe patch rather than from
  // upstream publishes prompt_cache_cached_tokens / prompt_cache_computed_tokens
  // and neither upstream name, so the ledger used to record no cached tokens at
  // all and Cost compare priced every prompt token as computed.
  const tier = metricsProbe(() =>
    [
      "tensorfold:prompt_tokens_total 532701765",
      "tensorfold:generation_tokens_total 1000",
      "tensorfold:prompt_cache_cached_tokens 519106560",
      "tensorfold:prompt_cache_computed_tokens 10564859",
    ].join("\n")
  );
  await tier._applyTensorFoldMetrics(2);
  assert.equal(tier.totalPromptTokens, 532701765);
  assert.equal(tier.totalCachedTokens, 519106560);

  // Upstream's own counter still wins where a build publishes both.
  const both = metricsProbe(() =>
    [
      "tensorfold:prompt_tokens_total 1000",
      "tensorfold:generation_tokens_total 100",
      "tensorfold:prompt_tokens_cached_total 700",
      "tensorfold:prompt_cache_cached_tokens 600",
    ].join("\n")
  );
  await both._applyTensorFoldMetrics(2);
  assert.equal(both.totalCachedTokens, 700);

  // The tier name is preferred over vLLM's hit counter, and still clamped to
  // this scrape's prompt total.
  const overPrompt = metricsProbe(() =>
    [
      "tensorfold:prompt_tokens_total 100",
      "tensorfold:generation_tokens_total 10",
      "tensorfold:prompt_cache_cached_tokens 150",
      "tensorfold:prefix_cache_hits_total 20",
    ].join("\n")
  );
  await overPrompt._applyTensorFoldMetrics(2);
  assert.equal(overPrompt.totalCachedTokens, 100);
});

test("_applyTensorFoldMetrics reads the TensorFold 1.1 KV occupancy ratio", async () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  probe._fetch = async () => ({
    ok: true,
    status: 200,
    text: async () =>
      [
        "tensorfold:requests_running 1",
        "tensorfold:requests_waiting 2",
        "tensorfold:kv_cache_usage_ratio 0.42",
      ].join("\n"),
  });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.kvCacheUsage, 0.42);
  assert.equal(probe.requestsWaiting, 2);
  assert.equal(probe.requestsRunning, 1);
});

test("_applyTensorFoldMetrics reads the pool from the shard math, not from the ratio", async () => {
  const probe = metricsProbe(() =>
    [
      'tensorfold:kv_cache_usage_ratio{pool="0"} 0',
      "tensorfold:kv_shard_parts 2",
      "tensorfold:kv_shard_part_rows 1050624",
      'tensorfold:kv_shard_part_free{part="0"} 792576',
      'tensorfold:kv_shard_part_free{part="1"} 641024',
      'tensorfold:kv_shard_part_kept_rows{part="0"} 258048',
      'tensorfold:kv_shard_part_kept_rows{part="1"} 409600',
    ].join("\n")
  );
  await probe._applyTensorFoldMetrics(2);
  // Capacity = 2 parts × 1,050,624 positions; free = both parts' unheld rows. On this
  // live idle reading kept prompt states held the other 667,648 rows while the
  // per-stream ratio read 0 — the ratio is no share of this pool.
  assert.equal(probe.kvCacheTokens, 2 * 1050624);
  assert.equal(probe.kvCacheTokensAvailable, 792576 + 641024);
  assert.equal(probe.kvCacheUsage, 0);
  assert.equal(probe.kvCacheUsageBasis, "stream");
  const snap = probe._getSnapshot();
  assert.equal(snap.kvCacheTokens, 2 * 1050624);
  assert.equal(snap.kvCacheTokensAvailable, 792576 + 641024);
  assert.equal(snap.kvCacheUsageBasis, "stream");
});

test("_applyTensorFoldMetrics keeps the pool unknown on a build without the shard series", async () => {
  const probe = metricsProbe(() => "tensorfold:kv_cache_usage_ratio 0.42\n");
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.kvCacheUsage, 0.42);
  assert.equal(probe.kvCacheTokens, null);
  assert.equal(probe.kvCacheTokensAvailable, null);
  // No pool to describe, so no basis either.
  assert.equal(probe.kvCacheUsageBasis, null);
});

test("_applyTensorFoldMetrics leaves the pool readings alone on a queue-only scrape", async () => {
  let txt = [
    "tensorfold:kv_shard_parts 2",
    "tensorfold:kv_shard_part_rows 1050624",
    "tensorfold:kv_shard_part_free 1433600",
  ].join("\n");
  const probe = metricsProbe(() => txt);
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.kvCacheTokens, 2101248);
  txt = "tensorfold:requests_waiting 3\n";
  await probe._applyTensorFoldMetrics(2, true);
  assert.equal(probe.requestsWaiting, 3);
  assert.equal(probe.kvCacheTokens, 2101248);
  assert.equal(probe.kvCacheTokensAvailable, 1433600);
  assert.equal(probe.kvCacheUsageBasis, "stream");
});

test("_applyTensorFoldMetrics clears kvCacheTokensAvailable on failed or non-TensorFold scrapes", async () => {
  let res = {
    ok: true,
    status: 200,
    text: async () => [
      "tensorfold:kv_shard_parts 2",
      "tensorfold:kv_shard_part_rows 1050624",
      "tensorfold:kv_shard_part_free 1433600",
    ].join("\n"),
  };
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  probe.backendType = "tensorfold";
  probe._fetch = async () => res;
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.kvCacheTokensAvailable, 1433600);

  // HTTP error returns early; free tokens must not linger as current.
  res = { ok: false, status: 503, text: async () => "" };
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.kvCacheTokensAvailable, null);
  assert.equal(probe._getSnapshot().kvCacheTokensAvailable, null);

  // Restore, then verify network failure and non-TensorFold responses clear it too.
  res = {
    ok: true,
    status: 200,
    text: async () => [
      "tensorfold:kv_shard_parts 2",
      "tensorfold:kv_shard_part_rows 1050624",
      "tensorfold:kv_shard_part_free 900000",
    ].join("\n"),
  };
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.kvCacheTokensAvailable, 900000);

  probe._fetch = async () => { throw new Error("ECONNREFUSED"); };
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.kvCacheTokensAvailable, null);

  probe._fetch = async () => res;
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.kvCacheTokensAvailable, 900000);

  res = { ok: true, status: 200, text: async () => "vllm:num_requests_running 1\n" };
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.kvCacheTokensAvailable, null);
});

test("_applyTensorFoldMetrics rejects a malformed shard math instead of guessing", async () => {
  const probe = metricsProbe(() =>
    [
      "tensorfold:kv_shard_parts 0",
      "tensorfold:kv_shard_part_rows 1050624",
      "tensorfold:kv_shard_part_free 100",
    ].join("\n")
  );
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.kvCacheTokens, null);
  assert.equal(probe.kvCacheTokensAvailable, null);
  assert.equal(probe.kvCacheUsageBasis, null);
});

test("_applyTensorFoldMetrics clamps free rows and does not multiply repeated per-part gauges", async () => {
  const probe = metricsProbe(() =>
    [
      'tensorfold:kv_shard_parts{part="0"} 2',
      'tensorfold:kv_shard_parts{part="1"} 2',
      'tensorfold:kv_shard_part_rows{part="0"} 10',
      'tensorfold:kv_shard_part_rows{part="1"} 10',
      'tensorfold:kv_shard_part_free{part="0"} 15',
      'tensorfold:kv_shard_part_free{part="1"} 15',
    ].join("\n")
  );
  await probe._applyTensorFoldMetrics(2);
  // A per-part export repeats the same config: max keeps one pool's capacity (2 × 10)
  // instead of multiplying it by the part count, and free rows clamp to it.
  assert.equal(probe.kvCacheTokens, 20);
  assert.equal(probe.kvCacheTokensAvailable, 20);
});

for (const [name, buckets, sum] of [
  ["missing infinite bucket", [["0.1", 10]], 1],
  ["mismatched infinite count", [["0.1", 10], ["+Inf", 0]], 1],
  ["decreasing cumulative counts", [["0.1", 10], ["0.2", 5], ["+Inf", 10]], 1],
  ["negative count", [["0.1", -1], ["+Inf", 10]], 1],
  ["negative boundary", [["-1", 10], ["+Inf", 10]], 1],
  ["negative latency sum", [["0.1", 10], ["+Inf", 10]], -1],
]) {
  test(`TensorFold rejects ${name}`, async () => {
    const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
    const text = buckets.map(([le, count]) => `tensorfold:time_to_first_token_seconds_bucket{le="${le}"} ${count}`).join("\n") +
      `\ntensorfold:time_to_first_token_seconds_count 10\ntensorfold:time_to_first_token_seconds_sum ${sum}`;
    probe._fetch = async () => ({ ok: true, status: 200, text: async () => text });
    await probe._applyTensorFoldMetrics(2);
    if (sum < 0) assert.equal(probe.ttftSeconds, null);
    else assert.equal(probe.ttftP95Seconds, null);
  });
}

test("TensorFold aggregates valid histogram labels and leaves infinite-tail percentiles unknown", async () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  let finite = 5;
  probe._fetch = async () => ({ ok: true, status: 200, text: async () => [
    ...["a", "b"].flatMap((model) => [
      `tensorfold:time_to_first_token_seconds_bucket{model="${model}",le="0.1"} ${finite}`,
      `tensorfold:time_to_first_token_seconds_bucket{model="${model}",le="+Inf"} 5`,
      `tensorfold:time_to_first_token_seconds_count{model="${model}"} 5`,
    ]),
  ].join("\n") });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.ttftP95Seconds, 0.095);
  finite = 1;
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.ttftP95Seconds, null);
});

/** Build a `tensorfold:*` Prometheus payload for the /metrics applier. */
function tfMetrics(o) {
  const { gen, running = 0, prompt = 0, reqRunning = 0, reqWaiting = 0, tpotCount = null, tpotSum = null } = o;
  const lines = [
    `tensorfold:generation_tokens_total ${gen}`,
    `tensorfold:generation_tokens_running ${running}`,
    `tensorfold:prompt_tokens_total ${prompt}`,
    `tensorfold:requests_running ${reqRunning}`,
    `tensorfold:requests_waiting ${reqWaiting}`,
  ];
  if (tpotCount != null) lines.push(`tensorfold:request_time_per_output_token_seconds_count ${tpotCount}`);
  if (tpotSum != null) lines.push(`tensorfold:request_time_per_output_token_seconds_sum ${tpotSum}`);
  if (o.prefillSum != null) lines.push(`tensorfold:request_prefill_seconds_sum ${o.prefillSum}`);
  if (o.prefillCount != null) lines.push(`tensorfold:request_prefill_seconds_count ${o.prefillCount}`);
  if (o.numRunning != null) lines.push(`tensorfold:num_requests_running ${o.numRunning}`);
  // A number = one fleet-wide gauge; an array = one gauge per pool/stream (#330).
  if (typeof o.kv === "number") lines.push(`tensorfold:kv_cache_usage_ratio ${o.kv}`);
  else if (Array.isArray(o.kv)) {
    o.kv.forEach((v, i) => lines.push(`tensorfold:kv_cache_usage_ratio{pool="${i}"} ${v}`));
  }
  return lines.join("\n") + "\n";
}

function metricsProbe(txtFn) {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe.backendType = "tensorfold";
  probe._fetch = async (url) =>
    String(url).endsWith("/metrics")
      ? { ok: true, status: 200, json: async () => ({}), text: async () => txtFn() }
      : notFound();
  return probe;
}

test("_applyTensorFoldMetrics: TPOT histogram window gives per-stream decode tok/s", async () => {
  let txt = tfMetrics({ gen: 1000, tpotCount: 100, tpotSum: 5 });
  const probe = metricsProbe(() => txt);
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.perStreamTps, null); // the first sample only seeds the baseline
  txt = tfMetrics({ gen: 1200, tpotCount: 150, tpotSum: 7.5 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.generationTps, 100); // (1200 + 0) - (1000 + 0) over 2 s
  assert.equal(probe.perStreamTps, 20); // 50 finished tokens over 2.5 s of per-token time
});

test("_applyTensorFoldMetrics: per-stream holds while no request finishes (histogram freezes)", async () => {
  let txt = tfMetrics({ gen: 1000, running: 100, tpotCount: 100, tpotSum: 5 });
  const probe = metricsProbe(() => txt);
  await probe._applyTensorFoldMetrics(2);
  txt = tfMetrics({ gen: 1200, running: 300, tpotCount: 100, tpotSum: 5 });
  await probe._applyTensorFoldMetrics(2); // aggregate lives on generation_tokens_running
  assert.equal(probe.generationTps, 200);
  assert.equal(probe.perStreamTps, null); // nothing measured yet — honest null, not 0
  txt = tfMetrics({ gen: 1500, running: 300, tpotCount: 150, tpotSum: 7.5 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.perStreamTps, 20);
  txt = tfMetrics({ gen: 1600, running: 500, tpotCount: 150, tpotSum: 7.5 });
  await probe._applyTensorFoldMetrics(2); // no completion this window
  assert.equal(probe.perStreamTps, 20); // held, not flashed to 0
});

test("_applyTensorFoldMetrics: no histogram → aggregate ÷ running, null when idle", async () => {
  let txt = tfMetrics({ gen: 0, reqRunning: 2 });
  const probe = metricsProbe(() => txt);
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.perStreamTps, null);
  txt = tfMetrics({ gen: 100, running: 2, reqRunning: 2 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.generationTps, 51); // (100 + 2) / 2
  assert.equal(probe.perStreamTps, 25.5); // fallback: aggregate ÷ active streams
  txt = tfMetrics({ gen: 100, running: 0, reqRunning: 0 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.generationTps, 0);
  assert.equal(probe.perStreamTps, null); // idle with no measured rate → null again
});

test("_applyTensorFoldMetrics: queueOnly poll does not disturb the per-stream baseline", async () => {
  let txt = tfMetrics({ gen: 1000, tpotCount: 100, tpotSum: 5 });
  const probe = metricsProbe(() => txt);
  await probe._applyTensorFoldMetrics(2);
  txt = tfMetrics({ gen: 1200, tpotCount: 150, tpotSum: 7.5, reqWaiting: 3 });
  await probe._applyTensorFoldMetrics(undefined, true);
  assert.equal(probe.requestsWaiting, 3);
  assert.equal(probe.perStreamTps, null); // queueOnly never consumes the histogram window
  txt = tfMetrics({ gen: 1400, tpotCount: 200, tpotSum: 10 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.perStreamTps, 20); // 100 tokens / 5 s — measured from the FIRST sample, proving the queueOnly poll consumed nothing
});

test("snapshot: perStreamTps exposed, null by default", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  assert.equal(probe._defaultLlm().perStreamTps, null);
  probe.backendType = "tensorfold";
  let txt = tfMetrics({ gen: 1000, tpotCount: 100, tpotSum: 5 });
  probe._fetch = async (url) =>
    String(url).endsWith("/metrics")
      ? { ok: true, status: 200, json: async () => ({}), text: async () => txt }
      : notFound();
  await probe._applyTensorFoldMetrics(2);
  txt = tfMetrics({ gen: 1200, tpotCount: 150, tpotSum: 7.5 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe._getSnapshot().perStreamTps, 20);
});

test("_applyTensorFoldMetrics: running count has ONE source — aliases never sum", async () => {
  // Live TensorFold exports requests_running AND num_requests_running with the
  // same value; a naive reader that adds them reports 2 streams for 1.
  const txt = tfMetrics({ gen: 0, reqRunning: 1, numRunning: 1 });
  const probe = metricsProbe(() => txt);
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.requestsRunning, 1);
  assert.equal(probe.slotsActive, 1);
  // Canonical name absent → the alias is used, not ignored.
  const only = "tensorfold:num_requests_running 3\ntensorfold:num_requests_waiting 2\n";
  const p2 = metricsProbe(() => only);
  await p2._applyTensorFoldMetrics(2);
  assert.equal(p2.requestsRunning, 3);
  assert.equal(p2.requestsWaiting, 2);
});

function prefillTxt({ prompt, prefillSum, prefillCount, gen = 0, running = 0, reqRunning = 0, genRunning = 0 }) {
  return tfMetrics({ gen, running, prompt, reqRunning, tpotCount: 1, tpotSum: 1, prefillSum, prefillCount }) +
    `tensorfold:generation_tokens_running ${genRunning}\n`;
}

test("_applyTensorFoldMetrics: prefill measured only at completion; held while frozen; prefillActive live", async () => {
  // Mirrors the captured live session: a 98,854-token prompt computing for
  // 35.14 s during which EVERY counter is frozen, then one completion poll.
  let txt = prefillTxt({ prompt: 50000, prefillSum: 100, prefillCount: 5, genRunning: 0 });
  const probe = metricsProbe(() => txt);
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.perStreamPrefillTps, null); // first sample seeds only

  // Mid-prefill: request open, nothing produced yet.
  txt = prefillTxt({ prompt: 50000, prefillSum: 100, prefillCount: 5, reqRunning: 1, genRunning: 0 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.prefillActive, true);
  assert.equal(probe.perStreamPrefillTps, null); // honest null, no invented rate

  // Decode started: the prefill indicator must go away.
  txt = prefillTxt({ prompt: 50000, prefillSum: 100, prefillCount: 5, reqRunning: 1, genRunning: 40 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.prefillActive, false);

  // Completion poll: prompt +98,854 over +35.14 prefill-seconds → ≈2,813 tok/s.
  txt = prefillTxt({ prompt: 148854, prefillSum: 135.14, prefillCount: 6 });
  await probe._applyTensorFoldMetrics(2);
  assert.ok(Math.abs(probe.prefillTps - 98854 / 35.14) < 0.02, `prefillTps=${probe.prefillTps}`);
  assert.equal(probe.perStreamPrefillTps, probe.prefillTps);

  // Idle polls zero prefillTps via the counterless /health; the applier must
  // re-state the held rate while nothing new finished.
  probe.prefillTps = 0; // simulate _applyExl3Health's zeroing between polls
  txt = prefillTxt({ prompt: 148854, prefillSum: 135.14, prefillCount: 6 });
  await probe._applyTensorFoldMetrics(2);
  assert.ok(probe.prefillTps > 0); // held, not 0
});

test("_applyTensorFoldMetrics: prefill counter reset re-seeds without inventing a rate", async () => {
  let txt = prefillTxt({ prompt: 10000, prefillSum: 4, prefillCount: 2 });
  const probe = metricsProbe(() => txt);
  await probe._applyTensorFoldMetrics(2);
  txt = prefillTxt({ prompt: 11000, prefillSum: 4.5, prefillCount: 3 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.perStreamPrefillTps, 2000); // 1000 / 0.5
  // Server restarts: totals drop below the baseline.
  txt = prefillTxt({ prompt: 100, prefillSum: 0.1, prefillCount: 1 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.perStreamPrefillTps, 2000); // held while the new baseline accrues
  txt = prefillTxt({ prompt: 1100, prefillSum: 0.6, prefillCount: 2 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.perStreamPrefillTps, 2000); // 1000 / 0.5 again — re-seeded correctly
});

test("_applyTensorFoldMetrics: no prefill histogram → perStreamPrefillTps stays null; dtSec-less (live-rate) poll writes nothing", async () => {
  const probe = metricsProbe(() =>
    `tensorfold:prompt_tokens_total 1000\ntensorfold:generation_tokens_total 5\ntensorfold:requests_running 0\n`);
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.perStreamPrefillTps, null);
  assert.equal(probe.prefillTps, 0);
  // hasLiveDecode caller passes dtSec=undefined: prefill must not be touched.
  const p2 = metricsProbe(() => prefillTxt({ prompt: 20000, prefillSum: 10, prefillCount: 1 }));
  await p2._applyTensorFoldMetrics(undefined);
  assert.equal(p2.perStreamPrefillTps, null);
});

test("_applyTensorFoldMetrics: noise/cache-style prefill windows are rejected; hold expires", async () => {
  // Ground-truth-style valid window first: 2000 tokens over 0.8 s = 2500 tok/s.
  let txt = prefillTxt({ prompt: 10000, prefillSum: 10, prefillCount: 1 });
  const probe = metricsProbe(() => txt);
  await probe._applyTensorFoldMetrics(2);
  txt = prefillTxt({ prompt: 12000, prefillSum: 10.8, prefillCount: 2 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.perStreamPrefillTps, 2500);

  // Tiny-prompt completion: 60 tokens in 0.4 ms → 150k tok/s. Physically
  // impossible (observed live as 109k-313k); the window must be REJECTED and
  // the last valid rate held.
  txt = prefillTxt({ prompt: 12060, prefillSum: 10.8004, prefillCount: 3 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.perStreamPrefillTps, 2500); // held, not 150000
  assert.equal(probe.prefillTps, 2500);

  // Expired hold behaves like upstream's /health path: no rate after 20 s of
  // nothing valid.
  probe._tensorfoldPrefillMeasuredAt = Date.now() - 21_000;
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.perStreamPrefillTps, null);
  assert.equal(probe.prefillTps, 0);


});

test("_applyTensorFoldMetrics: toy-sized prompt windows never set the tile", async () => {
  // A showcase-sized 12-token prompt measured over 0.11 s would "compute" at
  // ~109 tok/s. Below 50 prompt tokens the window is noise; hold instead.
  let txt = prefillTxt({ prompt: 10000, prefillSum: 10, prefillCount: 1 });
  const probe = metricsProbe(() => txt);
  await probe._applyTensorFoldMetrics(2);
  txt = prefillTxt({ prompt: 12000, prefillSum: 10.8, prefillCount: 2 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.perStreamPrefillTps, 2500);
  txt = prefillTxt({ prompt: 12012, prefillSum: 10.91, prefillCount: 3 }); // 12 tokens / 0.11 s
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.perStreamPrefillTps, 2500); // held, not 109
});

test("_applyTensorFoldMetrics: effective prefill can exceed one host's cold-compute rate", async () => {
  let txt = prefillTxt({ prompt: 10000, prefillSum: 10, prefillCount: 1 });
  const probe = metricsProbe(() => txt);
  await probe._applyTensorFoldMetrics(2);
  txt = prefillTxt({ prompt: 13000, prefillSum: 10.1, prefillCount: 2 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.perStreamPrefillTps, 30000);
  assert.equal(probe.prefillTps, 30000);
});

// ── Prefill split and slot count on a /metrics-only build (health is just {"status": "ok"}) ──

/** A scrape with the prefill histogram and the cached-prompt counter, as the Spark's TensorFold 1.1 publishes them. */
function splitTxt({ prompt, cached, prefillSum, prefillCount, reqRunning = 0, cachedName = "prompt_tokens_cached_total" }) {
  return prefillTxt({ prompt, prefillSum, prefillCount, reqRunning }) +
    (cached == null ? "" : `tensorfold:${cachedName} ${cached}\n`);
}

test("_applyTensorFoldMetrics: the cached prompt counter is read by name in precedence order and clamped to the prompt", async () => {
  const read = async (lines) => {
    const probe = metricsProbe(() => lines.join("\n"));
    await probe._applyTensorFoldMetrics(2);
    return probe.totalCachedTokens;
  };
  assert.equal(await read(["tensorfold:prompt_tokens_total 1000", "tensorfold:generation_tokens_total 1",
    "tensorfold:prompt_tokens_cached_total 700", "tensorfold:prompt_cache_cached_tokens 600",
    "tensorfold:prefix_cache_hits_total 500"]), 700);
  // A build whose cache tier comes from a recipe patch publishes only its own name.
  assert.equal(await read(["tensorfold:prompt_tokens_total 1000", "tensorfold:generation_tokens_total 1",
    "tensorfold:prompt_cache_cached_tokens 600", "tensorfold:prefix_cache_hits_total 500"]), 600);
  assert.equal(await read(["tensorfold:prompt_tokens_total 1000", "tensorfold:generation_tokens_total 1",
    "tensorfold:prefix_cache_hits_total 500"]), 500);
  assert.equal(await read(["tensorfold:prompt_tokens_total 100", "tensorfold:generation_tokens_total 1",
    "tensorfold:prompt_tokens_cached_total 150"]), 100); // never above the prompt it belongs to
  assert.equal(await read(["tensorfold:prompt_tokens_total 100", "tensorfold:generation_tokens_total 1"]), null);
});

test("_applyTensorFoldMetrics: prefill counts computed tokens only, the cached share is its own rate", async () => {
  // Window of two finished requests: 52,000 prompt tokens, 50,150 of them restored from the
  // prompt cache, 1.6 s of prefill time. Counting every prompt token would read 32,500 tok/s.
  let txt = splitTxt({ prompt: 1_000_000, cached: 950_000, prefillSum: 100, prefillCount: 10 });
  const probe = metricsProbe(() => txt);
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.prefillTps, 0); // the first sample only seeds the baseline
  txt = splitTxt({ prompt: 1_052_000, cached: 1_000_150, prefillSum: 101.6, prefillCount: 12 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.uncachedPrefillTps, 1156.25); // 1,850 computed tokens / 1.6 s
  assert.equal(probe.prefillTps, 1156.25);
  assert.equal(probe.cachedPrefillTps, 31343.75); // 50,150 restored tokens / 1.6 s
  assert.equal(probe.perStreamPrefillTps, null); // no "effective, incl. cached" figure beside the split
  assert.equal(probe.totalCachedTokens, 1_000_150);
  const snap = probe._getSnapshot();
  assert.equal(snap.prefillTps, 1156.25);
  assert.equal(snap.cachedPrefillTps, 31343.75);
  assert.equal(snap.uncachedPrefillTps, 1156.25);
});

test("_applyTensorFoldMetrics: prefill rates are totals over the last minute, so one cache-restoring request does not swing them", async () => {
  let txt = splitTxt({ prompt: 1_000_000, cached: 950_000, prefillSum: 100, prefillCount: 10 });
  const probe = metricsProbe(() => txt);
  await probe._applyTensorFoldMetrics(2);
  txt = splitTxt({ prompt: 1_020_000, cached: 968_000, prefillSum: 102, prefillCount: 11 }); // 2,000 computed in 2 s
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.uncachedPrefillTps, 1000);
  assert.equal(probe.cachedPrefillTps, 9000);
  // A request that restored 29,970 cached tokens and computed 30 spent 2 s in prefill: alone it would read 15 tok/s.
  txt = splitTxt({ prompt: 1_050_000, cached: 997_970, prefillSum: 104, prefillCount: 12 });
  probe.prefillTps = 0; // _applyExl3Health zeroes it between polls
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.uncachedPrefillTps, 507.5); // (2,000 + 30) computed / (2 + 2) s
  assert.equal(probe.cachedPrefillTps, 11992.5); // (18,000 + 29,970) restored / 4 s
  assert.equal(probe.prefillTps, 507.5);
  // Nothing finished for a minute: both rates fall to 0.
  for (const w of probe._tensorfoldPrefillWindow) w.at -= 61_000;
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.uncachedPrefillTps, 0);
  assert.equal(probe.cachedPrefillTps, 0);
  assert.equal(probe.prefillTps, 0);
});

test("_applyTensorFoldMetrics: a cached counter with no earlier value, or one that went back, never turns cached tokens into computed ones", async () => {
  // The counter shows up after the prefill baseline exists: that window cannot be split.
  let txt = splitTxt({ prompt: 1_000_000, cached: null, prefillSum: 100, prefillCount: 10 });
  const probe = metricsProbe(() => txt);
  await probe._applyTensorFoldMetrics(2);
  txt = splitTxt({ prompt: 1_052_000, cached: 1_000_150, prefillSum: 101.6, prefillCount: 12 });
  await probe._applyTensorFoldMetrics(2);
  // That window cannot be split and no earlier one can be either, so the split is unknown.
  // A measured 0 here would claim the engine was observed prefilling nothing.
  assert.equal(probe.uncachedPrefillTps, null);
  assert.equal(probe.cachedPrefillTps, null);
  // From the next window on it is split.
  txt = splitTxt({ prompt: 1_104_000, cached: 1_050_300, prefillSum: 103.2, prefillCount: 14 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.uncachedPrefillTps, 1156.25);
  // The counter alone goes back (a bad scrape): that window is skipped, the minute's rate stays.
  txt = splitTxt({ prompt: 1_156_000, cached: 1_000_000, prefillSum: 104.8, prefillCount: 16 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.uncachedPrefillTps, 1156.25); // not 32,500
});

test("_applyTensorFoldMetrics: an idle engine's split is unknown until a request has finished", async () => {
  // An engine that publishes both counters but has served nothing yet. The split has no window
  // to divide by, so it must stay unknown: a 0 would be charted and summarised as an observed
  // cached/computed prefill rate for a minute in which nothing was ever measured.
  let txt = splitTxt({ prompt: 1_000_000, cached: 950_000, prefillSum: 100, prefillCount: 10 });
  const probe = metricsProbe(() => txt);
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.cachedPrefillTps, null);
  assert.equal(probe.uncachedPrefillTps, null);
  // Nothing finishes: still unknown, not zero.
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.cachedPrefillTps, null);
  assert.equal(probe.uncachedPrefillTps, null);
  // Once a request finishes the split is measured, and a later idle minute is a real zero.
  txt = splitTxt({ prompt: 1_052_000, cached: 1_000_000, prefillSum: 101.6, prefillCount: 12 });
  await probe._applyTensorFoldMetrics(2);
  assert.ok(probe.uncachedPrefillTps > 0, `expected a measured rate, got ${probe.uncachedPrefillTps}`);
});

test("_applyTensorFoldMetrics: a build with no cached counter keeps the effective per-request rate and no split", async () => {
  let txt = prefillTxt({ prompt: 10000, prefillSum: 10, prefillCount: 1 });
  const probe = metricsProbe(() => txt);
  await probe._applyTensorFoldMetrics(2);
  txt = prefillTxt({ prompt: 13000, prefillSum: 10.1, prefillCount: 2 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.perStreamPrefillTps, 30000);
  assert.equal(probe.cachedPrefillTps, null);
  assert.equal(probe.uncachedPrefillTps, null);
});

test("TensorFold with no published stream count: running streams are shown, no total is invented", async () => {
  // The Spark's engine: /health is {"status": "ok"}, /metrics and /v1/models carry no stream count.
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/slots")) return notFound();
    if (u.endsWith("/v1/models")) return jsonRes({ object: "list", data: [{ id: "worker", owned_by: "tensorfold" }] });
    if (u.endsWith("/health")) return jsonRes({ status: "ok" });
    if (u.endsWith("/metrics")) {
      return { ok: true, status: 200, json: async () => ({}), text: async () =>
        tfMetrics({ gen: 1000, reqRunning: 3, reqWaiting: 1 }) };
    }
    return notFound();
  };
  const snap = await probe.probe();
  assert.equal(snap.backend, "tensorfold");
  assert.equal(snap.slotsActive, 3); // tensorfold:requests_running
  assert.equal(snap.requestsRunning, 3);
  assert.equal(snap.requestsWaiting, 1);
  assert.equal(snap.slotsTotal, 0); // was 1 (an EXL3 server's one slot)
});

test("_applyTensorFoldHealth: a stream count the build does publish still sizes the slots", () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe._applyTensorFoldHealth({ streams: { max: 4, decoding: 1 } }, 2);
  assert.equal(probe.slotsTotal, 4);
  probe._applyTensorFoldHealth({ max_batch_size: 8 }, 2);
  assert.equal(probe.slotsTotal, 8);
  probe._applyTensorFoldHealth({ status: "ok" }, 2);
  assert.equal(probe.slotsTotal, 0);
});

test("_applyTensorFoldMetrics: per-pool KV ratios report the worst lane, not their sum", async () => {
  // Six lanes at 12/12/28/39/3/29% fill: summing the 0–1 ratios gives 1.23 → clamped
  // to 100%, which reads as "about to flood" while every lane has headroom (#330).
  const probe = metricsProbe(() =>
    tfMetrics({
      gen: 1000,
      kv: [0.116938, 0.116009, 0.282726, 0.38793, 0.033216, 0.289427],
    })
  );
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.kvCacheUsage, 0.38793);
});

test("_applyTensorFoldMetrics: exposes distinct current KV streams (with or without timestamps) and clears unavailable details", async () => {
  let body = tfMetrics({ gen: 1000 }) + [
    'tensorfold:kv_cache_usage_ratio{pool="9",device="a"} 0.39 1730000000000',
    'tensorfold:kv_cache_usage_ratio{device="b",pool="2"} 0',
    'tensorfold:kv_cache_usage_ratio{pool="4"} -1',
    'tensorfold:kv_cache_usage_ratio{pool="7"} NaN',
  ].join("\n");
  const probe = metricsProbe(() => body);
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.kvCacheUsage, 0.39);
  assert.deepEqual(probe._getSnapshot().kvPoolUsage, [{ pool: "2", ratio: 0 }, { pool: "9", ratio: 0.39 }]);

  await probe._applyTensorFoldMetrics(2, true);
  assert.equal(probe._getSnapshot().kvPoolUsage, null);

  await probe._applyTensorFoldMetrics(2);
  assert.ok(probe._getSnapshot().kvPoolUsage);
  probe._fetch = async () => ({ ok: false, status: 503 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe._getSnapshot().kvPoolUsage, null);

  probe._fetch = async () => ({ ok: true, text: async () => body });

  body = tfMetrics({ gen: 1000, kv: 0.42 });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.kvCacheUsage, 0.42);
  assert.equal(probe.kvPoolUsage, null);
});

test("_applyTensorFoldMetrics: a single fleet-wide KV ratio is unchanged", async () => {
  const probe = metricsProbe(() => tfMetrics({ gen: 1000, kv: 0.42 }));
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.kvCacheUsage, 0.42);
});

// ─── live.cache group (zig/src/core/lanes/cache.zig) ───────────────────────

const EPOCH = "1793692800123456789";
const OBSERVED_NS = 1793692800123456789;

/** A consistent observation of the production defaults' shape. */
function cacheGroup(overrides = {}) {
  return {
    schema_version: 1,
    engine_epoch: EPOCH,
    observed_unix_ns: OBSERVED_NS,
    consistent: true,
    context_limit_positions: 1048576,
    stream_capacity: 16,
    pool: {
      capacity_positions: 8388608,
      active_reserved_positions: 1048576,
      retained_prefix_positions: 2097152,
      retained_growth_positions: 524288,
      unclaimed_positions: 4718592,
      valid_states: 7,
      invalidations_total: 3,
      placement_blocks_total: 11,
    },
    prompt_state: {
      enabled: true,
      budget_bytes: 536870912,
      held_bytes: 268435456,
      spare_bytes: 268435456,
      entries: 7,
      hits_total: 120,
      misses_total: 30,
      evictions_total: 4,
      refusals_total: 1,
      failures_total: 3,
      failures_keep_total: 1,
      failures_restore_total: 1,
      failures_peer_forget_total: 1,
    },
    ...overrides,
  };
}

test("cache: a consistent group passes through with its four disjoint categories", () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  probe._applyTensorFoldCache(cacheGroup());
  const c = probe.cache;
  assert.equal(c.status, "full");
  assert.equal(c.schemaVersion, 1);
  assert.equal(c.engineEpoch, EPOCH);
  assert.equal(c.observedAt, Math.round(OBSERVED_NS / 1e6));
  assert.equal(c.contextLimitPositions, 1048576);
  assert.equal(c.streamCapacity, 16);
  assert.equal(c.pool.capacityPositions, 8388608);
  const spans = [
    c.pool.activeReservedPositions,
    c.pool.retainedPrefixPositions,
    c.pool.retainedGrowthPositions,
    c.pool.unclaimedPositions,
  ];
  assert.equal(spans.reduce((a, b) => a + b, 0), c.pool.capacityPositions);
  assert.equal(c.promptState.failuresKeepTotal, 1);
  assert.equal(probe._getSnapshot().cache, c);
});

test("cache: an engine without the group is unavailable, never a measured zero", () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  probe.kvCacheUsage = 0.204385; // the old per-stream ratio must not leak in
  probe._applyTensorFoldCache(undefined);
  assert.equal(probe.cache.status, "unavailable");
  assert.equal(probe.cache.pool, undefined);
  assert.equal(probe.cache.promptState, undefined);
  assert.match(probe.cache.reason, /no cache group/);
});

test("cache: consistent=false carries no values", () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  probe._applyTensorFoldCache(cacheGroup({ consistent: false }));
  assert.equal(probe.cache.status, "inconsistent");
  assert.equal(probe.cache.pool, null);
  assert.equal(probe.cache.promptState, null);
  assert.equal(probe.cache.engineEpoch, EPOCH);
});

test("cache: categories that do not sum to the capacity are inconsistent, not partial", () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  const group = cacheGroup();
  group.pool.unclaimed_positions = 4718591;
  probe._applyTensorFoldCache(group);
  assert.equal(probe.cache.status, "inconsistent");
  assert.equal(probe.cache.pool, null);
  assert.match(probe.cache.reason, /sum/);
});

test("cache: a disabled store is partial and keeps enabled=false distinct from absent", () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  const group = cacheGroup();
  group.prompt_state = { ...group.prompt_state, enabled: false };
  probe._applyTensorFoldCache(group);
  assert.equal(probe.cache.status, "partial");
  assert.equal(probe.cache.promptState.enabled, false);
  assert.deepEqual(probe.cache.missing, ["prompt_state"]);
  assert.equal(probe.cache.pool.capacityPositions, 8388608);
});

test("cache: storage over budget and unknown schemas are refused", () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  const group = cacheGroup();
  group.prompt_state.held_bytes = group.prompt_state.budget_bytes + 1;
  probe._applyTensorFoldCache(group);
  assert.equal(probe.cache.status, "inconsistent");
  assert.equal(probe.cache.promptState, null);

  probe._applyTensorFoldCache(cacheGroup({ schema_version: 2 }));
  assert.equal(probe.cache.status, "unsupported");
  assert.equal(probe.cache.schemaVersion, 2);
});

test("cache: a window spanning an engine restart claims no reuse share", () => {
  // 900k of a million prompt tokens were served from the prefix cache before the restart; the new
  // process has its own counters. Carried over, the panel would show 90% reuse for a cold engine.
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  probe._applyTensorFoldHealth(
    { status: "ok", prompt_tokens_total: 1_000_000, completion_tokens_total: 900_000, cached_tokens_total: 900_000 },
    2
  );
  probe._applyTensorFoldCache(cacheGroup());
  assert.equal(probe.totalCachedTokens, 900_000);
  const reuse = () => probe.totalCachedTokens / probe.totalPromptTokens;

  // The same engine on the next poll: nothing is dropped.
  probe._applyTensorFoldCache(cacheGroup());
  assert.equal(reuse(), 0.9);

  // A new epoch: the cached total belonged to a process that is gone.
  probe._applyTensorFoldCache(cacheGroup({ engine_epoch: "1793692800999999999" }));
  assert.equal(probe.totalCachedTokens, null);
  assert.equal(probe.prefixCacheHitRate, null);
  assert.equal(probe.cache.engineEpoch, "1793692800999999999");

  // A transient failed read is not a restart: the epoch and the reuse inputs survive it.
  probe._applyTensorFoldCache(cacheGroup({ engine_epoch: "1793692800999999999" }));
  probe._applyTensorFoldHealth({ status: "ok", prompt_tokens_total: 2_000, cached_tokens_total: 100 }, 2);
  probe._applyTensorFoldCache(null);
  assert.equal(probe.cache.status, "unavailable");
  probe._applyTensorFoldCache(cacheGroup({ engine_epoch: "1793692800999999999" }));
  assert.equal(probe.totalCachedTokens, 100);
});

test("cache: a failed health read clears the previous observation", () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  probe._applyTensorFoldCache(cacheGroup());
  assert.equal(probe.cache.status, "full");
  probe._applyTensorFoldHealth(null, 2);
  assert.equal(probe.cache, null);
});

/** TensorFold probe whose /metrics body the test controls; null means the scrape fails. */
function progressProbe() {
  let metrics = null;
  let health = { status: "ok" };
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8888);
  probe.backendType = "tensorfold";
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/v1/models")) return jsonRes(CUDA_MODELS);
    if (u.endsWith("/health")) {
      return health == null ? { ok: false, status: 500, json: async () => ({}) } : jsonRes(health);
    }
    if (u.endsWith("/metrics")) {
      if (metrics == null) return { ok: false, status: 500, text: async () => "" };
      return { ok: true, status: 200, text: async () => metrics };
    }
    return notFound();
  };
  return {
    probe,
    setMetrics: (lines) => { metrics = lines == null ? null : lines.join("\n"); },
    setHealth: (value) => { health = value; },
    poll: async () => {
      probe.lastProbeTime = Date.now() - 2000;
      return probe._probeOpenAICompatible();
    },
  };
}

test("TensorFold /metrics exposes live prefill and generation position gauges", async () => {
  const f = progressProbe();
  f.setMetrics([
    "tensorfold:generation_tokens_total 1000",
    "tensorfold:generation_tokens_running 0",
    "tensorfold:prompt_tokens_total 5000",
    "tensorfold:prefill_progress_tokens 0",
  ]);
  let snap = await f.poll();
  assert.equal(snap.prefillProgressTokens, 0);
  assert.equal(snap.generationProgressTokens, 1000);

  // A long prefill advances the live gauge while the completed counters stay frozen.
  f.setMetrics([
    "tensorfold:generation_tokens_total 1000",
    "tensorfold:generation_tokens_running 0",
    "tensorfold:prompt_tokens_total 5000",
    "tensorfold:prefill_progress_tokens 2048",
  ]);
  snap = await f.poll();
  assert.equal(snap.prefillProgressTokens, 2048);
  assert.equal(snap.totalPromptTokens, 5000);
  assert.equal(snap.generationProgressTokens, 1000);

  // Decode in flight: the generation position includes the running tokens.
  f.setMetrics([
    "tensorfold:generation_tokens_total 1000",
    "tensorfold:generation_tokens_running 150",
    "tensorfold:prompt_tokens_total 5000",
    "tensorfold:prefill_progress_tokens 2048",
  ]);
  snap = await f.poll();
  assert.equal(snap.generationProgressTokens, 1150);
});

test("TensorFold position gauges report the new raw value after a counter reset", async () => {
  const f = progressProbe();
  f.setMetrics([
    "tensorfold:generation_tokens_total 1000",
    "tensorfold:generation_tokens_running 0",
    "tensorfold:prompt_tokens_total 5000",
    "tensorfold:prefill_progress_tokens 2048",
  ]);
  let snap = await f.poll();
  assert.equal(snap.prefillProgressTokens, 2048);
  assert.equal(snap.generationProgressTokens, 1000);

  // The engine restarted: the gauges follow the reset counters, not the old position.
  f.setMetrics([
    "tensorfold:generation_tokens_total 0",
    "tensorfold:generation_tokens_running 0",
    "tensorfold:prompt_tokens_total 0",
    "tensorfold:prefill_progress_tokens 0",
  ]);
  snap = await f.poll();
  assert.equal(snap.prefillProgressTokens, 0);
  assert.equal(snap.generationProgressTokens, 0);
});

test("TensorFold position gauges are null when the raw gauge is missing or invalid", async () => {
  const f = progressProbe();
  f.setMetrics([
    "tensorfold:generation_tokens_total 1000",
    "tensorfold:generation_tokens_running 0",
    "tensorfold:prompt_tokens_total 5000",
    "tensorfold:prefill_progress_tokens 2048",
  ]);
  let snap = await f.poll();
  assert.equal(snap.prefillProgressTokens, 2048);
  assert.equal(snap.generationProgressTokens, 1000);

  // Missing prefill gauge: unknown, never the previous position.
  f.setMetrics([
    "tensorfold:generation_tokens_total 10",
    "tensorfold:generation_tokens_running 0",
    "tensorfold:prompt_tokens_total 10",
  ]);
  snap = await f.poll();
  assert.equal(snap.prefillProgressTokens, null);
  assert.equal(snap.generationProgressTokens, 10);

  // Missing running count: the generation position is unknown, not the completed total.
  f.setMetrics([
    "tensorfold:generation_tokens_total 10",
    "tensorfold:prompt_tokens_total 10",
    "tensorfold:prefill_progress_tokens 512",
  ]);
  snap = await f.poll();
  assert.equal(snap.prefillProgressTokens, 512);
  assert.equal(snap.generationProgressTokens, null);

  // Invalid (negative) gauges: unknown.
  f.setMetrics([
    "tensorfold:generation_tokens_total 10",
    "tensorfold:generation_tokens_running -5",
    "tensorfold:prompt_tokens_total 10",
    "tensorfold:prefill_progress_tokens -1",
  ]);
  snap = await f.poll();
  assert.equal(snap.prefillProgressTokens, null);
  assert.equal(snap.generationProgressTokens, null);

  // A failed scrape must not keep claiming the last measured position.
  f.setMetrics(null);
  snap = await f.poll();
  assert.equal(snap.prefillProgressTokens, null);
  assert.equal(snap.generationProgressTokens, null);

  // A failed /health poll is not a measurement either.
  f.setMetrics([
    "tensorfold:generation_tokens_total 10",
    "tensorfold:generation_tokens_running 0",
    "tensorfold:prompt_tokens_total 10",
    "tensorfold:prefill_progress_tokens 512",
  ]);
  snap = await f.poll();
  assert.equal(snap.prefillProgressTokens, 512);
  f.setHealth(null);
  snap = await f.poll();
  assert.equal(snap.prefillProgressTokens, null);
  assert.equal(snap.generationProgressTokens, null);
});

test("TensorFold queue-only /metrics scrape reports the position gauges as unknown", async () => {
  const f = progressProbe();
  f.setMetrics([
    "tensorfold:generation_tokens_total 1000",
    "tensorfold:generation_tokens_running 0",
    "tensorfold:prompt_tokens_total 5000",
    "tensorfold:prefill_progress_tokens 2048",
  ]);
  await f.poll();
  assert.equal(f.probe.prefillProgressTokens, 2048);
  assert.equal(f.probe.generationProgressTokens, 1000);
  await f.probe._applyTensorFoldMetrics(undefined, true);
  assert.equal(f.probe.prefillProgressTokens, null);
  assert.equal(f.probe.generationProgressTokens, null);
});

test("_applyTensorFoldLive: a live-only /health marks prefill when a connection decodes nothing", () => {
  // This engine publishes live.connections/decode and no `streams` block. A 380k-token prompt
  // pass reports decode 0 for minutes, and the card said "not measured live" the whole time.
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  const health = {
    status: "ok",
    live: { connections: 2, waiting: 0, decode_tokens_per_second: 0, prefill_tokens_per_second: 0 },
  };
  probe._applyTensorFoldHealth(health, 2);
  probe._applyTensorFoldLive(health);
  assert.equal(probe.prefillActive, true);
  assert.equal(probe.generationTps, 0);
});

test("_applyTensorFoldLive: a connection that is decoding is not marked as prefilling", () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  const health = {
    status: "ok",
    live: { connections: 2, waiting: 0, decode_tokens_per_second: 46.5, prefill_tokens_per_second: 0 },
  };
  probe._applyTensorFoldHealth(health, 2);
  probe._applyTensorFoldLive(health);
  assert.equal(probe.prefillActive, false);
  assert.equal(probe.generationTps, 46.5);
});

test("_applyTensorFoldLive: a build that publishes streams keeps its own prefill signal", () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  const health = {
    status: "ok",
    streams: { decoding: 1, prefilling: 0, max: 4 },
    live: { connections: 1, waiting: 0, decode_tokens_per_second: 0 },
  };
  probe._applyTensorFoldHealth(health, 2);
  probe._applyTensorFoldLive(health);
  assert.equal(probe.prefillActive, false);
});

/** Synthetic two-rank TensorFold metrics. */
const TWO_RANK_METRICS = `
tensorfold:requests_running 1
tensorfold:kv_shard_parts 2
tensorfold:kv_shard_part_rows 1000
tensorfold:kv_shard_ranks 1
tensorfold:kv_shard_part_free{part="0"} 200
tensorfold:kv_shard_part_live_rows{part="0"} 0
tensorfold:kv_shard_part_kept_rows{part="0"} 800
tensorfold:kv_shard_part_twin_rows{part="0"} 0
tensorfold:kv_shard_part_hold_rows{part="0"} 0
tensorfold:kv_shard_part_live{part="0"} 0
tensorfold:kv_shard_part_free{part="1"} 300
tensorfold:kv_shard_part_live_rows{part="1"} 100
tensorfold:kv_shard_part_kept_rows{part="1"} 600
tensorfold:kv_shard_part_twin_rows{part="1"} 0
tensorfold:kv_shard_part_hold_rows{part="1"} 0
tensorfold:kv_shard_part_live{part="1"} 1
tensorfold:spill_points{rank="0"} 3
tensorfold:spill_points{rank="1"} 3
tensorfold:spill_blocks{rank="0"} 10
tensorfold:spill_blocks{rank="1"} 10
tensorfold:spill_stored_bytes{rank="0"} 100
tensorfold:spill_stored_bytes{rank="1"} 120
tensorfold:spill_cap_bytes{rank="0"} 1024
tensorfold:spill_cap_bytes{rank="1"} 1024
tensorfold:spill_disk_free_bytes{rank="0"} 500
tensorfold:spill_disk_free_bytes{rank="1"} 480
tensorfold:spill_staging_bytes{rank="0"} 0
tensorfold:spill_staging_bytes{rank="1"} 0
tensorfold:spill_writes_committed{rank="0"} 10
tensorfold:spill_writes_committed{rank="1"} 10
tensorfold:spill_writes_failed{rank="0"} 0
tensorfold:spill_writes_failed{rank="1"} 0
tensorfold:spill_read_bytes{rank="0"} 2
tensorfold:spill_read_bytes{rank="1"} 3
tensorfold:kv_shard_rank_prompt_fetches{rank="0"} 20
tensorfold:kv_shard_rank_prompt_bytes{rank="0"} 8
tensorfold:kv_shard_rank_fetch_rounds{rank="0"} 40
tensorfold:kv_shard_rank_copies{rank="0"} 1
tensorfold:kv_shard_rank_transfers_failed{rank="0"} 0
tensorfold:kv_shard_carries 2
tensorfold:kv_shard_moves 1
tensorfold:kv_shard_moved_tokens 400
tensorfold:kv_shard_prompt_bytes 8
tensorfold:kv_shard_fetch_rounds 40
tensorfold:kv_shard_copies 1
tensorfold:kv_shard_transfers_failed 0
tensorfold:kv_shard_refused_no_target 5
tensorfold:pair_failed 0
tensorfold:pair_busy_ms 18
tensorfold:pair_stall_ms 120000
tensorfold:pair_stalled 0
tensorfold:pair_broken 0
`;

test("_applyTensorFoldMetrics: both ranks are reported with KV parts, spill tiers and pair health", async () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  probe.backendType = "tensorfold";
  probe._fetch = async () => ({ ok: true, text: async () => TWO_RANK_METRICS });
  await probe._applyTensorFoldMetrics(2);
  const cluster = probe.cluster;
  assert.ok(cluster);
  assert.equal(cluster.parts, 2);
  assert.equal(cluster.partRows, 1000);
  assert.equal(cluster.ranksReported, 1);
  assert.equal(cluster.partStats.length, 2);
  const part1 = cluster.partStats.find((p) => p.id === "1");
  assert.equal(part1.freeRows, 300);
  assert.equal(part1.liveRows, 100);
  assert.equal(part1.keptRows, 600);
  assert.equal(part1.liveStreams, 1);
  assert.equal(cluster.ranks.length, 2);
  const rank0 = cluster.ranks.find((r) => r.id === "0");
  assert.equal(rank0.storedBytes, 100);
  assert.equal(rank0.capacityBytes, 1024);
  assert.equal(rank0.diskFreeBytes, 500);
  assert.equal(rank0.writesCommitted, 10);
  assert.equal(rank0.promptBytes, 8);
  assert.equal(rank0.fetchRounds, 40);
  const rank1 = cluster.ranks.find((r) => r.id === "1");
  assert.equal(rank1.storedBytes, 120);
  assert.equal(rank1.readBytes, 3);
  assert.equal(rank1.promptBytes, null);
  assert.equal(cluster.pair.stalled, false);
  assert.equal(cluster.pair.broken, false);
  assert.equal(cluster.pair.busyMs, 18);
  assert.equal(cluster.pair.stallMs, 120000);
  assert.equal(cluster.transfer.carries, 2);
  assert.equal(cluster.transfer.promptBytes, 8);
  assert.equal(cluster.transfer.fetchRounds, 40);
  assert.equal(cluster.transfer.copies, 1);
  assert.equal(cluster.transfer.transfersFailed, 0);
  assert.equal(cluster.transfer.refusedNoTarget, 5);
  assert.equal(probe._getSnapshot().cluster.parts, 2);
});

test("_applyTensorFoldMetrics: a single-rank scrape leaves cluster null", async () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  probe._fetch = async () => ({ ok: true, text: async () => "tensorfold:requests_running 1" });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.cluster, null);
});

test("_applyTensorFoldMetrics: a failed scrape clears the previous cluster reading", async () => {
  const probe = new LlmProbe({ lanIp: "192.0.2.10" }, 8888);
  probe._fetch = async () => ({ ok: true, text: async () => TWO_RANK_METRICS });
  await probe._applyTensorFoldMetrics(2);
  assert.ok(probe.cluster);
  probe._fetch = async () => ({ ok: false, status: 500, text: async () => "" });
  await probe._applyTensorFoldMetrics(2);
  assert.equal(probe.cluster, null);
});
