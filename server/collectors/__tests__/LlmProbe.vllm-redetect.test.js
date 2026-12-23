/**
 * Detection re-runs every minute on a vLLM label (it is also the fallback label, so it keeps the
 * short re-detect TTL). On a genuine vLLM that pass used to ask LM Studio's /api/v0/models,
 * Ollama's /api/tags, SGLang's /server_info and /get_server_info, and FreeToken's /v1/stats (all
 * 404), and read /health twice and /metrics three times (73 KB each on vLLM 0.25). vLLM's card says
 * owned_by "vllm" and its /metrics carries `vllm:` series: with both, the pass stops there.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";

const VLLM_METRICS = [
  "# HELP vllm:num_requests_running Number of requests in model execution batches.",
  "# TYPE vllm:num_requests_running gauge",
  'vllm:num_requests_running{engine="0",model_name="m"} 0.0',
  'vllm:num_requests_waiting{engine="0",model_name="m"} 0.0',
  'vllm:prompt_tokens_total{engine="0",model_name="m"} 1000.0',
  'vllm:generation_tokens_total{engine="0",model_name="m"} 200.0',
].join("\n") + "\n";

const NOT_FOUND = { ok: false, status: 404, json: async () => ({}), text: async () => "" };
const json = (payload) => ({ ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) });
const text = (body) => ({ ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body });

/**
 * @param {{ ownedBy?: string, metrics?: string | null, extra?: Record<string, () => any> }} opts
 * @param {string[]} requested
 */
function vllmFetch({ ownedBy = "vllm", metrics = VLLM_METRICS, extra = {} }, requested) {
  return async (url) => {
    const path = new URL(String(url)).pathname;
    requested.push(path);
    if (extra[path]) return extra[path]();
    // vLLM's /health is 200 with an empty body.
    if (path === "/health") return text("");
    if (path === "/v1/models") return json({ data: [{ id: "m", object: "model", owned_by: ownedBy, max_model_len: 32768 }] });
    if (path === "/metrics") return metrics == null ? NOT_FOUND : text(metrics);
    if (path === "/version") return json({ version: "0.25.2" });
    return NOT_FOUND;
  };
}

function knownVllm(fetchImpl) {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._fetch = fetchImpl;
  probe.serverIsOpenAI = true;
  probe.backendType = "vllm";
  return probe;
}

test("re-detecting a genuine vLLM reads /health, /v1/models and /metrics once each and nothing else", async () => {
  const requested = [];
  const probe = knownVllm(vllmFetch({}, requested));
  await probe._detectServerType();
  assert.equal(probe.backendType, "vllm");
  assert.equal(probe.serverIsOpenAI, true);
  assert.deepEqual(requested, ["/health", "/v1/models", "/metrics"]);
});

test("first contact with a genuine vLLM skips the LM Studio, Ollama, SGLang and FreeToken probes", async () => {
  const requested = [];
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8000);
  probe._fetch = vllmFetch({}, requested);
  await probe._detectServerType();
  assert.equal(probe.backendType, "vllm");
  // /slots is still asked once on first contact (llama.cpp check), as before.
  assert.deepEqual(requested, ["/health", "/slots", "/v1/models", "/metrics"]);
});

test("a poll that re-detects a genuine vLLM asks no path that 404s", async () => {
  const requested = [];
  const probe = knownVllm(vllmFetch({}, requested));
  probe._lastDetectAt = 0;
  const snap = await probe.probe();
  assert.equal(snap.backend, "vllm");
  assert.equal(snap.available, true);
  for (const path of ["/server_info", "/get_server_info", "/api/v0/models", "/api/tags", "/v1/stats", "/slots"]) {
    assert.ok(!requested.includes(path), `must not ask ${path}: ${requested.join(" ")}`);
  }
  assert.equal(requested.filter((p) => p === "/health").length, 1);
  // One /metrics for the classification, one for the poll itself.
  assert.equal(requested.filter((p) => p === "/metrics").length, 2);
});

// The card alone is not proof: servers built on vLLM's OpenAI layer keep its card. A body that
// carries another engine's fingerprint goes through the probes as before.
for (const [name, series, backend] of [
  ["ds4", "ds4_tokens_decoded_total 5\n", "ds4"],
  ["q27", "q27_decode_tokens_total 5\n", "q27"],
  ["Flare", "flare_generated_tokens_total 5\n", "flare"],
]) {
  test(`owned_by vllm whose /metrics also carries ${name} series still classifies as ${backend}`, async () => {
    const requested = [];
    const probe = knownVllm(vllmFetch({ metrics: VLLM_METRICS + series }, requested));
    await probe._detectServerType();
    assert.equal(probe.backendType, backend);
  });
}

test("owned_by vllm without vLLM series in /metrics still probes SGLang", async () => {
  const requested = [];
  const probe = knownVllm(
    vllmFetch(
      {
        metrics: "sglang:num_running_reqs 0\n",
        extra: { "/server_info": () => json({ model_path: "/models/m", context_length: 32768 }) },
      },
      requested
    )
  );
  await probe._detectServerType();
  assert.equal(probe.backendType, "sglang");
});

test("owned_by vllm whose /metrics 404s falls through to the probes and the vLLM default", async () => {
  const requested = [];
  const probe = knownVllm(vllmFetch({ metrics: null }, requested));
  await probe._detectServerType();
  assert.equal(probe.backendType, "vllm");
  assert.ok(requested.includes("/api/tags"), "the probes must still run without vLLM series");
});

// LM Studio's compatibility layer answers 200 + JSON on every path, /metrics included.
test("a vLLM card on a server that answers JSON on every path still probes LM Studio first", async () => {
  const requested = [];
  const probe = knownVllm(
    vllmFetch(
      {
        metrics: JSON.stringify({ error: "Unexpected endpoint or method. (GET /metrics)" }),
        extra: { "/api/v0/models": () => json({ data: [{ id: "m", state: "loaded" }] }) },
      },
      requested
    )
  );
  await probe._detectServerType();
  assert.equal(probe.backendType, "lmstudio");
});

test("only an owned_by of exactly vllm takes the short path", async () => {
  const requested = [];
  const probe = knownVllm(vllmFetch({ ownedBy: "vllm-router" }, requested));
  await probe._detectServerType();
  assert.equal(probe.backendType, "vllm");
  assert.ok(requested.includes("/api/tags"), `vllm-router must still be probed: ${requested.join(" ")}`);
});

test("_metricsLookLikeVllm wants a vllm: sample line, not a comment or another prefix", () => {
  assert.equal(LlmProbe._metricsLookLikeVllm(VLLM_METRICS), true);
  assert.equal(LlmProbe._metricsLookLikeVllm("vllm:num_requests_running 0\n"), true);
  assert.equal(LlmProbe._metricsLookLikeVllm("# HELP vllm:num_requests_running x\n"), false);
  assert.equal(LlmProbe._metricsLookLikeVllm("mlx_serve:vllm:foo 1\n"), false);
  assert.equal(LlmProbe._metricsLookLikeVllm('{"vllm:num_requests_running": 0}'), false);
  assert.equal(LlmProbe._metricsLookLikeVllm(""), false);
  assert.equal(LlmProbe._metricsLookLikeVllm(null), false);
});
