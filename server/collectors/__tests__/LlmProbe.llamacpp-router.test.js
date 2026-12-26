import { test } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";

const jsonRes = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

test("llama.cpp router mode probes /slots?model=<loaded> when bare /slots returns 400 (#528)", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  const calls = [];
  let decoded = 100;
  probe._fetch = async (url) => {
    const u = new URL(String(url));
    calls.push(`${u.pathname}${u.search}`);
    if (u.pathname === "/slots" && !u.search) return jsonRes({ error: { message: "model parameter required" } }, 400);
    if (u.pathname === "/v1/models") {
      return jsonRes({
        data: [
          { id: "qwen3-coder", owned_by: "llamacpp", status: { value: "unloaded" } },
          { id: "gemma-3-27b", owned_by: "llamacpp", status: { value: "loaded" } },
        ],
      });
    }
    if (u.pathname === "/slots" && u.searchParams.get("model") === "gemma-3-27b") {
      return jsonRes([{ id: 0, is_processing: true, n_decoded: decoded, n_prompt_tokens_processed: 512 }]);
    }
    if (u.pathname === "/props" && u.searchParams.get("model") === "gemma-3-27b") {
      return jsonRes({ default_generation_settings: { n_ctx: 131072 }, build_info: "b5500-abc" });
    }
    return jsonRes({}, 404);
  };

  // First poll detects router mode and seeds slot counters (no spike).
  const first = await probe.probe();
  assert.equal(first.available, true);
  assert.equal(first.backend, "llama.cpp");
  assert.equal(first.modelId, "gemma-3-27b");
  assert.deepEqual(first.models, ["gemma-3-27b"]);
  assert.deepEqual(first.installedModels, ["qwen3-coder", "gemma-3-27b"]);
  assert.equal(first.contextLength, 131072);
  assert.equal(first.engineVersion, "b5500-abc");
  assert.equal(first.requestsRunning, 1);
  assert.equal(first.generationTps, 0);
  assert.ok(calls.includes("/slots?model=gemma-3-27b"));
  assert.ok(calls.includes("/props?model=gemma-3-27b"));

  // Second poll measures decode tok/s from the loaded model's slots.
  probe.lastProbeTime -= 2000;
  decoded = 180;
  const second = await probe.probe();
  assert.equal(second.available, true);
  assert.ok(second.generationTps >= 35 && second.generationTps <= 45, `got ${second.generationTps}`);
  assert.equal(second.decodeActive, true);
});

test("llama.cpp router mode stays available with installedModels when zero models are loaded (#528)", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe._fetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === "/slots") return jsonRes({ error: "model required" }, 400);
    if (u.pathname === "/v1/models") {
      return jsonRes({
        data: [
          { id: "preset-a", owned_by: "llamacpp", status: { value: "unloaded" } },
          { id: "preset-b", owned_by: "llamacpp", status: { value: "unloaded" } },
        ],
      });
    }
    return jsonRes({}, 404);
  };

  const snap = await probe.probe();
  assert.equal(snap.available, true);
  assert.equal(snap.backend, "llama.cpp");
  assert.equal(snap.modelId, null);
  assert.deepEqual(snap.models, []);
  assert.deepEqual(snap.installedModels, ["preset-a", "preset-b"]);
  assert.equal(snap.requestsRunning, 0);
});

test("llama.cpp router mode isolates slotState per model across model switches (#528)", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  let loaded = "model-a";
  let decoded = 50;
  probe._fetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === "/slots" && !u.search) return jsonRes({}, 400);
    if (u.pathname === "/v1/models") {
      return jsonRes({
        data: [
          { id: "model-a", owned_by: "llamacpp", status: { value: loaded === "model-a" ? "loaded" : "unloaded" } },
          { id: "model-b", owned_by: "llamacpp", status: { value: loaded === "model-b" ? "loaded" : "unloaded" } },
        ],
      });
    }
    if (u.pathname === "/slots" && u.searchParams.get("model") === loaded) {
      return jsonRes([{ id: 0, is_processing: true, n_decoded: decoded, n_prompt_tokens_processed: 100 }]);
    }
    return jsonRes({}, 404);
  };

  await probe.probe();
  // Switch to model-b which already has n_decoded=500; first sight must seed instead of spiking.
  loaded = "model-b";
  decoded = 500;
  probe.lastProbeTime -= 2000;
  const switched = await probe.probe();
  assert.equal(switched.modelId, "model-b");
  assert.equal(switched.generationTps, 0);
});
