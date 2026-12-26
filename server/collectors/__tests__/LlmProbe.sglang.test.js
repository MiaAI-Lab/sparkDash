/**
 * Unit tests for model id normalization (HF hub cache paths) and SGLang detection helpers.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { normalizeModelId, LlmProbe } from "../LlmProbe.js";

test("normalizeModelId: HF hub cache snapshot path → org/name", () => {
  const raw =
    "/root/.cache/huggingface/models--thinkingmachines--Inkling-Small-NVFP4/snapshots/b6a99534467840620d411e4cd4ad5819b2610d9c";
  assert.equal(normalizeModelId(raw), "thinkingmachines/Inkling-Small-NVFP4");
});

test("normalizeModelId: models--org--name directory only", () => {
  assert.equal(
    normalizeModelId("/data/hub/models--meta-llama--Llama-3.1-8B-Instruct"),
    "meta-llama/Llama-3.1-8B-Instruct"
  );
});

test("normalizeModelId: already short id unchanged", () => {
  assert.equal(normalizeModelId("Qwen/Qwen2.5-7B-Instruct"), "Qwen/Qwen2.5-7B-Instruct");
});

test("normalizeModelId: null/empty → null", () => {
  assert.equal(normalizeModelId(null), null);
  assert.equal(normalizeModelId(""), null);
  assert.equal(normalizeModelId("   "), null);
});

test("normalizeModelId: huggingface/hub cache path with hub/ segment", () => {
  assert.equal(
    normalizeModelId(
      "/root/.cache/huggingface/hub/models--deepseek-ai--DeepSeek-V4-Flash-0731/snapshots/9e165c30e2704aec5d9d593cce3eebd58bbef1cb"
    ),
    "deepseek-ai/DeepSeek-V4-Flash-0731"
  );
});

test("applyModelRef via sglang info: hub path → short id, no modelPath clutter", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe._applySglangServerInfo(
    {
      model_path:
        "/root/.cache/huggingface/hub/models--deepseek-ai--DeepSeek-V4-Flash-0731/snapshots/abc",
      context_length: 128000,
      internal_states: [{ last_gen_throughput: 0 }],
    },
    2
  );
  assert.equal(probe.modelId, "deepseek-ai/DeepSeek-V4-Flash-0731");
  assert.equal(probe.modelPath, null);
});

test("_probeIsSglang: true when /get_server_info returns JSON object", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 30000);
  probe._fetch = async (url) => {
    if (String(url).endsWith("/get_server_info")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ version: "0.4.0", model_path: "org/model" }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  assert.equal(await probe._probeIsSglang(), true);
});

test("_probeIsSglang: prefers /server_info and skips deprecated /get_server_info", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 30000);
  const hits = [];
  probe._fetch = async (url) => {
    const u = String(url);
    hits.push(u.slice(u.lastIndexOf("/")));
    if (u.endsWith("/server_info")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ version: "0.5.0", model_path: "org/model" }),
      };
    }
    if (u.endsWith("/get_server_info")) {
      assert.fail("must not call deprecated /get_server_info when /server_info works");
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  assert.equal(await probe._probeIsSglang(), true);
  assert.deepEqual(hits, ["/server_info"]);
});

test("probe: prefers current SGLang endpoints while retaining the served model ID", async () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe.serverIsOpenAI = true;
  probe.backendType = "sglang";
  probe.authOpen = true;
  probe._lastDetectAt = Date.now();
  probe.lastProbeTime = Date.now() - 2000;
  const hits = [];
  probe._fetch = async (url) => {
    const u = String(url);
    const path = u.slice(u.lastIndexOf("/"));
    hits.push(path);
    if (u.endsWith("/v1/models")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: "org/model", owned_by: "sglang", max_model_len: 8192 }],
        }),
      };
    }
    if (u.endsWith("/server_info")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model_path: "org/model",
          context_length: 8192,
          internal_states: [{ last_gen_throughput: 0 }],
        }),
      };
    }
    if (u.endsWith("/model_info")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ model_path: "org/ShortName" }),
      };
    }
    if (u.endsWith("/get_server_info") || u.endsWith("/get_model_info")) {
      assert.fail(`must not call deprecated ${path} when current endpoints work`);
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
  const snap = await probe.probe();
  assert.equal(snap.backend, "sglang");
  assert.equal(snap.modelId, "org/model");
  assert.equal(snap.modelPath, "org/ShortName");
  assert.equal(hits.includes("/get_server_info"), false);
  assert.equal(hits.includes("/get_model_info"), false);
  assert.equal(hits.includes("/server_info"), true);
  assert.equal(hits.includes("/model_info"), true);
});

test("_probeIsSglang: false when endpoints missing", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._fetch = async () => ({ ok: false, status: 404, json: async () => ({}) });
  assert.equal(await probe._probeIsSglang(), false);
});

test("_detectServerType: owned_by sglang → sglang without server_info", async () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe._fetch = async (url) => {
    if (String(url).endsWith("/slots")) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    if (String(url).endsWith("/v1/models")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: "org/model", owned_by: "sglang" }],
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  await probe._detectServerType();
  assert.equal(probe.serverIsOpenAI, true);
  assert.equal(probe.backendType, "sglang");
});

test("_detectServerType: OpenAI models + get_server_info → sglang", async () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/slots")) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    if (u.endsWith("/v1/models")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            {
              id: "/root/.cache/huggingface/models--thinkingmachines--Inkling-Small-NVFP4/snapshots/abc",
            },
          ],
        }),
      };
    }
    if (u.endsWith("/get_server_info")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ version: "0.5.0", model_path: "/models/qwen" }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  await probe._detectServerType();
  assert.equal(probe.backendType, "sglang");
});

test("_detectServerType: OpenAI models without SGLang endpoints → vllm", async () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 8000);
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/slots")) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    if (u.endsWith("/v1/models")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: [{ id: "meta-llama/Llama-3.1-8B" }] }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  await probe._detectServerType();
  assert.equal(probe.backendType, "vllm");
});

test("_sglangLastGenThroughput: reads internal_states when totals missing", () => {
  assert.equal(
    LlmProbe._sglangLastGenThroughput({
      internal_states: [{ last_gen_throughput: 29.746 }],
    }),
    29.746
  );
  assert.equal(
    LlmProbe._sglangLastGenThroughput({
      last_gen_throughput: 12.5,
      internal_states: [{ last_gen_throughput: 1 }],
    }),
    12.5
  );
  assert.equal(
    LlmProbe._sglangLastGenThroughput({
      internal_states: [
        { last_gen_throughput: 10 },
        { last_gen_throughput: 40 },
      ],
    }),
    40
  );
  assert.equal(LlmProbe._sglangLastGenThroughput({}), null);
});

test("_applySglangServerInfo: last_gen_throughput when no total_* counters", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  const info = {
    context_length: 1048576,
    max_total_num_tokens: 2178048,
    max_running_requests: 16,
    model_path:
      "/root/.cache/huggingface/models--thinkingmachines--Inkling-Small-NVFP4/snapshots/abc",
    internal_states: [{ last_gen_throughput: 29.746 }],
  };
  // First sample seeds sticky gauge but stays 0 (stale leftover)
  probe._applySglangServerInfo(info, 2);
  assert.equal(probe.generationTps, 0);
  assert.equal(probe.contextLength, 1048576);
  assert.equal(probe.slotsTotal, 16);
  assert.equal(probe.modelId, "thinkingmachines/Inkling-Small-NVFP4");

  // Unchanged sticky value → still 0
  probe._applySglangServerInfo(info, 2);
  assert.equal(probe.generationTps, 0);

  // Value moves → live
  probe._applySglangServerInfo(
    { ...info, internal_states: [{ last_gen_throughput: 41.2 }] },
    2
  );
  assert.equal(probe.generationTps, 41.2);
});

test("_applySglangServerInfo: does not overwrite max_model_len with KV pool size", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe.contextLength = 1048576; // already from /v1/models max_model_len
  probe._applySglangServerInfo(
    {
      context_length: null,
      max_total_tokens: null,
      max_total_num_tokens: 2178048,
      max_req_input_len: 1048570,
    },
    2
  );
  assert.equal(probe.contextLength, 1048576);
});

test("_sglangStickyThroughput: expires to 0 after live window", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  assert.equal(probe._sglangStickyThroughput(10), 0); // seed
  assert.equal(probe._sglangStickyThroughput(20), 20); // change → live
  probe._sglangStickyTps.liveUntil = Date.now() - 1;
  assert.equal(probe._sglangStickyThroughput(20), 0);
});

test("_applySglangServerInfo: prefers total_* counter diffs over last_gen", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe.lastTokenCounts = { input: 100, output: 50 };
  probe._tokenCountsSeeded = true; // seeded baseline
  probe._applySglangServerInfo(
    {
      total_input_tokens: 300,
      total_output_tokens: 150,
      internal_states: [{ last_gen_throughput: 999 }],
    },
    2
  );
  assert.ok(Math.abs(probe.generationTps - 50) <= 0.5, `probe.generationTps ${probe.generationTps}`); // (150-50)/2 (measured over the real clock: allow jitter)
  assert.ok(Math.abs(probe.prefillTps - 100) <= 1.0, `probe.prefillTps ${probe.prefillTps}`); // (300-100)/2 (measured over the real clock: allow jitter)
  assert.equal(probe.totalOutputTokens, 150);
  assert.equal(probe.totalPromptTokens, 300);
  assert.equal(probe.totalCachedTokens, null); // server_info without total_cached_tokens
});

test("probe: modern sglang without totals still reports last_gen tok/s", async () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe.serverIsOpenAI = true;
  probe.backendType = "sglang";
  probe.authOpen = true;
  probe._lastDetectAt = Date.now();
  probe.lastProbeTime = Date.now() - 2000;
  let gen = 30;
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/v1/models")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: "inkling-small", owned_by: "sglang", max_model_len: 1048576 }],
        }),
      };
    }
    if (u.endsWith("/get_server_info")) {
      const throughput = gen;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model_path: "/data/models--org--Name/snapshots/x",
          context_length: 1048576,
          internal_states: [{ last_gen_throughput: throughput }],
        }),
      };
    }
    if (u.endsWith("/get_model_info") || u.endsWith("/model_info")) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    if (u.endsWith("/metrics")) {
      return { ok: false, status: 404, text: async () => "", json: async () => ({}) };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
  const seed = await probe.probe();
  assert.equal(seed.generationTps, 0);
  gen = 41.2;
  probe.lastProbeTime = Date.now() - 2000;
  const snap = await probe.probe();
  assert.equal(snap.backend, "sglang");
  assert.equal(snap.generationTps, 41.2);
  assert.equal(snap.available, true);
});

test("_applySglangLoad: /v1/loads uses num_running_reqs", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  assert.equal(
    probe._applySglangLoad({
      loads: [{ num_running_reqs: 8, num_waiting_reqs: 26 }],
    }),
    true
  );
  assert.equal(probe.slotsActive, 8);
  assert.equal(probe.requestsRunning, 8);
  assert.equal(probe.requestsWaiting, 26);
});

test("_applySglangLoad: /get_load num_reqs is running + waiting", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  assert.equal(
    probe._applySglangLoad([{ num_reqs: 34, num_waiting_reqs: 26 }]),
    true
  );
  assert.equal(probe.slotsActive, 8);
  assert.equal(probe.requestsRunning, 8);
  assert.equal(probe.requestsWaiting, 26);
});

test("_applySglangLoad: empty / unknown payload is a no-op", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  assert.equal(probe._applySglangLoad(null), false);
  assert.equal(probe._applySglangLoad({}), false);
  assert.equal(probe.slotsActive, 0);
});

test("_sglangStickyThroughput: inflight keeps a steady rate after the live window", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  assert.equal(probe._sglangStickyThroughput(40, true), 40);
  probe._sglangStickyTps.liveUntil = Date.now() - 1;
  assert.equal(probe._sglangStickyThroughput(40, true), 40);
  assert.equal(probe._sglangStickyThroughput(40, false), 0);
});

test("probe: reachable SGLang without sleep metric is Active, not Sleeping", async () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe.serverIsOpenAI = true;
  probe.backendType = "sglang";
  probe.authOpen = true;
  probe._lastDetectAt = Date.now();
  probe.lastProbeTime = Date.now() - 2000;
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/v1/models")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: "org/model", owned_by: "sglang", max_model_len: 8192 }],
        }),
      };
    }
    if (u.endsWith("/get_server_info")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model_path: "org/model",
          context_length: 8192,
          sleep_on_idle: true,
          internal_states: [{ last_gen_throughput: 0 }],
        }),
      };
    }
    if (u.endsWith("/v1/loads")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ loads: [{ num_running_reqs: 0, num_waiting_reqs: 0 }] }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
  const snap = await probe.probe();
  assert.equal(snap.available, true);
  assert.equal(snap.backend, "sglang");
  assert.equal(snap.gpuMemoryUtilization, 1);
  assert.equal(snap.totalOutputTokens, 0);
});

test("probe: /v1/loads inflight keeps last_gen on the first sample", async () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe.serverIsOpenAI = true;
  probe.backendType = "sglang";
  probe.authOpen = true;
  probe._lastDetectAt = Date.now();
  probe.lastProbeTime = Date.now() - 2000;
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/v1/models")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [{ id: "org/model", owned_by: "sglang", max_model_len: 8192 }],
        }),
      };
    }
    if (u.endsWith("/get_server_info")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model_path: "org/model",
          context_length: 8192,
          internal_states: [{ last_gen_throughput: 55.5 }],
        }),
      };
    }
    if (u.endsWith("/v1/loads")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ loads: [{ num_running_reqs: 3, num_waiting_reqs: 1 }] }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
  const snap = await probe.probe();
  assert.equal(snap.generationTps, 55.5);
  assert.equal(snap.slotsActive, 3);
  assert.equal(snap.requestsWaiting, 1);
});

test("_applySglangMetrics: prefill = cached + computed, not prompt totals", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  // Warm turn: the prompt counter grows by 500, but only 100 of those tokens
  // were computed and 300 came from cache; the tile follows the split, while
  // the prompt counter alone would have reported (500)/2.
  probe._applySglangMetrics(
    [
      "sglang:generation_tokens_total 10",
      "sglang:prompt_tokens_total 1000",
      'sglang:realtime_tokens_total{mode="prefill_compute"} 500',
      'sglang:realtime_tokens_total{mode="prefill_cache"} 9000',
      "sglang:num_running_reqs 1",
    ].join("\n") + "\n",
    2
  );
  assert.equal(probe.cachedPrefillTps, 0);
  assert.equal(probe.uncachedPrefillTps, 0);

  probe._applySglangMetrics(
    [
      "sglang:generation_tokens_total 30",
      "sglang:prompt_tokens_total 1500",
      'sglang:realtime_tokens_total{mode="prefill_compute"} 600',
      'sglang:realtime_tokens_total{mode="prefill_cache"} 9300',
      "sglang:num_running_reqs 1",
    ].join("\n") + "\n",
    2
  );
  assert.ok(Math.abs(probe.generationTps - 10) <= 0.5, `probe.generationTps ${probe.generationTps}`); // (30-10)/2 (measured over the real clock: allow jitter)
  assert.ok(Math.abs(probe.prefillTps - 200) <= 2.0, `probe.prefillTps ${probe.prefillTps}`); // cached 150 + computed 50 (measured over the real clock: allow jitter)
  assert.equal(probe.uncachedPrefillTps, 50); // (600-500)/2
  assert.equal(probe.cachedPrefillTps, 150); // (9300-9000)/2
  assert.equal(probe.prefixCacheHitRate, 0.9394); // 9300/(9300+600)

  // Decode-only window: nothing was pre-filled, an unrelated request still
  // runs — the tile must be 0, not the held 200 from the previous window.
  probe._applySglangMetrics(
    [
      "sglang:generation_tokens_total 50",
      "sglang:prompt_tokens_total 1500",
      'sglang:realtime_tokens_total{mode="prefill_compute"} 600',
      'sglang:realtime_tokens_total{mode="prefill_cache"} 9300',
      "sglang:num_running_reqs 1",
    ].join("\n") + "\n",
    2
  );
  assert.equal(probe.prefillTps, 0);
  assert.equal(probe.uncachedPrefillTps, 0);
  assert.equal(probe.cachedPrefillTps, 0);
});

test("_applySglangMetrics: lifetime cached total is the per-request counter, summed over its disjoint sources", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  // #448: the scheduler's prefill_cache can run below the per-request cached count,
  // so prompt − prefill_cache over-states computed tokens in Token totals / Cost compare.
  const body = (cachedDevice, cachedHost, prefillCache, prefillCompute) =>
    [
      "sglang:generation_tokens_total 30",
      "sglang:prompt_tokens_total 10000",
      `sglang:cached_tokens_total{model_name="m",cache_source="device"} ${cachedDevice}`,
      `sglang:cached_tokens_total{model_name="m",cache_source="host"} ${cachedHost}`,
      `sglang:realtime_tokens_total{mode="prefill_compute"} ${prefillCompute}`,
      `sglang:realtime_tokens_total{mode="prefill_cache"} ${prefillCache}`,
      "sglang:num_running_reqs 1",
    ].join("\n") + "\n";
  probe._applySglangMetrics(body(9500, 400, 9300, 100), 2);
  // 9500 + 400: device/host/storage split one request's prefix, they are not nested layers
  assert.equal(probe.totalCachedTokens, 9900);
  assert.equal(probe.totalPromptTokens, 10000);

  probe._applySglangMetrics(body(9700, 400, 9400, 160), 2);
  assert.equal(probe.totalCachedTokens, 10100);
  // live split rates keep following the scheduler's per-mode counters
  assert.equal(probe.cachedPrefillTps, 50); // (9400-9300)/2
  assert.equal(probe.uncachedPrefillTps, 30); // (160-100)/2
});

test("_applySglangMetrics: cached total reads a build's cache_source=\"total\" series too", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe._applySglangMetrics(
    [
      "sglang:generation_tokens_total 10",
      "sglang:prompt_tokens_total 1000",
      'sglang:cached_tokens_total{cache_source="total"} 700',
      'sglang:realtime_tokens_total{mode="prefill_compute"} 300',
      'sglang:realtime_tokens_total{mode="prefill_cache"} 650',
      "sglang:num_running_reqs 0",
    ].join("\n") + "\n",
    2
  );
  assert.equal(probe.totalCachedTokens, 700);
});

test("_applySglangMetrics: prompt − cached fallback without per-mode counters", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe._applySglangMetrics(
    [
      "sglang:generation_tokens_total 10",
      "sglang:prompt_tokens_total 100",
      'sglang:cached_tokens_total{cache_source="device"} 40',
      "sglang:num_running_reqs 1",
    ].join("\n") + "\n",
    2
  );
  assert.equal(probe.cachedPrefillTps, 0);
  assert.equal(probe.uncachedPrefillTps, 0);

  probe._applySglangMetrics(
    [
      "sglang:generation_tokens_total 30",
      "sglang:prompt_tokens_total 140",
      'sglang:cached_tokens_total{cache_source="device"} 80',
      'sglang:cached_tokens_total{cache_source="host"} 80',
      "sglang:num_running_reqs 1",
    ].join("\n") + "\n",
    2
  );
  assert.equal(probe.generationTps, 10); // (30-10)/2
  assert.equal(probe.prefillTps, 20); // cached 20 + computed 0 — all new prompt tokens hit
  assert.equal(probe.uncachedPrefillTps, 0);
  // device L1 only — do not sum HiCache host/storage layers
  assert.equal(probe.cachedPrefillTps, 20); // (80-40)/2
});

test("SGLang gen_throughput is the live rate while generation_tokens_total is flat", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe.lastTokenCounts = { input: 100, output: 2924 };
  probe._tokenCountsSeeded = true; // seeded baseline
  probe._sglangTokenSource = "prometheus";
  probe._applySglangMetrics(
    [
      "sglang:generation_tokens_total 2924",
      "sglang:prompt_tokens_total 100",
      "sglang:num_running_reqs 1",
      'sglang:gen_throughput{tp_rank="0"} 36.22',
      'sglang:gen_throughput{tp_rank="1"} 36.22',
    ].join("\n") + "\n",
    2
  );
  assert.equal(probe.generationTps, 36.22);

  probe._applySglangMetrics(
    [
      "sglang:generation_tokens_total 3324",
      "sglang:prompt_tokens_total 100",
      "sglang:num_running_reqs 0",
      "sglang:gen_throughput 0",
    ].join("\n") + "\n",
    2
  );
  assert.equal(probe.generationTps, 0);
});

test("SGLang uses /v1/loads gen_throughput when the Prometheus gauge is absent", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe.lastTokenCounts = { input: 10, output: 10 };
  probe._tokenCountsSeeded = true; // seeded baseline
  probe._sglangTokenSource = "prometheus";
  probe._sglangLoadGenTps = 41.5;
  probe.requestsRunning = 1;
  probe.slotsActive = 1;
  probe._applySglangMetrics(
    [
      "sglang:generation_tokens_total 10",
      "sglang:prompt_tokens_total 10",
      "sglang:num_running_reqs 1",
    ].join("\n") + "\n",
    2
  );
  assert.equal(probe.generationTps, 41.5);
});

/**
 * SGLang server that exposes Prometheus counters but no total_* on /server_info
 * (issue #99 build), with /v1/loads as the load signal.
 * @param {{ prompt: number, gen: number, cached?: number, running?: number }} state
 */
