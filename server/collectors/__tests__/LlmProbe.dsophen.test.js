/**
 * Unit tests for dsophen (ImOphen/dsophen) detection and /metrics reader.
 */
import { test, mock } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";
import { readServerGenerationTokens } from "../LlmStreaming.js";

// Mirrors server/api.c:metric() in dsophen 1.0.3.
function dsophenMetrics(over = {}) {
  const v = {
    writing: 3, waiting: 0, requests: 50, refused: 2, failed: 1, cut: 0,
    prompt: 50000, reused: 30000, again: 100, written: 10000, steps: 2000,
    stepMs: 400000, guesses: 5000, right: 2000, decode: 0, prefill: 0, ...over,
  };
  return `# HELP dsophen_answers_writing Answers being written.
# TYPE dsophen_answers_writing gauge
dsophen_answers_writing ${v.writing}
dsophen_requests_waiting ${v.waiting}
dsophen_requests_total ${v.requests}
dsophen_requests_refused_total ${v.refused}
dsophen_answers_failed_total ${v.failed}
dsophen_answers_cut_total ${v.cut}
dsophen_prompt_tokens_total ${v.prompt}
dsophen_prompt_tokens_reused_total ${v.reused}
dsophen_prompt_tokens_read_again_total ${v.again}
dsophen_written_tokens_total ${v.written}
dsophen_steps_total ${v.steps}
dsophen_step_milliseconds_total ${v.stepMs}
dsophen_guesses_total ${v.guesses}
dsophen_guesses_right_total ${v.right}
dsophen_decode_tokens_per_second ${v.decode}
dsophen_prefill_tokens_per_second ${v.prefill}
vllm:num_requests_running{engine="0",model_name="deepseek-v4.1-flash-1214"} ${v.writing}
vllm:num_requests_waiting{engine="0",model_name="deepseek-v4.1-flash-1214"} ${v.waiting}
vllm:prompt_tokens_total{engine="0",model_name="deepseek-v4.1-flash-1214"} ${v.prompt}
vllm:generation_tokens_total{engine="0",model_name="deepseek-v4.1-flash-1214"} ${v.written}
vllm:prefix_cache_queries_total{engine="0",model_name="deepseek-v4.1-flash-1214"} ${v.prompt}
vllm:prefix_cache_hits_total{engine="0",model_name="deepseek-v4.1-flash-1214"} ${v.reused}
`;
}

/** v1.0.3 fixture: no step-timed rate gauges or vLLM aliases. */
function dsophenMetricsOld(over = {}) {
  return dsophenMetrics(over)
    .split("\n")
    .filter((line) => !line.startsWith("dsophen_decode_tokens_per_second ")
      && !line.startsWith("dsophen_prefill_tokens_per_second ")
      && !line.startsWith("vllm:"))
    .join("\n") + "\n";
}

const DSOPHEN_MODEL = {
  id: "deepseek-v4.1-flash-1214",
  object: "model",
  created: 1767225600,
  owned_by: "local",
  context_length: 1048576,
};

