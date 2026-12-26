import { test } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";
import { HealthEvaluator } from "../../health/HealthEvaluator.js";

const jsonRes = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

test("Ollama uses /api/ps for resident models, preserves installedModels, and marks live rates unmeasured (#470)", async () => {
  let psModels = [{ name: "cydonia:24b", model: "cydonia:24b", context_length: 32768 }];
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 11434);
  probe._fetch = async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/models") {
      return jsonRes({
        data: [
          { id: "llama3.1:8b", owned_by: "library" },
          { id: "cydonia:24b", owned_by: "library" },
          { id: "qwen3:32b", owned_by: "library" },
        ],
      });
    }
    if (p === "/api/tags") {
      return jsonRes({ models: [{ name: "llama3.1:8b" }, { name: "cydonia:24b" }, { name: "qwen3:32b" }] });
    }
    if (p === "/api/ps") {
      return jsonRes({ models: psModels });
    }
    return jsonRes({}, 404);
  };

  // One model resident out of three installed:
  const loaded = await probe.probe();
  assert.equal(loaded.backend, "ollama");
  assert.equal(loaded.available, true);
  assert.equal(loaded.modelId, "cydonia:24b");
  assert.deepEqual(loaded.models, ["cydonia:24b"]);
  assert.deepEqual(loaded.installedModels, ["llama3.1:8b", "cydonia:24b", "qwen3:32b"]);
  assert.equal(loaded.contextLength, 32768);
  assert.equal(loaded.measurementValid, false);
  assert.equal(loaded.totalOutputTokens, null);

  // Zero models resident: idle Ollama reports no loaded modelId, keeps installedModels for benchmarks,
  // and does NOT trigger HealthEvaluator concurrency warnings alongside a primary LLM.
  psModels = [];
  const idle = await probe.probe();
  assert.equal(idle.available, true);
  assert.equal(idle.modelId, null);
  assert.deepEqual(idle.models, []);
  assert.deepEqual(idle.installedModels, ["llama3.1:8b", "cydonia:24b", "qwen3:32b"]);

  const evaluator = new HealthEvaluator();
  const findings = evaluator.evaluate({
    id: "spark-1",
    online: true,
    kind: "spark",
    metrics: {
      unifiedMemory: { used: 100_000, total: 128_000, available: 28_000, percentage: 78 },
      llm: [
        { port: 8000, available: true, backend: "tensorfold", modelId: "Inkling-2" },
        idle,
      ],
    },
  });
  assert.equal(findings.some((f) => f.id === "concurrency"), false, "idle Ollama must not count as a second loaded model");
});

test("Ollama /api/ps failure does not claim all installed models are loaded (#470)", async () => {
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 11434);
  probe._fetch = async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/models") return jsonRes({ data: [{ id: "m1", owned_by: "library" }, { id: "m2", owned_by: "library" }] });
    if (p === "/api/tags") return jsonRes({ models: [{ name: "m1" }, { name: "m2" }] });
    if (p === "/api/ps") return jsonRes({}, 500);
    return jsonRes({}, 404);
  };
  const snap = await probe.probe();
  assert.equal(snap.backend, "ollama");
  assert.equal(snap.available, true);
  assert.equal(snap.modelId, null);
  assert.deepEqual(snap.models, []);
  assert.deepEqual(snap.installedModels, ["m1", "m2"]);
});