function sglangCountersMock(state) {
  const body = (payload) => ({
    ok: true,
    status: 200,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  });
  return async (url) => {
    const u = String(url);
    if (u.endsWith("/v1/models")) {
      return body({ data: [{ id: "org/model", owned_by: "sglang", max_model_len: 8192 }] });
    }
    if (u.endsWith("/server_info")) {
      return body({
        model_path: "org/model",
        context_length: 8192,
        internal_states: [{ last_gen_throughput: 0 }],
      });
    }
    if (u.endsWith("/v1/loads")) {
      return body({ loads: [{ num_running_reqs: state.running ?? 0, num_waiting_reqs: 0 }] });
    }
    if (u.endsWith("/metrics")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () =>
          [
            `sglang:prompt_tokens_total ${state.prompt}`,
            `sglang:generation_tokens_total ${state.gen}`,
            `sglang:cached_tokens_total{cache_source="device"} ${state.cached ?? 0}`,
            `sglang:num_running_reqs ${state.running ?? 0}`,
          ].join("\n") + "\n",
      };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
}

function sglangCounterProbe(state) {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe.serverIsOpenAI = true;
  probe.backendType = "sglang";
  probe.authOpen = true;
  probe._lastDetectAt = Date.now();
  probe._fetch = sglangCountersMock(state);
  return probe;
}

test("probe: SGLang prefill tok/s returns to 0 once the engine goes idle (#99)", async (t) => {
  t.mock.method(Date, "now", () => 1_800_000_000_000);
  const state = { prompt: 1000, gen: 500, running: 0 };
  const probe = sglangCounterProbe(state);

  await probe.probe(); // seed baselines

  // Busy window: 400 prompt + 200 generation tokens in 2s.
  state.prompt += 400;
  state.gen += 200;
  state.running = 1;
  probe.lastProbeTime = Date.now() - 2000;
  const busy = await probe.probe();
  assert.equal(busy.prefillTps, 200);
  assert.equal(busy.generationTps, 100);

  // Engine idle again: counters frozen, nothing running.
  state.running = 0;
  for (const _ of [1, 2]) {
    probe.lastProbeTime = Date.now() - 2000;
    await probe.probe();
  }
  const idle = await probe.probe();
  assert.equal(idle.generationTps, 0);
  assert.equal(idle.prefillTps, 0);
});

test("probe: first SGLang poll seeds the prompt baseline, not a lifetime spike (#99)", async () => {
  const probe = sglangCounterProbe({ prompt: 228_000, gen: 65_000, running: 0 });

  await probe.probe(); // fresh probe — dtSec is far outside the window

  probe.lastProbeTime = Date.now() - 2000;
  const snap = await probe.probe(); // idle engine, counters unchanged
  assert.equal(snap.prefillTps, 0); // not lifetimePrompt / dtSec = 114000
  assert.equal(snap.generationTps, 0);
});

test("probe: server_info totals stay authoritative over Prometheus counters", async (t) => {
  // Freeze the clock: the rate divides by the real elapsed ms since lastProbeTime, and
  // scheduler jitter under load turned the exact 50 into 49.98.
  t.mock.method(Date, "now", () => 1_800_000_000_000);
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe.serverIsOpenAI = true;
  probe.backendType = "sglang";
  probe.authOpen = true;
  probe._lastDetectAt = Date.now();
  probe.lastTokenCounts = { input: 100, output: 50 };
  probe._tokenCountsSeeded = true; // seeded baseline
  const json = (payload) => ({
    ok: true,
    status: 200,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  });
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/v1/models")) {
      return json({ data: [{ id: "org/model", owned_by: "sglang", max_model_len: 8192 }] });
    }
    if (u.endsWith("/server_info")) {
      return json({ model_path: "org/model", total_input_tokens: 300, total_output_tokens: 150 });
    }
    if (u.endsWith("/metrics")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () =>
          [
            "sglang:prompt_tokens_total 999999",
            "sglang:generation_tokens_total 999999",
            'sglang:cached_tokens_total{cache_source="device"} 80',
          ].join("\n") + "\n",
      };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };

  probe.lastProbeTime = Date.now() - 2000;
  const snap = await probe.probe();
  assert.equal(snap.generationTps, 50); // (150-50)/2 from server_info
  assert.equal(snap.prefillTps, 100); // (300-100)/2 — not the Prometheus counters
});

