import { test } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";

test("TensorFold /metrics lanes fill slotsTotal when /health is bare", async () => {
  const probe = new LlmProbe({ baseUrl: "http://127.0.0.1:9", port: 9 });
  probe.backendType = "tensorfold";
  const metrics = [
    "# TYPE tensorfold:lanes gauge",
    "tensorfold:lanes 4",
    "tensorfold:requests_running 0",
    "tensorfold:generation_tokens_total 10",
    "tensorfold:generation_tokens_running 0",
    "tensorfold:prompt_tokens_total 1",
  ].join("\n");
  probe._fetch = async (url) => {
    if (String(url).endsWith("/metrics")) {
      return { ok: true, status: 200, text: async () => metrics };
    }
    return { ok: false, status: 404, text: async () => "", json: async () => ({}) };
  };
  await probe._applyTensorFoldMetrics(1);
  assert.equal(probe.slotsTotal, 4);
});
