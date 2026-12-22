import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { LauncherRecovery } from "../LauncherRecovery.js";

test("TensorFold ranks with omitted SSH host use their distinct LAN addresses", () => {
  const head = { id: "head", platform: "linux", lanIp: "192.0.2.1", ssh: { host: "" },
    llmMonitoring: true, llmPorts: [8000] };
  const worker = { id: "worker", platform: "linux", lanIp: "192.0.2.2", ssh: { host: "" }, workerHeadId: "head" };
  const units = { head, worker };
  const launcher = { id: "demo", port: 8000, recovery: { backend: "tensorfold", model: "model",
    container: "head-rank", workers: [{ sparkId: "worker", container: "worker-rank" }] } };
  const recovery = new LauncherRecovery({
    manager: { store: { get: () => launcher } }, getUnit: (id) => units[id],
    apiKey: () => null,
  });
  const target = { headId: "head", launcherId: "demo" };
  assert.equal(recovery.deployment(target).ranks.length, 2);
  worker.lanIp = head.lanIp;
  assert.equal(recovery.deployment(target), null);
});

for (const stream of ["truncated", "unterminated done", "reasoning only", "wrong model", "error event", "start exits nonzero", "stop fails", "valid reply"]) {
  test(`one guarded restart verifies only a completed exact-model reply: ${stream}`, async (t) => {
    let streams = 0;
    let down = false;
    let clock = 0;
    let benchActive = true;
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
    let job = { recoveryRun: "old", status: "cancelled" };
    const recovery = new LauncherRecovery({
      manager: {
        store: { get: () => launcher }, latestJob: () => job, activeJob: () => null,
        recoveryStartOk: async () => true,
        startJob: (_unit, _launcher, action) => {
          actions.push(action);
          if (action === "start") down = false;
          job = { id: action, recoveryRun: "new",
            status: stream === "stop fails" && action === "stop" ? "failed" : "completed" };
          return { ok: true, job };
        },
      },
      getUnit: () => unit, apiKey: () => null, blocked: () => benchActive, record: (event) => events.push(event),
      now: () => clock,
    });
    t.after(() => recovery.stop());
    recovery.observe = async (_deployment, run, witness) => witness
      ? [{ state: "crashed", identity: run }] : [{ state: "healthy", identity: run }];
    recovery.onAction(unit, launcher, "start");
    await recovery.tick();
    clock += 21 * 60_000;
    down = true;
    for (let i = 0; i < 5; i++) { clock += 15_000; await recovery.tick(); }
    assert.deepEqual(actions, [], "a bench blocks restart but not read-only arming");
    benchActive = false;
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