test("_applySglangPrefillSplit does not clobber server_info tok/s", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe.lastTokenCounts = { input: 100, output: 50 };
  probe._tokenCountsSeeded = true; // seeded baseline
  probe._applySglangServerInfo(
    { total_input_tokens: 300, total_output_tokens: 150 },
    2
  );
  assert.equal(probe.generationTps, 50);
  assert.equal(probe.prefillTps, 100);
  probe._applySglangPrefillSplit(
    [
      "sglang:generation_tokens_total 9999",
      "sglang:prompt_tokens_total 140",
      'sglang:cached_tokens_total{cache_source="device"} 80',
    ].join("\n") + "\n",
    2
  );
  assert.equal(probe.generationTps, 50);
  assert.equal(probe.prefillTps, 100);
  assert.equal(probe.lastTokenCounts.output, 150);
  assert.equal(probe.cachedPrefillTps, 0); // first split sample seeds
});

test("probe: SGLang keeps the served model ID when native info uses a local path", async () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 8888);
  probe.serverIsOpenAI = true;
  probe.backendType = "sglang";
  probe.authOpen = true;
  probe._lastDetectAt = Date.now();
  probe._fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/v1/models")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            {
              id: "qwen3.8-27b-sglang",
              owned_by: "sglang",
              max_model_len: 262144,
            },
          ],
        }),
      };
    }
    if (u.endsWith("/get_server_info")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ model_path: "/model", context_length: 262144 }),
      };
    }
    if (u.endsWith("/get_model_info")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ model_path: "/model" }),
      };
    }
    if (u.endsWith("/metrics") || u.endsWith("/model_info")) {
      return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };

  const snap = await probe.probe();
  assert.equal(snap.modelId, "qwen3.8-27b-sglang");
  assert.equal(snap.modelPath, "/model");
  assert.equal(snap.contextLength, 262144);
});

