import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { LauncherRecovery } from "../LauncherRecovery.js";

for (const stream of ["truncated", "reasoning only", "wrong model", "error event", "valid reply"]) {
  test(`a restart verifies only a completed exact-model reply: ${stream}`, async (t) => {
    let streams = 0;
    const server = createServer((req, res) => {
      if (req.url === "/health") return res.end();
      if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "model", owned_by: "vllm" }] }));
      assert.equal(req.url, "/v1/chat/completions");
      streams++;
      res.setHeader("Content-Type", "text/event-stream");
      const model = stream === "wrong model" ? "elsewhere" : "model";
      const delta = stream === "reasoning only" ? { reasoning_content: "plan" } : { content: "READY" };
      res.write(`data: ${JSON.stringify({ model, choices: [{ delta }] })}\n\n`);
      if (stream === "error event") res.write('data: {"error":{"message":"engine failed"}}\n\n');
      res.end(stream === "truncated" ? "" : "data: [DONE]\n\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const port = server.address().port;
    const unit = { id: "head", platform: "linux", isLocal: true, llmMonitoring: true, llmPorts: [port] };
    const launcher = { name: "Managed model", id: "model", dir: "~/model", port, recovery: { backend: "vllm", model: "model", container: "model" } };
    const actions = [];
    const events = [];
    let job = { startedAt: 20, launched: true, status: "completed" };
    const recovery = new LauncherRecovery({
      manager: {
        store: { get: () => launcher }, latestJob: () => job, activeJob: () => null,
        startJob: (_unit, _launcher, action) => {
          actions.push(action);
          job = { id: action, launched: true, status: "completed", startedAt: 20 };
          return { ok: true, job };
        },
      },
      getUnit: () => unit, apiKey: () => null, blocked: () => false, record: (event) => events.push(event),
    });
    t.after(() => recovery.stop());
    recovery.observe = async () => [{ state: "healthy", identity: "new", startedAt: 20 }];
    recovery.onAction(unit, launcher, "start");
    const target = recovery.targets.get(unit.id);
    target.witness = [{ state: "healthy", identity: "old" }];
    await recovery.recover(target, recovery.current(target));
    if (stream !== "valid reply") await recovery.tick();
    assert.equal(streams, 1);
    assert.deepEqual(actions, ["stop", "start"]);
    assert.deepEqual(events.map((event) => event.type), ["llm.recovery.started",
      stream === "valid reply" ? "llm.recovery.completed" : "llm.recovery.failed"]);
    if (stream !== "valid reply") assert.match(events[1].message, /restore manually/);
  });
}
