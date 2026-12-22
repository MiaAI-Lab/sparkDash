import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { LauncherRecovery } from "../LauncherRecovery.js";

for (const stream of ["truncated", "unterminated done", "reasoning only", "wrong model", "error event", "start exits nonzero", "stop fails", "valid reply"]) {
  test(`one guarded restart verifies only a completed exact-model reply: ${stream}`, async (t) => {
    let streams = 0;
    let down = false;
    let clock = 0;
    const server = createServer((req, res) => {
      if (req.url === "/health") return res.writeHead(down ? 503 : 200).end();
      if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "model", owned_by: "vllm" }] }));
      assert.equal(req.url, "/v1/chat/completions");
      streams++;
      res.setHeader("Content-Type", "text/event-stream");
      const model = stream === "wrong model" ? "elsewhere" : "model";
      const delta = stream === "reasoning only" ? { reasoning_content: "plan" } : { content: "READY" };
      res.write(`data: ${JSON.stringify({ model, choices: [{ delta }] })}\n\n`);
      if (stream === "error event") res.write('data: {"error":{"message":"engine failed"}}\n\n');
      if (stream === "start exits nonzero") job.status = "failed";
      res.end(stream === "truncated" ? "" : stream === "unterminated done" ? "data: [DONE]\n" : "data: [DONE]\n\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const port = server.address().port;
    const unit = { id: "head", platform: "linux", isLocal: true, llmMonitoring: true, llmPorts: [port] };
    const launcher = { name: "Managed model", id: "model", dir: "~/model", port, recovery: { backend: "vllm", model: "model", container: "model" } };
    const actions = [];
    const events = [];
    // Stopping the output watcher after the script launched must not disarm it.
    let job = { recoveryRun: "old", launched: true, status: "cancelled" };
    const recovery = new LauncherRecovery({
      manager: {
        store: { get: () => launcher }, latestJob: () => job, activeJob: () => null,
        startJob: (_unit, _launcher, action) => {
          actions.push(action);
          if (action === "start") down = false;
          job = { id: action, recoveryRun: "new", launched: true,
            status: stream === "stop fails" && action === "stop" ? "failed" : "completed" };
          return { ok: true, job };
        },
      },
      getUnit: () => unit, apiKey: () => null, blocked: () => false, record: (event) => events.push(event),
      now: () => clock,
    });
    t.after(() => recovery.stop());
    recovery.observe = async (_deployment, run, witness) => witness
      ? [{ state: "crashed", identity: run }] : [{ state: "healthy", identity: run }];
    recovery.onAction(unit, launcher, "start");
    await recovery.tick();
    down = true;
    for (let i = 0; i < 5; i++) { clock += 15_000; await recovery.tick(); }
    if (stream !== "valid reply") {
      down = true;
      for (let i = 0; i < 5; i++) { clock += 15_000; await recovery.tick(); }
    }
    assert.equal(streams, stream === "stop fails" ? 0 : 1);
    assert.deepEqual(actions, stream === "stop fails" ? ["stop"] : ["stop", "start"]);
    assert.deepEqual(events.map((event) => event.type), ["llm.recovery.started",
      stream === "valid reply" ? "llm.recovery.completed" : "llm.recovery.failed"]);
    if (stream !== "valid reply") assert.match(events[1].message, /restore manually/);
  });
}