/** Captured from SGLang on the RTX PRO 6000 host (qwen38-exl3-ple8, idle, warm radix cache). */
const SGLANG_KV_LABELS =
  'engine_type="unified",model_name="qwen38-exl3-ple8",moe_ep_rank="0",pp_rank="0",tp_rank="0"';
const SGLANG_KV_METRICS =
  [
    `sglang:max_total_num_tokens{${SGLANG_KV_LABELS}} 1.499968e+06`,
    `sglang:kv_cache_memory_usage_gb{${SGLANG_KV_LABELS}} 10.729261010885239`,
    `sglang:token_usage{${SGLANG_KV_LABELS}} 0.0`,
    `sglang:kv_available_tokens{${SGLANG_KV_LABELS}} 1.07968e+06`,
    `sglang:kv_evictable_tokens{${SGLANG_KV_LABELS}} 420288.0`,
    `sglang:kv_used_tokens{${SGLANG_KV_LABELS}} 0.0`,
  ].join("\n") + "\n";
const SGLANG_MEMORY_USAGE = {
  weight: 71.066,
  kvcache: 10.729,
  startup_available: 3.33,
  token_capacity: 1499968,
  token_capacity_swa: null,
  graph: { prefill: 0.0, decode: 0.0, target_verify: 0.527 },
};