function dsophenFetch({ metrics, model = DSOPHEN_MODEL, requested = [] }) {
  return async (url) => {
    const u = String(url);
    requested.push(u);
    if (u.endsWith("/slots")) return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
    if (u.endsWith("/v1/models")) {
      return { ok: true, status: 200, json: async () => ({ object: "list", data: [model] }), text: async () => "" };
    }
    if (u.endsWith("/health")) return { ok: true, status: 200, json: async () => { throw new SyntaxError("not json"); }, text: async () => "ok\n" };
    if (u.endsWith("/metrics")) {
      const body = metrics();
      if (body == null) return { ok: false, status: 503, text: async () => "" };
      return { ok: true, status: 200, text: async () => body };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
}

test("dsophen: detected from dsophen_* metrics with owned_by local, without generic probes", async () => {
  const requested = [];
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._fetch = dsophenFetch({ metrics: () => dsophenMetrics(), requested });
  const snap = await probe.probe();
  assert.equal(snap.backend, "dsophen");
  assert.equal(snap.available, true);
  assert.equal(snap.modelId, "deepseek-v4.1-flash-1214");
  assert.equal(snap.contextLength, 1048576);
  assert.equal(snap.slotsActive, 3);
  assert.equal(snap.slotsTotal, 128);
  assert.equal(snap.requestsRunning, 3);
  assert.equal(snap.requestsWaiting, 0);
  assert.equal(snap.totalPromptTokens, 50000);
  assert.equal(snap.totalOutputTokens, 10000);
  assert.equal(snap.totalCachedTokens, 30000);
  assert.equal(snap.prefixCacheHitRate, 0.6);
  assert.equal(snap.mtpDraftedTotal, 5000);
  assert.equal(snap.mtpAcceptedTotal, 2000);
  assert.equal(snap.mtpAcceptanceRate, 0.4);
  assert.equal(snap.decodeRoundsTotal, 2000);
  assert.equal(snap.generationTps, 0); // first sample seeds
  assert.equal(snap.measurementValid, true);
  assert.ok(requested.some((u) => u.endsWith("/metrics")));
  assert.ok(!requested.some((u) => u.endsWith("/api/v0/models") || u.endsWith("/api/tags") || u.endsWith("/server_info")));

  // Once classified, re-detection must not probe llama.cpp /slots.
  requested.length = 0;
  await probe._detectServerType();
  assert.equal(probe.backendType, "dsophen");
  assert.ok(!requested.some((u) => u.endsWith("/slots")));
});

test("dsophen: live rates, prefill split, per-stream decode and request window", async () => {
  let body = dsophenMetrics();
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._fetch = dsophenFetch({ metrics: () => body });
  let now = 1_700_000_000_000;
  mock.method(Date, "now", () => now);
  try {
    await probe.probe(); // seed
    now += 2000;
    body = dsophenMetrics({ writing: 3, written: 10160, prompt: 51000, reused: 30200, requests: 55, decode: 80, prefill: 400 });
    const s2 = await probe.probe();
    assert.equal(s2.generationTps, 80);
    assert.equal(s2.generationTpsSource, "window");
    assert.equal(s2.prefillTps, 400); // engine-reported 10 s rate
    assert.equal(s2.prefillTpsSource, "live");
    assert.equal(s2.uncachedPrefillTps, 400);
    assert.equal(s2.cachedPrefillTps, 100); // 200 reused tokens over 2 s
    assert.ok(Math.abs(s2.perStreamTps - 26.67) < 0.01);
    assert.equal(s2.decodeActive, true);
    assert.equal(s2.prefillActive, false);
    assert.equal(s2.requestsPerSec, 2.5);

    now += 2000;
    body = dsophenMetrics({ writing: 2, written: 10160, prompt: 53000, reused: 30200, requests: 55, decode: 0, prefill: 1000 });
    const s3 = await probe.probe();
    assert.equal(s3.generationTps, 0);
    assert.equal(s3.prefillTps, 1000);
    assert.equal(s3.prefillActive, true);
    assert.equal(s3.decodeActive, false);
    assert.ok(Math.abs(s3.perStreamTps - 26.67) < 0.01, "holds last per-stream while prefilling");

    now += 2000;
    body = dsophenMetrics({ writing: 0, waiting: 0, written: 10160, prompt: 53000, reused: 30200, requests: 55, decode: 0, prefill: 0 });
    const s4 = await probe.probe();
    assert.equal(s4.prefillActive, false);
    assert.equal(s4.decodeActive, false);
    assert.equal(s4.perStreamTps, null);
  } finally {
    mock.restoreAll();
  }
});

test("dsophen: counter reset re-seeds; missing token counter marks unmeasured", async () => {
  let body = dsophenMetrics();
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._fetch = dsophenFetch({ metrics: () => body });
  let now = 1_700_000_000_000;
  mock.method(Date, "now", () => now);
  try {
    await probe.probe();
    now += 2000;
    body = dsophenMetrics({ written: 100, prompt: 500, reused: 100, steps: 10, requests: 2, refused: 0, failed: 0 });
    const s2 = await probe.probe();
    assert.equal(s2.measurementValid, true);
    assert.equal(s2.generationTps, 0);
    assert.equal(s2.totalOutputTokens, 100);

    now += 2000;
    body = "# TYPE dsophen_requests_waiting gauge\ndsophen_requests_waiting 0\n";
    const s3 = await probe.probe();
    assert.equal(s3.backend, "dsophen");
    assert.equal(s3.measurementValid, false);
    assert.match(s3.measurementError, /dsophen/);
  } finally {
    mock.restoreAll();
  }
});

test("dsophen 1.0.3 counters without rate gauges still yield live rates", async () => {
  let body = dsophenMetricsOld();
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._fetch = dsophenFetch({ metrics: () => body });
  let now = 1_700_000_000_000;
  mock.method(Date, "now", () => now);
  try {
    await probe.probe();
    now += 2000;
    body = dsophenMetricsOld({ writing: 3, written: 10160, prompt: 51000, reused: 30200, requests: 55 });
    const s2 = await probe.probe();
    assert.equal(s2.generationTps, 80);
    assert.equal(s2.prefillTps, 400);
    assert.equal(s2.cachedPrefillTps, 100);
    assert.equal(s2.prefillTpsSource, null);
    assert.ok(Math.abs(s2.perStreamTps - 26.67) < 0.01);
  } finally {
    mock.restoreAll();
  }
});

test("readServerGenerationTokens reads dsophen_written_tokens_total", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(dsophenMetrics({ written: 4242 }), { status: 200 }));
  assert.equal(await readServerGenerationTokens("http://127.0.0.1:8000"), 4242);
});

test("dsophen metrics signature does not match vLLM or ds4 expositions", () => {
  assert.equal(LlmProbe._metricsLookLikeDsophen(dsophenMetrics()), true);
  assert.equal(LlmProbe._metricsLookLikeDsophen("vllm:generation_tokens_total 10.0\n"), false);
  assert.equal(LlmProbe._metricsLookLikeDsophen("ds4_tokens_decoded_total 5\n"), false);
});