function sglangPoolProbe({ serverInfo, metrics }) {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  probe.serverIsOpenAI = true;
  probe.backendType = "sglang";
  probe.authOpen = true;
  probe._lastDetectAt = Date.now();
  const hits = [];
  const json = (payload) => ({
    ok: true,
    status: 200,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  });
  probe._fetch = async (url) => {
    const u = String(url);
    hits.push(u.slice(u.lastIndexOf("/")));
    if (u.endsWith("/v1/models")) {
      return json({ data: [{ id: "qwen38-exl3-ple8", owned_by: "sglang" }] });
    }
    if (u.endsWith("/server_info")) return json(serverInfo);
    if (u.endsWith("/metrics") && metrics != null) {
      return { ok: true, status: 200, json: async () => ({}), text: async () => metrics };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };
  return { probe, hits };
}

test("probe: SGLang reports KV fill and the weight / KV pool split from the payloads it already reads", async () => {
  const { probe, hits } = sglangPoolProbe({
    serverInfo: {
      model_path: "/model",
      internal_states: [{ last_gen_throughput: 0, memory_usage: SGLANG_MEMORY_USAGE }],
    },
    metrics: SGLANG_KV_METRICS,
  });
  const snap = await probe.probe();
  assert.equal(snap.kvCacheUsage, 0); // token_usage, not the evictable radix share
  assert.equal(snap.weightsGb, 71.066);
  assert.equal(snap.kvCacheGb, 10.729); // /server_info wins over the Prometheus gauge
  assert.equal(hits.filter((h) => h === "/server_info").length, 1);
  assert.equal(hits.filter((h) => h === "/metrics").length, 1);
});

test("probe: SGLang without token_usage or memory_usage falls back to token counts and the GB gauge", async () => {
  const metrics = SGLANG_KV_METRICS.replace(/^sglang:token_usage.*\n/m, "").replace(
    /^sglang:kv_used_tokens\{[^}]*\} 0\.0$/m,
    `sglang:kv_used_tokens{${SGLANG_KV_LABELS}} 374992.0`
  );
  const { probe } = sglangPoolProbe({
    serverInfo: { model_path: "/model", internal_states: [{ last_gen_throughput: 0 }] },
    metrics,
  });
  const snap = await probe.probe();
  assert.equal(snap.kvCacheUsage, 0.25); // 374992 / 1499968
  assert.equal(snap.kvCacheGb, 10.729261010885239);
  assert.equal(snap.weightsGb, null);
});

test("probe: SGLang without /metrics leaves KV fill unknown, not stale", async () => {
  const { probe } = sglangPoolProbe({
    serverInfo: {
      model_path: "/model",
      internal_states: [{ last_gen_throughput: 0, memory_usage: SGLANG_MEMORY_USAGE }],
    },
    metrics: null,
  });
  probe.kvCacheUsage = 0.9; // left over from an earlier poll
  const snap = await probe.probe();
  assert.equal(snap.kvCacheUsage, null);
  assert.equal(snap.weightsGb, 71.066);
  assert.equal(snap.kvCacheGb, 10.729);
});

test("_applySglangMetrics: tags the cached total with the counter it came from (#448)", () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  const base = [
    "sglang:generation_tokens_total 10",
    "sglang:prompt_tokens_total 1000",
    'sglang:realtime_tokens_total{mode="prefill_compute"} 300',
    'sglang:realtime_tokens_total{mode="prefill_cache"} 650',
    "sglang:num_running_reqs 0",
  ];
  // Before the first cache hit SGLang has no cached_tokens_total series yet: scheduler counter, tagged as such.
  probe._applySglangMetrics(base.join("\n") + "\n", 2);
  assert.equal(probe.totalCachedTokens, 650);
  assert.equal(probe.totalCachedTokensSource, "sglang:realtime");
  probe._applySglangMetrics([...base, 'sglang:cached_tokens_total{cache_source="device"} 700'].join("\n") + "\n", 2);
  assert.equal(probe.totalCachedTokens, 700);
  assert.equal(probe.totalCachedTokensSource, "sglang:request");
  assert.equal(probe._getSnapshot().totalCachedTokensSource, "sglang:request");
});

test("probe: steady-state SGLang with Prometheus metrics uses 2 GETs/tick (/v1/models + /metrics) and reads num_queue_reqs (#454)", async () => {
  const probe = new LlmProbe({ lanIp: "10.0.0.1" }, 30000);
  let calls = [];
  let gen = 100;
  let modelId = "qwen3-32b";
  probe._fetch = async (url) => {
    const p = new URL(String(url)).pathname;
    calls.push(p);
    if (p === "/v1/models") {
      return { ok: true, status: 200, json: async () => ({ data: [{ id: modelId, owned_by: "sglang", max_model_len: 131072 }] }) };
    }
    if (p === "/server_info") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          model_path: "/models/qwen3-32b",
          context_length: 131072,
          max_running_requests: 32,
          internal_states: [{ memory_usage: { weight: 20.5, kvcache: 12.2 } }],
        }),
      };
    }
    if (p === "/model_info") {
      return { ok: true, status: 200, json: async () => ({ model_path: "/models/qwen3-32b" }) };
    }
    if (p === "/metrics") {
      return {
        ok: true,
        status: 200,
        text: async () => [
          `sglang:generation_tokens_total ${gen}`,
          "sglang:prompt_tokens_total 500",
          "sglang:num_running_reqs 2",
          "sglang:num_queue_reqs 3",
          "sglang:gen_throughput 85.5",
          "sglang:token_usage 0.25",
        ].join("\n") + "\n",
      };
    }
    return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
  };

  // First poll detects sglang, caches /server_info and /model_info, and skips /v1/loads since /metrics carries running+queue+gen.
  const first = await probe.probe();
  assert.equal(first.backend, "sglang");
  assert.equal(first.requestsRunning, 2);
  assert.equal(first.requestsWaiting, 3);
  assert.equal(first.weightsGb, 20.5);
  assert.equal(first.kvCacheGb, 12.2);
  assert.equal(first.slotsTotal, 32);
  assert.ok(!calls.includes("/v1/loads"), "must skip /v1/loads when /metrics reports running+queue+throughput");

  // Second poll: only /v1/models and /metrics!
  calls = [];
  gen = 200;
  probe.lastProbeTime -= 2000;
  const second = await probe.probe();
  assert.deepEqual(calls, ["/v1/models", "/metrics"]);
  assert.equal(second.requestsRunning, 2);
  assert.equal(second.requestsWaiting, 3);
  assert.equal(second.weightsGb, 20.5);
  assert.equal(second.kvCacheGb, 12.2);
  assert.equal(second.slotsTotal, 32);
  assert.equal(second.generationTps, 85.5);

  // Model change invalidates both caches and refreshes /server_info and /model_info once.
  calls = [];
  modelId = "qwen3-72b";
  probe.lastProbeTime -= 2000;
  await probe.probe();
  assert.ok(calls.includes("/server_info"));
  assert.ok(calls.includes("/model_info"));
});
